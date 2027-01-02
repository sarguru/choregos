/**
 * Machine-wide workflow discovery for the choregos Theatron web viewer.
 *
 * Scans every <runsRoot>/<projectKey>/<runId>/state.json plus step artifacts,
 * cross-references a batched tmux inventory, and classifies each run with a
 * deterministic health verdict (stuck / needs_input / running / done / aborted).
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { defaultConfig } from "../lib/config-core.mjs";
import { isProcessAlive, isSafeRunId } from "../lib/state-core.mjs";
import { listTmuxInventory, readTailBytes, resolveTmuxSocket, formatAttachCommand } from "../lib/tmux.mjs";

const ACTIVE_PHASES = new Set(["planning", "implementing", "auditing"]);
const TERMINAL_PHASES = new Set(["done", "aborted"]);
const ORCHESTRATOR_TARGET_PHASES = new Set([
	"initializing",
	"awaiting_plan_approval",
	"blocked",
	"approved",
	"implemented",
	"changes_requested",
]);

async function readJsonSafe(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

async function mtimeSafe(path) {
	try {
		return (await stat(path)).mtimeMs;
	} catch {
		return 0;
	}
}

function tailLines(text, n = 3) {
	const lines = String(text ?? "")
		.split("\n")
		.filter((l) => l.trim());
	return lines.slice(-n);
}

/** Find step dirs (any depth) containing a step.json for a run. */
async function collectStepDirs(runDir, maxDepth = 4) {
	const out = [];
	async function walk(dir, depth) {
		if (depth > maxDepth) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = resolve(dir, entry.name);
			if (entry.isFile() && entry.name === "step.json") {
				out.push(dirnameOf(full));
				continue;
			}
			if (entry.isDirectory() && !["pi-sessions", "node_modules", ".git"].includes(entry.name)) {
				await walk(full, depth + 1);
			}
		}
	}
	await walk(runDir, 0);
	return out;
}

function dirnameOf(path) {
	return path.slice(0, path.length - basename(path).length - 1);
}

/** Gather liveness/staleness info for one active step directory. */
async function inspectStepDir(stepDir) {
	const stepJson = await readJsonSafe(resolve(stepDir, "step.json"));
	const exitCodeRaw = await readFile(resolve(stepDir, "exit.code"), "utf8").catch(() => undefined);
	const pidRaw = await readFile(resolve(stepDir, "step.pid"), "utf8").catch(() => undefined);
	const progressMtime = await mtimeSafe(resolve(stepDir, "progress.log"));
	const rawMtime = await mtimeSafe(resolve(stepDir, "stdout.raw"));
	const stderrMtime = await mtimeSafe(resolve(stepDir, "stderr.log"));
	const lastLines = tailLines(readTailBytes(resolve(stepDir, "progress.log"), 4096), 3);
	const pid = Number.parseInt((pidRaw ?? "").trim(), 10);
	return {
		stepDir,
		stepId: stepJson?.stepId,
		roleName: stepJson?.roleName,
		model: stepJson?.model,
		status: stepJson?.status,
		startedAt: stepJson?.startedAt,
		deadlineAt: stepJson?.deadlineAt,
		timeoutMinutes: stepJson?.timeoutMinutes,
		tmuxWindowId: stepJson?.tmuxWindowId,
		tmuxPaneId: stepJson?.tmuxPaneId,
		hasExitCode: exitCodeRaw !== undefined && exitCodeRaw.trim() !== "",
		exitCode: exitCodeRaw?.trim() || undefined,
		pid: Number.isFinite(pid) ? pid : undefined,
		pidAlive: Number.isFinite(pid) ? isProcessAlive(pid) : false,
		latestActivityMs: Math.max(progressMtime, rawMtime, stderrMtime),
		lastLines,
	};
}

/**
 * Discover all workflow runs machine-wide.
 * opts: { config?, cwd?, inventory? } — `inventory` may be injected for tests.
 */
