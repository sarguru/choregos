---
name: choregos
description: Orchestrated development workflow with a detached resumable orchestrator, a planner, human plan approval, worker subagents with fresh-context review, and a senior auditor. Use whenever the user gives a development, implementation, refactor, or bug-fix task in a repository.
---

# Orchestrated workflow

The extension `choregos` provides the tools plus persisted run state. You are the **orchestrator**: an interactive pi session that talks to the user and drives the workflow tools. All delegated agents run in tmux windows; loop limits are enforced by the extension.

## Execution model: detached orchestrator (default)

- By default `workflow_start` launches a **fully detached** interactive pi orchestrator in its own tmux session `orch-<runId>` (separate from the subagent run session `cg-<runId>`). The launching session acts only as a launcher: it returns immediately with the run id, `tmux -L choregos attach -t orch-<runId>`, and viewer instructions. **Closing or killing the launcher session never disturbs the workflow.**
- Inside `orch-<runId>` (env `PI_WORKFLOW_DETACHED=1`), `workflow_start` attaches to the pre-created run, runs planner v1, and returns the plan for human approval.
- **Inline mode** is the explicit fallback: pass `mode: "inline"` to `workflow_start`, or set `workflow.defaultMode = "inline"` in `~/.pi/agent/workflow.json` (also used automatically when `tmux.enabled = false`). The workflow then runs inside the current session.
- From a shell, `choregos <task>` launches the same detached orchestrator (`-a` attaches immediately, `-m` sets the orchestrator model, `-C` the working directory). Shell-launched runs are linked to run state from the first millisecond. Inline execution is available only from pi via `workflow_start` with `mode: "inline"`.

## Roles (configured in `~/.pi/agent/workflow.json`)

- **orchestrator**: interactive pi session in `orch-<runId>` (default model `deepseek-direct/deepseek-flash`; override with `roles.orchestrator.model` or `WF_ORCHESTRATOR_MODEL`).
- **planner / auditor**: most capable model (default `agy` + `gemini-4-neon-xhigh`).
- **worker**: implementation model (default pi + `omlx/Qwen4-35B-A3B-oQ4e-mtp`), runs in tmux.
- **reviewer**: fresh-context reviewer launched by the worker itself (default same local model), runs in tmux.

## Flow

1. **Start & plan**
   - User gives a task -> call `workflow_start` with the full task text (add `hints` if useful). In a launcher session this hands off to `orch-<runId>`; follow the returned NEXT STEP (attach or open the viewer).
   - The planner researches the repo and returns plan v1 with: goal, context/research, **spec**, implementation steps, **testing scenarios / acceptance criteria**, risks, open questions.

2. **Human approval loop (never skip)**
   - Present the plan to the user. Always show the **spec** and the **testing scenarios** clearly; mention open questions.
   - Ask explicitly: "👍 approve, or feedback?" and stop your turn.
   - If the user gives feedback -> call `workflow_revise_plan` with their feedback verbatim, present the revised plan, ask again. Repeat until the user explicitly approves.
   - If the user explicitly approves -> call `workflow_approve_plan` (locks `spec.md` with a sha256; the hash is re-verified before every worker/reviewer/auditor run).
   - If a tool reports the plan revision limit reached, stop and ask the user whether to continue (`force: true`) or approve the current plan. Never loop endlessly.

