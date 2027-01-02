/**
 * Orchestrated workflow extension for pi.
 *
 * Roles:
 *   - orchestrator: interactive pi session. By default it runs DETACHED in its
 *     own tmux session (orch-<runId>) spawned by a launcher; the launcher can
 *     close without disturbing the workflow.
 *   - planner/auditor: configurable role (default: agy with gemini-4-neon-xhigh)
 *   - worker: configurable pi model (default: local omlx Qwen4), runs in a tmux window
 *   - reviewer: fresh-context reviewer launched by the worker (default: local omlx Qwen4)
 *
 * All delegated agents run in a per-run tmux session (unless tmux.enabled=false).
 * Loop limits are enforced by the extension via persisted run state under
 * <workflow.runsDir>/<project>-<hash>/<runId>/ (default ~/.pi/agent/workflow-runs).
 *
 * Config: ~/.pi/agent/workflow.json (+ optional TRUSTED project .pi/workflow.json;
 * binary overrides are only ever accepted from the global config).
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig, type WorkflowConfig } from "./lib/config.js";
import { loadState, saveState } from "./lib/state.js";
import { formatAttachCommand, tmuxRun } from "./lib/tmux.mjs";
import {
	abortWorkflow,
	approvePlan,
	auditWorkflow,
	formatWorkspaceLine,
	implementWorkflow,
	recoverWorkflow,
	resolveStartRunId,
	resolveWorkCwd,
	resumeWorkflowOrchestrator,
	revisePlan,
	runReviewer,
	startWorkflow,
	workflowStatus,
} from "./lib/workflow.js";

const MAX_TOOL_OUTPUT_CHARS = 28_000;

function isTrusted(ctx: unknown): boolean {
	try {
		const fn = (ctx as { isProjectTrusted?: unknown })?.isProjectTrusted;
		return typeof fn === "function" ? Boolean((fn as () => boolean).call(ctx)) : false;
	} catch {
		return false;
	}
}

function clip(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n… [truncated ${text.length - max} chars; full artifact is on disk]`;
}

function updateReporter(onUpdate: ((result: any) => void) | undefined) {
	if (!onUpdate) return undefined;
	return (text: string) => {
		try {
			onUpdate({ content: [{ type: "text", text }], details: { status: "running" } });
		} catch {
			/* ignore */
		}
	};
}

function openBrowserUrl(url: string): void {
	try {
		if (process.platform === "darwin") {
			spawnSync("/usr/bin/open", [url], { stdio: "ignore" });
		}
	} catch {
		/* ignore */
	}
}

function formatReviewList(
	reviews: { reviewNumber: number; verdict: string; summary: string; issues: string[]; ok?: boolean }[],
): string {
	if (!reviews.length) return "(no reviews)";
	return reviews
		.map(
			(r) =>
				`- Round ${r.reviewNumber}: **${r.verdict}**${r.ok === false ? " (reviewer error)" : ""} — ${r.summary}${
					r.issues.length && r.verdict !== "APPROVE" ? `\n${r.issues.map((i) => `    - ${i}`).join("\n")}` : ""
				}`,
		)
		.join("\n");
}

