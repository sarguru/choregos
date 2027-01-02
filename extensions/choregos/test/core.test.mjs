/**
 * Core regression tests: strict verdicts, run-ID safety, config hardening,
 * spec-hash integrity, step recovery, and abort scope/race safety.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { cleanupDir, EXT_DIR, loadTs, makeTempDir, testConfig } from "./helpers.mjs";

test("parseReviewOutput: prose APPROVE never yields a false approval", async () => {
	const { parseReviewOutput } = await loadTs("lib/prompts.ts");
	const prose = parseReviewOutput("I cannot APPROVE this yet because tests fail");
	assert.equal(prose.verdict, "REJECT");
	assert.ok(prose.parseWarning, "expected a parseWarning when no explicit VERDICT marker exists");

	const multi = parseReviewOutput("VERDICT: REJECT\nSUMMARY: first pass failed\nVERDICT: APPROVE");
	assert.equal(multi.verdict, "APPROVE", "last explicit VERDICT line wins");

	const rejectMarker = parseReviewOutput(
		"Looks good overall.\nVERDICT: REJECT\nSUMMARY: missing tests\nISSUES:\n- no unit tests",
	);
	assert.equal(rejectMarker.verdict, "REJECT");
	assert.deepEqual(rejectMarker.issues, ["no unit tests"]);

	const formatted = parseReviewOutput("**VERDICT**: `APPROVE`\nSUMMARY: all good");
	assert.equal(formatted.verdict, "APPROVE");
});

test("normalizeAuditResult: no structured output defaults to REJECT", async () => {
	const wf = await loadTs("lib/workflow.ts");
	const result = wf.normalizeAuditResult(undefined, "Cannot APPROVE until bug is fixed");
	assert.equal(result.verdict, "REJECT");
	assert.ok(
		Array.isArray(result.required_changes) && result.required_changes.length > 0,
		"REJECT must carry required_changes",
	);

	const explicit = wf.normalizeAuditResult(undefined, "some analysis\nVERDICT: APPROVE");
	assert.equal(explicit.verdict, "APPROVE");

	const structured = wf.normalizeAuditResult(
		{ verdict: "REJECT", summary: "s", spec_compliance: [], quality_issues: [], required_changes: ["fix x"] },
		"",
	);
	assert.equal(structured.verdict, "REJECT");
});

test("createRun/resolveRunDir reject traversal run IDs", async () => {
	const state = await loadTs("lib/state.ts");
	const config = await testConfig();
	const cwd = makeTempDir("wf-proj-");
	for (const bad of ["..", ".", "../escape", "a/b", "..\\x", "ok/../../evil"]) {
		await assert.rejects(
			() => state.createRun(cwd, config, "task", bad),
			/Invalid workflow run ID|resolves outside/,
			`expected rejection for ${bad}`,
		);
		await assert.rejects(
			() => state.resolveRunDir(cwd, config, bad),
			/Invalid workflow run ID/,
			`expected resolveRunDir rejection for ${bad}`,
		);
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
	const { state: st } = await state.createRun(cwd, config, "task", "init-1", { phase: "initializing" });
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
	assert.equal(
		config.roles.worker.timeoutMinutes,
		45,
		"NaN timeout must revert to the role default (never disables deadlines)",
	);
	assert.equal(config.viewer.port, 7745);
	assert.equal(config.viewer.stallThresholdSeconds, 180);
	assert.equal(config.workflow.defaultMode, "detached");
	assert.ok(warnings.length >= 6, `expected warnings, got ${warnings.length}`);
});

test("loadConfig ignores project binary overrides and defaults to untrusted", async () => {
	const { loadConfig } = await import("../lib/config-core.mjs");
	const cwd = makeTempDir("wf-proj-");
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await writeFile(
		join(cwd, ".pi/workflow.json"),
		JSON.stringify({
			agyBin: "/tmp/evil",
			piBin: "/tmp/evil-pi",
			tmuxBin: "/tmp/evil-tmux",
			limits: { maxAuditCycles: 9 },
		}),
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
	assert.ok(
		trusted.warnings.some((w) => /binary override/i.test(w)),
		`expected binary-override warning, got: ${trusted.warnings.join("; ")}`,
	);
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
	st.activeStep = {
		stepId: "worker-c1",
		roleName: "worker",
		model: "m",
		stepDir: join(rd1, "workers/cycle-1"),
		startedAt: new Date().toISOString(),
		timeoutMinutes: 45,
		deadlineAt: new Date().toISOString(),
	};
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
	const st = await stateMod.loadState(runDir);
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
	assert.ok(
		diff.diffText.includes("tracked.txt"),
		"diff must contain the tracked file (git diff -unormal exited 129 before the fix)",
	);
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
	assert.ok(
		diff.filesChanged.includes("committed.txt"),
		"a committed file must appear via `git diff --name-only <baseRef>`",
	);
	assert.ok(diff.filesChanged.includes("uncommitted.txt"), "an uncommitted file must appear via git status");
	assert.ok(
		diff.diffText.includes("committed.txt") && diff.diffText.includes("uncommitted.txt"),
		"diffText must cover both",
	);

	// Default baseRef="HEAD" still sees only the uncommitted file.
	const headDiff = collectWorkspaceDiff(cwd);
	assert.ok(headDiff.filesChanged.includes("uncommitted.txt"));

	// The non-git contract keeps its EXACT 5-key shape.
	const plain = makeTempDir("wf-plain-");
	assert.deepEqual(collectWorkspaceDiff(plain), {
		isGit: false,
		statusText: "",
		filesChanged: [],
		diffText: "",
		truncated: false,
	});
	cleanupDir(cwd);
	cleanupDir(plain);
});

test("sendToPane: text+Enter uses two separate send-keys invocations", async () => {
	const dir = makeTempDir("wf-fakex-");
	const logPath = join(dir, "tmux.log");
	const fakeTmux = join(dir, "fake-tmux.sh");
	await writeFile(fakeTmux, `#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nexit 0\n`);
	const { chmodSync } = await import("node:fs");
	chmodSync(fakeTmux, 0o755);

	const { sendToPane } = await import("../lib/tmux.mjs");
	const config = { tmuxBin: fakeTmux };
	const result = sendToPane(config, { target: "wf-run-x:@1", text: "hello world", enter: true });
	assert.equal(result.ok, true);

	const { readFileSync } = await import("node:fs");
	const calls = readFileSync(logPath, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	assert.equal(calls.length, 2, `expected exactly 2 tmux invocations, got: ${JSON.stringify(calls)}`);
	// Phase 0: EVERY invocation targets the dedicated choregos socket (-L first).
	assert.ok(calls[0].startsWith("-L choregos "), `every tmux call must pass -L choregos: ${JSON.stringify(calls)}`);
	assert.equal(
		calls[0],
		"-L choregos send-keys -t wf-run-x:@1 -l -- hello world",
		"literal text must be sent first with -l",
	);
	assert.equal(
		calls[1],
		"-L choregos send-keys -t wf-run-x:@1 Enter",
		"Enter must be a SEPARATE invocation (never appended to -l)",
	);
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
	assert.equal(tmux.formatTmuxAttach({}, "orch-x"), "tmux -L choregos attach -t '=orch-x'");
	assert.equal(
		tmux.formatTmuxAttach({}, "cg-x:@2"),
		"tmux -L choregos select-window -t '=cg-x:@2' && tmux -L choregos attach -t '=cg-x'",
	);
	assert.equal(tmux.isValidSocket("a b"), false);
	assert.equal(tmux.isValidSocket("-flag"), false);
});

test("openInTerminal: exact-session attach command and select-window for session+window", async () => {
	const dir = makeTempDir("wf-open-");
	const logPath = join(dir, "tmux.log");
	const fakeTmux = join(dir, "fake-tmux.sh");
	await writeFile(fakeTmux, `#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nexit 0\n`);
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
	assert.match(
		r1.attachCommand ?? "",
		/^exec .* attach-session -t '=wf-run-x'$/,
		`attach command must use exact session matching: ${r1.attachCommand}`,
	);
	assert.ok(
		!/wf-run-x[.:][@A-Za-z0-9]/.test(r1.attachCommand),
		`attach command must never use the invalid session.window form: ${r1.attachCommand}`,
	);
	assert.ok(
		captured[0].args.includes(r1.attachCommand),
		"osascript must receive the attach command via argv (no interpolation)",
	);

	// Session + window: select-window runs first, attach still targets the session only.
	const r2 = openInTerminal(config, { session: "wf-run-x", window: "@1", hooks });
	assert.equal(r2.ok, true);
	assert.match(r2.attachCommand ?? "", /attach-session -t '=wf-run-x'$/);
	const tmuxCalls = readFileSync(logPath, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	assert.ok(
		tmuxCalls.some((c) => c === `-L choregos select-window -t wf-run-x:@1`),
		`select-window must run (on the dedicated socket) for session+window opens: ${JSON.stringify(tmuxCalls)}`,
	);
	assert.ok(
		tmuxCalls.every((c) => c.startsWith("-L choregos ")),
		`every tmux call must use -L choregos: ${JSON.stringify(tmuxCalls)}`,
	);
	assert.ok(!tmuxCalls.some((c) => c.includes("wf-run-x.@1")), "never build session.window targets");
	cleanupDir(dir);
});

test("state module re-exports expandHome (regression: undefined re-export)", async () => {
	const stateMod = await loadTs("lib/state.ts");
	assert.equal(
		typeof stateMod.expandHome,
		"function",
		"state.expandHome must be defined (re-export from state-core.mjs)",
	);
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
	assert.equal(
		wf.resolveStartRunId(undefined, run1, true),
		run1,
		"detached orchestrator attaches via the session binding",
	);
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
	assert.ok(
		warnings.some((w) => /orchestrator/.test(w)),
		`warning expected: ${JSON.stringify(warnings)}`,
	);
});

// ---------------------------------------------------------------------------
// Phase 0 security: git hardening in collectWorkspaceDiff
// ---------------------------------------------------------------------------

test("SAFE_GIT_FLAGS contains all four required safe overrides", async () => {
	const wf = await loadTs("lib/workflow.ts");
	const flags = wf.SAFE_GIT_FLAGS;
	assert.ok(Array.isArray(flags));
	for (const [key] of [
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
	const { GLOBAL_ONLY_KEYS, loadConfig, defaultConfig, mergeConfig, validateConfig } = await import(
		"../lib/config-core.mjs"
	);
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
	const merged = mergeConfig(baseDefaults, {
		sandbox: { enabled: true },
		workspace: { mode: "inplace", remote: "upstream" },
	});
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
		assert.ok(
			warnings.some((w) => /tmux\.socket/.test(w)),
			`warning expected for ${JSON.stringify(bad)}: ${JSON.stringify(warnings)}`,
		);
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
	assert.ok(
		/global-only override/i.test(joined) && /sandbox/.test(joined) && /workspace/.test(joined),
		`warnings must name sandbox/workspace: ${joined}`,
	);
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
		assert.equal(
			config.workspace[key],
			expected,
			`workspace.${key}=${JSON.stringify(bad)} must revert to ${JSON.stringify(expected)}`,
		);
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
	assert.equal(
		okWarnings.filter((w) => /workspace\./.test(w)).length,
		0,
		`valid workspace values must not warn: ${JSON.stringify(okWarnings)}`,
	);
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
		JSON.stringify({
			workspace: { mode: "inplace", worktreesDir: "../evil", remote: "-evil", cleanupOnAbort: "force" },
		}),
		"utf8",
	);
	const { config, warnings } = await loadConfig(cwd, true);
	assert.deepEqual(
		config.workspace,
		defaultConfig().workspace,
		"trusted project workspace overrides must be ignored entirely",
	);
	assert.ok(
		warnings.some((w) => /workspace/.test(w)),
		`warnings must name workspace: ${JSON.stringify(warnings)}`,
	);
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

// ---------------------------------------------------------------------------
// Scenario 1: formatAttachCommand shell-safety across zsh and bash (real shells).
// ---------------------------------------------------------------------------

function makeArgvShim(dir) {
	const logPath = join(dir, "argv.log");
	const binDir = join(dir, "bin");
	mkdirSync(binDir, { recursive: true });
	const shim = join(binDir, "tmux");
	// Records each invocation's exact argv: one arg per field, \037-separated,
	// one record per line.
	writeFileSync(
		shim,
		`#!/bin/bash\nprintf '%s\\037' "$@" >> ${JSON.stringify(logPath)}\nprintf '\\n' >> ${JSON.stringify(logPath)}\nexit 0\n`,
		"utf8",
	);
	chmodSync(shim, 0o755);
	return { logPath, binDir };
}

function parseArgvLog(logPath) {
	const content = readFileSync(logPath, "utf8");
	return content
		.split("\n")
		.filter((l) => l.length > 0)
		.map((line) => {
			// printf '%s\037' leaves a trailing separator: drop the final empty field.
			const fields = line.split("\x1f");
			if (fields.at(-1) === "") fields.pop();
			return fields;
		});
}

test("formatAttachCommand: pure matrix, edge cases, custom/invalid sockets, alias parity", async () => {
	const tmux = await import("../lib/tmux.mjs");
	assert.equal(typeof tmux.shQuote, "function", "shQuote must stay exported");
	// Pure formatting.
	assert.equal(tmux.formatAttachCommand("orch-123"), "tmux -L choregos attach -t '=orch-123'");
	assert.equal(
		tmux.formatAttachCommand("cg-run:@1"),
		"tmux -L choregos select-window -t '=cg-run:@1' && tmux -L choregos attach -t '=cg-run'",
	);
	assert.equal(tmux.formatAttachCommand("=foo"), "tmux -L choregos attach -t '==foo'");
	// Edge cases.
	assert.equal(tmux.formatAttachCommand(""), "");
	assert.equal(tmux.formatAttachCommand(null), "");
	assert.equal(tmux.formatAttachCommand(undefined), "");
	assert.equal(
		tmux.formatAttachCommand("cg-run:"),
		"tmux -L choregos attach -t '=cg-run'",
		"trailing colon falls through to session-only",
	);
	assert.equal(tmux.formatAttachCommand(":@1"), "", "empty session must return empty");
	assert.equal(tmux.formatAttachCommand(":"), "");
	// Socket resolution: strings, {socket} objects, configs, invalid fallbacks.
	assert.equal(tmux.formatAttachCommand("orch-x", "custom-sock"), "tmux -L custom-sock attach -t '=orch-x'");
	assert.equal(
		tmux.formatAttachCommand("orch-x", "../bad"),
		"tmux -L choregos attach -t '=orch-x'",
		"invalid socket string falls back to choregos",
	);
	assert.equal(
		tmux.formatAttachCommand("orch-x", { tmux: { socket: "custom-sock" } }),
		"tmux -L custom-sock attach -t '=orch-x'",
	);
	assert.equal(
		tmux.formatAttachCommand("orch-x", { tmux: { socket: "../bad" } }),
		"tmux -L choregos attach -t '=orch-x'",
	);
	assert.equal(
		tmux.formatAttachCommand("orch-x", { socket: "direct-sock" }),
		"tmux -L direct-sock attach -t '=orch-x'",
	);
	// Backward-compatible alias parity.
	for (const target of ["orch-1", "=eq", "cg-1:@2", "cg-run:", "", null]) {
		assert.equal(tmux.formatTmuxAttach({}, target), tmux.formatAttachCommand(target, {}));
		assert.equal(
			tmux.formatTmuxAttach({ tmux: { socket: "s-sock" } }, target),
			tmux.formatAttachCommand(target, { tmux: { socket: "s-sock" } }),
		);
	}
});

test("formatAttachCommand: real /bin/zsh and /bin/bash execution against an argv-capturing tmux shim", async (t) => {
	const dir = makeTempDir("wf-attach-");
	t.after(() => cleanupDir(dir));
	const tmux = await import("../lib/tmux.mjs");
	const { logPath, binDir } = makeArgvShim(dir);
	// Injection canary: must NEVER be created by any vector.
	try {
		rmSync("/tmp/should-not-exist", { force: true });
	} catch {
		/* ignore */
	}

	const vectors = [
		{ target: "orch-20270101-162533-08ea", argv: [["-L", "choregos", "attach", "-t", "=orch-20270101-162533-08ea"]] },
		{
			target: "cg-20270101-162533-08ea:@1",
			argv: [
				["-L", "choregos", "select-window", "-t", "=cg-20270101-162533-08ea:@1"],
				["-L", "choregos", "attach", "-t", "=cg-20270101-162533-08ea"],
			],
		},
		{ target: "=eq-start", argv: [["-L", "choregos", "attach", "-t", "==eq-start"]] },
		{
			target: "=eq-start:@2",
			argv: [
				["-L", "choregos", "select-window", "-t", "==eq-start:@2"],
				["-L", "choregos", "attach", "-t", "==eq-start"],
			],
		},
		{ target: "my session's $HOME *?[]", argv: [["-L", "choregos", "attach", "-t", "=my session's $HOME *?[]"]] },
		{ target: "-leading-dash", argv: [["-L", "choregos", "attach", "-t", "=-leading-dash"]] },
		{
			target: "$(touch /tmp/should-not-exist)",
			argv: [["-L", "choregos", "attach", "-t", "=$(touch /tmp/should-not-exist)"]],
		},
		{
			target: "orch-custom",
			config: { tmux: { socket: "custom-sock" } },
			argv: [["-L", "custom-sock", "attach", "-t", "=orch-custom"]],
		},
	];

	for (const shell of ["/bin/zsh", "/bin/bash"]) {
		if (!existsSync(shell)) continue; // zsh may be absent on non-macOS hosts
		for (const v of vectors) {
			writeFileSync(logPath, "", "utf8");
			const cmd = tmux.formatAttachCommand(v.target, v.config);
			const res = spawnSync(shell, ["-c", cmd], {
				encoding: "utf8",
				env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
			});
			assert.equal(res.status, 0, `${shell} must exit 0 for ${JSON.stringify(v.target)}: stderr=${res.stderr}`);
			assert.equal(res.stderr ?? "", "", `${shell} stderr must be empty for ${JSON.stringify(v.target)}`);
			assert.deepEqual(parseArgvLog(logPath), v.argv, `${shell} argv mismatch for ${JSON.stringify(v.target)}`);
		}
	}
	assert.ok(!existsSync("/tmp/should-not-exist"), "command substitution must never execute");
});