3. **Implementation**
   - Call `workflow_implement`. The worker implements the approved spec in a tmux window, runs tests, and must call its `request_review` tool. The reviewer is a separate fresh-context agent that sees the spec + diff + worker summary (not the worker's implementation reasoning). The worker fixes REJECT issues within its bounded review budget (default 3 reviews).
   - If the worker never requested a review, the workflow runs one fallback fresh-context review automatically.
   - The tool returns the worker summary, internal review verdicts/issues, changed files and diff path.

4. **Audit**
   - Call `workflow_audit`. The auditor (fresh context, most capable model) inspects the repo and checks spec compliance + quality, returning `APPROVE` or `REJECT` with `spec_compliance`, `quality_issues`, `required_changes`.
   - **APPROVE** -> done. Report the outcome, files changed, tests and audit summary to the user.
   - **REJECT** and not blocked -> call `workflow_implement` with `feedback` = the auditor's required changes (plus key quality issues), then `workflow_audit` again. Repeat while within the audit limit (default 3 audits, default 2 worker restarts).
   - **Blocked** (any loop limit reached or a step failed terminally) -> stop, report the state and remaining required changes to the user, and ask how to proceed. Do NOT keep looping.

## Trivial-task bypass

If the task is genuinely trivial — a typo, a one-line fix, a small doc/comment tweak, an obvious rename — and would not benefit from planning/audit overhead, tell the user and handle it directly instead of starting a full workflow run. Never apply this bypass to real implementation, refactor, or multi-file work; when in doubt, run the workflow.

## Recovery (stuck runs and dead orchestrators)

- `workflow_status` shows phase, counters, tmux windows, active step and next step (useful after a restart).
- `workflow_recover` — when a run is stranded in `planning`/`implementing`/`auditing` (orchestrator crash, dead subagent pane), it checks whether the active step is still alive and rolls the phase back safely (`implementing` -> `approved`/`changes_requested`, `auditing` -> `implemented`, `planning` -> `blocked`/`awaiting_plan_approval`). Use `force_kill_step: true` to terminate a hung step first. Then continue from the recovered phase.
- `workflow_resume` — revives a **dead orchestrator** for a run: reuses the exact pi session (`mode: "resume"`, default) or starts a clean conversation anchored on persisted artifacts (`mode: "fresh"`), optionally recovering the stalled step first. From a shell: `choregos resume <runId> [-C DIR] [-m MODEL] [-f|--fresh] [-a]`.
- `workflow_abort` aborts the run; by default it kills the subagent session `cg-<runId>` and keeps `orch-<runId>` open (opt-in to kill the orchestrator too).

## Watching, inspecting and managing sessions

- Each run gets tmux sessions: orchestrator `orch-<runId>` and subagents `cg-<runId>` (planner, worker, reviewer, auditor windows). Attach with `tmux -L choregos attach -t <session>` (detach Ctrl-b d; all choregos sessions live on the dedicated `tmux -L choregos` socket, isolated from personal tmux sessions).
- **Theatron** web viewer (`choregos ui`, or `/workflow-ui [open|status|stop]` in pi): a lightweight local dashboard (default http://127.0.0.1:7745) that discovers all workflow runs machine-wide, flags **stuck** steps and **dead orchestrators**, shows live tmux pane previews, and jumps straight into the right tmux session/window in one click ("Open in Terminal" / "Switch Active tmux Client"). From each card you can resume a dead orchestrator, recover a stalled step, send keys, or abort. `choregos ls [--json]` prints the same status as a stuck-first table in the shell.
- Viewer config under `viewer` in `~/.pi/agent/workflow.json`: `host` (default `127.0.0.1`), `port` (default 7745), `stallThresholdSeconds` (default 180), `terminal` (`auto|terminal|iterm|ghostty|tmux-switch`), plus `allowedHosts` and `authToken` for non-localhost/Tailscale exposure (e.g. `"host": "100.x.y.z"`, `"allowedHosts": ["<tailscale-ip-or-dns>"]`; a random token is generated per launch and required for all requests when bound non-localhost).
- Artifacts: `~/.pi/agent/workflow-runs/<project>-<hash>/<runId>/` (configurable via `workflow.runsDir`) — `state.json`, `events.jsonl`, `task.md`, `plan.md`, `spec.md`, `plans/`, `workers/cycle-N/` (prompt, summary, diff, reviews), `audits/audit-N/`, `orchestrator/` (run scripts, pi sessions).

## Loop guards (configured in `~/.pi/agent/workflow.json`)

- `maxPlanRevisions` (default 8) — planning loop with the human.
- `maxWorkerReviewCycles` (default 3) — worker's internal reviewer calls.
- `maxAuditCycles` (default 3) — auditor rejections before escalation.
- `maxWorkerRestarts` (default 2) — re-implementations after rejection.
- Every agent step also has a per-role timeout (`timeoutMinutes`).

## Rules

- Do NOT implement the task yourself; delegate via the workflow tools (except the trivial-task bypass above).
- Do NOT approve the plan on the user's behalf; wait for explicit approval.
- After any workflow tool call, follow the returned NEXT STEP; never bypass a reported limit/blocked state.
- Keep the user informed with concise progress updates; present final results with changed files, tests, and the auditor verdict.