export async function discoverWorkflows(opts = {}) {
	const config = opts.config ?? defaultConfig();
	const cwd = opts.cwd ?? process.cwd();
	const root = (() => {
		const raw = config.workflow?.runsDir || "~/.pi/agent/workflow-runs";
		const expanded =
			raw === "~" ? process.env.HOME : raw.startsWith("~/") ? resolve(process.env.HOME ?? "", raw.slice(2)) : raw;
		return expanded.startsWith("/") ? expanded : resolve(cwd, expanded);
	})();
	const stallThresholdSeconds = config.viewer?.stallThresholdSeconds ?? 180;
	const stallThresholdMs = stallThresholdSeconds * 1000;
	const now = Date.now();

	let inventory = opts.inventory;
	if (!inventory) {
		try {
			inventory = listTmuxInventory(config);
		} catch {
			inventory = { available: false, sessions: [], windows: [], panes: [], clients: [] };
		}
	}

	const runs = [];
	if (existsSync(root)) {
		let projectEntries = [];
		try {
			projectEntries = await readdir(root, { withFileTypes: true });
		} catch {
			projectEntries = [];
		}
		for (const projectEntry of projectEntries) {
			if (!projectEntry.isDirectory()) continue;
			const projectKey = projectEntry.name;
			const projectDir = resolve(root, projectKey);
			let runEntries = [];
			try {
				runEntries = await readdir(projectDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const runEntry of runEntries) {
				if (!runEntry.isDirectory() || !isSafeRunId(runEntry.name)) continue;
				const runDir = resolve(projectDir, runEntry.name);
				if (!runDir.startsWith(resolve(root) + sep)) continue;
				const state = await readJsonSafe(resolve(runDir, "state.json"));
				if (!state || typeof state.runId !== "string") continue;
				runs.push(await classifyRun({ config, root, projectKey, runDir, state, inventory, stallThresholdMs, now }));
			}
		}
	}

	// Unlinked workflow tmux sessions (orch-*/cg-* or @wf_role-tagged) with no matching run.
	const knownSessions = new Set();
	for (const run of runs) {
		if (run.tmuxSession) knownSessions.add(run.tmuxSession);
		if (run.orchestrator?.tmuxSession) knownSessions.add(run.orchestrator.tmuxSession);
	}
	const orchPrefix = config.tmux?.orchestratorPrefix ?? "orch";
	const runPrefix = config.tmux?.sessionPrefix ?? "cg";
	const unlinkedSessions = (inventory.sessions ?? [])
		.filter((s) => !knownSessions.has(s.name))
		.filter(
			(s) =>
				s.wfRole ||
				(typeof s.name === "string" && (s.name.startsWith(`${orchPrefix}-`) || s.name.startsWith(`${runPrefix}-`))),
		)
		.map((s) => ({
			name: s.name,
			wfRole: s.wfRole,
			wfRunId: s.wfRunId,
			wfCwd: s.wfCwd,
			live: (inventory.panes ?? []).some((p) => p.sessionName === s.name && !p.paneDead),
			attachCommand: formatAttachCommand(s.name, config),
		}));

	runs.sort(compareUrgency);
	return {
		generatedAt: new Date(now).toISOString(),
		runsDir: root,
		tmuxSocket: resolveTmuxSocket(config),
		tmuxAvailable: Boolean(inventory.available),
		runs,
		unlinkedSessions,
	};
}

async function classifyRun({ config, projectKey, runDir, state, inventory, stallThresholdMs, now }) {
	const phase = state.phase;
	const orch = state.orchestrator ?? null;
	const reasons = [];

	// --- Orchestrator liveness ---
	let orchestratorAlive = false;
	let orchestratorDetail = "no orchestrator metadata";
	if (orch) {
		const pane = orch.tmuxWindowId
			? (inventory.panes ?? []).find((p) => p.windowId === orch.tmuxWindowId && p.sessionName === orch.tmuxSession)
			: undefined;
		const paneAlive = pane ? !pane.paneDead : false;
		const pidAlive = isProcessAlive(orch.pid);
		// A recorded pane that tmux reports as dead is DECISIVE: OS pids get reused
		// by unrelated processes under load, so a recycled pid must never resurrect
		// a run whose orchestrator pane is verifiably gone. The pid check remains
		// the liveness signal when no matching pane exists (e.g. window ids lost).
		orchestratorAlive = pane ? paneAlive : pidAlive;
		orchestratorDetail = pane
			? `pane ${orch.tmuxWindowId} ${paneAlive ? "alive" : "dead"} (pid ${orch.pid}${pidAlive ? " alive" : " dead"})`
			: `no pane; pid ${orch.pid}${pidAlive ? " alive" : " dead"}`;
	}

	// --- Active step info ---
	const active = state.activeStep ?? null;
	let stepInfo = null;
	if (active) {
		stepInfo = await inspectStepDir(active.stepDir);
		if (!stepInfo.tmuxWindowId && active.tmuxWindowId) stepInfo.tmuxWindowId = active.tmuxWindowId;
	} else {
		// Fall back to scanning step dirs for the most recent running step.
		const stepDirs = await collectStepDirs(runDir);
		let newest;
		for (const dir of stepDirs) {
			const info = await inspectStepDir(dir);
			if (!newest || (info.latestActivityMs ?? 0) > (newest.latestActivityMs ?? 0)) newest = info;
		}
		stepInfo = newest;
	}

	// Scope the pane lookup to this run's subagent tmux session: tmux recycles @N
	// window ids across sessions, so an unscoped match could attribute a personal
	// session's pane to this run.
	const stepPane = stepInfo?.tmuxWindowId
		? (inventory.panes ?? []).find((p) => p.windowId === stepInfo.tmuxWindowId && p.sessionName === state.tmuxSession)
		: undefined;
	const stepPaneAlive = stepPane ? !stepPane.paneDead : false;

	// --- Lingering tmux on terminal runs ---
	const lingeringTmux =
		TERMINAL_PHASES.has(phase) &&
		((orch?.tmuxSession && (inventory.sessions ?? []).some((s) => s.name === orch.tmuxSession)) ||
			(state.tmuxSession && (inventory.sessions ?? []).some((s) => s.name === state.tmuxSession)));

	// --- Health classification ---
	let health = "running";
	const startedMs = Date.parse(state.createdAt ?? "") || now;
	const elapsedSinceCreate = now - startedMs;

	if (TERMINAL_PHASES.has(phase)) {
		health = phase; // "done" | "aborted"
	} else if (!orchestratorAlive && orch?.launchMode === "detached") {
		health = "stuck";
		reasons.push(`Orchestrator exited/missing while phase=${phase} (${orchestratorDetail})`);
		if (stepInfo && stepInfo.status === "running" && !stepInfo.hasExitCode) {
			reasons.push("note: a subagent step is still running");
		}
	} else if (phase === "initializing" && elapsedSinceCreate > 60_000) {
		health = "stuck";
		reasons.push(`Stuck initializing for ${Math.round(elapsedSinceCreate / 1000)}s without advancing to planning`);
	} else if (ACTIVE_PHASES.has(phase)) {
		const paneMissingOrDead = Boolean(stepInfo?.tmuxWindowId) && (!stepPane || stepPane.paneDead);
		const paneMissingNoExit = paneMissingOrDead && !stepInfo?.hasExitCode;
		const idleMs =
			now - Math.max(Date.parse(stepInfo?.startedAt ?? state.updatedAt ?? "") || 0, stepInfo?.latestActivityMs ?? 0);
		const idleSeconds = Math.max(0, Math.round(idleMs / 1000));
		const timeoutMinutes = Number(stepInfo?.timeoutMinutes ?? active?.timeoutMinutes ?? 30);
		const elapsedStepMs = stepInfo?.startedAt ? now - (Date.parse(stepInfo.startedAt) || now) : 0;
		if (paneMissingNoExit) {
			health = "stuck";
			reasons.push(`Active step pane (${stepInfo.tmuxWindowId ?? "?"}) missing or dead without exit.code`);
		} else if (idleSeconds >= stallThresholdMs / 1000) {
			health = "stuck";
			reasons.push(`No activity for ${idleSeconds}s (threshold ${stallThresholdMs / 1000}s)`);
		} else if (elapsedStepMs >= 0.8 * timeoutMinutes * 60_000) {
			health = "stuck";
			reasons.push(`Step elapsed ${Math.round(elapsedStepMs / 60000)}m >= 80% of its ${timeoutMinutes}m timeout`);
		}
	}

	if (health === "running" && orchestratorAlive && (phase === "awaiting_plan_approval" || phase === "blocked")) {
		health = "needs_input";
		reasons.push(
			phase === "awaiting_plan_approval"
				? "Waiting for plan approval in the orchestrator session"
				: `Blocked: ${state.blockedReason ?? "needs human input"}`,
		);
	}

	// --- Primary tmux target (one-click jump) ---
	let primaryTmuxTarget = null;
	let secondaryTmuxTarget = null;
	const orchSession = orch?.tmuxSession;
	const stepWindowName = stepPane ? `${stepPane.sessionName}:${stepPane.windowId}` : active?.tmuxWindow;
	if (ACTIVE_PHASES.has(phase) && stepPaneAlive && stepWindowName) {
		primaryTmuxTarget = stepWindowName;
		if (orchSession) secondaryTmuxTarget = orchSession;
	} else if (ORCHESTRATOR_TARGET_PHASES.has(phase) || (orchSession && !orchestratorAlive)) {
		if (orchSession) primaryTmuxTarget = orchSession;
	}
	if (!primaryTmuxTarget && orchSession) primaryTmuxTarget = orchSession;

	// Discovered subagent windows for this run's tmux session (for the viewer's
	// pane switcher: Orchestrator + every subagent window).
	const runWindows = (inventory.windows ?? [])
		.filter((w) => w.sessionName === state.tmuxSession)
		.map((w) => {
			const pane = (inventory.panes ?? []).find((p) => p.windowId === w.windowId && p.sessionName === w.sessionName);
			return {
				windowId: w.windowId,
				windowName: w.windowName,
				wfStepId: w.wfStepId,
				paneId: pane?.paneId,
				paneDead: pane ? pane.paneDead : true,
			};
		});

	const idleSeconds = stepInfo?.startedAt
		? Math.max(
				0,
				Math.round((now - Math.max(Date.parse(stepInfo.startedAt) || now, stepInfo.latestActivityMs ?? 0)) / 1000),
			)
		: Math.max(0, Math.round((now - (Date.parse(state.updatedAt ?? "") || now)) / 1000));

	return {
		projectKey,
		runId: state.runId,
		runDir,
		task: (state.task ?? "").split("\n")[0].slice(0, 200),
		phase,
		createdAt: state.createdAt,
		updatedAt: state.updatedAt,
		cwd: state.cwd,
		blockedReason: state.blockedReason ?? null,
		counters: {
			planRevision: state.planRevision,
			workerCycles: state.workerCycles,
			workerRestarts: state.workerRestarts,
			auditCycles: state.auditCycles,
			lastVerdict: state.lastVerdict ?? null,
		},
		tmuxSession: state.tmuxSession ?? null,
		windows: runWindows,
		// Repo-local worktree isolation metadata (null for legacy/non-git runs).
		// `existsSync` only: discovery never spawns git, so worktree contents are
		// never traversed and the runsDir containment boundary stays intact.
		workspace: workspaceSummary(state.workspace),
		stepRelDir: stepInfo?.stepDir ? relative(runDir, stepInfo.stepDir).split("\\").join("/") : null,
		orchestrator: orch ? { ...orch, alive: orchestratorAlive, detail: orchestratorDetail } : null,
		orchestratorAlive,
		activeStep: active
			? { ...active, ...(stepInfo ? { status: stepInfo.status, hasExitCode: stepInfo.hasExitCode } : {}) }
			: null,
		step: stepInfo,
		health,
		reasons,
		idleSeconds,
		lastLines: stepInfo?.lastLines ?? [],
		// Only detached runs have an orchestrator process to resume; inline runs run
		// inside the user's own pi session and must never offer a (duplicate) resume.
		canResumeOrchestrator: !TERMINAL_PHASES.has(phase) && !orchestratorAlive && orch?.launchMode === "detached",
		canRecoverStep: ACTIVE_PHASES.has(phase),
		lingeringTmux,
		primaryTmuxTarget,
		secondaryTmuxTarget,
		attachCommand: primaryTmuxTarget ? formatAttachCommand(primaryTmuxTarget, config) : null,
		secondaryAttachCommand: secondaryTmuxTarget ? formatAttachCommand(secondaryTmuxTarget, config) : null,
	};
}

/** Project a persisted WorkspaceMeta into the viewer's compact summary shape. */
export function workspaceSummary(workspace) {
	const ws = workspace;
	if (!ws || typeof ws !== "object") return null;
	return {
		mode: ws.mode ?? null,
		isolated: Boolean(ws.isolated),
		worktreePath: ws.worktreePath ?? null,
		workCwd: ws.workCwd ?? null,
		branch: ws.branch ?? null,
		baseRef: ws.baseRef ?? null,
		baseCommit: ws.baseCommit ?? null,
		defaultBranch: ws.defaultBranch ?? null,
		prBaseBranch: ws.prBaseBranch ?? null,
		remoteName: ws.remoteName ?? null,
		hasRemote: typeof ws.hasRemote === "boolean" ? ws.hasRemote : null,
		reason: ws.reason ?? null,
		exists: typeof ws.worktreePath === "string" ? existsSync(ws.worktreePath) : false,
		removedAt: ws.removedAt ?? null,
	};
}

const HEALTH_ORDER = { stuck: 0, needs_input: 1, running: 2, done: 3, aborted: 3 };

function compareUrgency(a, b) {
	const ha = HEALTH_ORDER[a.health] ?? 4;
	const hb = HEALTH_ORDER[b.health] ?? 4;
	if (ha !== hb) return ha - hb;
	if (ha === 0) {
		// stuck: longest idle / dead-orchestrator first
		const aDead = !a.orchestratorAlive ? 0 : 1;
		const bDead = !b.orchestratorAlive ? 0 : 1;
		if (aDead !== bDead) return aDead - bDead;
		return b.idleSeconds - a.idleSeconds;
	}
	if (ha === 1) {
		// needs_input: longest waiting first
		return (Date.parse(a.updatedAt ?? "") || 0) - (Date.parse(b.updatedAt ?? "") || 0);
	}
	if (ha === 2) {
		return (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0);
	}
	// done/aborted: newest first
	return (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0);
}

export { ACTIVE_PHASES, TERMINAL_PHASES };