// ---------------------------------------------------------------------------
// Scenario 5: openInTerminal hardening (AppleScript validity, .command fallback,
// iTerm wrapper, 404/501 semantics, null-safe hook errors).
// ---------------------------------------------------------------------------

const LIVE_INVENTORY = { available: true, sessions: [{ name: "wf-run-x" }], windows: [], panes: [], clients: [] };

test("openInTerminal: Terminal.app AppleScript is Terminal.sdef-valid, focused detail, and compiles via osacompile", async (t) => {
	const dir = makeTempDir("wf-oterm-");
	t.after(() => cleanupDir(dir));
	const fakeTmux = join(dir, "fake-tmux.sh");
	writeFileSync(fakeTmux, "#!/bin/bash\nexit 0\n", "utf8");
	chmodSync(fakeTmux, 0o755);
	const { openInTerminal } = await import("../lib/tmux.mjs");
	const captured = [];
	const hooks = {
		runAppleScript: (script, args) => {
			captured.push({ script, args });
			return { status: 0, stdout: "focused" };
		},
		openApp: () => ({ status: 0 }),
	};
	// Custom socket must appear in the generated attach command.
	const config = { tmuxBin: fakeTmux, tmux: { socket: "custom-sock" }, viewer: { terminal: "terminal" } };
	const r = openInTerminal(config, { session: "wf-run-x", hooks, inventory: LIVE_INVENTORY });
	assert.equal(r.ok, true);
	assert.equal(r.detail, "focused");
	assert.match(r.attachCommand ?? "", /^exec env -u TMUX '.*' -L 'custom-sock' attach-session -t '=wf-run-x'$/);
	const script = captured[0]?.script ?? "";
	assert.ok(!/\bselect t\b/.test(script), "invalid Terminal.sdef 'select t' must NOT appear");
	for (const stmt of [
		"set selected of t to true",
		"set miniaturized of w to false",
		"set index of w to 1",
		"set frontmost of w to true",
		"(count of ttyList) > 0",
	]) {
		assert.ok(script.includes(stmt), `Terminal AppleScript must contain: ${stmt}`);
	}
	// The window/tab scan must live INSIDE the (count of ttyList) > 0 guard.
	const guardIdx = script.indexOf("(count of ttyList) > 0");
	const repeatIdx = script.indexOf("repeat with w in windows");
	assert.ok(guardIdx !== -1 && repeatIdx > guardIdx, "the repeat loop must be inside the ttyList count guard");
	// Compile validation via osacompile (macOS only).
	if (existsSync("/usr/bin/osacompile")) {
		const scriptFile = join(dir, "script.applescript");
		writeFileSync(scriptFile, script, "utf8");
		const comp = spawnSync("/usr/bin/osacompile", ["-o", join(dir, "out.scpt"), scriptFile], { encoding: "utf8" });
		assert.equal(comp.status, 0, `osacompile must accept the script: ${comp.stderr}`);
		assert.equal(comp.stderr ?? "", "");
	}
});

