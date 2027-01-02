import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { WorkflowConfig } from "./config.js";
import { safeJsonConfigForEnv } from "./config.js";
import { abortRunOnDisk, recoverRunOnDisk, resumeOrchestrator, spawnDetachedOrchestrator } from "./orchestrator.mjs";
import {
	AUDITOR_SCHEMA,
	type AuditStructured,
	buildAuditorPrompt,
	buildPlannerPrompt,
	buildPlannerRevisionPrompt,
	buildReviewerPrompt,
	buildReviewerSystemPrompt,
	buildWorkerPrompt,
	buildWorkerSystemPrompt,
	PLANNER_SCHEMA,
	type PlannerStructured,
	parseReviewOutput,
	renderAuditMarkdown,
	renderPlanMarkdown,
} from "./prompts.js";
import { killTmuxSession, runStep, type StepResult } from "./runner.js";
import {
	type ActiveStepMeta,
	createRun,
	loadState,
	type RunState,
	recordHistory,
	recordHistorySafe,
	resolveRunDir,
	saveState,
	type WorkspaceMeta,
	writeFileAtomic,
} from "./state.js";
import { isProcessAlive } from "./state-core.mjs";
import { formatAttachCommand, resolveTmuxBin, tmuxRun } from "./tmux.mjs";
import {
	ensureRunWorktree,
	formatWorkspaceLine as formatWorkspaceLineImpl,
	resolveWorkCwd as resolveWorkCwdImpl,
	SAFE_GIT_FLAGS as SAFE_GIT_FLAGS_IMPL,
	workspaceDivergenceWarning,
} from "./worktree.mjs";

export interface WorkspaceDiff {
	/** Stable 5-key shape (asserted by the test suite); must not grow. */
	isGit: boolean;
	statusText: string;
	filesChanged: string[];
	diffText: string;
	truncated: boolean;
}

const MAX_DIFF_CHARS = 40_000;
const MAX_DIFF_FILES = 200;

/**
 * Phase 0 security hardening: safe git config overrides prepended to EVERY git
 * invocation that runs against worker-controlled repositories. A malicious
 * `.git/config` must never execute code via fsmonitor hooks, git hooks,
 * external pagers, or external diff drivers. Defined once in lib/worktree.mjs
 * (pure ESM) and re-exported here for backwards compatibility.
 */
export const SAFE_GIT_FLAGS: readonly string[] = SAFE_GIT_FLAGS_IMPL;

export const formatWorkspaceLine = (workspace: WorkspaceMeta | null | undefined): string | null =>
	(formatWorkspaceLineImpl as (w: WorkspaceMeta | null | undefined) => string | null)(workspace);
export const resolveWorkCwd = (state: RunState, fallbackCwd: string): string =>
	(resolveWorkCwdImpl as (s: RunState, f: string) => string)(state, fallbackCwd);

/**
 * Collect the workspace diff. `baseRef` defaults to "HEAD"; passing a commit
 * SHA (the run's `workspace.baseCommit`) also captures changes the worker
 * already COMMITTED inside its worktree. The 5-key return shape is stable.
 */
