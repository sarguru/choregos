---
name: choregos
description: Orchestrated development workflow with a detached resumable orchestrator, a planner, human plan approval, worker subagents with fresh-context review, and a senior auditor. Use whenever the user gives a development, implementation, refactor, or bug-fix task in a repository.
---

# Orchestrated workflow

The extension `choregos` provides the tools plus persisted run state. You are the **orchestrator**: an interactive pi session that talks to the user and drives the workflow tools. All delegated agents run in tmux windows; loop limits are enforced by the extension.

## Execution model: detached orchestrator (default)

- By default `workflow_start` launches a **fully detached** interactive pi orchestrator in its own tmux session `orch-<runId>` (separate from the subagent run session `cg-<runId>`). The launching session acts only as a launcher: it returns immediately with the run id, `tmux -L choregos attach -t '=orch-<runId>'`, and viewer instructions. **Closing or killing the launcher session never disturbs the workflow.**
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

3. **Implementation (in an isolated git worktree)**
   - Call `workflow_implement`. The worker implements the approved spec in a tmux window, runs tests, and must call its `request_review` tool. The reviewer is a separate fresh-context agent that sees the spec + diff + worker summary (not the worker's implementation reasoning). The worker fixes REJECT issues within its bounded review budget (default 3 reviews).
   - **Worktree isolation**: the worker/reviewer/auditor all run inside a dedicated repo-local git worktree at `<repoRoot>/.choregos/worktrees/<runId>` checked out to branch `choregos/<runId>-<slug>`, which always starts from the repo's **default branch** (`main`/`master`), never from whatever branch the user happens to have checked out. The worktrees directory is added to the repo's LOCAL `.git/info/exclude` (a tracked `.gitignore` is never edited), so the main checkout stays clean and parallel runs are fully disjoint.
   - If `workflow_implement` warns that your main checkout is on another branch or dirty, that work is NOT part of the run: pass `base_branch` only when the user explicitly wants to build on it.
   - If the worker never requested a review, the workflow runs one fallback fresh-context review automatically.
   - The tool returns the worktree path/branch/base, the worker summary, internal review verdicts/issues, changed files and diff path.

4. **Audit**
   - Call `workflow_audit`. The auditor (fresh context, most capable model) inspects the worktree and checks spec compliance + quality, returning `APPROVE` or `REJECT` with `spec_compliance`, `quality_issues`, `required_changes`.
   - **APPROVE** -> the run is `done` and you must **finalize automatically** (step 5 below) without asking for confirmation.
   - **REJECT** and not blocked -> call `workflow_implement` with `feedback` = the auditor's required changes (plus key quality issues), then `workflow_audit` again. Repeat while within the audit limit (default 3 audits, default 2 worker restarts).
   - **Blocked** (any loop limit reached or a step failed terminally) -> stop, report the state and remaining required changes to the user, and ask how to proceed. Do NOT keep looping.

5. **Automatic finalization after APPROVE (commit + push + DRAFT PR, no confirmation prompt)**

   As soon as `workflow_audit` returns APPROVE, run these steps immediately — plan approval was the earlier human gate; finalization needs no extra one:

   1. **Skip cleanly when applicable**: `workspace.reason === "not_a_git_repo"` / `unborn_head` -> report and stop; `workspace.autoFinalize === false` -> just report the outcome.
   2. **Safety check**: `git -C <worktreePath> branch --show-current` must equal the run's branch and must **not** be the default/PR-base branch (never push to the default branch in-place). Use `git status --short` and `git rev-list --count <baseCommit>..HEAD`; if there is nothing to commit, report "no changes to commit" and stop.
   3. **Commit with a clear "why"**: stage the implementation files (`git -C <worktreePath> add -A`, after checking `status --short` for stray secrets/temp files) and commit via a single-quoted heredoc (`git -C <worktreePath> commit -F - <<'EOF'`). The message needs an imperative subject (≤ 72 chars), then a **Why / Motivation** paragraph explaining *why* the change is made (task/goal + problem solved — not a file list), then key changes and test results. **Never add a `Choregos-Run:` trailer** (the run id is already in the branch name). If commit fails (missing identity, failing hook) report it — do not pass `--no-verify`.
   4. **Push**: `git -C <worktreePath> push -u <remoteName> <branch>`. With no remote configured, skip push and PR and report the commit SHA/branch/worktree path instead.
   5. **Open a DRAFT PR**: after `command -v gh && gh auth status`, check for an existing PR (`gh pr view <branch> --json url`) and otherwise run `cd <worktreePath> && gh pr create --draft --base <prBaseBranch> --head <branch>` with a body covering Why/Motivation, Summary of Changes and Verification & Audit. If `gh` is missing/unauthenticated, report the commit SHA, pushed branch and the manual `gh pr create --draft …` command.
   6. **Human gate — never cross it**: never run `gh pr ready` or merge. Transitioning the PR from **Draft to Ready for Review is always the user's job**.
   7. **Keep the worktree** on disk after opening the PR so follow-up PR comments can be implemented in the same worktree/branch.
   8. **Report**: commit SHA + subject, branch, worktree path (main checkout stayed clean), push status, the **draft PR URL** (awaiting the user to mark it ready — or the graceful skip reason), files changed, tests run and the audit summary.

   Graceful degradation: non-git repo, unborn HEAD, `mode: "inplace"`, no remote, or missing/unauthenticated `gh` all still complete the run and report clearly instead of crashing. On any push/PR failure, preserve the local commit and print the exact manual command.

## Trivial-task bypass

If the task is genuinely trivial — a typo, a one-line fix, a small doc/comment tweak, an obvious rename — and would not benefit from planning/audit overhead, tell the user and handle it directly instead of starting a full workflow run. Never apply this bypass to real implementation, refactor, or multi-file work; when in doubt, run the workflow.

## Recovery (stuck runs and dead orchestrators)

- `workflow_status` shows phase, counters, tmux windows, active step and next step (useful after a restart).
- `workflow_recover` — when a run is stranded in `planning`/`implementing`/`auditing` (orchestrator crash, dead subagent pane), it checks whether the active step is still alive and rolls the phase back safely (`implementing` -> `approved`/`changes_requested`, `auditing` -> `implemented`, `planning` -> `blocked`/`awaiting_plan_approval`). Use `force_kill_step: true` to terminate a hung step first. Then continue from the recovered phase.
- `workflow_resume` — revives a **dead orchestrator** for a run: reuses the exact pi session (`mode: "resume"`, default) or starts a clean conversation anchored on persisted artifacts (`mode: "fresh"`), optionally recovering the stalled step first. From a shell: `choregos resume <runId> [-C DIR] [-m MODEL] [-f|--fresh] [-a]`.
- `workflow_abort` aborts the run; by default it kills the subagent session `cg-<runId>` and keeps `orch-<runId>` open (opt-in to kill the orchestrator too). Pass `remove_worktree: true` to also delete the run's worktree (the feature branch ref is always preserved) — this overrides `workspace.cleanupOnAbort` for that call.

## Watching, inspecting and managing sessions

- Each run gets tmux sessions: orchestrator `orch-<runId>` and subagents `cg-<runId>` (planner, worker, reviewer, auditor windows). Attach with `tmux -L choregos attach -t '=<session>'` (detach Ctrl-b d; all choregos sessions live on the dedicated `tmux -L choregos` socket, isolated from personal tmux sessions).
- **Theatron** web viewer (`choregos ui`, or `/workflow-ui [open|status|stop]` in pi): a lightweight local dashboard (default http://127.0.0.1:7745) that discovers all workflow runs machine-wide, flags **stuck** steps and **dead orchestrators**, shows live tmux pane previews, and jumps straight into the right tmux session/window in one click ("Open in Terminal" / "Switch Active tmux Client"). From each card you can resume a dead orchestrator, recover a stalled step, send keys, or abort. `choregos ls [--json]` prints the same status as a stuck-first table in the shell.
- Viewer config under `viewer` in `~/.pi/agent/workflow.json`: `host` (default `127.0.0.1`), `port` (default 7745), `stallThresholdSeconds` (default 180), `terminal` (`auto|terminal|iterm|ghostty|tmux-switch`), plus `allowedHosts` and `authToken` for non-localhost/Tailscale exposure (e.g. `"host": "100.x.y.z"`, `"allowedHosts": ["<tailscale-ip-or-dns>"]`; a random token is generated per launch and required for all requests when bound non-localhost).
- Artifacts: `~/.pi/agent/workflow-runs/<project>-<hash>/<runId>/` (configurable via `workflow.runsDir`) — `state.json`, `events.jsonl`, `task.md`, `plan.md`, `spec.md`, `plans/`, `workers/cycle-N/` (prompt, summary, diff.patch, workspace.json, reviews), `audits/audit-N/`, `orchestrator/` (run scripts, pi sessions). Run artifacts live strictly under `runsDir`; the repo-local git worktrees (`<repoRoot>/.choregos/worktrees/<runId>`) are deliberately outside it.

## Workspace isolation config (`workspace`, global-only)

Lives in `~/.pi/agent/workflow.json` only — a project `.pi/workflow.json` can never override it (overrides are stripped with a warning, even for trusted projects).

| Key | Default | Meaning |
| --- | --- | --- |
| `mode` | `"worktree"` | `"worktree"` isolates each run in its own git worktree; `"inplace"` works directly in the checkout. |
| `worktreesDir` | `".choregos/worktrees"` | Repo-local (relative) root for per-run worktrees. Absolute/`~` paths are namespaced per project so several repos can share one external root. Relative `..`, `.` and `.git` paths are rejected. |
| `branchPrefix` | `"choregos"` | Feature branch prefix: `choregos/<runId>-<slug>`. |
| `remote` | `"origin"` | Remote used for base resolution and pushing (a leading `-` is rejected). |
| `defaultBranch` | auto-detected | Explicit default branch (remote HEAD, else `main`/`master`). |
| `autoFinalize` | `true` | Commit + push + open a **draft** PR automatically after audit APPROVE. |
| `cleanupOnAbort` | `"never"` | `"force"` removes the worktree on abort (branch ref kept). Only `never`/`force` exist. |

Notes & caveats:
- `.choregos/` is added to the repo's local `.git/info/exclude`, so `git status`/`git diff` stay clean — but tools that ignore git exclude rules (`find`, root-level linters) will traverse `.choregos/worktrees/`. **Never run `git clean -fdx` while worktrees are active**: it destroys them.
- `git worktree add` only checks out tracked files, so gitignored dependencies (`.venv/`, build output) are missing in a fresh worktree; the worker must install dependencies inside it when the repo needs them.
- Worktrees are intentionally **not** removed after a PR is opened, so follow-up PR comments can be implemented in place. A stale-worktree sweeper (auto-pruning long-dead worktrees) is **not implemented** and is tracked as future work; clean up manually via `workflow_abort` with `remove_worktree: true`.

## Local verification (worker / reviewer / auditor)

Each implementation is verified against the target repository's OWN configured checks, discovered at run time (this workflow never assumes a specific tool):

- **Worker**: discover the repository's test, lint, format-check, type-check and build commands (`package.json` scripts, `Makefile`, `Justfile`, `pyproject.toml`, `Cargo.toml`, CI definitions or other project configuration), run them before calling `request_review`, fix all failures, and report the commands plus outcomes.
- **Reviewer**: independently re-run those checks read-only (check-only invocations, never modifying files); `VERDICT: REJECT` when any configured check fails.
- **Auditor**: repeat the same read-only verification and return `REJECT` with concrete required changes on failure.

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