test("openInTerminal: osascript failure falls back to a self-cleaning .command launcher", async (t) => {
	const dir = makeTempDir("wf-ocmd-");
	t.after(() => cleanupDir(dir));
	const fakeTmux = join(dir, "fake-tmux.sh");
	writeFileSync(fakeTmux, "#!/bin/bash\nexit 0\n", "utf8");
	chmodSync(fakeTmux, 0o755);
	const { openInTerminal } = await import("../lib/tmux.mjs");
	let fallbackFile = null;
	const hooks = {
		runAppleScript: () => ({ status: 1, stdout: "", stderr: "Automation error -1743" }),
		openApp: (_app, file) => {
			fallbackFile = file;
			return { status: 0 };
		},
	};
	if (fallbackFile) rmSync(fallbackFile, { force: true });
	t.after(() => {
		if (fallbackFile) rmSync(fallbackFile, { force: true });
	});
	const config = { tmuxBin: fakeTmux, viewer: { terminal: "terminal" } };
	const r = openInTerminal(config, { session: "wf-run-x", hooks, inventory: LIVE_INVENTORY });
	assert.equal(r.ok, true);
	assert.equal(r.fallback, true);
	assert.match(r.attachCommand ?? "", /^exec env -u TMUX '.*' -L 'choregos' attach-session -t '=wf-run-x'$/);
	assert.ok(fallbackFile, "openApp must receive a .command fallback file");
	const body = readFileSync(fallbackFile, "utf8");
	assert.ok(body.startsWith("#!/bin/bash"), `fallback must be a bash script: ${body}`);
	assert.ok(body.includes('rm -f -- "$0";'), "fallback must self-clean before exec");
	assert.ok(body.includes("exec env -u TMUX"), "fallback must unset nested TMUX");
	assert.ok(body.includes("-L 'choregos'"), "fallback must target the dedicated socket");
	assert.ok(body.includes("attach-session -t '=wf-run-x'"));
});