export function collectWorkspaceDiff(cwd: string, maxChars = MAX_DIFF_CHARS, baseRef = "HEAD"): WorkspaceDiff {
	const git = (args: string[]) =>
		spawnSync("git", [...SAFE_GIT_FLAGS, ...args], { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
	const inside = git(["rev-parse", "--is-inside-work-tree"]);
	if (inside.status !== 0 || inside.stdout.trim() !== "true") {
		return { isGit: false, statusText: "", filesChanged: [], diffText: "", truncated: false };
	}
	const status = git(["-c", "core.quotepath=false", "status", "--porcelain=v1", "-unormal"]);
	const statusText = status.stdout ?? "";
	const filesChanged: string[] = [];
	const untracked: string[] = [];
	for (const rawLine of statusText.split("\n")) {
		if (!rawLine.trim()) continue;
		let file = rawLine.slice(3).trim();
		if (file.includes(" -> ")) file = file.split(" -> ").pop() || file;
		file = file.replace(/^"|"$/g, "");
		if (rawLine.startsWith("??")) untracked.push(file);
		else filesChanged.push(file);
	}
	for (const f of untracked) if (!filesChanged.includes(f)) filesChanged.push(f);

	let diff = "";
	const hasHead = git(["rev-parse", "--verify", "HEAD"]).status === 0;
	// An explicit baseRef (e.g. the run's workspace.baseCommit) captures worker
	// commits too; filesChanged then merges `git diff --name-only <baseRef>` with
	// the porcelain status list so committed, modified AND untracked files all appear.
	const hasBase =
		Boolean(baseRef) &&
		baseRef !== "HEAD" &&
		git(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]).status === 0;
	// NOTE: `git diff` does NOT accept `-unormal` (it exits 129 and yields an
	// empty diff); only `git status -u<mode>` takes that form. Default unified
	// context (3) is used for diffs.
	if (hasBase) {
		diff = git(["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", baseRef]).stdout ?? "";
		const names = git(["-c", "core.quotepath=false", "diff", "--name-only", baseRef]).stdout ?? "";
		for (const rawLine of names.split("\n")) {
			const file = rawLine.trim();
			if (!file) continue;
			if (!filesChanged.includes(file)) filesChanged.push(file);
		}
	} else if (hasHead) {
		diff = git(["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "HEAD"]).stdout ?? "";
	} else {
		const cached =
			git(["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--cached"]).stdout ?? "";
		const unstaged = git(["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv"]).stdout ?? "";
		diff = `${cached}${unstaged}`;
	}
	let truncated = false;
	if (diff.length > maxChars) {
		diff = `${diff.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars; inspect files in the workspace for the rest] ...\n`;
		truncated = true;
	}
	let full = diff;
	const cappedChanged = filesChanged.slice(0, MAX_DIFF_FILES);
	const cappedUntracked = untracked.slice(0, MAX_DIFF_FILES);
	if (cappedUntracked.length > 0) {
		const more =
			untracked.length > MAX_DIFF_FILES
				? `\n... (${untracked.length - MAX_DIFF_FILES} more untracked files omitted)`
				: "";
		full = `${diff}\n## Untracked files (read them in the workspace)\n${cappedUntracked.map((f) => `- ${f}`).join("\n")}${more}\n`;
	}
	return { isGit: true, statusText, filesChanged: cappedChanged, diffText: full, truncated };
}

/**
 * Persist diff.patch + workspace.json for a step. When the run is isolated in a
 * worktree, `workspaceMeta` supplies the diff base (baseCommit) and enriches
 * workspace.json with branch/worktree/base metadata.
 */
async function writeWorkspaceSnapshot(
	dir: string,
	cwd: string,
	workspaceMeta?: WorkspaceMeta | null,
): Promise<WorkspaceDiff> {
	const baseRef = workspaceMeta?.baseCommit || "HEAD";
	const wd = collectWorkspaceDiff(cwd, MAX_DIFF_CHARS, baseRef);
	await mkdir(dir, { recursive: true });
	await writeFile(resolve(dir, "diff.patch"), wd.diffText || "", "utf8");
	const enriched = workspaceMeta
		? {
				...wd,
				cwd,
				worktreePath: workspaceMeta.worktreePath,
				branch: workspaceMeta.branch,
				baseRef: workspaceMeta.baseRef,
				baseCommit: workspaceMeta.baseCommit,
			}
		: wd;
	await writeFile(resolve(dir, "workspace.json"), JSON.stringify(enriched, null, 2), "utf8");
	return wd;
}

interface StoredReview {
	reviewNumber: number;
	verdict: "APPROVE" | "REJECT" | "ERROR";
	summary: string;
	issues: string[];
	ok: boolean;
	createdAt: string;
	error?: string;
	parseWarning?: string;
	rawTextPath?: string;
	tmuxWindow?: string;
	model?: string;
}

async function readStoredReviews(reviewsDir: string): Promise<StoredReview[]> {
	if (!existsSync(reviewsDir)) return [];
	const entries = await readdir(reviewsDir);
	const reviews: StoredReview[] = [];
	for (const entry of entries) {
		const m = entry.match(/^review-(\d+)\.json$/);
		if (!m) continue;
		try {
			const raw = await readFile(resolve(reviewsDir, entry), "utf8");
			reviews.push(JSON.parse(raw) as StoredReview);
		} catch {
			/* ignore malformed */
		}
	}
	reviews.sort((a, b) => a.reviewNumber - b.reviewNumber);
	return reviews;
}

function formatReviewsText(reviews: StoredReview[]): string {
	if (reviews.length === 0) return "(no internal review reports)";
	return reviews
		.map(
			(r) =>
				`### Review ${r.reviewNumber}: ${r.verdict}${r.ok ? "" : " (reviewer error)"}\nSummary: ${r.summary}\nIssues:\n${
					r.issues.length ? r.issues.map((i) => `- ${i}`).join("\n") : "- none"
				}`,
		)
		.join("\n\n");
}

/**
 * Recompute sha256(spec.md) and compare against the locked state.specHash.
 * Returns an error string on mismatch, undefined when intact.
 */
export async function verifySpecHash(runDir: string): Promise<string | undefined> {
	const state = await loadState(runDir);
	if (!state.specHash) return undefined;
	const specPath = resolve(runDir, "spec.md");
	if (!existsSync(specPath)) return "spec.md not found; approve the plan first.";
	const spec = await readFile(specPath, "utf8");
	const actual = createHash("sha256").update(spec).digest("hex");
	if (actual !== state.specHash) {
		return `spec.md was modified after approval (sha256 ${actual.slice(0, 12)} != locked ${state.specHash.slice(0, 12)}). Re-approve the plan (workflow_approve_plan) to lock a new spec.`;
	}
	return undefined;
}

/**
 * Abort-race guard: reload state.json before post-step writes. If the run was
 * aborted on disk while a step was in flight, keep "aborted" and clear
 * activeStep instead of clobbering the terminal phase.
 */
export async function saveStateUnlessAborted(runDir: string, state: RunState): Promise<boolean> {
	try {
		const disk = await loadState(runDir);
		if (disk.phase === "aborted") {
			state.phase = "aborted";
			state.blockedReason = disk.blockedReason ?? state.blockedReason;
			state.activeStep = null;
			await saveState(runDir, state);
			return true;
		}
	} catch {
		/* fall through to normal save */
	}
	await saveState(runDir, state);
	return false;
}

async function setActiveStep(runDir: string, state: RunState, meta: ActiveStepMeta | null): Promise<void> {
	state.activeStep = meta;
	await saveStateUnlessAborted(runDir, state);
}

export interface ReviewerRunOptions {
	config: WorkflowConfig;
	cwd: string;
	runDir: string;
	tmuxSession?: string;
	workerCycle: number;
	reviewNumber: number;
	task: string;
	specPath: string;
	summary: string;
	focus?: string;
	maxReviews: number;
	/** Diff base for the reviewer (workspace.baseCommit when isolated). */
	baseCommit?: string;
	/** Workspace metadata surfaced to the reviewer prompt. */
	workspace?: WorkspaceMeta | null;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
}

export interface ReviewerRunResult {
	ok: boolean;
	verdict: "APPROVE" | "REJECT" | "ERROR";
	summary: string;
	issues: string[];
	error?: string;
	reviewNumber: number;
	reviewDir: string;
	tmuxWindow?: string;
	rawText: string;
}

export async function runReviewer(opts: ReviewerRunOptions): Promise<ReviewerRunResult> {
	// Integrity: never review against a tampered spec.
	const hashError = await verifySpecHash(opts.runDir);
	if (hashError) {
		return {
			ok: false,
			verdict: "ERROR",
			summary: hashError,
			issues: [hashError],
			error: hashError,
			reviewNumber: opts.reviewNumber,
			reviewDir: resolve(opts.runDir, "workers", `cycle-${opts.workerCycle}`, "reviews", `review-${opts.reviewNumber}`),
			rawText: "",
		};
	}
	const workerDir = resolve(opts.runDir, "workers", `cycle-${opts.workerCycle}`);
	const reviewsDir = resolve(workerDir, "reviews");
	const reviewDir = resolve(reviewsDir, `review-${opts.reviewNumber}`);
	await mkdir(reviewDir, { recursive: true });
	const spec = existsSync(opts.specPath) ? await readFile(opts.specPath, "utf8") : "(spec file missing)";
	const wd = collectWorkspaceDiff(opts.cwd, MAX_DIFF_CHARS, opts.baseCommit || "HEAD");
	const prompt = buildReviewerPrompt({
		task: opts.task,
		spec,
		summary: opts.summary,
		focus: opts.focus,
		diffText: wd.diffText,
		filesChanged: wd.filesChanged,
		cwd: opts.cwd,
		reviewRound: opts.reviewNumber,
		maxReviews: opts.maxReviews,
		workspace: opts.workspace,
	});
	const stepId = `review-c${opts.workerCycle}-${opts.reviewNumber}`;
	const result: StepResult = await runStep({
		roleName: "reviewer",
		role: opts.config.roles.reviewer,
		config: opts.config,
		runDir: opts.runDir,
		stepDir: reviewDir,
		stepId,
		windowName: `review-c${opts.workerCycle}-${opts.reviewNumber}`,
		cwd: opts.cwd,
		prompt,
		systemPrompt: buildReviewerSystemPrompt(),
		tmuxSession: opts.tmuxSession,
		env: {
			PI_WORKFLOW_ROLE: "reviewer",
			PI_WORKFLOW_RUN_DIR: opts.runDir,
		},
		signal: opts.signal,
		onUpdate: opts.onUpdate,
	});

	const rawTextPath = resolve(reviewDir, "output.md");
	await writeFile(rawTextPath, result.text || result.error || "", "utf8");
	let verdict: "APPROVE" | "REJECT" | "ERROR" = "ERROR";
	let summary = "";
	let issues: string[] = [];
	let parseWarning: string | undefined;
	let error = result.error;
	if (result.ok && result.text.trim()) {
		const parsed = parseReviewOutput(result.text);
		verdict = parsed.verdict;
		summary = parsed.summary;
		issues = parsed.issues;
		parseWarning = parsed.parseWarning;
	} else {
		error = error || "reviewer produced no usable output";
		summary = error;
		issues = [error];
	}
	const stored: StoredReview = {
		reviewNumber: opts.reviewNumber,
		verdict,
		summary,
		issues,
		ok: result.ok && verdict !== "ERROR",
		createdAt: new Date().toISOString(),
		...(error ? { error } : {}),
		...(parseWarning ? { parseWarning } : {}),
		rawTextPath,
		...(result.tmuxWindow ? { tmuxWindow: result.tmuxWindow } : {}),
		model: opts.config.roles.reviewer.model,
	};
	await writeFile(resolve(reviewsDir, `review-${opts.reviewNumber}.json`), JSON.stringify(stored, null, 2), "utf8");
	await writeFile(
		resolve(reviewsDir, `review-${opts.reviewNumber}.md`),
		`# Internal review ${opts.reviewNumber}: ${verdict}\n\n${summary}\n\n## Issues\n${
			issues.length ? issues.map((i) => `- ${i}`).join("\n") : "- none"
		}\n`,
		"utf8",
	);
	await recordHistorySafe(
		opts.runDir,
		`review_${verdict}`,
		`worker cycle ${opts.workerCycle}, review ${opts.reviewNumber}${error ? `: ${error}` : ""}`,
	);
	return {
		ok: stored.ok,
		verdict,
		summary,
		issues,
		...(error ? { error } : {}),
		reviewNumber: opts.reviewNumber,
		reviewDir,
		...(result.tmuxWindow ? { tmuxWindow: result.tmuxWindow } : {}),
		rawText: result.text,
	};
}

function nextHint(state: RunState, config: WorkflowConfig): string {
	switch (state.phase) {
		case "initializing":
			return `Run is initializing; the detached orchestrator should call workflow_start(run_id="${state.runId}") shortly. Check with workflow_status or the web viewer (choregos ui).`;
		case "awaiting_plan_approval":
			return `Present the plan to the user and ask for 👍 approval or feedback. On feedback call workflow_revise_plan; only after explicit user approval call workflow_approve_plan.`;
		case "approved":
		case "changes_requested":
			return `Call workflow_implement${state.phase === "changes_requested" ? " with the auditor's required changes as feedback" : ""}, then workflow_audit.`;
		case "implemented":
			return `Call workflow_audit to have the auditor verify the implementation against the approved spec.`;
		case "done":
			return doneNextHint(state, config);
		case "blocked":
			return `Loop limit or failure reached (${state.blockedReason ?? "blocked"}). Report to the user and ask how to proceed; do not loop further.`;
		case "aborted":
			return `Run was aborted. Start a new workflow_start if needed.`;
		case "planning":
			return `Planning phase; call workflow_start (new run) or check status.`;
		case "implementing":
			return `Worker is/was implementing. Check workflow_status; if stalled, use workflow_recover or the web viewer.`;
		case "auditing":
			return `Auditor is/was auditing. Check workflow_status; if stalled, use workflow_recover or the web viewer.`;
	}
}

function planTextFromResult(result: StepResult): { markdown: string; structured?: PlannerStructured } {
	const structured =
		result.structured && typeof result.structured === "object" ? (result.structured as PlannerStructured) : undefined;
	const markdown = renderPlanMarkdown(structured, result.text);
	return { markdown, structured };
}

export interface StartWorkflowResult {
	ok: boolean;
	runDir?: string;
	state?: RunState;
	planMarkdown?: string;
	planPath?: string;
	structured?: PlannerStructured;
	error?: string;
	tmuxSession?: string;
	detached?: boolean;
	orchestratorSession?: string;
	attachCommand?: string;
	viewerCommand?: string;
	nextHint?: string;
}

/** Run the planner for an existing run (shared by detached-attach and inline paths). */
async function runPlannerForRun(opts: {
	config: WorkflowConfig;
	cwd: string;
	runDir: string;
	state: RunState;
	hints?: string;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
}): Promise<StartWorkflowResult> {
	const { config, cwd, runDir } = opts;
	let { state } = opts;
	state.phase = "planning";
	state.blockedReason = null;
	await recordHistory(runDir, state, "planner_started", "plan v1");
	await saveStateUnlessAborted(runDir, state);

	const planDir = resolve(runDir, "plans", "v1");
	const prompt = buildPlannerPrompt({ task: state.task, cwd, hints: opts.hints });
	const timeoutMinutes = config.roles.planner.timeoutMinutes ?? 25;
	await setActiveStep(runDir, state, {
		stepId: "plan-v1",
		roleName: "planner",
		model: config.roles.planner.model,
		stepDir: planDir,
		startedAt: new Date().toISOString(),
		timeoutMinutes,
		deadlineAt: new Date(Date.now() + timeoutMinutes * 60_000).toISOString(),
		tmuxSession: state.tmuxSession,
	});

	const result = await runStep({
		roleName: "planner",
		role: config.roles.planner,
		config,
		runDir,
		stepDir: planDir,
		stepId: "plan-v1",
		windowName: "plan-v1",
		cwd,
		prompt,
		schema: PLANNER_SCHEMA,
		tmuxSession: state.tmuxSession,
		env: { PI_WORKFLOW_ROLE: "planner", PI_WORKFLOW_RUN_DIR: runDir },
		signal: opts.signal,
		onUpdate: opts.onUpdate,
		onLaunched: async (info) => {
			const disk = await loadState(runDir).catch(() => undefined);
			if (!disk || disk.phase === "aborted") return;
			disk.activeStep = {
				...(disk.activeStep ?? {}),
				tmuxSession: info.tmuxSession,
				tmuxWindow: info.tmuxWindow,
				tmuxWindowId: info.tmuxWindowId,
				tmuxPaneId: info.tmuxPaneId,
			} as ActiveStepMeta;
			await saveState(runDir, disk);
		},
	});

	state = await loadState(runDir).catch(() => state);
	if (state.phase === "aborted") {
		return { ok: false, runDir, state, error: "run was aborted while planning", nextHint: nextHint(state, config) };
	}

	if (!result.ok) {
		state.phase = "blocked";
		state.blockedReason = `planner failed: ${result.error ?? "unknown error"}`;
		state.activeStep = null;
		await recordHistory(runDir, state, "planner_failed", result.error);
		await saveStateUnlessAborted(runDir, state);
		return {
			ok: false,
			runDir,
			state,
			error: result.error ?? "planner failed",
			tmuxSession: state.tmuxSession,
			nextHint: nextHint(state, config),
		};
	}

	const { markdown, structured } = planTextFromResult(result);
	await writeFile(resolve(planDir, "plan.json"), JSON.stringify(structured ?? { raw: result.text }, null, 2), "utf8");
	await writeFile(resolve(planDir, "plan.md"), markdown, "utf8");
	await writeFile(resolve(runDir, "plan.md"), markdown, "utf8");
	state.planRevision = 1;
	state.plannerConversationId = result.conversationId ?? null;
	state.phase = "awaiting_plan_approval";
	state.blockedReason = null;
	state.activeStep = null;
	await recordHistory(runDir, state, "plan_ready", `plan v1${result.tmuxWindow ? ` (${result.tmuxWindow})` : ""}`);
	await saveStateUnlessAborted(runDir, state);
	return {
		ok: true,
		runDir,
		state,
		planMarkdown: markdown,
		planPath: resolve(runDir, "plan.md"),
		structured,
		tmuxSession: state.tmuxSession,
		nextHint: nextHint(state, config),
	};
}

/**
 * Resolve the run id for workflow_start (exported for regression tests).
 *
 * The session-bound fallback (sessionRunId) is used ONLY inside a detached
 * orchestrator, where it equals PI_WORKFLOW_RUN_ID and attaching to the
 * pre-created run is the intended behavior. A launcher or inline session must
 * NEVER fall back to its previously bound run: a new inline workflow_start has
 * to create a FRESH run instead of failing "Run <old> is already in phase ..."
 * or hijacking an initializing detached run.
 */
export function resolveStartRunId(
	params: { run_id?: string } | undefined,
	sessionRunId: string | undefined,
	insideDetached: boolean,
): string | undefined {
	if (insideDetached) return params?.run_id ?? sessionRunId;
	return params?.run_id;
}

export async function startWorkflow(opts: {
	config: WorkflowConfig;
	cwd: string;
	task?: string;
	hints?: string;
	runId?: string;
	mode?: "detached" | "inline";
	orchestratorModel?: string;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
}): Promise<StartWorkflowResult> {
	const insideDetachedOrchestrator = process.env.PI_WORKFLOW_DETACHED === "1";
	let mode = opts.mode ?? (insideDetachedOrchestrator ? "inline" : (opts.config.workflow?.defaultMode ?? "detached"));
	// No tmux => inline automatically (unless the user explicitly asked for detached).
	if (!opts.config.tmux.enabled && !opts.mode) mode = "inline";
	if (mode === "detached" && opts.mode === "detached" && !opts.config.tmux.enabled) {
		return {
			ok: false,
			error: "Cannot start in detached mode: tmux is disabled (tmux.enabled=false) or the tmux binary is unavailable.",
		};
	}

	if (mode === "detached") {
		if (!opts.task?.trim()) {
			return { ok: false, error: "Detached workflow_start requires a task." };
		}
		try {
			resolveTmuxBin(opts.config); // throws clearly when tmux is unavailable
		} catch (error) {
			return {
				ok: false,
				error: `Detached mode requires tmux: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		const { runDir, state } = await createRun(opts.cwd, opts.config, opts.task ?? "", opts.runId, {
			phase: "initializing",
		});
		const spawned = await spawnDetachedOrchestrator({
			config: opts.config,
			cwd: opts.cwd,
			runDir,
			state,
			model: opts.orchestratorModel,
			hints: opts.hints,
		});
		const viewerHost = opts.config.viewer?.host ?? "127.0.0.1";
		const viewerPort = opts.config.viewer?.port ?? 7745;
		return {
			ok: true,
			runDir,
			state,
			detached: true,
			tmuxSession: spawned.orchestratorSession,
			orchestratorSession: spawned.orchestratorSession,
			attachCommand: spawned.attachCommand,
			viewerCommand: `choregos ui  (http://${viewerHost}:${viewerPort})`,
			nextHint:
				`The orchestrator is running detached in tmux session ${spawned.orchestratorSession}. ` +
				`Attach with: ${spawned.attachCommand} (detach: Ctrl-b d). ` +
				`It will call workflow_start for run ${state.runId}, produce plan v1, and wait for your approval there. ` +
				`Closing this launcher session does NOT disturb it. Manage all runs in the browser with: choregos ui`,
		};
	}

	// Inline mode: attach to a pre-created initializing run, or create a new one.
	const explicitRunId = opts.runId ?? (insideDetachedOrchestrator ? process.env.PI_WORKFLOW_RUN_ID : undefined);
	if (explicitRunId) {
		let runDir: string;
		try {
			runDir = await resolveRunDir(opts.cwd, opts.config, explicitRunId);
		} catch {
			runDir = "";
		}
		if (runDir) {
			const state = await loadState(runDir);
			if (state.phase === "initializing") {
				return runPlannerForRun({
					config: opts.config,
					cwd: opts.cwd,
					runDir,
					state,
					hints: opts.hints,
					signal: opts.signal,
					onUpdate: opts.onUpdate,
				});
			}
			// Already started: fall through to status-style guidance.
			return {
				ok: false,
				runDir,
				state,
				error: `Run ${state.runId} is already in phase "${state.phase}" (not "initializing"); nothing to start.`,
				nextHint: nextHint(state, opts.config),
			};
		}
	}
	// A brand-new inline run REQUIRES a task: without this guard, an empty/missing
	// task (e.g. a workflow_start call that relied on the session-bound run id,
	// which no longer auto-fills for inline launches) would silently create a
	// useless empty run instead of failing fast.
	if (!opts.task?.trim()) {
		return {
			ok: false,
			error:
				"workflow_start requires a non-empty task when creating a new run (pass task, or attach to an existing run via run_id).",
		};
	}
	const { runDir, state } = await createRun(opts.cwd, opts.config, opts.task ?? "", opts.runId, {
		launchMode: "inline",
	});
	return runPlannerForRun({
		config: opts.config,
		cwd: opts.cwd,
		runDir,
		state,
		hints: opts.hints,
		signal: opts.signal,
		onUpdate: opts.onUpdate,
	});
}

export interface RevisePlanResult {
	ok: boolean;
	blocked?: boolean;
	runDir?: string;
	state?: RunState;
	planMarkdown?: string;
	structured?: PlannerStructured;
	error?: string;
	message?: string;
	nextHint?: string;
}

export async function revisePlan(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
	feedback: string;
	force?: boolean;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
}): Promise<RevisePlanResult> {
	const runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	const state = await loadState(runDir);
	if (state.phase !== "awaiting_plan_approval") {
		return {
			ok: false,
			runDir,
			state,
			error: `Cannot revise plan in phase "${state.phase}". Plan revisions are only possible while awaiting plan approval.`,
			nextHint: nextHint(state, opts.config),
		};
	}
	if (!opts.feedback.trim()) return { ok: false, runDir, state, error: "feedback must not be empty" };
	const maxRevs = opts.config.limits.maxPlanRevisions;
	if (state.planRevision >= maxRevs && !opts.force) {
		return {
			ok: false,
			blocked: true,
			runDir,
			state,
			message: `Plan revision limit reached (${state.planRevision}/${maxRevs}). Stop and ask the user whether to continue; if they say yes, call workflow_revise_plan again with force=true (or approve the current plan).`,
			nextHint: planNextHintBlocked(state, opts.config),
		};
	}
	const revision = state.planRevision + 1;
	const planDir = resolve(runDir, "plans", `v${revision}`);
	const previousPlan = await readFile(resolve(runDir, "plan.md"), "utf8").catch(() => "");
	const conversationId = state.plannerConversationId ?? undefined;
	const prompt = buildPlannerRevisionPrompt({
		feedback: opts.feedback,
		task: state.task,
		previousPlanMarkdown: previousPlan,
		hasConversation: Boolean(conversationId),
	});
	await recordHistory(
		runDir,
		state,
		"planner_revision_started",
		`plan v${revision} (feedback: ${opts.feedback.slice(0, 200)})`,
	);
	// FIX: transition to "planning" while the revision runs (was left stuck in
	// awaiting_plan_approval, hiding the active step from viewers/recovery).
	const previousPhase = state.phase;
	state.phase = "planning";
	await saveStateUnlessAborted(runDir, state);
	const timeoutMinutes = opts.config.roles.planner.timeoutMinutes ?? 25;
	await setActiveStep(runDir, state, {
		stepId: `plan-v${revision}`,
		roleName: "planner",
		model: opts.config.roles.planner.model,
		stepDir: planDir,
		startedAt: new Date().toISOString(),
		timeoutMinutes,
		deadlineAt: new Date(Date.now() + timeoutMinutes * 60_000).toISOString(),
		tmuxSession: state.tmuxSession,
	});
	const result = await runStep({
		roleName: "planner",
		role: opts.config.roles.planner,
		config: opts.config,
		runDir,
		stepDir: planDir,
		stepId: `plan-v${revision}`,
		windowName: `plan-v${revision}`,
		cwd: opts.cwd,
		prompt,
		schema: PLANNER_SCHEMA,
		conversationId,
		tmuxSession: state.tmuxSession,
		env: { PI_WORKFLOW_ROLE: "planner", PI_WORKFLOW_RUN_DIR: runDir },
		signal: opts.signal,
		onUpdate: opts.onUpdate,
		onLaunched: async (info) => {
			const disk = await loadState(runDir).catch(() => undefined);
			if (!disk || disk.phase === "aborted") return;
			disk.activeStep = {
				...(disk.activeStep ?? {}),
				tmuxSession: info.tmuxSession,
				tmuxWindow: info.tmuxWindow,
				tmuxWindowId: info.tmuxWindowId,
				tmuxPaneId: info.tmuxPaneId,
			} as ActiveStepMeta;
			await saveState(runDir, disk);
		},
	});
	const fresh = await loadState(runDir).catch(() => state);
	if (fresh.phase === "aborted") {
		return {
			ok: false,
			runDir,
			state: fresh,
			error: "run was aborted while revising the plan",
			nextHint: nextHint(fresh, opts.config),
		};
	}
	if (!result.ok) {
		fresh.phase = previousPhase;
		fresh.activeStep = null;
		await recordHistory(runDir, fresh, "planner_revision_failed", result.error);
		await saveStateUnlessAborted(runDir, fresh);
		return {
			ok: false,
			runDir,
			state: fresh,
			error: result.error ?? "planner revision failed",
			nextHint: nextHint(fresh, opts.config),
		};
	}
	const { markdown, structured } = planTextFromResult(result);
	await writeFile(resolve(planDir, "plan.json"), JSON.stringify(structured ?? { raw: result.text }, null, 2), "utf8");
	await writeFile(resolve(planDir, "plan.md"), markdown, "utf8");
	await writeFile(resolve(runDir, "plan.md"), markdown, "utf8");
	fresh.planRevision = revision;
	if (result.conversationId) fresh.plannerConversationId = result.conversationId;
	fresh.phase = "awaiting_plan_approval";
	fresh.activeStep = null;
	await recordHistory(runDir, fresh, "plan_revised", `plan v${revision}`);
	await saveStateUnlessAborted(runDir, fresh);
	return {
		ok: true,
		runDir,
		state: fresh,
		planMarkdown: markdown,
		structured,
		nextHint: nextHint(fresh, opts.config),
	};
}

/**
 * Post-APPROVE next step: the orchestrator automatically commits with a clear
 * "why" message, pushes, and opens a DRAFT pull request — no extra confirmation.
 */
export function doneNextHint(state: RunState, config: WorkflowConfig): string {
	const ws = state.workspace ?? null;
	if (config?.workspace?.autoFinalize === false) {
		return `Auditor approved. Automatic finalization is disabled (workspace.autoFinalize=false). Report the outcome, files changed, tests and audit summary to the user.`;
	}
	if (ws?.isolated !== true || !ws.worktreePath) {
		const reason = ws?.reason;
		if (reason === "not_a_git_repo") {
			return `Auditor approved. The working directory is not a git repository, so there is nothing to commit, push, or open a PR for. Report the final outcome (files changed, tests, audit summary) to the user.`;
		}
		if (reason === "unborn_head") {
			return `Auditor approved. This repository has no commits yet (unborn HEAD), so worktree isolation, commit, push, and the draft PR are all SKIPPED. Report that there is nothing to finalize yet plus the outcome (files changed, tests, audit summary); once an initial commit exists on ${ws?.defaultBranch ?? "main"}, the user can commit/push manually.`;
		}
		if (reason === "disabled_by_config") {
			return `Auditor approved. Workspace isolation is disabled (workspace.mode=inplace). If committing/pushing, ensure you are NOT on the default branch (${ws?.defaultBranch ?? "main"}) and do NOT push directly to it. Report the final outcome (files changed, tests, audit summary) to the user.`;
		}
		return `Auditor approved. Report the final outcome (files changed, tests, audit summary) to the user.`;
	}
	if (!ws.hasRemote) {
		return `Auditor approved. Finalize automatically (no confirmation prompt): inside "${ws.worktreePath}", commit with a "why" message via a single-quoted heredoc (no Choregos-Run trailer), then SKIP push/PR because no remote is configured for branch ${ws.branch}. Report the commit SHA, branch, and worktree path.`;
	}
	return `Auditor approved. Finalize AUTOMATICALLY now, without asking the user for confirmation:
1. Verify \`git -C "${ws.worktreePath}" branch --show-current\` equals ${ws.branch} and is NOT the default branch (${ws.prBaseBranch ?? ws.defaultBranch}).
2. Review \`git -C "${ws.worktreePath}" status --short\`; stage the implementation files (\`git -C "${ws.worktreePath}" add -A\`) and commit via a single-quoted heredoc (\`git -C "${ws.worktreePath}" commit -F - <<'EOF'\`) whose body explains WHY the change is made (motivation/goal), plus key changes and test results. Do NOT add a "Choregos-Run:" trailer (the run id is already in the branch name).
3. Push: \`git -C "${ws.worktreePath}" push -u ${ws.remoteName ?? "origin"} ${ws.branch}\`.
4. Open a DRAFT PR: \`cd "${ws.worktreePath}" && gh pr create --draft --base ${ws.prBaseBranch ?? ws.defaultBranch} --head ${ws.branch}\` (check \`gh pr view ${ws.branch} --json url\` first for idempotency). Never run \`gh pr ready\` or merge — marking the draft Ready for Review is the human's job.
5. KEEP the worktree on disk for follow-up PR-comment edits, then report commit SHA, branch, worktree path, push status and the draft PR URL (or the graceful skip reason: gh missing/unauthenticated).`;
}

function planNextHintBlocked(state: RunState, config: WorkflowConfig): string {
	return `Plan revision limit reached (${state.planRevision}/${config.limits.maxPlanRevisions}). Ask the user whether to continue revising (call workflow_revise_plan with force=true) or approve the current plan.`;
}

export interface ApprovePlanResult {
	ok: boolean;
	runDir?: string;
	state?: RunState;
	specPath?: string;
	specHash?: string;
	error?: string;
	nextHint?: string;
}

export async function approvePlan(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
	notes?: string;
}): Promise<ApprovePlanResult> {
	const runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	const state = await loadState(runDir);
	if (state.phase !== "awaiting_plan_approval") {
		return {
			ok: false,
			runDir,
			state,
			error: `Cannot approve plan in phase "${state.phase}".`,
			nextHint: nextHint(state, opts.config),
		};
	}
	const plan = await readFile(resolve(runDir, "plan.md"), "utf8");
	const specPath = resolve(runDir, "spec.md");
	await writeFileAtomic(specPath, plan);
	const specHash = createHash("sha256").update(plan).digest("hex");
	state.planApproved = true;
	state.specHash = specHash;
	state.phase = "approved";
	state.blockedReason = null;
	await recordHistory(
		runDir,
		state,
		"plan_approved",
		`revision ${state.planRevision}, sha256 ${specHash.slice(0, 12)}${opts.notes ? `, notes: ${opts.notes.slice(0, 200)}` : ""}`,
	);
	await saveState(runDir, state);
	return {
		ok: true,
		runDir,
		state,
		specPath,
		specHash,
		nextHint: nextHint(state, opts.config),
	};
}

export interface ImplementResult {
	ok: boolean;
	blocked?: boolean;
	runDir?: string;
	state?: RunState;
	/** Repo-local worktree metadata (null for legacy / non-git runs). */
	workspace?: WorkspaceMeta | null;
	workerCycle?: number;
	workerSummary?: string;
	workerError?: string;
	reviews?: StoredReview[];
	fallbackReview?: boolean;
	filesChanged?: string[];
	diffPath?: string;
	workerDir?: string;
	tmuxWindows?: string[];
	error?: string;
	message?: string;
	nextHint?: string;
}

export async function implementWorkflow(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
	feedback?: string;
	/** Explicit base branch override (only when the user asks for a non-default base). */
	baseBranch?: string;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
}): Promise<ImplementResult> {
	const runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	const state = await loadState(runDir);
	if (state.phase !== "approved" && state.phase !== "changes_requested") {
		return {
			ok: false,
			runDir,
			state,
			error: `Cannot run implementation in phase "${state.phase}". Expected "approved" or "changes_requested".`,
			nextHint: nextHint(state, opts.config),
		};
	}
	const maxRuns = 1 + opts.config.limits.maxWorkerRestarts;
	if (state.workerCycles >= maxRuns) {
		state.phase = "blocked";
		state.blockedReason = `worker restart limit reached (${state.workerCycles}/${maxRuns} worker runs)`;
		await recordHistory(runDir, state, "blocked", state.blockedReason);
		await saveState(runDir, state);
		return {
			ok: false,
			blocked: true,
			runDir,
			state,
			message: `Worker restart limit reached (${state.workerCycles}/${maxRuns} worker runs). Stop and report the situation to the user; do not call workflow_implement again.`,
			nextHint: nextHint(state, opts.config),
		};
	}
	// Integrity checks BEFORE incrementing counters (a failed check must not leak).
	const specPath = resolve(runDir, "spec.md");
	if (!existsSync(specPath)) {
		return {
			ok: false,
			runDir,
			state,
			error: "spec.md not found; approve the plan first.",
			nextHint: nextHint(state, opts.config),
		};
	}
	const hashError = await verifySpecHash(runDir);
	if (hashError) {
		return { ok: false, runDir, state, error: hashError, nextHint: nextHint(state, opts.config) };
	}
	// --- Workspace isolation: dedicated repo-local git worktree on its own branch.
	// Runs AFTER the integrity checks and BEFORE incrementing workerCycles so a
	// worktree/base-branch failure never leaks the cycle counter.
	const wsResult = ensureRunWorktree({
		config: opts.config,
		cwd: opts.cwd,
		runDir,
		state,
		baseBranch: opts.baseBranch,
	}) as { ok: boolean; workspace?: WorkspaceMeta | null; created?: boolean; reused?: boolean; error?: string };
	if (!wsResult.ok) {
		return {
			ok: false,
			runDir,
			state,
			workspace: state.workspace ?? null,
			error: `Workspace isolation failed: ${wsResult.error}`,
			nextHint: nextHint(state, opts.config),
		};
	}
	state.workspace = wsResult.workspace ?? state.workspace ?? null;
	if (wsResult.created) {
		await recordHistory(
			runDir,
			state,
			"worktree_created",
			`${state.workspace?.branch ?? "?"} @ ${state.workspace?.worktreePath ?? "?"} (base ${state.workspace?.baseRef ?? "?"})`,
		);
	}

	const workCwd = resolveWorkCwd(state, opts.cwd);
	const baseCommit = state.workspace?.baseCommit;

	const previousPhase = state.phase;
	const cycle = state.workerCycles + 1;
	state.workerCycles = cycle;
	if (cycle > 1) state.workerRestarts = cycle - 1;
	state.phase = "implementing";
	await recordHistory(
		runDir,
		state,
		"worker_started",
		`worker cycle ${cycle}${opts.feedback ? " (with feedback)" : ""}`,
	);
	await saveStateUnlessAborted(runDir, state);

	const workerDir = resolve(runDir, "workers", `cycle-${cycle}`);
	await mkdir(workerDir, { recursive: true });
	const spec = await readFile(specPath, "utf8");
	const maxReviews = opts.config.limits.maxWorkerReviewCycles;
	const prompt = buildWorkerPrompt({
		task: state.task,
		spec,
		cycle,
		feedback: opts.feedback,
		maxReviews,
		cwd: workCwd,
		workspace: state.workspace,
	});
	const timeoutMinutes = opts.config.roles.worker.timeoutMinutes ?? 45;
	await setActiveStep(runDir, state, {
		stepId: `worker-c${cycle}`,
		roleName: "worker",
		model: opts.config.roles.worker.model,
		stepDir: workerDir,
		startedAt: new Date().toISOString(),
		timeoutMinutes,
		deadlineAt: new Date(Date.now() + timeoutMinutes * 60_000).toISOString(),
		tmuxSession: state.tmuxSession,
	});
	const result = await runStep({
		roleName: "worker",
		role: opts.config.roles.worker,
		config: opts.config,
		runDir,
		stepDir: workerDir,
		stepId: `worker-c${cycle}`,
		windowName: `worker-c${cycle}`,
		cwd: workCwd,
		prompt,
		systemPrompt: buildWorkerSystemPrompt(maxReviews),
		tmuxSession: state.tmuxSession,
		env: {
			PI_WORKFLOW_ROLE: "worker",
			PI_WORKFLOW_RUN_DIR: runDir,
			PI_WORKFLOW_WORKER_CYCLE: String(cycle),
			PI_WORKFLOW_TMUX_SESSION: state.tmuxSession,
			PI_WORKFLOW_CONFIG_JSON: safeJsonConfigForEnv(opts.config),
		},
		signal: opts.signal,
		onUpdate: opts.onUpdate,
		onLaunched: async (info) => {
			const disk = await loadState(runDir).catch(() => undefined);
			if (!disk || disk.phase === "aborted") return;
			disk.activeStep = {
				...(disk.activeStep ?? {}),
				tmuxSession: info.tmuxSession,
				tmuxWindow: info.tmuxWindow,
				tmuxWindowId: info.tmuxWindowId,
				tmuxPaneId: info.tmuxPaneId,
			} as ActiveStepMeta;
			await saveState(runDir, disk);
		},
	});

	const workerSummary = result.text ?? "";
	await writeFile(resolve(workerDir, "summary.md"), workerSummary, "utf8");
	const preview = result.structured ?? undefined;
	if (preview !== undefined) {
		await writeFile(resolve(workerDir, "structured.json"), JSON.stringify(preview, null, 2), "utf8");
	}

	const reviewsDir = resolve(workerDir, "reviews");
	let reviews = await readStoredReviews(reviewsDir);
	let fallbackReview = false;
	// Abort-race guard: reload state BEFORE spawning any further agent work.
	const preFallback = await loadState(runDir).catch(() => state);
	if (result.ok && reviews.length === 0 && preFallback.phase !== "aborted") {
		// The worker finished without asking for a review itself: run one fresh-context
		// reviewer as a safety net so every implementation still gets an independent review.
		fallbackReview = true;
		const fallback = await runReviewer({
			config: opts.config,
			cwd: workCwd,
			runDir,
			tmuxSession: state.tmuxSession,
			workerCycle: cycle,
			reviewNumber: 1,
			task: state.task,
			specPath,
			baseCommit,
			workspace: state.workspace,
			summary: workerSummary || result.error || "(worker produced no summary)",
			focus:
				"Worker did not call request_review itself; this fallback review checks the implementation against the approved spec.",
			maxReviews,
			signal: opts.signal,
			onUpdate: opts.onUpdate,
		});
		reviews = await readStoredReviews(reviewsDir);
		// Record the history against the RELOADED state (not the stale pre-worker
		// `state` object) and persist it immediately: recordHistory() only appends to
		// events.jsonl + mutates the in-memory object, so recording against stale
		// state left state.history missing the fallback_review event (the later
		// `fresh` reload/save would never see it).
		const histState = await loadState(runDir).catch(() => preFallback);
		await recordHistory(runDir, histState, "fallback_review", `worker cycle ${cycle}: ${fallback.verdict}`);
		await saveStateUnlessAborted(runDir, histState);
	}

	const wd = await writeWorkspaceSnapshot(workerDir, workCwd, state.workspace);
	const fresh = await loadState(runDir).catch(() => state);
	if (fresh.phase === "aborted") {
		return {
			ok: false,
			runDir,
			state: fresh,
			workspace: state.workspace ?? null,
			workerCycle: cycle,
			workerSummary,
			reviews,
			fallbackReview,
			error: "run was aborted while the worker was running",
			nextHint: nextHint(fresh, opts.config),
		};
	}

	if (!result.ok) {
		fresh.phase = previousPhase;
		fresh.activeStep = null;
		await recordHistory(runDir, fresh, "worker_failed", `worker cycle ${cycle}: ${result.error ?? "unknown error"}`);
		await saveStateUnlessAborted(runDir, fresh);
		return {
			ok: false,
			runDir,
			state: fresh,
			workspace: state.workspace ?? null,
			workerCycle: cycle,
			workerSummary,
			workerError: result.error,
			reviews,
			fallbackReview,
			filesChanged: wd.filesChanged,
			diffPath: resolve(workerDir, "diff.patch"),
			workerDir,
			...(result.tmuxWindow ? { tmuxWindows: [result.tmuxWindow] } : {}),
			error: result.error ?? "worker failed",
			nextHint: nextHint(fresh, opts.config),
		};
	}

	fresh.phase = "implemented";
	fresh.blockedReason = null;
	fresh.activeStep = null;
	const verdicts = reviews.map((r) => `${r.reviewNumber}:${r.verdict}`).join(", ") || "none";
	await recordHistory(
		runDir,
		fresh,
		"worker_completed",
		`cycle ${cycle}, reviews [${verdicts}], files [${wd.filesChanged.join(", ").slice(0, 300)}]`,
	);
	await saveStateUnlessAborted(runDir, fresh);
	const tmuxWindows = [result.tmuxWindow, ...reviews.map((r) => r.tmuxWindow)].filter(Boolean) as string[];
	return {
		ok: true,
		runDir,
		state: fresh,
		workspace: state.workspace ?? null,
		workerCycle: cycle,
		workerSummary,
		reviews,
		fallbackReview,
		filesChanged: wd.filesChanged,
		diffPath: resolve(workerDir, "diff.patch"),
		workerDir,
		tmuxWindows,
		nextHint: nextHint(fresh, opts.config),
	};
}

/**
 * Strict audit verdict normalization. When structured output is absent, ONLY an
 * explicit standalone "VERDICT: APPROVE|REJECT" line counts — prose like
 * "Cannot APPROVE until..." must never produce a false APPROVE.
 */
export function normalizeAuditResult(structured: unknown, rawText: string): AuditStructured {
	if (structured && typeof structured === "object") {
		const s = structured as Partial<AuditStructured>;
		if (s.verdict === "APPROVE" || s.verdict === "REJECT") {
			return {
				verdict: s.verdict,
				summary: s.summary,
				spec_compliance: Array.isArray(s.spec_compliance) ? s.spec_compliance : [],
				quality_issues: Array.isArray(s.quality_issues) ? s.quality_issues : [],
				required_changes: Array.isArray(s.required_changes) ? s.required_changes : [],
			};
		}
	}
	const text = (rawText ?? "").trim();
	const matches = [...text.matchAll(/^\s*VERDICT\s*[:=]\s*(APPROVE|REJECT)\b/gim)];
	const verdict =
		matches.length > 0 ? (matches[matches.length - 1][1].toUpperCase() as "APPROVE" | "REJECT") : "REJECT";
	return {
		verdict,
		summary: text.slice(0, 2000) || "(auditor returned no structured output)",
		spec_compliance: [],
		quality_issues: [],
		required_changes:
			verdict === "REJECT"
				? [
						text.slice(0, 1500) ||
							"Auditor rejected without details; no explicit VERDICT marker was found, so the audit defaults to REJECT.",
					]
				: [],
	};
}

export interface AuditResult {
	ok: boolean;
	blocked?: boolean;
	runDir?: string;
	state?: RunState;
	verdict?: "APPROVE" | "REJECT";
	summary?: string;
	specCompliance?: { requirement: string; status: string; evidence: string }[];
	qualityIssues?: string[];
	requiredChanges?: string[];
	auditCycles?: number;
	maxAuditCycles?: number;
	auditPath?: string;
	tmuxWindow?: string;
	/** Workspace/worktree metadata the orchestrator uses for finalization. */
	workspace?: WorkspaceMeta | null;
	error?: string;
	message?: string;
	nextHint?: string;
}

export async function auditWorkflow(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
}): Promise<AuditResult> {
	const runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	const state = await loadState(runDir);
	if (state.phase !== "implemented") {
		return {
			ok: false,
			runDir,
			state,
			error: `Cannot audit in phase "${state.phase}". Expected "implemented" (run workflow_implement first).`,
			nextHint: nextHint(state, opts.config),
		};
	}
	const specPath = resolve(runDir, "spec.md");
	if (!existsSync(specPath)) {
		return { ok: false, runDir, state, error: "spec.md not found; cannot audit without approved spec." };
	}
	const hashError = await verifySpecHash(runDir);
	if (hashError) {
		return { ok: false, runDir, state, error: hashError, nextHint: nextHint(state, opts.config) };
	}
	// An isolated run's worktree must still exist: failing here is far clearer
	// than silently auditing the user's main checkout instead.
	const workspace = state.workspace ?? null;
	let workCwd = opts.cwd;
	if (workspace?.isolated === true && workspace.worktreePath) {
		if (!existsSync(workspace.worktreePath)) {
			return {
				ok: false,
				runDir,
				state,
				workspace,
				error: `Isolated worktree ${workspace.worktreePath} is missing; cannot audit. Restore it with \`git -C ${workspace.repoRoot ?? "<repo>"} worktree add ${workspace.worktreePath} ${workspace.branch ?? ""}\` or start a new run.`,
			};
		}
		workCwd = resolveWorkCwd(state, opts.cwd);
	}
	const spec = await readFile(specPath, "utf8");
	const workerDir = resolve(runDir, "workers", `cycle-${state.workerCycles}`);
	const workerSummary = await readFile(resolve(workerDir, "summary.md"), "utf8").catch(() => "");
	const reviews = await readStoredReviews(resolve(workerDir, "reviews"));
	const wd = await writeWorkspaceSnapshot(workerDir, workCwd, workspace);
	const auditNumber = state.auditCycles + 1;
	const auditDir = resolve(runDir, "audits", `audit-${auditNumber}`);
	const prompt = buildAuditorPrompt({
		task: state.task,
		spec,
		workerSummary,
		reviewsText: formatReviewsText(reviews),
		diffText: wd.diffText,
		filesChanged: wd.filesChanged,
		cwd: workCwd,
		workspace,
		auditRound: auditNumber,
		maxAuditCycles: opts.config.limits.maxAuditCycles,
		workerCycle: state.workerCycles,
	});
	state.phase = "auditing";
	await recordHistory(runDir, state, "auditor_started", `audit ${auditNumber}`);
	await saveStateUnlessAborted(runDir, state);
	const timeoutMinutes = opts.config.roles.auditor.timeoutMinutes ?? 25;
	await setActiveStep(runDir, state, {
		stepId: `audit-${auditNumber}`,
		roleName: "auditor",
		model: opts.config.roles.auditor.model,
		stepDir: auditDir,
		startedAt: new Date().toISOString(),
		timeoutMinutes,
		deadlineAt: new Date(Date.now() + timeoutMinutes * 60_000).toISOString(),
		tmuxSession: state.tmuxSession,
	});

	const result = await runStep({
		roleName: "auditor",
		role: opts.config.roles.auditor,
		config: opts.config,
		runDir,
		stepDir: auditDir,
		stepId: `audit-${auditNumber}`,
		windowName: `audit-${auditNumber}`,
		cwd: workCwd,
		prompt,
		schema: AUDITOR_SCHEMA,
		tmuxSession: state.tmuxSession,
		env: { PI_WORKFLOW_ROLE: "auditor", PI_WORKFLOW_RUN_DIR: runDir },
		signal: opts.signal,
		onUpdate: opts.onUpdate,
		onLaunched: async (info) => {
			const disk = await loadState(runDir).catch(() => undefined);
			if (!disk || disk.phase === "aborted") return;
			disk.activeStep = {
				...(disk.activeStep ?? {}),
				tmuxSession: info.tmuxSession,
				tmuxWindow: info.tmuxWindow,
				tmuxWindowId: info.tmuxWindowId,
				tmuxPaneId: info.tmuxPaneId,
			} as ActiveStepMeta;
			await saveState(runDir, disk);
		},
	});

	const fresh = await loadState(runDir).catch(() => state);
	if (fresh.phase === "aborted") {
		return {
			ok: false,
			runDir,
			state: fresh,
			error: "run was aborted while the auditor was running",
			nextHint: nextHint(fresh, opts.config),
		};
	}

	if (!result.ok) {
		fresh.phase = "implemented";
		fresh.activeStep = null;
		await recordHistory(runDir, fresh, "auditor_failed", result.error);
		await saveStateUnlessAborted(runDir, fresh);
		return {
			ok: false,
			runDir,
			state: fresh,
			error: result.error ?? "auditor failed",
			nextHint: nextHint(fresh, opts.config),
		};
	}

	const audit = normalizeAuditResult(result.structured, result.text);
	const markdown = renderAuditMarkdown(audit, result.text);
	await writeFile(resolve(auditDir, "audit.json"), JSON.stringify(audit, null, 2), "utf8");
	await writeFile(resolve(auditDir, "audit.md"), markdown, "utf8");
	await writeFile(resolve(runDir, "audit.md"), markdown, "utf8");

	fresh.auditCycles = auditNumber;
	fresh.lastVerdict = audit.verdict;
	fresh.activeStep = null;
	let blocked = false;
	if (audit.verdict === "APPROVE") {
		fresh.phase = "done";
		fresh.blockedReason = null;
		await recordHistory(runDir, fresh, "audit_approved", `audit ${auditNumber}`);
	} else {
		if (auditNumber >= opts.config.limits.maxAuditCycles) {
			blocked = true;
			fresh.phase = "blocked";
			fresh.blockedReason = `audit rejected ${auditNumber}/${opts.config.limits.maxAuditCycles} times; escalated to human`;
			await recordHistory(runDir, fresh, "blocked", fresh.blockedReason);
		} else {
			fresh.phase = "changes_requested";
			await recordHistory(runDir, fresh, "audit_rejected", `audit ${auditNumber}`);
		}
	}
	await saveStateUnlessAborted(runDir, fresh);
	return {
		ok: true,
		blocked,
		runDir,
		state: fresh,
		workspace,
		verdict: audit.verdict,
		summary: audit.summary,
		specCompliance: audit.spec_compliance,
		qualityIssues: audit.quality_issues,
		requiredChanges: audit.required_changes,
		auditCycles: auditNumber,
		maxAuditCycles: opts.config.limits.maxAuditCycles,
		auditPath: resolve(auditDir, "audit.md"),
		...(result.tmuxWindow ? { tmuxWindow: result.tmuxWindow } : {}),
		...(blocked
			? {
					message: `Audit rejected ${auditNumber}/${opts.config.limits.maxAuditCycles} times. Loop limit reached — stop and escalate to the user with the remaining required changes; do not call workflow_implement again unless the user explicitly asks.`,
				}
			: {}),
		nextHint: nextHint(fresh, opts.config),
	};
}

export interface StatusResult {
	found: boolean;
	runDir?: string;
	state?: RunState;
	text: string;
}

export async function workflowStatus(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
}): Promise<StatusResult> {
	let runDir: string;
	try {
		runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	} catch (error) {
		return { found: false, text: error instanceof Error ? error.message : String(error) };
	}
	const state = await loadState(runDir);
	const lines: string[] = [
		`Run: ${state.runId}`,
		`Phase: ${state.phase}${state.blockedReason ? ` (${state.blockedReason})` : ""}`,
		`Task: ${state.task.split("\n")[0].slice(0, 160)}`,
		`Plan revisions: ${state.planRevision}/${opts.config.limits.maxPlanRevisions} | approved: ${state.planApproved}`,
		`Worker cycles: ${state.workerCycles} (restarts ${state.workerRestarts}/${opts.config.limits.maxWorkerRestarts}) | Audit cycles: ${state.auditCycles}/${opts.config.limits.maxAuditCycles}${state.lastVerdict ? ` (last verdict: ${state.lastVerdict})` : ""}`,
		`Run dir: ${runDir}`,
	];
	const wsLine = formatWorkspaceLine(state.workspace ?? null);
	if (wsLine) lines.push(wsLine);
	const divergence = workspaceDivergenceWarning(state.workspace ?? null);
	if (divergence) lines.push(divergence);
	if (state.orchestrator?.tmuxSession) {
		const orch = state.orchestrator;
		lines.push(
			`Orchestrator: ${orch.tmuxSession} (attach: ${formatAttachCommand(orch.tmuxSession, opts.config)}; pid ${orch.pid}${orch.resumedCount ? `, resumed ${orch.resumedCount}x` : ""})`,
		);
	} else if (state.orchestrator?.launchMode === "inline") {
		lines.push(`Orchestrator: inline in the launching pi session (pid ${state.orchestrator.pid ?? "?"})`);
	}
	if (state.activeStep) {
		lines.push(
			`Active step: ${state.activeStep.roleName} ${state.activeStep.stepId} (window ${state.activeStep.tmuxWindow ?? "?"}, deadline ${state.activeStep.deadlineAt})`,
		);
	}
	if (opts.config.tmux.enabled) {
		lines.push(
			`tmux session: ${state.tmuxSession} (attach with: ${formatAttachCommand(state.tmuxSession, opts.config)})`,
		);
	}
	try {
		const res = tmuxRun(opts.config, ["list-windows", "-t", `=${state.tmuxSession}`, "-F", "  #{window_name}"]);
		if (res.status === 0 && (res.stdout ?? "").trim()) lines.push("tmux windows:", res.stdout.trimEnd());
	} catch {
		/* tmux unavailable */
	}
	const recent = state.history.slice(-8);
	if (recent.length) {
		lines.push("Recent history:");
		for (const h of recent) lines.push(`- ${h.at} ${h.event}${h.detail ? `: ${h.detail}` : ""}`);
	}
	lines.push(`Next: ${nextHint(state, opts.config)}`);
	return { found: true, runDir, state, text: lines.join("\n") };
}

