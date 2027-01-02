# choregos

A pi extension + skill that implements a human-in-the-loop, multi-agent development workflow with bounded loops — driven by a **detached, resumable orchestrator** and manageable from a lightweight local **web viewer (Theatron)**.

## Execution model: detached orchestrator (default)

By default (`workflow.defaultMode = "detached"`) the pi session where you type a task acts only as a **launcher**:

1. `workflow_start` (or `/workflow <task>`, or `choregos <task>`) creates the run and spawns a **fully detached** interactive pi orchestrator in its own tmux session `orch-<runId>`.
2. The launcher returns immediately with the run id, `tmux -L choregos attach -t '=orch-<runId>'`, and viewer instructions. **Closing or killing the launcher session never disturbs the workflow** (the orchestrator runs inside the tmux server's process tree with zero inherited fds/TTYs).
3. Inside `orch-<runId>` the orchestrator attaches to the run, runs the planner, presents the plan for your approval, then drives implement -> audit -> done.
4. If the orchestrator dies (crash, killed pane), the run is detected as **stuck** and can be revived with `workflow_resume` / `choregos resume <runId>` — reusing the exact pi conversation (`--session-dir/--session-id`) or starting fresh (`mode: "fresh"`).

**Inline mode** remains available: pass `mode: "inline"` to `workflow_start`, set `workflow.defaultMode = "inline"`, or disable tmux (`tmux.enabled = false` forces inline automatically).

## Roles (configurable in `~/.pi/agent/workflow.json`)

| Role | Default | Runs in | Purpose |
|---|---|---|---|
| orchestrator | `pi` + `deepseek-direct/deepseek-flash` | detached tmux session `orch-<runId>` | talks to you, drives the workflow tools, enforces human approval |
| planner | `agy` + `gemini-4-neon-xhigh` | tmux window `plan-vN` in `cg-<runId>` | researches the repo, produces plan + spec + testing scenarios |
| worker | `pi` + `omlx/Qwen4-35B-A3B-oQ4e-mtp` | tmux window `worker-cN` | implements the approved spec, has a `request_review` tool |
| reviewer | `pi` + `omlx/Qwen4-35B-A3B-oQ4e-mtp` | tmux window `review-cN-M` | fresh-context review launched by the worker (spec + diff + summary only) |
| auditor | `agy` + `gemini-4-neon-xhigh` | tmux window `audit-N` | independent audit of spec compliance + quality, returns APPROVE/REJECT |

Every role is a `kind` + `model` entry in `workflow.json`. `kind` is `agy` (headless Antigravity CLI) or `pi` (any pi model/provider). Change models or swap kinds without touching code.

## Flow

1. `workflow_start` -> planner -> plan v1 (spec, implementation steps, testing scenarios).
2. **Human approval loop**: the orchestrator presents the plan and waits for 👍 or feedback. Feedback -> `workflow_revise_plan`; explicit approval -> `workflow_approve_plan` (locks `spec.md` with a sha256 that is re-verified before every worker/reviewer/auditor run).
3. `workflow_implement` -> worker implements in tmux **inside a dedicated repo-local git worktree** on branch `choregos/<runId>-<slug>`; calls `request_review`; a fresh-context reviewer reviews; worker fixes within its review budget. If the worker never requested a review, one fallback review is run automatically.
4. `workflow_audit` -> auditor (in the same worktree) returns APPROVE (done) or REJECT with required changes.
5. REJECT -> `workflow_implement` with feedback -> `workflow_audit` again, until approval or a loop limit is reached (then the run is marked `blocked` and escalated to the user).
6. APPROVE -> **automatic finalization**: the orchestrator commits inside the worktree with a message explaining *why* (motivation/goal; never a `Choregos-Run:` trailer), pushes the branch and opens a **draft** PR (`gh pr create --draft`) against the default branch. Marking it Ready for Review — and merging — stays the human's job, and the worktree is kept for follow-up PR edits.

**Trivial-task bypass**: for genuinely trivial tasks (typo, one-line fix, small doc tweak) the orchestrator may handle the task directly instead of starting a full run.

## Loop guards

Configured under `limits` in `workflow.json`:

- `maxPlanRevisions` (default 8): plan revision loop; when reached, the tool refuses unless the user explicitly agrees (`force: true`).
- `maxWorkerReviewCycles` (default 3): `request_review` calls per worker cycle.
- `maxAuditCycles` (default 3): auditor rejections before `blocked`.
- `maxWorkerRestarts` (default 2): re-implementations after rejection (total worker runs = 1 + this).
- Per-role `timeoutMinutes`: each agent step is killed if it exceeds its timeout.

All state is persisted under `~/.pi/agent/workflow-runs/<project>-<hash>/<runId>/` (`workflow.runsDir` in config; relative paths resolve from the project cwd, `~` expands).

Artifacts per run: `state.json`, `events.jsonl`, `task.md`, `plan.md`, `spec.md`, `plans/vN/`, `workers/cycle-N/` (prompt, summary, diff.patch, stdout.raw, stderr.log, progress.log, reviews/), `audits/audit-N/`, `orchestrator/` (run scripts, resume prompts, pi session store).

## Recovery & stuck-session management

- `workflow_recover` / **Recover Active Step** in the viewer: rolls a stranded run back from `planning`/`implementing`/`auditing` to the correct preceding phase (optionally force-killing a hung step first).
- `workflow_resume` / `choregos resume <runId>` / **Resume Orchestrator** in the viewer: revives a dead orchestrator in place (`tmux respawn-pane`, same pi session id) or in a fresh session (`orch-<runId>-rN`).
- `workflow_abort` kills the run; default scope kills the subagent session `cg-<runId>` and keeps `orch-<runId>` open (opt-in checkbox / `killOrchestrator: true` kills both). `remove_worktree: true` (tool param, viewer checkbox, or `POST …/abort {"removeWorktree": true}`) also removes the run's worktree; the branch ref is always preserved.

## Worktree isolation & draft-PR finalization (`workspace`, global-only)

| Key | Default | Meaning |
|---|---|---|
| `mode` | `"worktree"` | `"inplace"` disables worktree isolation. |
| `worktreesDir` | `".choregos/worktrees"` | Repo-local root for per-run worktrees; absolute/`~` roots are namespaced per project. Relative `..`, `.` and any `.git` component are rejected. |
| `branchPrefix` | `"choregos"` | Branch prefix for `choregos/<runId>-<slug>`. |
| `remote` | `"origin"` | Remote for base resolution + push (leading `-` rejected). |
| `defaultBranch` | auto | Explicit default branch; otherwise remote HEAD, else `main`/`master`. |
| `autoFinalize` | `true` | Commit + push + open a **draft** PR after audit APPROVE. |
| `cleanupOnAbort` | `"never"` | `"force"` removes worktrees on abort (branch kept). |

- Base resolution is entirely local (zero network fetch): a stale local default branch yields to `refs/remotes/<remote>/<default>`, while a local default ahead of the remote-tracking ref wins. An explicit `base_branch` on `workflow_implement` overrides it (fail-fast when it resolves to nothing).
- `.choregos/` is added to the repo's local `.git/info/exclude` (via `git rev-parse --git-path info/exclude`, so linked worktrees work too). A tracked `.gitignore` is never edited, and the write is idempotent.
- `workflow_status`, `choregos ls` and Theatron surface the worktree path, branch, base ref/commit and PR base.
- Graceful degradation: non-git repo, unborn `HEAD`, `mode: "inplace"`, no remote, or missing/unauthenticated `gh` complete the run and report clearly instead of crashing.
- Caveats: **never `git clean -fdx` while worktrees are active**; tools that ignore git exclude rules traverse `.choregos/worktrees/`; `git worktree add` checks out tracked files only, so gitignored dependencies must be installed inside the worktree. Worktrees are kept after the PR opens; a stale-worktree sweeper is deferred future work (clean up with `workflow_abort` + `remove_worktree: true`).

## Theatron — web viewer (`choregos ui`)

A zero-dependency local dashboard (default `http://127.0.0.1:7745`) that discovers **all** workflow runs machine-wide:

- Health classification (`stuck` / `needs_input` / `running` / `done`/`aborted`) with exact reasons: dead orchestrator, dead step pane, silent logs past `viewer.stallThresholdSeconds`, awaiting approval.
- Urgency-sorted cards with live 3-line previews, one-click **Open Orchestrator** / **Open Agent Window** (native Terminal.app jump via tmux TTY matching, with iTerm/Ghostty/tmux-switch options), **Copy `tmux -L choregos attach`**, **Resume Orchestrator**.
- Slide-out inspector: live ANSI pane view with send-keys (Enter/Ctrl-C/Escape), Plan/Spec/Diff/Audit/Logs/Timeline artifact tabs, recovery & abort controls, bulk lingering-tmux cleanup.
- `choregos ls [--json]` prints the same triage table in the shell; `/workflow-ui [open|status|stop]` manages the server from pi.

**Tailscale / non-localhost exposure**: set `viewer.host` to your Tailscale IP/DNS (and optionally `viewer.allowedHosts`). When bound non-localhost, every endpoint except `/api/health` requires the server token (`X-WF-Token`, `Authorization: Bearer`, cookie, or `?token=` bootstrap redirect); a random 32-byte token is generated per launch unless `viewer.authToken` is set. The startup URL with token is printed. **Localhost hardening**: every endpoint except `GET /api/health` is readable without a token on localhost, but ALL mutations (pane control, key injection, run actions) require an explicit `X-WF-Token` / `Authorization: Bearer` header plus a same-origin (or absent) `Origin` — cookie-only or Origin-less POSTs are rejected, and an unauthenticated `GET /` serves a read-only dashboard that never embeds the token. `choregos ui --open` / `--status` always print and open the authenticated `?token=` URL.

## Usage

- In pi: give a development task (the skill + tool guidelines route it to the workflow), or run `/workflow <task>`. `/workflow` with no args shows status.
- From a shell: `choregos [-m MODEL] [-C DIR] [-n NAME] [-a] <task...>` launches the detached orchestrator (`-a` attaches immediately). Inline execution is only available from pi via `workflow_start` with `mode: "inline"`.
- `choregos resume <runId> [-C DIR] [-m MODEL] [-f|--fresh] [-a]` revives a dead orchestrator.
- `choregos ui [--port PORT] [--host HOST] [--open] [--background] [--status] [--stop]` manages the viewer.
- `choregos ls [--json]` shows machine-wide status, stuck-first.
- Attach to watch subagents: `tmux -L choregos attach -t '=cg-<runId>'` (detach: `Ctrl-b d`). The orchestrator lives in `tmux -L choregos attach -t '=orch-<runId>'`. Note: all choregos sessions run on the DEDICATED tmux socket (`tmux -L choregos`, configurable via `tmux.socket`), fully isolated from your personal tmux sessions on the default socket.

## Tools

Orchestrator: `workflow_start`, `workflow_revise_plan`, `workflow_approve_plan`, `workflow_implement`, `workflow_audit`, `workflow_status`, `workflow_recover`, `workflow_resume`, `workflow_abort`.
Worker-only (registered when `PI_WORKFLOW_ROLE=worker`): `request_review`.

## Files

- `index.ts` — extension entry (orchestrator tools, commands incl. `/workflow-ui`, worker `request_review`).
- `lib/config-core.mjs` / `lib/config.ts` — config defaults, validation, merging (global `~/.pi/agent/workflow.json`; project `.pi/workflow.json` only when explicitly trusted, and global-only keys — `agyBin`, `piBin`, `tmuxBin`, `sandbox`, `workspace`, `tmux.socket` — are never accepted from a project config).
- `lib/state-core.mjs` / `lib/state.ts` — persisted run state, phases (incl. `initializing`), orchestrator/active-step metadata, safe run IDs.
- `lib/tmux.mjs` — shared tmux controller (inventory, tagging, capture, terminal jump, process-group kills).
- `lib/orchestrator.mjs` — detached orchestrator spawn/resume + on-disk recover/abort (shared by extension, CLI and viewer) incl. opt-in worktree cleanup.
- `lib/worktree.mjs` — pure-ESM repo-local git worktree manager: `SAFE_GIT_FLAGS`, worktrees dir resolution, branch naming/collision suffixing, default-branch + `baseRef`/`baseCommit` resolution, `.git/info/exclude` handling, creation/re-attach (`ensureRunWorktree`) and containment-guarded removal (`removeRunWorktree`).
- `lib/runner.ts` — invokes agy/pi agents headless in tmux windows (or directly), live `agy --output-format stream-json`, timeouts, abort, output parsing.
- `lib/prompts.ts` — planner/auditor JSON schemas, prompt builders, plan/audit rendering, strict review parsing.
- `lib/workflow.ts` — high-level state machine: start/revise/approve/implement/audit/status/recover/abort, worktree-scoped worker/reviewer/auditor cwd, `collectWorkspaceDiff(cwd, maxChars, baseRef)` and post-APPROVE finalization hints.
- `lib/streamfmt.mjs` — human-readable live progress formatter shown in the tmux windows.
- `web/cli.mjs`, `web/discovery.mjs`, `web/server.mjs`, `web/ui.html` — unified `choregos` launcher, machine-wide discovery, HTTP+SSE Theatron server, triage dashboard.
- `bin/choregos` — shell entry point (symlinked at `~/.pi/agent/bin/choregos`).
- Skill: `~/.pi/agent/skills/choregos/SKILL.md`.

## Config example

```json
{
  "roles": {
    "orchestrator": { "kind": "pi", "model": "deepseek-direct/deepseek-flash", "timeoutMinutes": 60 },
    "planner":  { "kind": "agy", "model": "gemini-4-neon-xhigh", "effort": "xhigh", "timeoutMinutes": 25,
                  "settings": { "permissions": { "allow": ["read_file(*)"] } } },
    "auditor":  { "kind": "agy", "model": "gemini-4-neon-xhigh", "effort": "xhigh", "timeoutMinutes": 25,
                  "settings": { "permissions": { "allow": ["read_file(*)"] } } },
    "worker":   { "kind": "pi", "model": "omlx/Qwen4-35B-A3B-oQ4e-mtp", "thinking": "medium",
                  "timeoutMinutes": 45, "tools": ["read","write","edit","bash","grep","find","ls","request_review"] },
    "reviewer": { "kind": "pi", "model": "omlx/Qwen4-35B-A3B-oQ4e-mtp", "thinking": "medium",
                  "timeoutMinutes": 20, "tools": ["read","grep","find","ls","bash"] }
  },
  "limits": { "maxPlanRevisions": 8, "maxWorkerReviewCycles": 3, "maxAuditCycles": 3, "maxWorkerRestarts": 2 },
  "tmux": { "enabled": true, "sessionPrefix": "cg", "orchestratorPrefix": "orch", "remainOnExit": false },
  "workflow": { "runsDir": "~/.pi/agent/workflow-runs", "defaultMode": "detached" },
  "workspace": { "mode": "worktree", "worktreesDir": ".choregos/worktrees", "branchPrefix": "choregos",
                 "remote": "origin", "autoFinalize": true, "cleanupOnAbort": "never" },
  "viewer": { "host": "127.0.0.1", "port": 7745, "stallThresholdSeconds": 180, "terminal": "auto" }
}
```

Optional project overrides in `<repo>/.pi/workflow.json` are loaded only when the project is explicitly trusted, and **never** allow overriding `agyBin`/`piBin`/`tmuxBin`, `sandbox`, or `workspace` (global config only).

Notes:
- agy headless cannot prompt for tool permissions; planner/auditor settings allow `read_file(*)` (read-only research + shell commands). Do not add write permissions for planner/auditor if you want them read-only.
- If a role is configured as `kind: "agy"` but that role needs pi-only tools (e.g. `worker`), the `request_review` tool is unavailable; the workflow's fallback reviewer still runs.

## Local verification inside the workflow

Every implementation is verified by the repository's OWN configured checks, discovered at run time (nothing repository-specific is baked into this extension):

- The **worker** discovers the target repository's test, lint, format-check, type-check and build commands (from `package.json` scripts, `Makefile`, `Justfile`, `pyproject.toml`, `Cargo.toml`, CI definitions or other project configuration), runs them before calling `request_review`, fixes every failure, and lists the commands plus their outcomes in the review summary and final response. After a `REJECT` it re-runs them before asking again.
- The **fresh-context reviewer** independently discovers and re-runs those checks using read-only / check-only invocations (never modifying source files). Any failing check is grounds for `VERDICT: REJECT`, with the failing command and its errors listed in `ISSUES`.
- The **senior auditor** repeats that verification independently, read-only, and treats failures as grounds for `REJECT` with concrete required changes.

## Tests

Zero-dependency suite under `test/` (node:test + node:assert, jiti loader for `.ts` modules — resolved from `JITI_PATH`, the pi installation, or a locally installed `node_modules/jiti`):

```bash
cd ~/.pi/agent/extensions/choregos && node --test
```

Covers strict verdict parsing, run-ID traversal safety, config hardening (incl. `workspace` validation), spec-hash integrity, runner fail-fast/streaming, step recovery, abort scope/race safety, repo-local worktree isolation (default-branch basing, `.git/info/exclude` idempotency, parallel runs, re-attach, malicious hook/fsmonitor blocking, removal containment), `collectWorkspaceDiff(baseRef)`, detached orchestrator launch/survival/resume against an isolated tmux server, discovery classification, and viewer security (localhost CSRF/Host/traversal guards + non-localhost token auth).