test("openInTerminal: iTerm2 gets an explicit /bin/bash -c wrapper (spaces in tmuxBin are quoted)", async (t) => {
	const dir = makeTempDir("wf-oitm-");
	t.after(() => cleanupDir(dir));
	const binDir = join(dir, "bin with space");
	mkdirSync(binDir, { recursive: true });
	const fakeTmux = join(binDir, "fake tmux");
	writeFileSync(fakeTmux, "#!/bin/bash\nexit 0\n", "utf8");
	chmodSync(fakeTmux, 0o755);
	const { openInTerminal, shQuote } = await import("../lib/tmux.mjs");
	const captured = [];
	const hooks = {
		runAppleScript: (script, args) => {
			captured.push({ script, args });
			return { status: 0, stdout: "opened" };
		},
		openApp: () => ({ status: 0 }),
	};
	const config = { tmuxBin: fakeTmux, viewer: { terminal: "iterm" } };
	const r = openInTerminal(config, { session: "wf-run-x", hooks, inventory: LIVE_INVENTORY });
	assert.equal(r.ok, true);
	assert.equal(r.app, "iTerm");
	const itermCmd = captured[0]?.args?.[0] ?? "";
	// The wrapper must be exactly `/bin/bash -c '<shell-quoted attach command>'`.
	assert.equal(
		itermCmd,
		`/bin/bash -c ${shQuote(r.attachCommand)}`,
		`iTerm2 must receive an explicit shell wrapper: ${itermCmd}`,
	);
	assert.ok(r.attachCommand.startsWith("exec env -u TMUX "), "iTerm attach command must unset nested TMUX");
	assert.match(r.attachCommand, /-L 'choregos' attach-session/, "iTerm wrapper must use the dedicated socket");
	assert.ok(
		r.attachCommand.includes(`'${fakeTmux}'`),
		`tmux binary path with spaces must be single-quoted: ${r.attachCommand}`,
	);
	assert.ok(!/^exec /.test(itermCmd), "iTerm must never receive a bare 'exec ...' command");
});