export interface AbortResult {
	ok: boolean;
	runDir?: string;
	state?: RunState;
	error?: string;
	killed?: { tmux: boolean; orchestrator: boolean };
	worktree?: { removed: boolean; skipped?: boolean; reason?: string; error?: string };
}

export async function abortWorkflow(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
	killTmux?: boolean;
	killOrchestrator?: boolean;
	/** Explicit override for this abort: true=force-remove, false=keep, omitted=config policy. */
	removeWorktree?: boolean;
}): Promise<AbortResult> {
	let runDir: string;
	try {
		runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	const result = (await abortRunOnDisk({
		config: opts.config,
		runDir,
		killTmux: opts.killTmux !== false,
		killOrchestrator: opts.killOrchestrator === true,
		removeWorktree: opts.removeWorktree,
	})) as {
		ok: boolean;
		error?: string;
		state?: RunState;
		killed?: AbortResult["killed"];
		worktree?: AbortResult["worktree"];
	};
	if (!result.ok) return { ok: false, error: result.error };
	return { ok: true, runDir, state: result.state, killed: result.killed, worktree: result.worktree };
}

/** Recover a run stranded in an active phase after a crash/stall. */
export async function recoverWorkflow(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
	forceKillStep?: boolean;
}): Promise<{
	ok: boolean;
	runDir?: string;
	state?: RunState;
	error?: string;
	recoveredFrom?: string;
	phase?: string;
}> {
	let runDir: string;
	try {
		runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	const result = await recoverRunOnDisk({ config: opts.config, runDir, forceKillStep: opts.forceKillStep === true });
	if (!result.ok) return { ok: false, error: result.error };
	return { ok: true, runDir, state: result.state, recoveredFrom: result.recoveredFrom, phase: result.phase };
}

/** Resume (or restart) the detached orchestrator for a run. */
export async function resumeWorkflowOrchestrator(opts: {
	config: WorkflowConfig;
	cwd: string;
	runId?: string;
	mode?: "resume" | "fresh";
	recoverStep?: boolean;
	forceKillStep?: boolean;
	forceRestart?: boolean;
	modelOverride?: string;
}): Promise<{ ok: boolean; runDir?: string; error?: string; [key: string]: unknown }> {
	let runDir: string;
	try {
		runDir = await resolveRunDir(opts.cwd, opts.config, opts.runId);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	const result = await resumeOrchestrator({
		config: opts.config,
		runDir,
		mode: opts.mode ?? "resume",
		recoverStep: opts.recoverStep === true,
		forceKillStep: opts.forceKillStep === true,
		forceRestart: opts.forceRestart === true,
		modelOverride: opts.modelOverride,
	});
	if (!result.ok) return { ok: false, error: result.error };
	return { ok: true, runDir, ...result };
}

export { isProcessAlive, killTmuxSession };