function registerWorkerRole(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "request_review",
		label: "Request Review",
		description:
			"Request a fresh-context reviewer to review your implementation against the approved specification. " +
			"Call this after implementing and testing; if the reviewer rejects, fix the issues and call again while budget remains.",
		promptSnippet: "Request an independent review of the current implementation against the approved spec",
		promptGuidelines: [
			"Use request_review after implementing and testing your changes, before finishing; pass a concise summary and optional focus.",
			"Use request_review again only after fixing the issues reported by a REJECT verdict; respect the review budget it reports.",
		],
		parameters: Type.Object({
			summary: Type.String({
				description: "Concise summary of what you changed, files changed, and tests run/results.",
			}),
			focus: Type.Optional(Type.String({ description: "Optional areas the reviewer should scrutinise." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const runDir = process.env.PI_WORKFLOW_RUN_DIR;
			if (!runDir) {
				throw new Error(
					"request_review can only be used inside a workflow worker session (PI_WORKFLOW_RUN_DIR not set).",
				);
			}
			const cycle = Number.parseInt(process.env.PI_WORKFLOW_WORKER_CYCLE || "1", 10) || 1;
			const tmuxSession = process.env.PI_WORKFLOW_TMUX_SESSION || undefined;
			let config: WorkflowConfig;
			if (process.env.PI_WORKFLOW_CONFIG_JSON) {
				config = JSON.parse(process.env.PI_WORKFLOW_CONFIG_JSON) as WorkflowConfig;
			} else {
				// Never trust a project-local config for worker subprocesses.
				config = (await loadConfig(ctx.cwd, false)).config;
			}
			const maxReviews = config.limits.maxWorkerReviewCycles;
			const reviewsDir = resolve(runDir, "workers", `cycle-${cycle}`, "reviews");
			let maxExisting = 0;
			if (existsSync(reviewsDir)) {
				for (const entry of await readdir(reviewsDir)) {
					const m = entry.match(/^review-(\d+)\.json$/);
					if (m) maxExisting = Math.max(maxExisting, Number.parseInt(m[1], 10));
				}
			}
			const reviewNumber = maxExisting + 1;
			if (reviewNumber > maxReviews) {
				return {
					content: [
						{
							type: "text",
							text: `Review budget exhausted (${maxExisting}/${maxReviews} reviews already used). Do NOT call request_review again. Finish now with a final summary of what changed, tests run, and any unresolved review issues.`,
						},
					],
					details: { exhausted: true, reviewsUsed: maxExisting, maxReviews },
				};
			}
			const state = await loadState(runDir);
			const specPath = resolve(runDir, "spec.md");
			const result = await runReviewer({
				config,
				// Isolated runs review the worktree copy, not the main checkout.
				cwd: resolveWorkCwd(state, ctx.cwd),
				runDir,
				tmuxSession,
				workerCycle: cycle,
				reviewNumber,
				task: state.task,
				specPath,
				summary: params.summary,
				focus: params.focus,
				maxReviews,
				baseCommit: state.workspace?.baseCommit,
				workspace: state.workspace,
				signal,
				onUpdate: updateReporter(onUpdate),
			});
			const issuesText = result.issues.length ? result.issues.map((i) => `- ${i}`).join("\n") : "- none";
			let nextInstruction: string;
			if (result.verdict === "APPROVE") {
				nextInstruction =
					"Reviewer approved. Finish now with your final summary (what changed, files changed, tests run, review approved).";
			} else if (result.verdict === "ERROR") {
				nextInstruction =
					"Reviewer failed to produce a verdict. You may call request_review again if budget remains, or finish and report the reviewer error.";
			} else {
				nextInstruction =
					reviewNumber < maxReviews
						? `Fix the issues above (and anything else you notice), re-run tests and the repository's local lint/format/type checks, then call request_review again (${reviewNumber}/${maxReviews} used).`
						: `This was the last review (${reviewNumber}/${maxReviews}). Fix what you can, then finish with a final summary that lists the remaining unresolved issues.`;
			}
			const text = `Reviewer round ${reviewNumber}/${maxReviews}: VERDICT: ${result.verdict}
Summary: ${result.summary}
Issues:
${issuesText}

${nextInstruction}`;
			return {
				content: [{ type: "text", text }],
				details: {
					verdict: result.verdict,
					reviewNumber,
					maxReviews,
					issues: result.issues,
					summary: result.summary,
					path: result.reviewDir,
					...(result.error ? { error: result.error } : {}),
				},
			};
		},
	});
}

function registerOrchestratorRole(pi: ExtensionAPI): void {
	const runIdParam = Type.Optional(
		Type.String({ description: "Workflow run ID. Defaults to the current/latest run." }),
	);

	// Session-bound run: explicit param > PI_WORKFLOW_RUN_ID (detached orchestrator)
	// > session branch entry > <project>/current fallback. Prevents concurrent
	// sessions in one repo from clobbering each other's run.
	let sessionRunId: string | undefined =
		process.env.PI_WORKFLOW_ROLE === "orchestrator" && process.env.PI_WORKFLOW_DETACHED === "1"
			? process.env.PI_WORKFLOW_RUN_ID || undefined
			: undefined;
	const resolveRunId = (explicit?: string): string | undefined => explicit ?? sessionRunId;

	// Detached orchestrator: claim this process as the orchestrator PID and record
	// the live tmux window/pane IDs so viewers can track liveness.
	pi.on("session_start", async (_event, ctx) => {
		const runDir = process.env.PI_WORKFLOW_RUN_DIR;
		if (process.env.PI_WORKFLOW_DETACHED === "1" && process.env.PI_WORKFLOW_RUN_ID && runDir) {
			sessionRunId = process.env.PI_WORKFLOW_RUN_ID;
			try {
				const state = await loadState(runDir);
				let windowId = state.orchestrator?.tmuxWindowId;
				let paneId = state.orchestrator?.tmuxPaneId;
				const orchSession = state.orchestrator?.tmuxSession;
				if (orchSession) {
					// Prefer THIS process's own pane (%M from TMUX_PANE): after a
					// resume the orch session may hold multiple windows, and listing
					// the session's ACTIVE window would record wrong window/pane IDs.
					const { config: orchConfig } = await loadConfig(ctx.cwd, false);
					const ownPane = /^%\d+$/.test(process.env.TMUX_PANE ?? "") ? process.env.TMUX_PANE : undefined;
					const res = tmuxRun(orchConfig, [
						"list-panes",
						"-t",
						ownPane ?? `=${orchSession}`,
						"-F",
						"#{window_id}\t#{pane_id}",
					]);
					if (res.status === 0) {
						const lines = (res.stdout ?? "").split("\n").filter((l) => l.trim());
						const line = ownPane ? lines.find((l) => l.split("\t")[1] === ownPane) : lines[0];
						if (line) {
							const [w, p] = line.split("\t");
							if (w) windowId = w;
							if (p) paneId = p;
						}
					}
				}
				state.orchestrator = {
					...(state.orchestrator ?? { launchMode: "detached" as const }),
					pid: process.pid,
					tmuxWindowId: windowId,
					tmuxPaneId: paneId,
				};
				await saveState(runDir, state);
			} catch {
				/* best-effort metadata refresh */
			}
			return;
		}
		// Launcher/inline session: restore the bound run from this session's branch.
		try {
			for (const entry of ctx.sessionManager.getEntries()) {
				if (
					(entry as { type?: string }).type === "custom" &&
					(entry as { customType?: string }).customType === "choregos:run"
				) {
					const data = (entry as { data?: { runId?: string } }).data;
					if (data?.runId) sessionRunId = data.runId;
				}
			}
		} catch {
			/* ignore */
		}
	});

	pi.registerTool({
		name: "workflow_start",
		label: "Workflow Start",
		description:
			"Start the orchestrated workflow for a task: creates a run state and invokes the planner (most capable model) to research the codebase and produce a plan with spec + testing scenarios. " +
			"Returns the plan to present to the user for thumbs-up/feedback. Does NOT implement anything.",
		promptSnippet: "Start the orchestrated plan -> human approval -> worker -> audit workflow for a task",
		promptGuidelines: [
			"When the user gives you a development/implementation task, use workflow_start to kick off the orchestrated workflow instead of implementing it yourself.",
			"After workflow_start or workflow_revise_plan returns a plan, present the plan (especially the spec and testing scenarios) to the user and wait for a thumbs-up or feedback; never approve the plan yourself.",
			"Call workflow_revise_plan when the user gives feedback on the plan, and workflow_approve_plan only after the user explicitly approves.",
		],
		parameters: Type.Object({
			task: Type.Optional(
				Type.String({
					description:
						"The user's task, in full, to plan and implement. Required for new runs; optional when attaching to a pre-created run via run_id.",
				}),
			),
			hints: Type.Optional(
				Type.String({ description: "Optional extra hints/constraints, for example repo paths or preferred approach." }),
			),
			run_id: runIdParam,
			mode: Type.Optional(
				Type.String({
					description:
						'Execution mode: "detached" (default; orchestrator runs in its own tmux session orch-<runId>) or "inline" (runs in this session).',
				}),
			),
			orchestrator_model: Type.Optional(
				Type.String({ description: "Optional pi model for the detached orchestrator session." }),
			),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { config, warnings } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const mode = params.mode === "detached" || params.mode === "inline" ? params.mode : undefined;
			// Detached launches must never attach to a stale session-bound run: pass
			// ONLY the explicit params.run_id. The session binding (sessionRunId) is
			// used ONLY inside a detached orchestrator (where it equals
			// PI_WORKFLOW_RUN_ID and attaching is the intended behavior). A launcher
			// or inline session that previously ran/launched a run must create a FRESH
			// run for a new inline workflow_start instead of hijacking the old/bound
			// run ("Run <old> is already in phase ..." errors).
			const insideDetached = process.env.PI_WORKFLOW_DETACHED === "1";
			const runIdArg = resolveStartRunId(params, sessionRunId, insideDetached);
			const result = await startWorkflow({
				config,
				cwd: ctx.cwd,
				task: params.task,
				hints: params.hints,
				runId: runIdArg,
				mode,
				orchestratorModel: params.orchestrator_model,
				signal,
				onUpdate: updateReporter(onUpdate),
			});
			if (result.ok && result.state?.runId) {
				// Bind this launcher/orchestrator session to the run (detached AND
				// inline) so concurrent sessions never clobber it and status/abort work.
				sessionRunId = result.state.runId;
				try {
					pi.appendEntry("choregos:run", { runId: result.state.runId });
				} catch {
					/* best-effort session binding */
				}
			}
			const warnText = warnings.length ? `\nConfig warnings:\n${warnings.map((w) => `- ${w}`).join("\n")}\n` : "";
			const details = {
				ok: result.ok,
				runId: result.state?.runId,
				runDir: result.runDir,
				phase: result.state?.phase,
				planRevision: result.state?.planRevision,
				tmuxSession: result.tmuxSession,
				...(result.detached ? { detached: true, orchestratorSession: result.orchestratorSession } : {}),
				...(result.error ? { error: result.error } : {}),
			};
			if (!result.ok) {
				return {
					content: [
						{
							type: "text",
							text: `${warnText}workflow_start failed: ${result.error}\nRun: ${result.state?.runId ?? "?"} (phase: ${result.state?.phase ?? "?"})${result.runDir ? `\nArtifacts: ${result.runDir}` : ""}\n${result.nextHint ?? ""}`,
						},
					],
					details,
				};
			}
			if (result.detached) {
				const text = `${warnText}Workflow run **${result.state?.runId}** started in **detached mode**.

The orchestrator is running in its own tmux session, independent of this launcher session (closing this session will NOT disturb it).
- Orchestrator session: ${result.orchestratorSession}
- Attach to talk to it: \`${result.attachCommand}\` (detach: Ctrl-b d)
- It will run the planner for plan v1 and wait for your approval THERE.
- Manage/monitor all runs in the browser: \`${result.viewerCommand}\`
- Machine-wide status table: \`choregos ls\`

You can close this launcher session now.`;
				return { content: [{ type: "text", text }], details };
			}
			const text = `${warnText}Workflow run **${result.state?.runId}** started. Planner produced plan v${result.state?.planRevision} (${config.roles.planner.model}).${result.tmuxSession ? `\nWatch agents live: \`${formatAttachCommand(result.tmuxSession, config)}\` (detach: Ctrl-b d)` : ""}
Artifacts: ${result.runDir}

---
${result.planMarkdown ?? ""}
---

NEXT STEP: Present this plan to the user — highlight the **spec** and **testing scenarios** — and ask for a 👍 (approve) or feedback.
- On feedback: call workflow_revise_plan with the user's feedback exactly.
- On explicit approval: call workflow_approve_plan, then workflow_implement, then workflow_audit.
Do NOT implement anything or approve the plan without the user's explicit go-ahead.`;
			return { content: [{ type: "text", text: clip(text) }], details };
		},
	});

	pi.registerTool({
		name: "workflow_revise_plan",
		label: "Workflow Revise Plan",
		description:
			"Send the user's feedback to the planner to revise the current plan (spec + testing scenarios + steps). Enforces the plan revision limit.",
		promptSnippet: "Revise the workflow plan using user feedback",
		promptGuidelines: [
			"Use workflow_revise_plan to send the user's plan feedback to the planner, then present the revised plan and wait for approval again.",
			"If workflow_revise_plan reports the loop limit is reached, stop and ask the user whether to continue (force=true) or approve the current plan.",
		],
		parameters: Type.Object({
			feedback: Type.String({ description: "The user's feedback/change requests on the plan." }),
			force: Type.Optional(
				Type.Boolean({
					description: "Only set true after the user explicitly agrees to exceed the plan revision limit.",
				}),
			),
			run_id: runIdParam,
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await revisePlan({
				config,
				cwd: ctx.cwd,
				runId: resolveRunId(params.run_id),
				feedback: params.feedback,
				force: params.force,
				signal,
				onUpdate: updateReporter(onUpdate),
			});
			const details = {
				ok: result.ok,
				blocked: result.blocked ?? false,
				runId: result.state?.runId,
				runDir: result.runDir,
				phase: result.state?.phase,
				planRevision: result.state?.planRevision,
				...(result.error ? { error: result.error } : {}),
			};
			if (result.blocked) {
				return { content: [{ type: "text", text: clip(result.message ?? "Plan revision limit reached.") }], details };
			}
			if (!result.ok) {
				return {
					content: [{ type: "text", text: `workflow_revise_plan failed: ${result.error}\n${result.nextHint ?? ""}` }],
					details,
				};
			}
			const text = `Plan v${result.state?.planRevision} ready (run ${result.state?.runId}).

---
${result.planMarkdown ?? ""}
---

NEXT STEP: Present the revised plan to the user and ask whether it's approved (👍) or needs more feedback.
- Feedback again -> workflow_revise_plan.
- Explicit approval -> workflow_approve_plan, then workflow_implement, then workflow_audit.`;
			return { content: [{ type: "text", text: clip(text) }], details };
		},
	});

	pi.registerTool({
		name: "workflow_approve_plan",
		label: "Workflow Approve Plan",
		description:
			"Lock the current plan as the approved specification (spec.md) after the user explicitly approves it. Required before implementation.",
		promptSnippet: "Lock the user-approved plan as the specification",
		promptGuidelines: [
			"Call workflow_approve_plan only after the user explicitly approves the plan, then call workflow_implement and workflow_audit.",
		],
		parameters: Type.Object({
			notes: Type.Optional(Type.String({ description: "Optional approval notes from the user." })),
			run_id: runIdParam,
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await approvePlan({
				config,
				cwd: ctx.cwd,
				runId: resolveRunId(params.run_id),
				notes: params.notes,
			});
			const details = {
				ok: result.ok,
				runId: result.state?.runId,
				runDir: result.runDir,
				phase: result.state?.phase,
				specPath: result.specPath,
				specHash: result.specHash,
				...(result.error ? { error: result.error } : {}),
			};
			if (!result.ok) {
				return {
					content: [{ type: "text", text: `workflow_approve_plan failed: ${result.error}\n${result.nextHint ?? ""}` }],
					details,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `Plan approved and locked as spec.md (sha256 ${result.specHash?.slice(0, 12)}, run ${result.state?.runId}).\nSpec: ${result.specPath}\n\nNEXT: Call workflow_implement to have the worker implement the approved spec (in a tmux session), then workflow_audit.`,
					},
				],
				details,
			};
		},
	});

	pi.registerTool({
		name: "workflow_implement",
		label: "Workflow Implement",
		description:
			"Spawn a worker subagent (in a tmux window) to implement the approved spec. The worker runs its own fresh-context reviewer loop (bounded) and returns a summary + review results. " +
			"Pass audit feedback when re-implementing after a REJECT.",
		promptSnippet: "Run the worker subagent to implement the approved spec (with internal review loop)",
		promptGuidelines: [
			"After workflow_approve_plan, call workflow_implement, then workflow_audit.",
			"If workflow_audit returns REJECT and not blocked, call workflow_implement with the auditor's required_changes as feedback, then workflow_audit again.",
			"If workflow_implement or workflow_audit reports blocked / limit reached, stop and report to the user; do not keep looping.",
			"Workers always implement inside a dedicated repo-local git worktree on branch choregos/<runId>-<slug>; the main checkout stays clean. Only pass base_branch when the user explicitly asks to build on a non-default branch.",
		],
		parameters: Type.Object({
			feedback: Type.Optional(
				Type.String({
					description:
						"Feedback for the worker: e.g. the auditor's required_changes after a REJECT, or user notes. Include the concrete changes required.",
				}),
			),
			run_id: runIdParam,
			base_branch: Type.Optional(
				Type.String({
					description:
						"Optional explicit base branch/ref for the run's git worktree. Only use it when the user explicitly asks to build on a non-default branch; by default worktrees always start from the repo's default branch.",
				}),
			),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await implementWorkflow({
				config,
				cwd: ctx.cwd,
				runId: resolveRunId(params.run_id),
				feedback: params.feedback,
				baseBranch: params.base_branch,
				signal,
				onUpdate: updateReporter(onUpdate),
			});
			const workspace = result.workspace ?? result.state?.workspace ?? null;
			const workspaceLine = formatWorkspaceLine(workspace);
			const divergenceNote =
				workspace?.isolated && (workspace.mainBranchDiverged || workspace.dirtyMain)
					? `\n⚠️ Main checkout differs from the run base${workspace.mainHeadBranch ? ` (on \`${workspace.mainHeadBranch}\`)` : ""}${workspace.dirtyMain ? "; it also has uncommitted changes" : ""}. The worktree starts from \`${workspace.baseRef ?? workspace.defaultBranch}\`; pass base_branch to workflow_implement if this run must build on the user's current branch.`
					: "";
			const details = {
				ok: result.ok,
				blocked: result.blocked ?? false,
				runId: result.state?.runId,
				runDir: result.runDir,
				phase: result.state?.phase,
				workerCycle: result.workerCycle,
				reviews: result.reviews?.map((r) => ({ round: r.reviewNumber, verdict: r.verdict })),
				filesChanged: result.filesChanged,
				diffPath: result.diffPath,
				tmuxWindows: result.tmuxWindows,
				...(workspace ? { workspace } : {}),
				...(result.error ? { error: result.error } : {}),
			};
			if (result.blocked) {
				return {
					content: [{ type: "text", text: clip(result.message ?? "Worker restart limit reached.") }],
					details,
				};
			}
			if (!result.ok) {
				const reviewsText = result.reviews ? formatReviewList(result.reviews) : "(no reviews)";
				return {
					content: [
						{
							type: "text",
							text: `workflow_implement failed in worker cycle ${result.workerCycle ?? "?"}: ${result.error}${workspaceLine ? `\n${workspaceLine}` : ""}
${result.workerSummary ? `\nPartial worker summary:\n${result.workerSummary.slice(0, 4000)}\n` : ""}Reviews:
${reviewsText}
Worker logs: ${result.workerDir ?? "?"}
${result.nextHint ?? ""}`,
						},
					],
					details,
				};
			}
			const reviewsText = formatReviewList(result.reviews ?? []);
			const text = `Worker cycle ${result.workerCycle} finished (run ${result.state?.runId})${result.fallbackReview ? " — worker did not request review itself, so a fallback fresh-context review was run." : ""}.
tmux session: ${result.state?.tmuxSession} (attach: ${formatAttachCommand(result.state?.tmuxSession ?? "", config)})
${workspaceLine ? `${workspaceLine}${divergenceNote}\n` : ""}Changed files: ${result.filesChanged?.length ? result.filesChanged.join(", ") : "(none detected)"}
Diff: ${result.diffPath}

### Worker summary
${result.workerSummary?.trim() || "(empty)"}

### Internal review loop
${reviewsText}

NEXT: Call workflow_audit to have the auditor independently verify spec compliance and quality.`;
			return { content: [{ type: "text", text: clip(text) }], details };
		},
	});

	pi.registerTool({
		name: "workflow_audit",
		label: "Workflow Audit",
		description:
			"Run the senior auditor (most capable model, fresh context) on the current implementation against the approved spec + testing scenarios. " +
			"Returns APPROVE (done) or REJECT with required changes. Enforces the audit loop limit and blocks when exhausted.",
		promptSnippet: "Audit the implementation against the approved spec with the senior auditor model",
		promptGuidelines: [
			"Call workflow_audit after workflow_implement. If it returns REJECT and not blocked, call workflow_implement with the required_changes, then workflow_audit again.",
			"When workflow_audit returns APPROVE you MUST finalize automatically and immediately, without asking the user for confirmation: commit inside the run's worktree with a message explaining WHY (motivation/goal — never a Choregos-Run trailer), push the branch, then open a DRAFT pull request with `gh pr create --draft --base <prBaseBranch>`.",
			"Never run `gh pr ready` or merge: marking the draft Ready for Review is always the human's job. Keep the worktree on disk so follow-up PR comments can be implemented there.",
			"If the repo is not a git repo, has no remote, or gh is missing/unauthenticated, skip the affected step and report clearly instead of failing.",
			"Stop and report to the user when workflow_audit returns blocked / a loop limit is reached.",
		],
		parameters: Type.Object({
			run_id: runIdParam,
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await auditWorkflow({
				config,
				cwd: ctx.cwd,
				runId: resolveRunId(params.run_id),
				signal,
				onUpdate: updateReporter(onUpdate),
			});
			const workspace = result.workspace ?? result.state?.workspace ?? null;
			const workspaceLine = formatWorkspaceLine(workspace);
			const details = {
				ok: result.ok,
				blocked: result.blocked ?? false,
				runId: result.state?.runId,
				runDir: result.runDir,
				phase: result.state?.phase,
				verdict: result.verdict,
				auditCycles: result.auditCycles,
				auditPath: result.auditPath,
				...(workspace ? { workspace } : {}),
				...(result.error ? { error: result.error } : {}),
			};
			if (!result.ok) {
				return {
					content: [{ type: "text", text: `workflow_audit failed: ${result.error}\n${result.nextHint ?? ""}` }],
					details,
				};
			}
			const compliance = (result.specCompliance ?? [])
				.map((c) => `- [${c.status}] ${c.requirement} — ${c.evidence}`)
				.join("\n");
			const quality = (result.qualityIssues ?? []).map((q) => `- ${q}`).join("\n");
			const required = (result.requiredChanges ?? []).map((r) => `- ${r}`).join("\n");
			let nextStep: string;
			if (result.verdict === "APPROVE") {
				nextStep =
					result.nextHint ??
					`Auditor APPROVED the implementation. Report the final outcome (what changed, tests, audit summary) to the user.`;
			} else if (result.blocked) {
				nextStep = `${result.message ?? "Audit loop limit reached."}\nAsk the user how to proceed (e.g. accept as-is, adjust scope, or start a new run). Do NOT call workflow_implement or workflow_audit again unless the user explicitly asks.`;
			} else {
				nextStep = `NEXT: Call workflow_implement with feedback = the auditor's required changes above (include analysis/quality issues too), then call workflow_audit again. Audit cycles used: ${result.auditCycles}/${result.maxAuditCycles}.`;
			}
			const text = `Audit ${result.auditCycles}/${result.maxAuditCycles}: VERDICT **${result.verdict}** (run ${result.state?.runId})

${result.summary ?? ""}

${compliance ? `## Spec compliance\n${compliance}\n` : ""}${quality ? `## Quality issues\n${quality}\n` : ""}${required ? `## Required changes\n${required}\n` : ""}
Audit report: ${result.auditPath}
${workspaceLine ? `\n${workspaceLine}\n` : ""}
${nextStep}`;
			return { content: [{ type: "text", text: clip(text) }], details };
		},
	});

	pi.registerTool({
		name: "workflow_status",
		label: "Workflow Status",
		description:
			"Show the current workflow run state: phase, plan/worker/audit counters, tmux session/windows, artifacts and next step.",
		promptSnippet: "Show the current orchestrated workflow run status",
		parameters: Type.Object({ run_id: runIdParam }),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await workflowStatus({ config, cwd: ctx.cwd, runId: resolveRunId(params.run_id) });
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					found: result.found,
					runId: result.state?.runId,
					runDir: result.runDir,
					phase: result.state?.phase,
				},
			};
		},
	});

	pi.registerTool({
		name: "workflow_abort",
		label: "Workflow Abort",
		description:
			"Abort the current workflow run. By default kills the subagent tmux session (cg-<runId>) but keeps the detached orchestrator (orch-<runId>) for inspection; pass kill_orchestrator=true to terminate both.",
		promptSnippet: "Abort the current workflow run (kills subagent tmux by default, keeps orchestrator)",
		parameters: Type.Object({
			run_id: runIdParam,
			keep_tmux: Type.Optional(Type.Boolean({ description: "Keep the subagent tmux session alive for inspection." })),
			kill_orchestrator: Type.Optional(
				Type.Boolean({ description: "Also kill the detached orchestrator tmux session (orch-<runId>)." }),
			),
			remove_worktree: Type.Optional(
				Type.Boolean({
					description:
						"Also remove this run's git worktree (overrides workspace.cleanupOnAbort for this call). The feature branch ref is always kept.",
				}),
			),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await abortWorkflow({
				config,
				cwd: ctx.cwd,
				runId: resolveRunId(params.run_id),
				killTmux: !params.keep_tmux,
				killOrchestrator: params.kill_orchestrator === true,
				removeWorktree: params.remove_worktree === undefined ? undefined : params.remove_worktree === true,
			});
			const worktreeNote =
				!result.ok || !result.worktree
					? ""
					: result.worktree.reason === "no_worktree"
						? "" // No worktree existed; don't report anything.
						: result.worktree.error
							? ` Worktree kept (removal failed: ${result.worktree.error}).`
							: result.worktree.removed
								? ` Run worktree removed (feature branch ref kept).`
								: " Worktree kept on disk.";
			return {
				content: [
					{
						type: "text",
						text: result.ok
							? `Workflow run ${result.state?.runId} aborted.${params.keep_tmux ? " subagent tmux session kept." : " subagent tmux session killed."}${params.kill_orchestrator ? " Orchestrator killed." : " Orchestrator session kept (kill_orchestrator=true to kill it)."}${worktreeNote}`
							: `workflow_abort failed: ${result.error}`,
					},
				],
				details: {
					ok: result.ok,
					runId: result.state?.runId,
					phase: result.state?.phase,
					...(result.worktree ? { worktree: result.worktree } : {}),
				},
			};
		},
	});

	pi.registerTool({
		name: "workflow_recover",
		label: "Workflow Recover",
		description:
			"Recover a run stranded in an active phase (planning/implementing/auditing) after a crash or stall. Rolls the phase back to a safe resumable state and clears the active step. Refuses while the step is still alive unless force_kill_step=true.",
		promptSnippet: "Recover a crashed/stalled workflow run to a safe phase",
		promptGuidelines: [
			"Use workflow_recover when a run is stuck in planning/implementing/auditing (e.g. after an orchestrator crash or a dead subagent pane), then continue from the recovered phase.",
		],
		parameters: Type.Object({
			run_id: runIdParam,
			force_kill_step: Type.Optional(
				Type.Boolean({
					description: "Terminate a still-running step (process group + tmux window) before recovering.",
				}),
			),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await recoverWorkflow({
				config,
				cwd: ctx.cwd,
				runId: resolveRunId(params.run_id),
				forceKillStep: params.force_kill_step === true,
			});
			return {
				content: [
					{
						type: "text",
						text: result.ok
							? `Recovered run ${result.state?.runId}: phase ${result.recoveredFrom} -> ${result.phase}. Continue driving the workflow from this phase (see workflow_status for the next step).`
							: `workflow_recover failed: ${result.error}`,
					},
				],
				details: { ok: result.ok, runId: result.state?.runId, phase: result.phase },
			};
		},
	});

	pi.registerTool({
		name: "workflow_resume",
		label: "Workflow Resume",
		description:
			'Resume the detached orchestrator for a run after it died or became unreachable. mode="resume" reopens the exact prior pi conversation; mode="fresh" starts a clean conversation anchored on persisted run artifacts. Optionally recovers a stalled step first.',
		promptSnippet: "Resume a dead detached orchestrator (resume or fresh conversation)",
		parameters: Type.Object({
			run_id: runIdParam,
			mode: Type.Optional(
				Type.String({
					description: '"resume" (default, reuses the prior pi session) or "fresh" (clean conversation).',
				}),
			),
			recover_step: Type.Optional(
				Type.Boolean({
					description: "Also recover a stalled active step (planning/implementing/auditing) before resuming.",
				}),
			),
			force_restart: Type.Optional(Type.Boolean({ description: "Restart even if an orchestrator appears alive." })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const result = await resumeWorkflowOrchestrator({
				config,
				cwd: ctx.cwd,
				runId: resolveRunId(params.run_id),
				mode: params.mode === "fresh" ? "fresh" : "resume",
				recoverStep: params.recover_step === true,
				forceRestart: params.force_restart === true,
			});
			return {
				content: [
					{
						type: "text",
						text: result.ok
							? `Orchestrator resumed for run ${result.runId ? String(result.runId) : "?"} (${String(result.mode ?? "resume")}, resumedCount ${String(result.resumedCount ?? "?")}). Attach with: ${String(result.attachCommand ?? (formatAttachCommand(String(result.orchestratorSession ?? ""), config) || "tmux -L choregos attach"))}`
							: `workflow_resume failed: ${result.error}`,
					},
				],
				details: { ok: result.ok, ...(result.error ? { error: result.error } : {}) },
			};
		},
	});

	pi.registerCommand("workflow", {
		description: "Start the orchestrated workflow for a task, or show current status when called without arguments",
		handler: async (args, ctx) => {
			const task = args.trim();
			if (!task) {
				const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
				const status = await workflowStatus({ config, cwd: ctx.cwd, runId: sessionRunId });
				// Concise notification for the TUI (full text via workflow_status tool).
				const firstLines = status.text.split("\n").slice(0, 4).join(" | ");
				ctx.ui.notify(status.found ? firstLines : status.text, "info");
				return;
			}
			pi.sendUserMessage(
				`Run the orchestrated workflow for the following task.\n\nTask:\n${task}\n\nCall workflow_start now (default detached mode spawns an orchestrator in its own tmux session orch-<runId>; report the attach command and \`choregos ui\` viewer URL to me). Do not implement anything yourself; the orchestrator will present the plan for my approval.`,
			);
		},
	});

	pi.registerCommand("workflow-status", {
		description: "Show the current orchestrated workflow run status",
		handler: async (_args, ctx) => {
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const status = await workflowStatus({ config, cwd: ctx.cwd, runId: sessionRunId });
			const firstLines = status.text.split("\n").slice(0, 4).join(" | ");
			ctx.ui.notify(status.found ? firstLines : status.text, "info");
		},
	});

	pi.registerCommand("workflow-ui", {
		description: "Manage Theatron, the choregos web viewer: /workflow-ui [open|status|stop]",
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase();
			const { config } = await loadConfig(ctx.cwd, isTrusted(ctx));
			const { viewerStatus } = await import("./web/server.mjs");
			const status = await viewerStatus(config);
			if (sub === "stop") {
				if (!status.running) {
					ctx.ui.notify("Theatron viewer is not running.", "info");
					return;
				}
				try {
					process.kill(status.pid, "SIGTERM");
					ctx.ui.notify(`Stopped Theatron (pid ${status.pid}).`, "info");
				} catch (error) {
					ctx.ui.notify(`Failed to stop Theatron: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
				return;
			}
			if (sub === "status") {
				ctx.ui.notify(
					status.running
						? `Theatron running at ${status.url} (pid ${status.pid}).`
						: "Theatron is not running. Use /workflow-ui open to start it.",
					"info",
				);
				return;
			}
			// open (default): start a detached background viewer if not already running.
			if (status.running) {
				// The ?token= cookie bootstrap works in BOTH localhost and remote
				// mode: always open the authenticated URL when a token is known.
				const url = status.token ? `${status.url}/?token=${encodeURIComponent(status.token)}` : status.url;
				openBrowserUrl(url);
				ctx.ui.notify(`Theatron already running at ${status.url}. Opened in browser.`, "info");
				return;
			}
			const { spawn } = await import("node:child_process");
			const { fileURLToPath } = await import("node:url");
			const extDir = resolve(fileURLToPath(import.meta.url), "..");
			const child = spawn(process.execPath, [resolve(extDir, "web/cli.mjs"), "ui", "--background", "--open"], {
				cwd: ctx.cwd,
				detached: true,
				stdio: "ignore",
				// WF_UI_CHILD prevents the child from re-spawning another background server.
				env: { ...process.env, WF_UI_CHILD: "1" },
			});
			child.unref();
			ctx.ui.notify(
				`Starting Theatron in background… (url/config via \`choregos ui --status\`; stop with /workflow-ui stop)`,
				"info",
			);
		},
	});
}

export default function orchestratedWorkflowExtension(pi: ExtensionAPI) {
	const role = process.env.PI_WORKFLOW_ROLE || "orchestrator";
	if (role === "worker") {
		registerWorkerRole(pi);
		return;
	}
	if (role === "reviewer" || role === "planner" || role === "auditor") {
		// Child processes launched with --no-extensions typically do not load this
		// extension; if they do, expose no workflow tools.
		return;
	}
	registerOrchestratorRole(pi);
}