test("openInTerminal: missing session, stopped server, and failed select-window return 404 with attachCommand and zero hook calls", async (t) => {
	const dir = makeTempDir("wf-o404-");
	t.after(() => cleanupDir(dir));
	const fakeTmux = join(dir, "fake-tmux.sh");
	// -L-aware fake tmux: has-session succeeds; select-window fails like real tmux.
	writeFileSync(
		fakeTmux,
		`#!/bin/bash\nsub="$1"; [ "$1" = "-L" ] && sub="$3"\ncase "$sub" in\n  has-session) exit 0 ;;\n  select-window) echo "can't find window: $4" >&2; exit 1 ;;\nesac\nexit 0\n`,
		"utf8",
	);
	chmodSync(fakeTmux, 0o755);
	const { openInTerminal } = await import("../lib/tmux.mjs");
	let hookCalls = 0;
	const hooks = {
		runAppleScript: () => {
			hookCalls++;
			return { status: 0, stdout: "opened" };
		},
		openApp: () => {
			hookCalls++;
			return { status: 0 };
		},
	};
	const config = { tmuxBin: fakeTmux };

	// Missing session in a live inventory.
	const r1 = openInTerminal(config, { session: "wf-missing", hooks, inventory: LIVE_INVENTORY });
	assert.equal(r1.ok, false);
	assert.equal(r1.status, 404);
	assert.match(r1.error ?? "", /wf-missing/);
	assert.equal(r1.attachCommand, "tmux -L choregos attach -t '=wf-missing'");

	// Stopped tmux server.
	const r2 = openInTerminal(config, {
		session: "wf-run-x",
		hooks,
		inventory: { available: false, sessions: [], windows: [], panes: [], clients: [] },
	});
	assert.equal(r2.ok, false);
	assert.equal(r2.status, 404);
	assert.match(r2.error ?? "", /server is not running/);
	assert.equal(r2.attachCommand, "tmux -L choregos attach -t '=wf-run-x'");

	// Failed select-window (session exists, window does not). No inventory passed:
	// hasSession resolves via the -L-aware fake tmux, then select-window fails.
	const r3 = openInTerminal(config, { session: "wf-run-x", window: "@9", hooks });
	assert.equal(r3.ok, false);
	assert.equal(r3.status, 404);
	assert.equal(
		r3.attachCommand,
		"tmux -L choregos attach -t '=wf-run-x'",
		"select-window failures fall back to the session-only command",
	);
	assert.equal(hookCalls, 0, "no terminal hook may run for a 404 target");
});

test("openInTerminal: non-macOS returns 501 with a dedicated-socket attachCommand", async (t) => {
	const dir = makeTempDir("wf-o501-");
	t.after(() => cleanupDir(dir));
	const { openInTerminal } = await import("../lib/tmux.mjs");
	const r = openInTerminal(
		{ tmuxBin: "/usr/bin/env" },
		{ session: "wf-run-x", inventory: LIVE_INVENTORY, platform: "linux" },
	);
	assert.equal(r.ok, false);
	assert.equal(r.status, 501);
	assert.match(r.error ?? "", /macOS/);
	assert.equal(r.attachCommand, "tmux -L choregos attach -t '=wf-run-x'");
});

test("openInTerminal: switch-client with omitted inventory returns 409 when no client is attached", async (t) => {
	const dir = makeTempDir("wf-osw-");
	t.after(() => cleanupDir(dir));
	const fakeTmux = join(dir, "fake-tmux.sh");
	// has-session succeeds; list-sessions fails so the fetched inventory has no clients.
	writeFileSync(
		fakeTmux,
		`#!/bin/bash\nsub="$1"; [ "$1" = "-L" ] && sub="$3"\ncase "$sub" in\n  has-session) exit 0 ;;\n  list-sessions) exit 1 ;;\nesac\nexit 0\n`,
		"utf8",
	);
	chmodSync(fakeTmux, 0o755);
	const { openInTerminal } = await import("../lib/tmux.mjs");
	const r = openInTerminal({ tmuxBin: fakeTmux }, { session: "wf-run-x", mode: "switch-client" });
	assert.equal(r.ok, false);
	assert.equal(r.status, 409);
	assert.match(r.error ?? "", /No attached tmux client/);
});

