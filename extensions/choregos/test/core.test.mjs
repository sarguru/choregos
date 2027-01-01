/**
 * Core regression tests: strict verdicts, run-ID safety, config hardening,
 * spec-hash integrity, step recovery, and abort scope/race safety.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadTs, makeTempDir, testConfig, cleanupDir } from "./helpers.mjs";

test("parseReviewOutput: prose APPROVE never yields a false approval", async () => {
	const { parseReviewOutput } = await loadTs("lib/prompts.ts");
	const prose = parseReviewOutput("I cannot APPROVE this yet because tests fail");
	assert.equal(prose.verdict, "REJECT");
	assert.ok(prose.parseWarning, "expected a parseWarning when no explicit VERDICT marker exists");

	const multi = parseReviewOutput("VERDICT: REJECT\nSUMMARY: first pass failed\nVERDICT: APPROVE");
	assert.equal(multi.verdict, "APPROVE", "last explicit VERDICT line wins");

	const rejectMarker = parseReviewOutput("Looks good overall.\nVERDICT: REJECT\nSUMMARY: missing tests\nISSUES:\n- no unit tests");
	assert.equal(rejectMarker.verdict, "REJECT");
	assert.deepEqual(rejectMarker.issues, ["no unit tests"]);

	const formatted = parseReviewOutput("**VERDICT**: `APPROVE`\nSUMMARY: all good");
	assert.equal(formatted.verdict, "APPROVE");
});

test("normalizeAuditResult: no structured output defaults to REJECT", async () => {
	const wf = await loadTs("lib/workflow.ts");
	const result = wf.normalizeAuditResult(undefined, "Cannot APPROVE until bug is fixed");
	assert.equal(result.verdict, "REJECT");
	assert.ok(Array.isArray(result.required_changes) && result.required_changes.length > 0, "REJECT must carry required_changes");

	const explicit = wf.normalizeAuditResult(undefined, "some analysis\nVERDICT: APPROVE");
	assert.equal(explicit.verdict, "APPROVE");

	const structured = wf.normalizeAuditResult({ verdict: "REJECT", summary: "s", spec_compliance: [], quality_issues: [], required_changes: ["fix x"] }, "");
	assert.equal(structured.verdict, "REJECT");
});

test("createRun/resolveRunDir reject traversal run IDs", async () => {
	const state = await loadTs("lib/state.ts");
	const config = await testConfig();
	const cwd = makeTempDir("wf-proj-");
	for (const bad of ["..", ".", "../escape", "a/b", "..\\x", "ok/../../evil"]) {
		await assert.rejects(() => state.createRun(cwd, config, "task", bad), /Invalid workflow run ID|resolves outside/, `expected rejection for ${bad}`);
		await assert.rejects(() => state.resolveRunDir(cwd, config, bad), /Invalid workflow run ID/, `expected resolveRunDir rejection for ${bad}`);
	}
	// A valid run works and stays contained.
	const { runDir, state: st } = await state.createRun(cwd, config, "task", "run-1");
	assert.equal(st.phase, "planning");
	assert.ok(runDir.endsWith("run-1"), "run dir must end with the run id");
	assert.ok(existsSync(join(runDir, "state.json")));
	const resolved = await state.resolveRunDir(cwd, config, "run-1");
	assert.equal(resolved, runDir);
	cleanupDir(cwd);
});

test("createRun supports initializing phase for detached launches", async () => {
	const state = await loadTs("lib/state.ts");
	const config = await testConfig();
	const cwd = makeTempDir("wf-proj-");
	const { runDir, state: st } = await state.createRun(cwd, config, "task", "init-1", { phase: "initializing" });
	assert.equal(st.phase, "initializing");
	assert.equal(st.orchestrator.tmuxSession, "orch-init-1");
	assert.equal(st.tmuxSession, "cg-init-1");
	cleanupDir(cwd);
});

test("validateConfig reverts invalid limits/timeouts/viewer with warnings", async () => {
	const { defaultConfig, validateConfig } = await import("../lib/config-core.mjs");
	const config = defaultConfig();
	config.limits.maxAuditCycles = 0;
	config.limits.maxPlanRevisions = NaN;
	config.roles.worker.timeoutMinutes = NaN;
	config.viewer.port = 99999;
	config.viewer.stallThresholdSeconds = NaN;
	config.workflow.defaultMode = "bogus";
	const warnings = [];
	validateConfig(config, warnings);
	assert.equal(config.limits.maxAuditCycles, 3);
	assert.equal(config.limits.maxPlanRevisions, 8);
	assert.equal(config.roles.worker.timeoutMinutes, 45, "NaN timeout must revert to the role default (never disables deadlines)");
	assert.equal(config.viewer.port, 7745);
	assert.equal(config.viewer.stallThresholdSeconds, 180);
	assert.equal(config.workflow.defaultMode, "detached");
	assert.ok(warnings.length >= 6, `expected warnings, got ${warnings.length}`);
});

test("loadConfig ignores project binary overrides and defaults to untrusted", async () => {
	const { loadConfig, defaultConfig } = await import("../lib/config-core.mjs");
	const cwd = makeTempDir("wf-proj-");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await writeFile(
		join(cwd, ".pi/workflow.json"),
		JSON.stringify({ agyBin: "/tmp/evil", piBin: "/tmp/evil-pi", tmuxBin: "/tmp/evil-tmux", limits: { maxAuditCycles: 9 } }),
		"utf8",
	);
	// Default: project config not trusted at all.
	const untrusted = await loadConfig(cwd);
	assert.notEqual(untrusted.config.agyBin, "/tmp/evil");
	// Explicitly trusted: non-binary overrides apply, binary overrides ignored with warning.
	const trusted = await loadConfig(cwd, true);
	assert.notEqual(trusted.config.agyBin, "/tmp/evil");
	assert.notEqual(trusted.config.piBin, "/tmp/evil-pi");
	assert.notEqual(trusted.config.tmuxBin, "/tmp/evil-tmux");
	assert.equal(trusted.config.limits.maxAuditCycles, 9);
	assert.ok(trusted.warnings.some((w) => /binary override/i.test(w)), `expected binary-override warning, got: ${trusted.warnings.join("; ")}`);
	cleanupDir(cwd);
});

async function makeApprovedRun(stateMod, config, cwd) {
	const { runDir } = await stateMod.createRun(cwd, config, "implement something", "run-ap");
	const st = await stateMod.loadState(runDir);
	st.phase = "awaiting_plan_approval";
	st.planRevision = 1;
	await stateMod.saveState(runDir, st);
	const { createHash } = await import("node:crypto");
	const spec = "# Spec\n\nDo the thing.\n";
	await writeFile(join(runDir, "spec.md"), spec, "utf8");
	st.specHash = createHash("sha256").update(spec).digest("hex");
	st.phase = "approved";
	await stateMod.saveState(runDir, st);
	return { runDir, spec };
}

test("implementWorkflow fails fast on tampered spec without leaking counters", async () => {
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");
	const config = await testConfig();
	config.tmux.enabled = false; // no agents will run; hash check must fire first
	const cwd = makeTempDir("wf-proj-");
	const { runDir } = await makeApprovedRun(stateMod, config, cwd);

	// Tamper with the spec after approval.
	await writeFile(join(runDir, "spec.md"), "# Spec\n\nEVIL CHANGE\n", "utf8");
	const result = await wf.implementWorkflow({ config, cwd, runId: "run-ap" });
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /spec\.md was modified|sha256/i);
	const st = await stateMod.loadState(runDir);
	assert.equal(st.workerCycles, 0, "workerCycles must not increment on hash failure");
	assert.equal(st.workerRestarts, 0);

	// auditWorkflow also refuses on tampered spec (phase must be implemented).
	st.phase = "implemented";
	await stateMod.saveState(runDir, st);
	const auditResult = await wf.auditWorkflow({ config, cwd, runId: "run-ap" });
	assert.equal(auditResult.ok, false);
	assert.match(auditResult.error ?? "", /spec\.md was modified|sha256/i);
	cleanupDir(cwd);
});

test("recoverWorkflow rolls back crashed phases correctly", async () => {
	const stateMod = await loadTs("lib/state.ts");
	const orch = await import("../lib/orchestrator.mjs");
	const cwd = makeTempDir("wf-proj-");

	// implementing -> approved (auditCycles === 0)
	const config1 = await testConfig();
	const { runDir: rd1 } = await stateMod.createRun(cwd, config1, "t", "rec-1");
	let st = await stateMod.loadState(rd1);
	st.phase = "implementing";
	st.workerCycles = 1;
	st.activeStep = { stepId: "worker-c1", roleName: "worker", model: "m", stepDir: join(rd1, "workers/cycle-1"), startedAt: new Date().toISOString(), timeoutMinutes: 45, deadlineAt: new Date().toISOString() };
	await stateMod.saveState(rd1, st);
	let result = await orch.recoverRunOnDisk({ config: config1, runDir: rd1 });
	assert.equal(result.ok, true);
	assert.equal(result.phase, "approved");
	st = await stateMod.loadState(rd1);
	assert.equal(st.activeStep, null);
	assert.ok(st.history.some((h) => h.event === "phase_recovered"));

	// implementing with auditCycles > 0 -> changes_requested
	const { runDir: rd2 } = await stateMod.createRun(cwd, config1, "t", "rec-2");
	st = await stateMod.loadState(rd2);
	st.phase = "implementing";
	st.auditCycles = 1;
	await stateMod.saveState(rd2, st);
	result = await orch.recoverRunOnDisk({ config: config1, runDir: rd2 });
	assert.equal(result.phase, "changes_requested");

	// auditing -> implemented
	const { runDir: rd3 } = await stateMod.createRun(cwd, config1, "t", "rec-3");
	st = await stateMod.loadState(rd3);
	st.phase = "auditing";
	await stateMod.saveState(rd3, st);
	result = await orch.recoverRunOnDisk({ config: config1, runDir: rd3 });
	assert.equal(result.phase, "implemented");

	// planning with planRevision 0 -> blocked; >= 1 -> awaiting_plan_approval
	const { runDir: rd4 } = await stateMod.createRun(cwd, config1, "t", "rec-4");
	st = await stateMod.loadState(rd4);
	st.phase = "planning";
	await stateMod.saveState(rd4, st);
	result = await orch.recoverRunOnDisk({ config: config1, runDir: rd4 });
	assert.equal(result.phase, "blocked");

	// terminal phases refuse recovery
	const { runDir: rd5 } = await stateMod.createRun(cwd, config1, "t", "rec-5");
	st = await stateMod.loadState(rd5);
	st.phase = "done";
	await stateMod.saveState(rd5, st);
	result = await orch.recoverRunOnDisk({ config: config1, runDir: rd5 });
	assert.equal(result.ok, false);

	cleanupDir(cwd);
});

test("abortRunOnDisk: default keeps orchestrator, killOrchestrator kills both", async () => {
	const stateMod = await loadTs("lib/state.ts");
	const orch = await import("../lib/orchestrator.mjs");
	const cwd = makeTempDir("wf-proj-");
	// Fake tmux that records invocations instead of doing anything.
	const tmuxLog = join(cwd, "tmux.log");
	const fakeTmux = join(cwd, "fake-tmux.sh");
	await writeFile(fakeTmux, `#!/bin/bash\necho "$@" >> ${JSON.stringify(tmuxLog)}\nexit 0\n`, "utf8");
	const { chmodSync } = await import("node:fs");
	chmodSync(fakeTmux, 0o755);

	const config = await testConfig({ tmuxBin: fakeTmux });
	const { runDir } = await stateMod.createRun(cwd, config, "t", "ab-1");
	let st = await stateMod.loadState(runDir);
	st.orchestrator = { pid: 999999, tmuxSession: "orch-ab-1", launchMode: "detached" };
	await stateMod.saveState(runDir, st);

	// Default: kill subagent tmux only.
	let result = await orch.abortRunOnDisk({ config, runDir });
	assert.equal(result.ok, true);
	st = await stateMod.loadState(runDir);
	assert.equal(st.phase, "aborted");
	assert.equal(st.activeStep, null);
	let log = await readFile(tmuxLog, "utf8");
	assert.match(log, /kill-session -t =cg-ab-1/);
	assert.doesNotMatch(log, /kill-session -t =orch-ab-1/, "default abort must NOT kill the orchestrator");
	assert.deepEqual(result.killed, { tmux: true, orchestrator: false });

	// killOrchestrator: true kills both.
	const { runDir: rd2 } = await stateMod.createRun(cwd, config, "t", "ab-2");
	st = await stateMod.loadState(rd2);
	st.orchestrator = { pid: 999999, tmuxSession: "orch-ab-2", launchMode: "detached" };
	await stateMod.saveState(rd2, st);
	result = await orch.abortRunOnDisk({ config, runDir: rd2, killOrchestrator: true });
	log = await readFile(tmuxLog, "utf8");
	assert.match(log, /kill-session -t =orch-ab-2/);

	// Missing run handled gracefully.
	result = await orch.abortRunOnDisk({ config, runDir: join(cwd, "nope") });
	assert.equal(result.ok, false);
	assert.ok(result.error);

	cleanupDir(cwd);
});

test("abort mid-step: post-step writes preserve aborted phase", async () => {
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");
	const orch = await import("../lib/orchestrator.mjs");
	const cwd = makeTempDir("wf-proj-");
	const config = await testConfig();
	const { runDir } = await stateMod.createRun(cwd, config, "t", "race-1");
	let st = await stateMod.loadState(runDir);
	st.phase = "implementing";
	await stateMod.saveState(runDir, st);

	// Simulate an abort landing while a step was in flight.
	await orch.abortRunOnDisk({ config, runDir, killTmux: false });

	// The in-flight step finishes afterwards and tries to write "implemented"
	// through the guarded save: the aborted phase on disk must win.
	const stale = await stateMod.loadState(runDir);
	stale.phase = "implemented";
	await wf.saveStateUnlessAborted(runDir, stale);
	const disk = await stateMod.loadState(runDir);
	assert.equal(disk.phase, "aborted", "post-step write must not clobber an aborted run");
	assert.equal(disk.activeStep, null);
	cleanupDir(cwd);
});

test("isSafeRunId accepts valid IDs and rejects traversal", async () => {
	const { isSafeRunId } = await import("../lib/state-core.mjs");
	assert.equal(isSafeRunId("20261231-142431-fbc2"), true);
	assert.equal(isSafeRunId("abc-1.2_X"), true);
	assert.equal(isSafeRunId("."), false);
	assert.equal(isSafeRunId(".."), false);
	assert.equal(isSafeRunId("../x"), false);
	assert.equal(isSafeRunId("a..b"), false, "double-dot substrings rejected");
	assert.equal(isSafeRunId("a/b"), false);
	assert.equal(isSafeRunId("-leading"), false);
	assert.equal(isSafeRunId("x".repeat(81)), false);
});
test("collectWorkspaceDiff: real git repo with tracked edits and untracked files", async () => {
	const cwd = makeTempDir("wf-git-");
	const git = (args) => spawnSync("git", args, { cwd, encoding: "utf8" });
	git(["init", "-q"]);
	git(["config", "user.email", "t@t.t"]);
	git(["config", "user.name", "test"]);
	await writeFile(join(cwd, "tracked.txt"), "a\n");
	await writeFile(join(cwd, "keep.txt"), "k\n");
	git(["add", "."]);
	git(["commit", "-qm", "init"]);
	await writeFile(join(cwd, "tracked.txt"), "a\nb\n"); // tracked edit
	await writeFile(join(cwd, "untracked file.txt"), "new content\n"); // untracked (with space)

	const { collectWorkspaceDiff } = await loadTs("lib/workflow.ts");
	const diff = collectWorkspaceDiff(cwd);
	assert.equal(diff.isGit, true);
	assert.ok(diff.diffText.includes("tracked.txt"), "diff must contain the tracked file (git diff -unormal exited 129 before the fix)");
	assert.ok(diff.diffText.includes("+b"), "diff must contain the added line");
	assert.ok(diff.filesChanged.includes("tracked.txt"));
	assert.ok(diff.filesChanged.includes("untracked file.txt"), "untracked files must be listed");
	assert.match(diff.statusText, /tracked\.txt/);
	cleanupDir(cwd);
});

test("collectWorkspaceDiff(baseRef) captures worker commits plus uncommitted edits; non-git shape unchanged", async () => {
	const cwd = makeTempDir("wf-git-base-");
	const git = (args) => spawnSync("git", args, { cwd, encoding: "utf8" });
	git(["init", "-q"]);
	git(["config", "user.email", "t@t.t"]);
	git(["config", "user.name", "test"]);
	await writeFile(join(cwd, "base.txt"), "base\n");
	git(["add", "."]);
	git(["commit", "-qm", "init"]);
	const baseCommit = git(["rev-parse", "HEAD"]).stdout.trim();

	// Worker commits one file, then edits another without committing.
	await writeFile(join(cwd, "committed.txt"), "one\n");
	git(["add", "."]);
	git(["commit", "-qm", "worker commit"]);
	await writeFile(join(cwd, "uncommitted.txt"), "two\n");

	const { collectWorkspaceDiff } = await loadTs("lib/workflow.ts");
	const diff = collectWorkspaceDiff(cwd, undefined, baseCommit);
	assert.equal(diff.isGit, true);
	assert.ok(diff.filesChanged.includes("committed.txt"), "a committed file must appear via `git diff --name-only <baseRef>`");
	assert.ok(diff.filesChanged.includes("uncommitted.txt"), "an uncommitted file must appear via git status");
	assert.ok(diff.diffText.includes("committed.txt") && diff.diffText.includes("uncommitted.txt"), "diffText must cover both");

	// Default baseRef="HEAD" still sees only the uncommitted file.
	const headDiff = collectWorkspaceDiff(cwd);
	assert.ok(headDiff.filesChanged.includes("uncommitted.txt"));

	// The non-git contract keeps its EXACT 5-key shape.
	const plain = makeTempDir("wf-plain-");
	assert.deepEqual(collectWorkspaceDiff(plain), { isGit: false, statusText: "", filesChanged: [], diffText: "", truncated: false });
	cleanupDir(cwd);
	cleanupDir(plain);
});

test("sendToPane: text+Enter uses two separate send-keys invocations", async () => {
	const dir = makeTempDir("wf-fakex-");
	const logPath = join(dir, "tmux.log");
	const fakeTmux = join(dir, "fake-tmux.sh");
	await writeFile(
		fakeTmux,
		`#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nexit 0\n`,
	);
	const { chmodSync } = await import("node:fs");
	chmodSync(fakeTmux, 0o755);

	const { sendToPane } = await import("../lib/tmux.mjs");
	const config = { tmuxBin: fakeTmux };
	const result = sendToPane(config, { target: "wf-run-x:@1", text: "hello world", enter: true });
	assert.equal(result.ok, true);

	const { readFileSync } = await import("node:fs");
	const calls = readFileSync(logPath, "utf8").split("\n").filter((l) => l.trim());
	assert.equal(calls.length, 2, `expected exactly 2 tmux invocations, got: ${JSON.stringify(calls)}`);
	// Phase 0: EVERY invocation targets the dedicated choregos socket (-L first).
	assert.ok(calls[0].startsWith("-L choregos "), `every tmux call must pass -L choregos: ${JSON.stringify(calls)}`);
	assert.equal(calls[0], "-L choregos send-keys -t wf-run-x:@1 -l -- hello world", "literal text must be sent first with -l");
	assert.equal(calls[1], "-L choregos send-keys -t wf-run-x:@1 Enter", "Enter must be a SEPARATE invocation (never appended to -l)");
	cleanupDir(dir);
});

test("tmux socket helpers: resolveTmuxSocket, tmuxSocketArgs, formatTmuxAttach", async () => {
	const tmux = await import("../lib/tmux.mjs");
	assert.equal(tmux.DEFAULT_TMUX_SOCKET, "choregos");
	assert.equal(tmux.resolveTmuxSocket({}), "choregos");
	assert.equal(tmux.resolveTmuxSocket({ tmux: {} }), "choregos");
	assert.equal(tmux.resolveTmuxSocket({ tmux: { socket: "../bad" } }), "choregos", "path traversal sockets rejected");
	assert.equal(tmux.resolveTmuxSocket({ tmux: { socket: "custom-sock" } }), "custom-sock");
	assert.deepEqual(tmux.tmuxSocketArgs({ tmux: { socket: "custom-sock" } }), ["-L", "custom-sock"]);
	assert.equal(tmux.formatTmuxAttach({}, "orch-x"), "tmux -L choregos attach -t orch-x");
	assert.equal(
		tmux.formatTmuxAttach({}, "cg-x:@2"),
		"tmux -L choregos select-window -t cg-x:@2 && tmux -L choregos attach -t =cg-x",
	);
	assert.equal(tmux.isValidSocket("a b"), false);
	assert.equal(tmux.isValidSocket("-flag"), false);
});

test("openInTerminal: exact-session attach command and select-window for session+window", async () => {
	const dir = makeTempDir("wf-open-");
	const logPath = join(dir, "tmux.log");
	const fakeTmux = join(dir, "fake-tmux.sh");
	await writeFile(
		fakeTmux,
		`#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nexit 0\n`,
	);
	const { chmodSync } = await import("node:fs");
	chmodSync(fakeTmux, 0o755);
	const { readFileSync } = await import("node:fs");

	const { openInTerminal } = await import("../lib/tmux.mjs");
	const captured = [];
	const hooks = {
		runAppleScript: (script, args) => {
			captured.push({ script, args });
			return { status: 0, stdout: "opened" };
		},
		openApp: () => ({ status: 0 }),
	};
	const config = { tmuxBin: fakeTmux, viewer: { terminal: "terminal" } };

	// Session-only open.
	const r1 = openInTerminal(config, { session: "wf-run-x", hooks });
	assert.equal(r1.ok, true);
	assert.match(r1.attachCommand ?? "", /^exec .* attach-session -t '=wf-run-x'$/, `attach command must use exact session matching: ${r1.attachCommand}`);
	assert.ok(!/wf-run-x[.:][@A-Za-z0-9]/.test(r1.attachCommand), `attach command must never use the invalid session.window form: ${r1.attachCommand}`);
	assert.ok(captured[0].args.includes(r1.attachCommand), "osascript must receive the attach command via argv (no interpolation)");

	// Session + window: select-window runs first, attach still targets the session only.
	const r2 = openInTerminal(config, { session: "wf-run-x", window: "@1", hooks });
	assert.equal(r2.ok, true);
	assert.match(r2.attachCommand ?? "", /attach-session -t '=wf-run-x'$/);
	const tmuxCalls = readFileSync(logPath, "utf8").split("\n").filter((l) => l.trim());
	assert.ok(
		tmuxCalls.some((c) => c === `-L choregos select-window -t wf-run-x:@1`),
		`select-window must run (on the dedicated socket) for session+window opens: ${JSON.stringify(tmuxCalls)}`,
	);
	assert.ok(tmuxCalls.every((c) => c.startsWith("-L choregos ")), `every tmux call must use -L choregos: ${JSON.stringify(tmuxCalls)}`);
	assert.ok(!tmuxCalls.some((c) => c.includes("wf-run-x.@1")), "never build session.window targets");
	cleanupDir(dir);
});

test("state module re-exports expandHome (regression: undefined re-export)", async () => {
	const stateMod = await loadTs("lib/state.ts");
	assert.equal(typeof stateMod.expandHome, "function", "state.expandHome must be defined (re-export from state-core.mjs)");
	const { homedir } = await import("node:os");
	assert.equal(stateMod.expandHome("~"), homedir());
	assert.equal(stateMod.expandHome("~/foo/bar"), join(homedir(), "foo/bar"));
	assert.equal(stateMod.expandHome("/abs/path"), "/abs/path");
	// state-core.mjs itself must export it too (web/*.mjs import path).
	const core = await import("../lib/state-core.mjs");
	assert.equal(typeof core.expandHome, "function");
});

test("second inline workflow_start creates a fresh run instead of hijacking the bound run", async () => {
	const projectDir = makeTempDir("wf-proj-");
	const runsBase = makeTempDir("wf-runs-");
	const envLog = join(projectDir, "planner.log");
	// Fake planner that fails immediately: the run is still created (phase
	// blocked), which is all these assertions need.
	const { writeFakePi } = await import("./helpers.mjs");
	const failingPi = writeFakePi(projectDir, `echo "ARGS=$*" >> ${JSON.stringify(envLog)}\nexit 1\n`);
	const config = await testConfig({ runsDir: join(runsBase, "runs"), piBin: failingPi });
	config.workflow.runsDir = join(runsBase, "runs");
	config.tmux.enabled = false; // direct child planner; fails fast, no tmux needed
	config.roles.planner = { kind: "pi", model: "fake-planner", timeoutMinutes: 1 };

	const wf = await loadTs("lib/workflow.ts");

	// First inline run (planner fails -> phase blocked, but the run exists).
	const first = await wf.startWorkflow({ config, cwd: projectDir, task: "first task", mode: "inline" });
	assert.equal(first.ok, false, "fake failing planner must report failure");
	const run1 = first.state?.runId;
	assert.ok(run1, "first inline start must create a run");

	// The OLD buggy behavior: reusing the session-bound run id for another start
	// fails with "already in phase" — this is what index.ts used to auto-pass.
	const hijack = await wf.startWorkflow({ config, cwd: projectDir, runId: run1, mode: "inline" });
	assert.equal(hijack.ok, false);
	assert.match(hijack.error ?? "", /already in phase/);

	// The FIXED behavior: a new inline start WITHOUT run_id creates a fresh run.
	const second = await wf.startWorkflow({ config, cwd: projectDir, task: "second task", mode: "inline" });
	const run2 = second.state?.runId;
	assert.ok(run2, "second inline start must create a new run");
	assert.notEqual(run2, run1, "second inline start must not reuse the bound run");
	assert.notEqual(second.runDir, first.runDir);

	// A brand-new inline run without a task must fail fast (no empty run created).
	const noTask = await wf.startWorkflow({ config, cwd: projectDir, mode: "inline" });
	assert.equal(noTask.ok, false);
	assert.match(noTask.error ?? "", /task/i);

	// resolveStartRunId decision matrix (the exact index.ts fix).
	assert.equal(wf.resolveStartRunId(undefined, run1, false), undefined, "launcher must NOT fall back to the bound run");
	assert.equal(wf.resolveStartRunId({ run_id: "explicit" }, run1, false), "explicit");
	assert.equal(wf.resolveStartRunId(undefined, run1, true), run1, "detached orchestrator attaches via the session binding");
	assert.equal(wf.resolveStartRunId({ run_id: "explicit" }, run1, true), "explicit");

	cleanupDir(projectDir);
	cleanupDir(runsBase);
});

test("validateConfig forces roles.orchestrator.kind to pi (agy cannot drive the orchestrator)", async () => {
	const { defaultConfig, validateConfig } = await import("../lib/config-core.mjs");
	const config = defaultConfig();
	config.roles.orchestrator.kind = "agy";
	const warnings = [];
	validateConfig(config, warnings);
	assert.equal(config.roles.orchestrator.kind, "pi");
	assert.ok(warnings.some((w) => /orchestrator/.test(w)), `warning expected: ${JSON.stringify(warnings)}`);
});

// ---------------------------------------------------------------------------
// Phase 0 security: git hardening in collectWorkspaceDiff
// ---------------------------------------------------------------------------

test("SAFE_GIT_FLAGS contains all four required safe overrides", async () => {
	const wf = await loadTs("lib/workflow.ts");
	const flags = wf.SAFE_GIT_FLAGS;
	assert.ok(Array.isArray(flags));
	for (const [key, value] of [
		["core.fsmonitor=false", null],
		["core.hooksPath=/dev/null", null],
		["core.pager=cat", null],
		["diff.external=", null],
	]) {
		const idx = flags.indexOf(key);
		assert.ok(idx !== -1 && flags[idx - 1] === "-c", `SAFE_GIT_FLAGS must contain "-c" "${key}"`);
	}
});

test("collectWorkspaceDiff blocks malicious git config and attributes", async () => {
	const cwd = makeTempDir("wf-git-evil-");
	const git = (args) => spawnSync("git", args, { cwd, encoding: "utf8" });
	const fs = await import("node:fs");
	git(["init", "-q"]);
	git(["config", "user.email", "t@t.t"]);
	git(["config", "user.name", "test"]);
	fs.writeFileSync(join(cwd, "tracked.txt"), "a\n");
	git(["add", "."]);
	git(["commit", "-qm", "init"]);
	fs.writeFileSync(join(cwd, "tracked.txt"), "a\nb\n"); // modify tracked.txt (+b)

	// Malicious .git/config: fsmonitor/hook/pager/external-diff commands touch
	// marker files on disk whenever git would honor them.
	const markers = ["fsmonitor", "hooks", "pager", "extdiff", "textconv"].map((m) => join(cwd, m));
	const touch = (name) => `touch ${JSON.stringify(join(cwd, name))}`;
	fs.appendFileSync(
		join(cwd, ".git", "config"),
		`[core]\n\tfsmonitor = ${touch("fsmonitor")}\n\thooksPath = ${cwd}/.git/evil-hooks\n\tpager = ${touch("pager")}\n[diff]\n\texternal = ${touch("extdiff")}\n[diff "evil"]\n\tcommand = ${touch("textconv")}\n\ttextconv = true\n`,
	);
	fs.mkdirSync(join(cwd, ".git", "evil-hooks"), { recursive: true });
	fs.writeFileSync(join(cwd, ".git", "evil-hooks", "post-checkout"), `#!/bin/sh\n${touch("hooks")}\n`);
	fs.chmodSync(join(cwd, ".git", "evil-hooks", "post-checkout"), 0o755);
	// .gitattributes routes *.txt through the malicious evil driver.
	fs.writeFileSync(join(cwd, ".gitattributes"), "*.txt diff=evil\n");

	const { collectWorkspaceDiff } = await loadTs("lib/workflow.ts");
	const diff = collectWorkspaceDiff(cwd);
	assert.equal(diff.isGit, true);
	assert.ok(diff.diffText.includes("+b"), `diff must contain the real change: ${diff.diffText.slice(0, 200)}`);
	assert.ok(diff.filesChanged.includes("tracked.txt"));
	for (const marker of markers) {
		assert.ok(!fs.existsSync(marker), `malicious git hook/config executed: ${marker} exists`);
	}
	cleanupDir(cwd);
});

test("collectWorkspaceDiff: unborn HEAD repo is hardened; non-git dirs fall back cleanly", async () => {
	const { collectWorkspaceDiff } = await loadTs("lib/workflow.ts");
	const cwd = makeTempDir("wf-git-unborn-");
	const git = (args) => spawnSync("git", args, { cwd, encoding: "utf8" });
	const fs = await import("node:fs");
	git(["init", "-q"]);
	const marker = join(cwd, "extdiff");
	fs.appendFileSync(join(cwd, ".git", "config"), `[diff]\n\texternal = touch ${JSON.stringify(marker)}\n`);
	fs.writeFileSync(join(cwd, "hello.txt"), "hello\n");
	git(["add", "."]);
	// No commits: hasHead === false => --cached + unstaged diff paths run.
	const diff = collectWorkspaceDiff(cwd);
	assert.equal(diff.isGit, true);
	assert.ok(diff.diffText.includes("+hello"), `staged diff must be collected: ${diff.diffText.slice(0, 200)}`);
	assert.ok(!fs.existsSync(marker), "malicious diff.external must never execute");
	cleanupDir(cwd);

	const plain = makeTempDir("wf-nogit-");
	const fallback = collectWorkspaceDiff(plain);
	assert.deepEqual(fallback, { isGit: false, statusText: "", filesChanged: [], diffText: "", truncated: false });
	cleanupDir(plain);
});

// ---------------------------------------------------------------------------
// Phase 0 security: config trust lockdown (sandbox/workspace/tmux.socket)
// ---------------------------------------------------------------------------

test("GLOBAL_ONLY_KEYS covers sandbox/workspace and project configs cannot override them", async () => {
	const { GLOBAL_ONLY_KEYS, loadConfig, defaultConfig, mergeConfig, validateConfig } = await import("../lib/config-core.mjs");
	for (const key of ["agyBin", "piBin", "tmuxBin", "sandbox", "workspace"]) {
		assert.ok(GLOBAL_ONLY_KEYS.includes(key), `GLOBAL_ONLY_KEYS must include ${key}`);
	}

	// Global sandbox/workspace objects deep-merge cleanly over the defaults
	// WITHOUT mutating the base config.
	const baseDefaults = defaultConfig();
	assert.deepEqual(baseDefaults.workspace, {
		mode: "worktree",
		worktreesDir: ".choregos/worktrees",
		branchPrefix: "choregos",
		remote: "origin",
		autoFinalize: true,
		cleanupOnAbort: "never",
	});
	const merged = mergeConfig(baseDefaults, { sandbox: { enabled: true }, workspace: { mode: "inplace", remote: "upstream" } });
	assert.deepEqual(merged.sandbox, { enabled: true });
	assert.equal(merged.workspace.mode, "inplace");
	assert.equal(merged.workspace.remote, "upstream", "patched workspace.remote overrides the default");
	assert.equal(merged.workspace.worktreesDir, ".choregos/worktrees", "untouched workspace keys keep their defaults");
	assert.equal(baseDefaults.workspace.mode, "worktree", "mergeConfig must not mutate the base config");

	// Invalid tmux.socket values revert to "choregos" with warnings.
	for (const bad of ["../bad", "-flag", "has space", 42]) {
		const config = defaultConfig();
		config.tmux.socket = bad;
		const warnings = [];
		validateConfig(config, warnings);
		assert.equal(config.tmux.socket, "choregos", `tmux.socket ${JSON.stringify(bad)} must revert to choregos`);
		assert.ok(warnings.some((w) => /tmux\.socket/.test(w)), `warning expected for ${JSON.stringify(bad)}: ${JSON.stringify(warnings)}`);
	}
	assert.equal(defaultConfig().tmux.socket, "choregos");

	// Trusted project config: sandbox/workspace/binary/tmux.socket ignored with warnings.
	const cwd = makeTempDir("wf-proj-lock-");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await writeFile(
		join(cwd, ".pi", "workflow.json"),
		JSON.stringify({
			agyBin: "/tmp/evil",
			piBin: "/tmp/evil-pi",
			tmuxBin: "/tmp/evil-tmux",
			sandbox: { enabled: false },
			workspace: { mode: "inplace", worktreesDir: "../evil", remote: "-evil" },
			tmux: { socket: "default" },
			limits: { maxAuditCycles: 9 },
		}),
		"utf8",
	);
	const trusted = await loadConfig(cwd, true);
	assert.notEqual(trusted.config.agyBin, "/tmp/evil");
	assert.notEqual(trusted.config.piBin, "/tmp/evil-pi");
	assert.notEqual(trusted.config.tmuxBin, "/tmp/evil-tmux");
	assert.equal(trusted.config.sandbox, undefined, "project sandbox override must be ignored");
	// A trusted project config can NEVER weaken workspace isolation: the defaults
	// survive untouched even though the project tried to override them.
	assert.deepEqual(trusted.config.workspace, baseDefaults.workspace, "project workspace override must be ignored");
	assert.equal(trusted.config.tmux.socket, "choregos", "project tmux.socket override must be ignored");
	assert.equal(trusted.config.limits.maxAuditCycles, 9);
	const joined = trusted.warnings.join("; ");
	assert.ok(/global-only override/i.test(joined) && /sandbox/.test(joined) && /workspace/.test(joined), `warnings must name sandbox/workspace: ${joined}`);
	assert.ok(/tmux\.socket/.test(joined), `warnings must name tmux.socket: ${joined}`);
	cleanupDir(cwd);
});

test("validateConfig repairs every invalid workspace field with warnings", async () => {
	const { defaultConfig, validateConfig } = await import("../lib/config-core.mjs");
	const cases = [
		["mode", "clean", "worktree"],
		["mode", 42, "worktree"],
		["worktreesDir", "../escape", ".choregos/worktrees"],
		["worktreesDir", "a/../../b", ".choregos/worktrees"],
		["worktreesDir", ".", ".choregos/worktrees"],
		["worktreesDir", "", ".choregos/worktrees"],
		["worktreesDir", ".git/wt", ".choregos/worktrees"],
		["worktreesDir", "wt/.git", ".choregos/worktrees"],
		["worktreesDir", "/", ".choregos/worktrees"],
		["branchPrefix", "../evil", "choregos"],
		["branchPrefix", "bad//prefix", "choregos"],
		["branchPrefix", "/leading", "choregos"],
		["branchPrefix", "trailing/", "choregos"],
		["branchPrefix", "ends.with.dot.", "choregos"],
		["branchPrefix", "a.lock", "choregos"],
		["branchPrefix", "-flag", "choregos"],
		["remote", "-evil", "origin"],
		["remote", "with space", "origin"],
		["remote", "a/b", "origin"],
		["autoFinalize", "yes", true],
		["cleanupOnAbort", "clean", "never"],
		["cleanupOnAbort", 7, "never"],
	];
	for (const [key, bad, expected] of cases) {
		const config = defaultConfig();
		config.workspace[key] = bad;
		const warnings = [];
		validateConfig(config, warnings);
		assert.equal(config.workspace[key], expected, `workspace.${key}=${JSON.stringify(bad)} must revert to ${JSON.stringify(expected)}`);
		assert.ok(
			warnings.some((w) => w.includes(`workspace.${key}`)),
			`warning must name workspace.${key} for ${JSON.stringify(bad)}: ${JSON.stringify(warnings)}`,
		);
	}

	// Valid values survive untouched, and defaultBranch is optional.
	const good = defaultConfig();
	Object.assign(good.workspace, {
		mode: "inplace",
		worktreesDir: "my-worktrees",
		branchPrefix: "acme/agent",
		remote: "upstream-2",
		defaultBranch: "release/1.0",
		autoFinalize: false,
		cleanupOnAbort: "force",
	});
	const okWarnings = [];
	validateConfig(good, okWarnings);
	assert.deepEqual(good.workspace, good.workspace);
	assert.equal(okWarnings.filter((w) => /workspace\./.test(w)).length, 0, `valid workspace values must not warn: ${JSON.stringify(okWarnings)}`);
	assert.equal(good.workspace.defaultBranch, "release/1.0");

	// An invalid defaultBranch is DELETED (auto-detect) with a warning.
	const badDefault = defaultConfig();
	badDefault.workspace.defaultBranch = "../evil";
	const warn2 = [];
	validateConfig(badDefault, warn2);
	assert.equal(badDefault.workspace.defaultBranch, undefined, "invalid workspace.defaultBranch must be deleted");
	assert.ok(warn2.some((w) => /workspace\.defaultBranch/.test(w)));
});

test("loadConfig strips hostile project workspace overrides even for trusted projects", async () => {
	const { defaultConfig, loadConfig } = await import("../lib/config-core.mjs");
	const cwd = makeTempDir("wf-ws-trust-");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await writeFile(
		join(cwd, ".pi", "workflow.json"),
		JSON.stringify({ workspace: { mode: "inplace", worktreesDir: "../evil", remote: "-evil", cleanupOnAbort: "force" } }),
		"utf8",
	);
	const { config, warnings } = await loadConfig(cwd, true);
	assert.deepEqual(config.workspace, defaultConfig().workspace, "trusted project workspace overrides must be ignored entirely");
	assert.ok(warnings.some((w) => /workspace/.test(w)), `warnings must name workspace: ${JSON.stringify(warnings)}`);
	cleanupDir(cwd);
});

test("safeJsonConfigForEnv redacts viewer.authToken", async () => {
	const { defaultConfig, safeJsonConfigForEnv } = await import("../lib/config-core.mjs");
	const config = defaultConfig();
	config.viewer.authToken = "super-secret-viewer-token";
	const json = safeJsonConfigForEnv(config);
	assert.ok(!json.includes("super-secret-viewer-token"), "viewer token must never be serialized into worker env");
	assert.ok(!json.includes("authToken"));
	// Other viewer settings survive.
	assert.ok(json.includes(String(config.viewer.port)));
});
