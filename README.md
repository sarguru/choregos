# choregos

A [pi](https://pi.dev) extension + skill that implements a human-in-the-loop, multi-agent development workflow with bounded loops — driven by a **detached, resumable orchestrator** and manageable from a lightweight local **web viewer (Theatron)**.

- **planner** (most capable model) researches the repo and produces a plan with **spec + testing scenarios**.
- **human approval loop** in the orchestrator session: revise until you approve; the approved spec is hash-locked.
- **worker** subagent implements the approved spec in tmux and runs its own **fresh-context reviewer** loop.
- **git worktree isolation**: every run implements in a dedicated repo-local worktree (`<repoRoot>/.choregos/worktrees/<runId>`) on its own branch `choregos/<runId>-<slug>` rooted on the repo's default branch — your main checkout stays clean and runs proceed in parallel.
- **senior auditor** (fresh context, most capable model) independently audits spec compliance + quality and returns `APPROVE`/`REJECT` with required changes.
- **automatic finalization**: after APPROVE the orchestrator commits with a clear "why" message, pushes, and opens a **draft PR** — no extra confirmation, and marking it Ready for Review stays your job.
- **detached orchestrator**: the launcher pi session spawns `orch-<runId>` in its own tmux session and returns immediately — closing the launcher never disturbs the workflow.
- **Theatron** web viewer (`choregos ui`): machine-wide triage dashboard that detects stuck steps / dead orchestrators and jumps straight to the right tmux session/window in one click.
- **bounded loops** at every level (`maxPlanRevisions`, `maxWorkerReviewCycles`, `maxAuditCycles`, `maxWorkerRestarts`, per-role `timeoutMinutes`); limit hits escalate to you.

## Installation

Requirements: `pi`, `tmux`, and (for the default planner/auditor roles) the Google Antigravity CLI `agy` logged in. Everything else is zero-dependency (Node.js built-ins only).

### As a pi package (recommended)

```bash
pi install git:github.com/sarguru/choregos
```

The package manifest registers the extension and skill automatically. Then:

```bash
# Example config (edit roles/models to match your setup)
cp <installed-package>/examples/workflow.json ~/.pi/agent/workflow.json

# Optional: put the `choregos` CLI on your PATH (symlink to the installed package's bin/choregos)
ln -sf <installed-package>/extensions/choregos/bin/choregos ~/.local/bin/choregos
```

`pi list` shows the installed package path. You can also install from a local clone with `pi install ./choregos`.

### Manual install (from a clone of this repo)

```bash
git clone https://github.com/sarguru/choregos.git
mkdir -p ~/.pi/agent/extensions ~/.pi/agent/skills
cp -R choregos/extensions/choregos ~/.pi/agent/extensions/
cp -R choregos/skills/choregos ~/.pi/agent/skills/
cp choregos/examples/workflow.json ~/.pi/agent/workflow.json
ln -sf ~/.pi/agent/extensions/choregos/bin/choregos ~/.local/bin/choregos
```

Start (or `/reload`) pi and verify the `workflow_*` tools, `/workflow` commands, and the `choregos` skill are available.

Config lives at `~/.pi/agent/workflow.json` (optional project overrides in `<repo>/.pi/workflow.json` are loaded only when the project is explicitly trusted and can never override `agyBin`/`piBin`/`tmuxBin` or the `sandbox`/`workspace` isolation blocks). Run artifacts are stored under `~/.pi/agent/workflow-runs/<project>-<hash>/<runId>/` (`workflow.runsDir`).

> Model credentials are **not** part of this repo or its config — `pi` and `agy` use their own authentication. `examples/workflow.json` contains only role/model names and loop limits.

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
3. `workflow_implement` -> worker implements in tmux **inside its own git worktree**; calls `request_review`; a fresh-context reviewer reviews; worker fixes within its review budget. If the worker never requested a review, one fallback review is run automatically.
4. `workflow_audit` -> auditor (running in the same worktree) returns APPROVE (done) or REJECT with required changes.
5. REJECT -> `workflow_implement` with feedback -> `workflow_audit` again, until approval or a loop limit is reached (then the run is marked `blocked` and escalated to the user).
6. APPROVE -> **automatic finalization**: commit inside the worktree with a message explaining *why* (motivation/goal, never a `Choregos-Run:` trailer), push the branch, and open a **draft** pull request against the default branch. Marking the draft Ready for Review — and merging — is always the human's job; the worktree is kept on disk so follow-up PR comments can be implemented in place.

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
- `workflow_abort` kills the run; default scope kills the subagent session `cg-<runId>` and keeps `orch-<runId>` open (opt-in checkbox / `killOrchestrator: true` kills both). Pass `remove_worktree: true` (tool param, viewer checkbox, or `POST …/abort {"removeWorktree": true}`) to also delete the run's worktree; the feature branch ref is always preserved.

## Worktree isolation & draft-PR finalization (`workspace`, global-only config)

Every approved run gets a **dedicated git worktree** so your main checkout is never touched and several runs can proceed in parallel:

- Location: `<repoRoot>/.choregos/worktrees/<runId>` (repo-local by default; an absolute/`~` `worktreesDir` is namespaced per project so repos can share an external root).
- Branch: `choregos/<runId>-<slug>` (slug from the plan title / first heading / task), rooted on the repo's **default branch** — never on whatever you happen to have checked out. Pass `base_branch` to `workflow_implement` only when you explicitly want a non-default base.
- Cleanliness: the worktrees dir is added to the repo's **local** `.git/info/exclude` (resolved via `git rev-parse --git-path info/exclude`, so it also works from linked worktrees). A tracked `.gitignore` is **never** edited, and the change is idempotent across runs.
- Base resolution is fully local (no network fetch): a stale local `main` yields to `refs/remotes/<remote>/main`, while a local `main` ahead of the remote-tracking ref wins.
- Graceful degradation: non-git directory, unborn `HEAD`, `mode: "inplace"`, missing remote, or missing/unauthenticated `gh` all complete the run and report clearly instead of crashing.

After audit APPROVE (and with `autoFinalize: true`) the orchestrator commits, pushes and runs `gh pr create --draft`. It never calls `gh pr ready` or merges.

Caveats:
- **Never run `git clean -fdx` while worktrees are active** — it destroys them. Tools that ignore git exclude rules (`find`, root-level linters) also traverse `.choregos/worktrees/`.
- `git worktree add` only checks out tracked files, so gitignored dependencies (`.venv/`, build output) are absent in a fresh worktree; the worker must install dependencies inside it when a repo needs them.
- Worktrees are intentionally kept after the PR is opened. A stale-worktree sweeper (auto-pruning long-dead worktrees) is **not implemented** yet and is tracked as future work; clean up manually with `workflow_abort` + `remove_worktree: true` or `git worktree remove`.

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

## Repository layout

```text
extensions/choregos/
  index.ts                 extension entry (orchestrator tools, commands incl. /workflow-ui, worker request_review)
  orchestrator-prompt.md   system prompt appended to the detached orchestrator pi session
  lib/
    config-core.mjs, config.ts       config defaults, validation, merging
    state-core.mjs, state.ts         persisted run state, phases, orchestrator/active-step metadata, safe run IDs
    tmux.mjs                         shared tmux controller (inventory, tagging, capture, terminal jump, group kills)
    orchestrator.mjs                 detached orchestrator spawn/resume + on-disk recover/abort (+ worktree cleanup)
    worktree.mjs                     repo-local git worktrees, branch naming, .git/info/exclude, default-base resolution
    runner.ts                        invokes agy/pi headless in tmux windows, agy stream-json, timeouts, parsing
    prompts.ts                       planner/auditor JSON schemas, prompt builders, strict review parsing
    workflow.ts                      high-level state machine: start/revise/approve/implement/audit/status/recover/abort
    streamfmt.mjs                    live progress formatter shown in tmux windows
  web/
    cli.mjs, discovery.mjs, server.mjs, ui.html   choregos launcher, machine-wide discovery, HTTP+SSE Theatron server, dashboard
  bin/choregos               shell entry point (`choregos` CLI)
  test/                    zero-dependency tests (node:test)
skills/choregos/SKILL.md   pi skill/instructions for the workflow
examples/workflow.json                  sanitized example config
```

## Config example

See [`examples/workflow.json`](examples/workflow.json). Optional project overrides in `<repo>/.pi/workflow.json` are loaded only when the project is explicitly trusted, and never allow overriding `agyBin`/`piBin`/`tmuxBin` (global config only).

Notes:
- `agy` headless cannot prompt for tool permissions; planner/auditor settings allow `read_file(*)` (read-only research + shell commands). Do not add write permissions for planner/auditor if you want them read-only.
- If a role is configured as `kind: "agy"` but that role needs pi-only tools (e.g. `worker`), the `request_review` tool is unavailable; the workflow's fallback reviewer still runs.

## Tests

Zero-dependency suite under `extensions/choregos/test/` (node:test + node:assert; uses the `jiti` bundled with your pi installation — or a locally installed `node_modules/jiti`, or an explicit `JITI_PATH` — to load `.ts` modules, and isolated tmux sockets):

```bash
cd extensions/choregos && node --test
# or, from the repository root:
npm test
```

Covers strict verdict parsing, run-ID traversal safety, config hardening (including `workspace` validation + global-only enforcement), spec-hash integrity, runner fail-fast/streaming, step recovery, abort scope/race safety, detached orchestrator launch/survival/resume against an isolated tmux server, repo-local worktree isolation (default-branch basing, `.git/info/exclude` idempotency, parallel runs, re-attach recovery, malicious-hook/fsmonitor blocking, removal containment guards), diff/snapshot `baseRef` handling, discovery classification, viewer security (localhost CSRF/Host/traversal guards + non-localhost token auth), UTF-8 locale hardening for tmux child environments, the `jiti` resolution fallback chain, and the generic worker/reviewer/auditor verification contract.

## CI (GitHub Actions)

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) is deliberately minimal and free ($0 on public repositories):