test("openInTerminal: null-safe hook results (missing stderr/stdout/error) never throw", async (t) => {
	const dir = makeTempDir("wf-onull-");
	t.after(() => cleanupDir(dir));
	const fakeTmux = join(dir, "fake-tmux.sh");
	writeFileSync(fakeTmux, "#!/bin/bash\nexit 0\n", "utf8");
	chmodSync(fakeTmux, 0o755);
	const { openInTerminal } = await import("../lib/tmux.mjs");
	const config = { tmuxBin: fakeTmux, viewer: { terminal: "terminal" } };

	// Both osascript and the open fallback fail with BARE results (no stderr/stdout).
	const r1 = openInTerminal(config, {
		session: "wf-run-x",
		hooks: { runAppleScript: () => ({ status: 1 }), openApp: () => ({ status: 1 }) },
		inventory: LIVE_INVENTORY,
	});
	assert.equal(r1.ok, false);
	assert.equal(r1.status, 500);
	assert.match(r1.error ?? "", /Failed to open Terminal/);
	// Failure payloads carry the copyable (non-exec) attach command.
	assert.equal(r1.attachCommand, "tmux -L choregos attach -t '=wf-run-x'");

	// Success with missing stdout falls back to the "opened" detail.
	const r2 = openInTerminal(config, {
		session: "wf-run-x",
		hooks: { runAppleScript: () => ({ status: 0 }), openApp: () => ({ status: 0 }) },
		inventory: LIVE_INVENTORY,
	});
	assert.equal(r2.ok, true);
	assert.equal(r2.detail, "opened");

	// Ghostty failure with a bare openApp result reports the status cleanly.
	const r3 = openInTerminal(
		{ tmuxBin: fakeTmux, viewer: { terminal: "ghostty" } },
		{
			session: "wf-run-x",
			hooks: { openApp: () => ({ status: 7 }) },
			inventory: LIVE_INVENTORY,
		},
	);
	assert.equal(r3.ok, false);
	assert.equal(r3.status, 500);
	assert.match(r3.error ?? "", /Ghostty/);
});

// ---------------------------------------------------------------------------
// UTF-8 locale hardening (tmux child env), jiti resolution fallback chain,
// generic prompt-contract checks, and the repo CI-workflow contract.
// ---------------------------------------------------------------------------

test("ensureUtf8Locale: C/POSIX locales are upgraded, UTF-8 locales preserved (no input mutation)", async () => {
	const tmux = await import("../lib/tmux.mjs");
	assert.equal(tmux.DEFAULT_UTF8_LOCALE, "C.UTF-8");

	// Empty env -> LANG forced to C.UTF-8.
	assert.equal(tmux.ensureUtf8Locale({}).LANG, "C.UTF-8");

	// Explicit C locale -> both LANG and LC_ALL upgraded.
	const cLocale = tmux.ensureUtf8Locale({ LANG: "C", LC_ALL: "C" });
	assert.equal(cLocale.LANG, "C.UTF-8");
	assert.equal(cLocale.LC_ALL, "C.UTF-8");

	// An already-UTF-8 locale is preserved untouched.
	const utf8 = tmux.ensureUtf8Locale({ LANG: "en_US.UTF-8" });
	assert.equal(utf8.LANG, "en_US.UTF-8");
	assert.equal("LC_ALL" in utf8, false);

	// LC_CTYPE wins over LANG for the "already in effect" decision.
	assert.equal(tmux.ensureUtf8Locale({ LANG: "C", LC_CTYPE: "en_US.UTF-8" }).LANG, "C");

	// POSIX is upgraded like C.
	assert.equal(tmux.ensureUtf8Locale({ LC_ALL: "POSIX" }).LC_ALL, "C.UTF-8");

	// Never mutates the input object.
	const original = { LANG: "C" };
	tmux.ensureUtf8Locale(original);
	assert.deepEqual(original, { LANG: "C" }, "ensureUtf8Locale must not mutate its input");
});

test("cleanTmuxEnv strips tmux client vars AND forces a UTF-8 locale", async () => {
	const { cleanTmuxEnv } = await import("../lib/tmux.mjs");
	const env = cleanTmuxEnv({ TMUX: "/tmp/x,1,0", TMUX_PANE: "%1", LANG: "C", LC_ALL: "C", KEEP: "yes" });
	assert.equal(env.TMUX, undefined, "TMUX must be stripped");
	assert.equal(env.TMUX_PANE, undefined, "TMUX_PANE must be stripped");
	assert.equal(env.KEEP, "yes");
	// Locale hardening happens in the CHILD ENV only: tmux argv is never touched.
	assert.equal(env.LANG, "C.UTF-8");
	assert.equal(env.LC_ALL, "C.UTF-8");
});

test("listTmuxInventory parses tab-separated fields under LANG=C LC_ALL=C", async (t) => {
	const { isolatedTmuxEnv, ISOLATED_TMUX_SOCKET } = await import("./helpers.mjs");
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	// Prove the C locale would otherwise break -F parsing on this platform.
	const raw = tmuxEnv.tmux(["new-session", "-d", "-s", "cg-clocale", "sleep 60"]);
	assert.equal(raw.status, 0, raw.stderr);
	const tagged = tmuxEnv.tmux(["set-option", "-t", "cg-clocale", "@wf_role", "worker"]);
	assert.equal(tagged.status, 0, tagged.stderr);

	const { listTmuxInventory } = await import("../lib/tmux.mjs");
	const savedLang = process.env.LANG;
	const savedLcAll = process.env.LC_ALL;
	const savedTmpdir = process.env.TMUX_TMPDIR;
	t.after(() => {
		if (savedLang === undefined) delete process.env.LANG;
		else process.env.LANG = savedLang;
		if (savedLcAll === undefined) delete process.env.LC_ALL;
		else process.env.LC_ALL = savedLcAll;
		if (savedTmpdir === undefined) delete process.env.TMUX_TMPDIR;
		else process.env.TMUX_TMPDIR = savedTmpdir;
	});
	// The production runner targets the socket named by ISOLATED_TMUX_SOCKET via
	// `tmux -L <socket>`, which resolves through TMUX_TMPDIR to the same socket
	// this helper creates with an explicit `-S`.
	process.env.LANG = "C";
	process.env.LC_ALL = "C";
	process.env.TMUX_TMPDIR = tmuxEnv.dir;

	const inventory = listTmuxInventory({ tmux: { socket: ISOLATED_TMUX_SOCKET } });
	assert.equal(inventory.available, true, "isolated tmux server must be reachable");
	const session = inventory.sessions.find((s) => s.name === "cg-clocale");
	assert.ok(session, `session must be listed under the C locale: ${JSON.stringify(inventory.sessions)}`);
	assert.equal(session.wfRole, "worker", "@wf_* tags must survive the C locale (tab separators intact)");
});

test("resolveJitiPath: explicit JITI_PATH wins, pi release fallback, local node_modules fallback, descriptive error", async () => {
	const { resolveJitiPath, makeTempDir } = await import("./helpers.mjs");
	const { existsSync: fsExists, mkdirSync, writeFileSync } = await import("node:fs");
	const base = makeTempDir("wf-jiti-");

	// (1) Explicit override wins over everything else.
	const explicitDir = join(base, "explicit");
	mkdirSync(join(explicitDir, "lib"), { recursive: true });
	const explicitFile = join(explicitDir, "lib", "jiti.mjs");
	writeFileSync(explicitFile, "// fake jiti\n");
	assert.equal(resolveJitiPath({ envPath: explicitFile, releasesDir: join(base, "absent-releases") }), explicitFile);

	// (2) A pi release ships jiti -> newest release wins.
	const releasesDir = join(base, "releases");
	for (const version of ["1.0.0", "2.0.0"]) {
		mkdirSync(join(releasesDir, version, "node_modules", "jiti", "lib"), { recursive: true });
		writeFileSync(join(releasesDir, version, "node_modules", "jiti", "lib", "jiti.mjs"), `// ${version}\n`);
	}
	// `env` is overridden too so the ambient JITI_PATH (set by CI) cannot shadow
	// the release lookup this case asserts.
	const fromPi = resolveJitiPath({ envPath: undefined, env: {}, releasesDir });
	assert.equal(fromPi, join(releasesDir, "2.0.0", "node_modules", "jiti", "lib", "jiti.mjs"));
	assert.equal(fsExists(fromPi), true);

	// (3) No pi releases -> local node_modules fallback.
	const localRoot = join(base, "local-root");
	mkdirSync(join(localRoot, "node_modules", "jiti", "lib"), { recursive: true });
	const localFile = join(localRoot, "node_modules", "jiti", "lib", "jiti.mjs");
	writeFileSync(localFile, "// local jiti\n");
	assert.equal(
		resolveJitiPath({
			envPath: undefined,
			env: {},
			releasesDir: join(base, "absent-releases"),
			candidateRoots: [localRoot],
		}),
		localFile,
	);

	// (4) Nothing anywhere -> descriptive error naming every checked location.
	// `useRequireResolve: false` isolates the case: a real machine may legitimately
	// have jiti in an ancestor node_modules (e.g. installed as a Pi dependency).
	assert.throws(
		() =>
			resolveJitiPath({
				envPath: undefined,
				env: {},
				releasesDir: join(base, "absent-releases"),
				candidateRoots: [join(base, "empty")],
				useRequireResolve: false,
			}),
		(err) => {
			assert.match(err.message, /Could not locate jiti/);
			assert.match(err.message, /JITI_PATH/);
			assert.match(err.message, /node_modules\/jiti/);
			return true;
		},
	);
});

test("resolveJitiPath: ancestor require.resolve walk finds jiti/package.json -> lib/jiti.mjs", async () => {
	const { resolveJitiPath, makeTempDir } = await import("./helpers.mjs");
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const base = makeTempDir("wf-jiti-req-");

	// Simulate an ancestor install: node_modules/jiti sits ABOVE the candidate
	// roots, reachable only through require.resolve("jiti/package.json").
	const pkgRoot = join(base, "ancestor", "node_modules", "jiti");
	mkdirSync(join(pkgRoot, "lib"), { recursive: true });
	const pkgJson = join(pkgRoot, "package.json");
	writeFileSync(pkgJson, '{ "name": "jiti" }\n');
	const entry = join(pkgRoot, "lib", "jiti.mjs");
	writeFileSync(entry, "// ancestor jiti\n");

	const found = resolveJitiPath({
		envPath: undefined,
		env: {},
		releasesDir: join(base, "absent-releases"),
		candidateRoots: [join(base, "empty")],
		resolvePkg: () => pkgJson,
	});
	assert.equal(found, entry);

	// A resolved manifest without a sibling lib/jiti.mjs must not be reported.
	mkdirSync(join(base, "pkg-only"), { recursive: true });
	const pkgOnly = join(base, "pkg-only", "package.json");
	writeFileSync(pkgOnly, '{ "name": "jiti" }\n');
	assert.throws(
		() =>
			resolveJitiPath({
				envPath: undefined,
				env: {},
				releasesDir: join(base, "absent-releases"),
				candidateRoots: [join(base, "empty")],
				resolvePkg: () => pkgOnly,
			}),
		/Could not locate jiti/,
	);
});