- **Triggers**: `push` to `main` only, plus manual `workflow_dispatch`. There is no `pull_request` trigger, so feature branches and PRs never consume Actions minutes.
- **Runs**: the `node:test` suite only, on `ubuntu-latest` with Node 22 — installs `tmux`, pins git defaults, provides stub `agy`/`pi` binaries, installs `jiti@2`, then runs `cd extensions/choregos && node --test` under a UTF-8 locale.
- **Does NOT lint**: formatting/lint/type-checking are never run in CI. They are enforced locally (below) and inside the choregos agent workflow itself.
- `paths-ignore` covers only non-runtime docs (`LICENSE`, `docs/**`, `README.md`, `extensions/choregos/README.md`) — `orchestrator-prompt.md` and `skills/choregos/SKILL.md` are runtime assets covered by tests, so they always trigger CI.

## Local quality checks (Biome)

[Biome](https://biomejs.dev) (MIT, single binary) is the **only** devDependency. The extension itself stays zero-runtime-dependency; all repo tooling lives at the repository root and is excluded from the published package by the `package.json` `files` allowlist.

```bash
npm install        # installs Biome (devDependency only)
npm run check      # lint + format check (the single command to run before pushing)
npm run check:fix  # auto-fix what is safe
npm run lint       # biome lint .
npm run format     # biome format --write .
npm run format:check
npm test           # cd extensions/choregos && node --test
```

Notes:
- `biome.json` formats `.ts`/`.mjs` with tabs (line width 120, double quotes, semicolons) and JSON with 2-space indentation.
- `extensions/choregos/web/ui.html` is **lint-only** (`html.linter` on, `html.formatter` off): Biome's HTML formatter reflows the entire inline `<script type="module">` block (716 → 1329 lines), and the viewer tests assert structural details of that block (top-level `function workspacePill` with a column-0 closing brace). Formatting keeps the `"__WF_TOKEN__"` literal intact — the reflow, not quote handling, is what breaks the contract.
- Markdown is intentionally not formatted by Biome (`!**/*.md`): the docs are prompt/skill assets whose exact text is asserted by tests.
- The linter runs the full recommended preset. Only six narrow rules are turned off, each because of a deliberate baseline finding: `noExplicitAny` (parsed agent payloads in `lib/runner.ts`/`index.ts`), `noControlCharactersInRegex` and `noAssignInExpressions` (the ANSI parser in `web/ui.html`), `noUselessEscapeInRegex` (its character-class escape), `useButtonType` (`<button>`s created by the `el()` helper, which always wires a handler), and `noDescendingSpecificity` (ui.html's intentional `#id .class` layering). No rule *group* is disabled.
- `.choregos/` (active per-run worktrees, excluded via `.git/info/exclude` rather than `.gitignore`), `node_modules`, `package-lock.json`, `workflow-runs/`, `.pi/` and `tmp/` are excluded from checks.

### Optional pre-push hook

```bash
npm run hooks:install   # git config core.hooksPath .githooks
```

`.githooks/pre-push` then runs the local check before every push. It resolves an already-installed Biome binary from the current worktree's `node_modules/.bin/biome`, the main checkout's `node_modules/.bin/biome` (for linked `.choregos/worktrees/<runId>` checkouts that have no `node_modules` of their own), or `PATH`, then runs `biome check .` directly. It downloads nothing and can be bypassed with `git push --no-verify`. If Biome is not installed anywhere, the hook exits non-zero and prints guidance to run `npm install` in the repository (or bypass with `git push --no-verify`). choregos's own git calls are unaffected (they already pass `-c core.hooksPath=/dev/null`).

## Release / continuous delivery

The primary distribution channel is git-based, with no publishing step and no secrets:

```bash
pi install git:github.com/sarguru/choregos
```

Nothing is published to npm today. If an npm artifact is ever wanted, the secret-free path is GitHub Actions with **npm OIDC Trusted Publishing**: a tag-triggered workflow that runs `npm publish --provenance` using a short-lived OIDC token (no `NPM_TOKEN` secret). That job does not exist yet and must be added deliberately; adding it would also require configuring the trusted publisher on npmjs.com.

## Agent-side quality enforcement

The workflow itself enforces the repository's own checks: workers discover the target repository's configured test/lint/format-check/type-check commands (from `package.json` scripts, `Makefile`, `Justfile`, `pyproject.toml`, `Cargo.toml`, or other project configuration), run them before calling `request_review`, and report the commands and results. Reviewers and the auditor independently re-run those checks read-only and must return `REJECT` when any of them fail. This is generic behaviour — no repository-specific tooling is baked into the extension.

## License

MIT — see [LICENSE](LICENSE).