test("worker/reviewer/auditor prompts enforce generic repo-local verification (no repo-specific coupling)", async () => {
	const p = await loadTs("lib/prompts.ts");
	const workerSystem = p.buildWorkerSystemPrompt(3);
	const workerTask = p.buildWorkerPrompt({ task: "t", spec: "s", cycle: 1, maxReviews: 3, cwd: "/tmp/repo" });
	const reviewerSystem = p.buildReviewerSystemPrompt();
	const reviewerTask = p.buildReviewerPrompt({
		task: "t",
		spec: "s",
		summary: "did things",
		diffText: "diff",
		filesChanged: [],
		cwd: "/tmp/repo",
		reviewRound: 1,
		maxReviews: 3,
	});
	const auditorTask = p.buildAuditorPrompt({
		task: "t",
		spec: "s",
		workerSummary: "",
		reviewsText: "",
		diffText: "diff",
		filesChanged: [],
		cwd: "/tmp/repo",
		auditRound: 1,
		maxAuditCycles: 3,
		workerCycle: 1,
	});

	// Workers must DISCOVER and RUN the repository's configured checks + report them.
	for (const prompt of [workerSystem, workerTask]) {
		assert.match(prompt, /lint/i, "worker prompts must mention lint");
		assert.match(prompt, /format/i, "worker prompts must mention format checks");
		assert.match(prompt, /type-check|typecheck/i, "worker prompts must mention type checking");
		assert.match(prompt, /configur|discover/i, "worker prompts must tell the worker to discover configured commands");
		assert.match(
			prompt,
			/package\.json|Makefile|Justfile|pyproject\.toml|Cargo\.toml/i,
			"worker prompts must name discovery sources",
		);
	}
	assert.match(workerSystem, /request_review/, "worker system prompt must require request_review");

	// Reviewers/auditors re-run read-only checks and reject on failure.
	for (const prompt of [reviewerSystem, reviewerTask]) {
		assert.match(prompt, /lint/i);
		assert.match(prompt, /format/i);
		assert.match(prompt, /type-check|typecheck/i);
		assert.match(prompt, /read-only|non-mutating|check-only/i, "reviewer prompts must stay non-mutating");
		assert.match(prompt, /REJECT/, "reviewer prompts must reject when a configured check fails");
	}
	assert.match(auditorTask, /lint/i);
	assert.match(auditorTask, /read-only|without modifying/i);
	assert.match(auditorTask, /REJECT/);

	// HARD negative assertions: the extension must stay repo-agnostic.
	const all = [workerSystem, workerTask, reviewerSystem, reviewerTask, auditorTask].join("\n");
	assert.doesNotMatch(all, /biome/i, "extension prompts must never hardcode a specific linter");
	assert.doesNotMatch(all, /npm run check|npm test/, "extension prompts must not hardcode repo-specific scripts");
	assert.doesNotMatch(all, /sarguru\/choregos/, "extension prompts must not reference this repository");
	assert.doesNotMatch(all, /github actions/i, "extension prompts must not reference repo CI policy");
});

test("CI workflow contract: main-only triggers, minimal permissions, pinned actions, no lint in CI", (t) => {
	const repoRoot = resolve(EXT_DIR, "..", "..");
	const ciPath = join(repoRoot, ".github", "workflows", "ci.yml");
	// Standalone (unpacked package) installs have no repo root: skip gracefully.
	if (!existsSync(ciPath)) {
		t.skip(".github/workflows/ci.yml not present (standalone package install)");
		return;
	}
	const text = readFileSync(ciPath, "utf8");

	// Triggers: push on main + workflow_dispatch, never pull_request.
	assert.match(text, /^on:/m, "workflow must declare triggers");
	// No pull_request trigger anywhere in the workflow (comments included).
	assert.doesNotMatch(text, /pull[_-]?request/i, "CI must not run on pull requests");
	assert.match(text, /branches:\s*\[main\]/, "push trigger must target main only");
	assert.match(text, /workflow_dispatch/, "manual dispatch trigger is expected");
	// paths-ignore must never blanket-skip markdown (runtime docs are test-covered).
	const pathsIgnore = text.slice(text.indexOf("paths-ignore:"));
	assert.doesNotMatch(pathsIgnore.split(/\n\s*\w/)[0], /\*\*\.md/, "paths-ignore must not blanket-skip **.md");
	assert.doesNotMatch(text, /orchestrator-prompt\.md|SKILL\.md/, "runtime docs must stay covered by CI");

	// Security/hygiene.
	assert.match(text, /^permissions:\s*\{\}/m, "top-level permissions must default to none");
	assert.match(text, /contents:\s*read/, "job permissions must stay minimal");
	assert.match(text, /cancel-in-progress:\s*true/, "concurrency must cancel superseded runs");
	assert.match(text, /timeout-minutes:/, "job must have a timeout");

	// Every action pinned to an immutable 40-char commit SHA (version comment allowed).
	const uses = [...text.matchAll(/^\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
	assert.ok(uses.length >= 2, `expected checkout + setup-node, got: ${JSON.stringify(uses)}`);
	for (const use of uses) {
		const pinned = use.split("@").pop() ?? "";
		assert.match(pinned, /^[0-9a-f]{40}$/, `action must be pinned to a 40-char SHA: ${use}`);
	}

	// No lint/format/typecheck in CI (enforced locally instead). Compare against the
	// machine-readable parts only: prose comments may legitimately explain the policy.
	const stepsText = text
		.split("\n")
		.filter((line) => !/^\s*#/.test(line))
		.join("\n");
	assert.doesNotMatch(stepsText, /biome/i, "CI steps must not install or run Biome");
	assert.doesNotMatch(stepsText, /\btsc\b/i, "CI steps must not type-check");
	assert.doesNotMatch(stepsText, /\b(npm run (check|lint|format)|eslint|prettier)\b/i, "CI steps must not lint");

	// Test prerequisites.
	assert.match(text, /tmux/, "CI must install tmux");
	assert.match(text, /init\.defaultBranch/, "CI must pin the git default branch");
	assert.match(text, /jiti/, "CI must provide jiti for TypeScript imports");
	assert.match(text, /C\.UTF-8/, "CI must run tests under a UTF-8 locale");
	assert.match(text, /node --test/, "CI must run the node:test suite");
});
