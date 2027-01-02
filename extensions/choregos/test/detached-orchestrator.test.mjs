/**
 * Detached orchestrator tests against a REAL isolated tmux server:
 * 1. startWorkflow (detached) returns fast; killing the launcher with SIGKILL
 *    leaves the orchestrator tmux session + process alive and untouched.
 * 2. Orchestrator crash detection (pane_dead under remain-on-exit) + resume
 *    via respawn-pane (session-id reuse) and fresh-session recovery.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import {
	assertWorkerSessionIntact,
	cleanupDir,
	EXT_DIR,
	findJitiHref,
	isolatedTmuxEnv,
	loadTs,
	makeTempDir,
	sleep,
	testConfig,
	waitFor,
	workerOwnSession,
	writeCrashingFakePi,
	writeFakePi,
	writeSleepingFakePi,
} from "./helpers.mjs";

// Safety guard: record the tmux session this test process was launched from
// (the worker's own session) and verify at the end that no test ever killed it.
const WORKER_SESSION = workerOwnSession();
after(() => {
	assertWorkerSessionIntact(WORKER_SESSION);
});

test("detached launch survives SIGKILL of the launcher process", async (t) => {
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	const projectDir = makeTempDir("wf-proj-");
	const runsBase = makeTempDir("wf-runs-");
	const envLog = join(projectDir, "orch-env.log");
	const fakePi = writeSleepingFakePi(projectDir, envLog);
	const config = await testConfig({ runsDir: join(runsBase, "runs"), piBin: fakePi });
	config.workflow.runsDir = join(runsBase, "runs");

	// Launcher child: calls startWorkflow (default detached mode) then idles so
	// the test can SIGKILL it mid-flight.
	const childScript = join(projectDir, "launcher.mjs");
	writeFileSync(
		childScript,
		`import { createJiti } from ${JSON.stringify(findJitiHref())};
const jiti = createJiti(import.meta.url);
const { startWorkflow } = await jiti.import(${JSON.stringify(join(EXT_DIR, "lib/workflow.ts"))});
const { defaultConfig } = await import(${JSON.stringify(join(EXT_DIR, "lib/config-core.mjs"))});
const config = defaultConfig();
config.workflow.runsDir = ${JSON.stringify(config.workflow.runsDir)};
config.piBin = ${JSON.stringify(fakePi)};
config.tmux.enabled = true;
const t0 = Date.now();
// Force detached explicitly: when this suite is itself executed by a
// choregos orchestrator, PI_WORKFLOW_DETACHED=1 in the environment would make
// startWorkflow silently choose inline mode.
const result = await startWorkflow({ config, cwd: ${JSON.stringify(projectDir)}, task: "detached survival test", mode: "detached" });
console.log(JSON.stringify({ ms: Date.now() - t0, result }));
await new Promise(() => {}); // stay alive so the test can SIGKILL us
`,
		"utf8",
	);

	const child = spawn(process.execPath, [childScript], {
		env: { ...process.env, ...tmuxEnv.env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (d) => (stdout += d));
	child.stderr.on("data", (d) => (stderr += d));

	const produced = await waitFor(() => stdout.trim().length > 0, 20_000, 100);
	assert.ok(produced, `launcher did not produce a result in time. stdout=${stdout} stderr=${stderr}`);
	const payload = JSON.parse(stdout.trim().split("\n")[0]);
	assert.ok(payload.ms < 2000, `startWorkflow must return in < 2s (took ${payload.ms}ms)`);
	const result = payload.result;
	assert.equal(result.ok, true, result.error);
	assert.equal(result.detached, true);
	assert.equal(result.state.phase, "initializing");
	const runId = result.state.runId;
	assert.equal(result.state.orchestrator.tmuxSession, `orch-${runId}`);
	assert.ok(result.state.orchestrator.pid > 0, "orchestrator pid must be populated");
	// Phase 0: attach commands target the dedicated choregos tmux socket.
	assert.match(result.attachCommand ?? "", new RegExp(`tmux -L choregos attach -t '=orch-${runId}'`));

	// tmux session tagged correctly (-F is format; -f would be a filter).
	const sess = tmuxEnv.tmux(["list-sessions", "-F", "#{session_name}\t#{@wf_role}\t#{@wf_run_id}"]);
	assert.equal(sess.status, 0);
	assert.ok(sess.stdout.includes(`orch-${runId}\torchestrator\t${runId}`), `session tags missing: ${sess.stdout}`);

	// Kill the launcher hard — the orchestrator must not notice.
	child.kill("SIGKILL");
	await sleep(500);

	const alive = tmuxEnv.tmux(["has-session", "-t", `=orch-${runId}`]);
	assert.equal(alive.status, 0, "orchestrator tmux session must survive launcher SIGKILL");
	const panes = tmuxEnv.tmux(["list-panes", "-t", `=orch-${runId}`, "-F", "#{pane_dead}\t#{pane_pid}"]);
	assert.equal(panes.status, 0);
	const [paneDead] = panes.stdout.trim().split("\t");
	assert.notEqual(paneDead, "1", "orchestrator pane must still be alive");

	// The fake pi recorded the detached env vars (and no SIGHUP).
	const hasLog = await waitFor(() => existsSync(envLog) && readFileSync(envLog, "utf8").includes("RUN_ID="), 5000);
	assert.ok(hasLog, "fake orchestrator should have logged its env");
	const envLogContent = readFileSync(envLog, "utf8");
	assert.match(envLogContent, /DETACHED=1/);
	assert.match(envLogContent, new RegExp(`RUN_ID=${runId}`));
	assert.match(envLogContent, /ROLE=orchestrator/);
	assert.doesNotMatch(envLogContent, /HUP/, "orchestrator must not receive SIGHUP from launcher death");

	cleanupDir(projectDir);
	cleanupDir(runsBase);
});

test("crashed orchestrator is detected as stuck and resumable (respawn + fresh)", async (t) => {
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	const projectDir = makeTempDir("wf-proj-");
	const runsBase = makeTempDir("wf-runs-");
	const envLog = join(projectDir, "orch-env.log");
	const crashingPi = writeCrashingFakePi(projectDir, envLog);
	const config = await testConfig({ runsDir: join(runsBase, "runs"), piBin: crashingPi });
	config.workflow.runsDir = join(runsBase, "runs");

	const stateMod = await loadTs("lib/state.ts");
	const orch = await import("../lib/orchestrator.mjs");
	const { discoverWorkflows } = await import("../web/discovery.mjs");

	const { runDir, state } = await stateMod.createRun(projectDir, config, "crash test", "crash-1");
	// Spawn a detached orchestrator whose fake pi exits immediately (crash).
	const spawned = await orch.spawnDetachedOrchestrator({ config, cwd: projectDir, runDir, state });
	assert.equal(spawned.ok, true);
	const orchSession = spawned.orchestratorSession;
	assert.match(
		spawned.attachCommand ?? "",
		/^tmux -L choregos attach -t '/,
		`attachCommand must use the dedicated socket: ${spawned.attachCommand}`,
	);

	// Wait for the pane to die (remain-on-exit keeps the window with pane_dead=1).
	const died = await waitFor(
		() =>
			tmuxEnv.tmux(["list-panes", "-t", spawned.tmuxWindowId ?? orchSession, "-F", "#{pane_dead}"]).stdout.trim() ===
			"1",
		// Generous: pane teardown is polled through a spawned tmux client, which can
		// take seconds under container load.
		30_000,
	);
	assert.ok(died, "fake orchestrator pane should die under remain-on-exit");

	// Discovery classifies the run as stuck with a dead orchestrator.
	const snapshot = await discoverWorkflows({ config, cwd: projectDir, inventory: tmuxInventory(tmuxEnv) });
	const run = snapshot.runs.find((r) => r.runId === "crash-1");
	assert.ok(run, "run must be discovered");
	assert.equal(run.health, "stuck");
	assert.equal(run.orchestratorAlive, false);
	assert.equal(run.canResumeOrchestrator, true);
	assert.ok(
		run.reasons.some((r) => /Orchestrator exited\/missing/.test(r)),
		`reasons: ${run.reasons.join("; ")}`,
	);

	// Swap in a sleeping fake pi so the resumed orchestrator stays alive.
	const sleepingPi = writeSleepingFakePi(projectDir, envLog);
	config.piBin = sleepingPi;

	// Resume (mode=resume): respawn-pane reusing session-id orch-crash-1.
	const resumed = await orch.resumeOrchestrator({ config, runDir, mode: "resume" });
	assert.equal(resumed.ok, true, resumed.error);
	assert.equal(resumed.resumedCount, 1);
	const st = await stateMod.loadState(runDir);
	assert.equal(st.orchestrator.resumedCount, 1);
	assert.ok(st.orchestrator.lastResumedAt);
	const events = readFileSync(join(runDir, "events.jsonl"), "utf8");
	assert.match(events, /orchestrator_resumed/);
	const resumeScript = readFileSync(join(runDir, "orchestrator/run-resume.sh"), "utf8");
	assert.match(resumeScript, /--session-id 'orch-crash-1'/, "resume must reuse the original session id");
	assert.match(resumeScript, /--session-dir/, "resume must pass the pi session dir");
	assert.ok(existsSync(join(runDir, "orchestrator/resume-prompt.md")));

	// Orchestrator alive again.
	const aliveAgain = await waitFor(
		() =>
			tmuxEnv.tmux(["list-panes", "-t", resumed.tmuxWindowId ?? orchSession, "-F", "#{pane_dead}"]).stdout.trim() ===
			"0",
		30_000,
	);
	assert.ok(aliveAgain, "resumed orchestrator pane must be alive");

	// Duplicate resume while alive is rejected.
	const dup = await orch.resumeOrchestrator({ config, runDir, mode: "resume" });
	assert.equal(dup.ok, false);
	assert.match(dup.error ?? "", /already running/i);

	// Kill the orchestrator COMPLETELY (tmux session AND process), then resume fresh.
	// NOTE: the fake pi traps SIGHUP and defers it while `sleep 300` runs in the
	// foreground, so tmux kill-session alone can leave the process alive — which
	// correctly makes resumeOrchestrator report "already running".
	const { killProcessGroup } = await import("../lib/tmux.mjs");
	const { isProcessAlive } = await import("../lib/state-core.mjs");
	tmuxEnv.tmux(["kill-session", "-t", `=${orchSession}`]);
	const stPreKill = await stateMod.loadState(runDir);
	killProcessGroup(join(runDir, "orchestrator", "orch.pid"));
	const gone = await waitFor(() => !isProcessAlive(stPreKill.orchestrator.pid), 5000);
	assert.ok(gone, "orchestrator process must be dead before a fresh resume");
	const fresh = await orch.resumeOrchestrator({ config, runDir, mode: "fresh" });
	assert.equal(fresh.ok, true, fresh.error);
	assert.equal(fresh.resumedCount, 2);
	const freshScript = readFileSync(join(runDir, "orchestrator/run-resume.sh"), "utf8");
	assert.match(freshScript, /--session-id 'orch-crash-1-r2'/, "fresh resume uses a new session id");
	const stFresh = await stateMod.loadState(runDir);
	assert.equal(stFresh.orchestrator.resumedCount, 2);

	cleanupDir(projectDir);
	cleanupDir(runsBase);
});

test("resumeOrchestrator: recoverStep reloads state, stale orch.pid replaced, existing-session window recovery", async (t) => {
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	const projectDir = makeTempDir("wf-proj-");
	const runsBase = makeTempDir("wf-runs-");
	const envLog = join(projectDir, "orch-env.log");
	const sleepingPi = writeSleepingFakePi(projectDir, envLog);
	const config = await testConfig({ runsDir: join(runsBase, "runs"), piBin: sleepingPi });

	const stateMod = await loadTs("lib/state.ts");
	const orch = await import("../lib/orchestrator.mjs");
	const { isProcessAlive } = await import("../lib/state-core.mjs");

	// A definitely-dead PID for the stale orch.pid fixture.
	const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
	const stalePid = deadChild.pid;

	// --- Part 1: recoverStep reloads state; stale orch.pid must be replaced.
	const { runDir, state } = await stateMod.createRun(projectDir, config, "resume recover", "resume-1");
	state.phase = "implementing";
	state.auditCycles = 0;
	state.activeStep = {
		stepId: "worker-c1",
		roleName: "worker",
		model: "test-model",
		stepDir: join(runDir, "workers", "cycle-1"),
		startedAt: new Date().toISOString(),
		timeoutMinutes: 45,
		deadlineAt: new Date(Date.now() + 60_000).toISOString(),
	};
	state.orchestrator = { pid: stalePid, tmuxSession: "orch-resume-1", launchMode: "detached", resumedCount: 0 };
	await stateMod.saveState(runDir, state);
	mkdirSync(state.activeStep.stepDir, { recursive: true });
	mkdirSync(join(runDir, "orchestrator"), { recursive: true });
	writeFileSync(join(runDir, "orchestrator", "orch.pid"), String(stalePid));

	const resumed = await orch.resumeOrchestrator({ config, runDir, mode: "resume", recoverStep: true });
	assert.equal(resumed.ok, true, resumed.error);
	assert.equal(resumed.runId, "resume-1", "resume result must include runId");
	const st = await stateMod.loadState(runDir);
	assert.equal(
		st.phase,
		"approved",
		"implementing must recover to approved (auditCycles=0) and the resume save must not clobber it",
	);
	assert.equal(st.activeStep, null);
	assert.equal(st.orchestrator.resumedCount, 1);
	assert.notEqual(st.orchestrator.pid, stalePid, "stale orch.pid must be deleted before respawn");
	assert.ok(isProcessAlive(st.orchestrator.pid), "new orchestrator pid must be alive");
	const events = readFileSync(join(runDir, "events.jsonl"), "utf8");
	assert.match(events, /phase_recovered/);
	assert.match(events, /orchestrator_resumed/);

	// --- Part 2: orch session EXISTS but the recorded window is gone:
	// must recover via a new window, never `new-session` on an existing session.
	const { runDir: runDir2, state: state2 } = await stateMod.createRun(projectDir, config, "resume session", "resume-2");
	const created = tmuxEnv.tmux(["new-session", "-d", "-s", "orch-resume-2", "-n", "w1", "-P", "-F", "#{window_id}"]);
	const winA = created.stdout.trim();
	tmuxEnv.tmux(["new-window", "-d", "-t", "=orch-resume-2", "-n", "w2", "sleep 60"]);
	state2.phase = "awaiting_plan_approval";
	state2.orchestrator = {
		pid: stalePid,
		tmuxSession: "orch-resume-2",
		tmuxWindowId: winA,
		launchMode: "detached",
		resumedCount: 0,
	};
	await stateMod.saveState(runDir2, state2);
	tmuxEnv.tmux(["kill-window", "-t", winA]); // session survives via w2

	const resumed2 = await orch.resumeOrchestrator({ config, runDir: runDir2, mode: "resume" });
	assert.equal(resumed2.ok, true, resumed2.error);
	assert.notEqual(
		resumed2.tmuxWindowId,
		winA,
		"must create a new window instead of failing on the dead recorded window",
	);
	assert.equal(tmuxEnv.tmux(["has-session", "-t", "=orch-resume-2"]).status, 0);
	const st2 = await stateMod.loadState(runDir2);
	assert.equal(st2.orchestrator.resumedCount, 1);

	cleanupDir(projectDir);
	cleanupDir(runsBase);
});

/** Build a discovery-compatible inventory from the real isolated tmux server. */
function tmuxInventory(tmuxEnv) {
	const split = (out) =>
		out
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => l.split("\t"));
	const sessions = split(
		tmuxEnv.tmux([
			"list-sessions",
			"-F",
			"#{session_id}\t#{session_name}\t#{@wf_role}\t#{@wf_run_id}\t#{@wf_run_dir}\t#{@wf_cwd}\t#{@wf_model}",
		]).stdout,
	).map(([sessionId, name, role, runId, runDir, cwd, model]) => ({
		sessionId,
		name,
		wfRole: role || undefined,
		wfRunId: runId || undefined,
		wfRunDir: runDir || undefined,
		wfCwd: cwd || undefined,
		wfModel: model || undefined,
	}));
	const panes = split(
		tmuxEnv.tmux([
			"list-panes",
			"-a",
			"-F",
			"#{session_name}\t#{window_id}\t#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_path}\t#{window_active}",
		]).stdout,
	).map(([sessionName, windowId, paneId, paneDead, panePid, panePath, windowActive]) => ({
		sessionName,
		windowId,
		paneId,
		paneDead: paneDead === "1",
		panePid: Number.parseInt(panePid, 10) || undefined,
		panePath,
		windowActive: windowActive === "1",
	}));
	return { available: true, sessions, windows: [], panes, clients: [] };
}
test("recycled tmux window IDs never collide with unrelated personal sessions", async (t) => {
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	const projectDir = makeTempDir("wf-proj-");
	const runsBase = makeTempDir("wf-runs-");
	const config = await testConfig({ runsDir: join(runsBase, "runs") });

	const stateMod = await loadTs("lib/state.ts");
	const tmuxMod = await import("../lib/tmux.mjs");
	const orch = await import("../lib/orchestrator.mjs");

	// A personal session with a live window; capture its tmux window id (@N).
	const created = tmuxEnv.tmux([
		"new-session",
		"-d",
		"-s",
		"personal-dev",
		"-n",
		"work",
		"-P",
		"-F",
		"#{window_id}\t#{pane_id}",
	]);
	assert.equal(created.status, 0, created.stderr);
	const [personalWin] = created.stdout.trim().split("\t");
	assert.match(personalWin, /^@\d+$/, `expected a @N window id, got ${personalWin}`);

	// paneStatus WITHOUT expectedSession still finds it (back-compat)...
	const unscoped = tmuxMod.paneStatus(config, personalWin);
	assert.ok(unscoped, "unscoped paneStatus must still resolve the window");
	assert.equal(unscoped.sessionName, "personal-dev");
	// ...but scoped to a workflow session it must NOT match (recycled @N owned by
	// an unrelated personal session). This is the exact collision tmux produces
	// after a server restart/reboot reassigns @N ids.
	assert.equal(
		tmuxMod.paneStatus(config, personalWin, "orch-recycled"),
		undefined,
		"scoped paneStatus must reject a foreign-session window",
	);
	assert.equal(tmuxMod.windowBelongsToSession(config, "wf-recycled", personalWin), false);
	assert.equal(tmuxMod.windowBelongsToSession(config, "personal-dev", personalWin), true);

	// --- orchestratorStatus: recorded window id now belongs to a personal session
	// and the recorded PID is dead => the orchestrator must be reported DEAD.
	const { runDir, state } = await stateMod.createRun(projectDir, config, "recycle test", "recycle-1");
	const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
	state.orchestrator = {
		pid: deadChild.pid,
		tmuxSession: "orch-recycle-1",
		tmuxWindowId: personalWin,
		launchMode: "detached",
	};
	await stateMod.saveState(runDir, state);
	const status = orch.orchestratorStatus(config, state);
	assert.equal(
		status.paneAlive,
		false,
		"a recycled window owned by another session must never count as the orchestrator pane",
	);
	assert.equal(status.alive, false, "dead pid + foreign window => orchestrator dead");

	// --- recoverRunOnDisk(forceKillStep) must NOT kill the personal session's
	// window: the kill is scoped to <run tmuxSession>:<windowId> and only after
	// verifying the window actually belongs to that session.
	const { runDir: runDir2, state: state2 } = await stateMod.createRun(projectDir, config, "recycle kill", "recycle-2");
	state2.phase = "implementing";
	state2.auditCycles = 0;
	const stepDir = join(runDir2, "workers", "cycle-1");
	state2.activeStep = {
		stepId: "worker-c1",
		roleName: "worker",
		model: "test-model",
		stepDir,
		startedAt: new Date().toISOString(),
		timeoutMinutes: 45,
		deadlineAt: new Date(Date.now() + 60_000).toISOString(),
		tmuxSession: "wf-recycle-2",
		tmuxWindowId: personalWin, // recycled id now owned by personal-dev
	};
	await stateMod.saveState(runDir2, state2);
	mkdirSync(stepDir, { recursive: true });

	const recovered = await orch.recoverRunOnDisk({ config, runDir: runDir2, forceKillStep: true });
	assert.equal(recovered.ok, true, recovered.error);
	assert.equal(recovered.phase, "approved");
	// The personal session AND its window must survive the recovery kill.
	assert.equal(
		tmuxEnv.tmux(["has-session", "-t", "=personal-dev"]).status,
		0,
		"personal session must survive recovery",
	);
	const wins = tmuxEnv.tmux(["list-windows", "-t", "=personal-dev", "-F", "#{window_id}"]);
	assert.ok(wins.stdout.includes(personalWin), `personal window ${personalWin} must survive recovery`);

	cleanupDir(projectDir);
	cleanupDir(runsBase);
});

test("Phase 0: dedicated tmux socket isolates choregos sessions from the personal default socket", async (t) => {
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	const projectDir = makeTempDir("wf-proj-");
	const runsBase = makeTempDir("wf-runs-");
	const envLog = join(projectDir, "orch-env.log");
	const sleepingPi = writeSleepingFakePi(projectDir, envLog);
	const config = await testConfig({ runsDir: join(runsBase, "runs"), piBin: sleepingPi });
	config.workflow.runsDir = join(runsBase, "runs");

	// (1) A PERSONAL session on the `default` socket in the SAME TMUX_TMPDIR.
	const personal = tmuxEnv.tmuxOnSocket("default", ["new-session", "-d", "-s", "personal-dev", "sleep 300"]);
	assert.equal(personal.status, 0, personal.stderr);

	// (2) Spawn a detached orchestrator + workflow step via production code.
	const stateMod = await loadTs("lib/state.ts");
	const orch = await import("../lib/orchestrator.mjs");
	const tmuxMod = await import("../lib/tmux.mjs");
	const { runDir, state } = await stateMod.createRun(projectDir, config, "socket isolation", "sock-iso-1");
	const spawned = await orch.spawnDetachedOrchestrator({ config, cwd: projectDir, runDir, state });
	assert.equal(spawned.ok, true);
	assert.match(spawned.attachCommand ?? "", /tmux -L choregos attach -t '=orch-sock-iso-1'/);

	// A workflow subagent step launched via production runStep lands on -L choregos.
	// (Quick-exiting fake pi: the step must not block this test.)
	const { runStep } = await loadTs("lib/runner.ts");
	const quickPi = writeFakePi(
		projectDir,
		`echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"stopReason":"stop"}}'\n`,
	);
	config.piBin = quickPi;
	// Keep the run session alive after the pane exits so the inventory check
	// below can see it (default tmux destroys a session when its last pane dies).
	config.tmux.remainOnExit = true;
	const stepResult = await runStep({
		roleName: "planner",
		role: { kind: "pi", model: "m", timeoutMinutes: 1 },
		config,
		runDir,
		stepDir: join(runDir, "workers", "cycle-1", "steps", "plan-v1"),
		stepId: "plan-v1",
		cwd: projectDir,
		prompt: "test prompt",
		tmuxSession: state.tmuxSession, // cg-sock-iso-1
		windowName: "plan-v1",
	});
	assert.equal(stepResult.ok, true, stepResult.error);

	// (3) Production inventory + the choregos server only see workflow sessions.
	const inventory = tmuxMod.listTmuxInventory(config);
	assert.equal(inventory.available, true);
	const names = inventory.sessions.map((s) => s.name);
	assert.ok(names.includes("orch-sock-iso-1"), `choregos sessions expected: ${names.join(",")}`);
	assert.ok(names.includes(state.tmuxSession ?? ""), `run session expected: ${names.join(",")}`);
	assert.ok(
		!names.includes("personal-dev"),
		"the personal default-socket session must NEVER appear in the choregos inventory",
	);

	// The raw choregos server agrees.
	const listSockets = tmuxEnv.tmux(["list-sessions", "-F", "#{session_name}"]);
	assert.ok(!listSockets.stdout.includes("personal-dev"), "choregos server must not list personal sessions");

	// (4) Killing the choregos server leaves personal-dev on `default` alive.
	const killed = tmuxEnv.tmux(["kill-server"]);
	assert.equal(killed.status, 0);
	const personalAlive = tmuxEnv.tmuxOnSocket("default", ["has-session", "-t", "=personal-dev"]);
	assert.equal(personalAlive.status, 0, "personal-dev on the default socket must survive killing the choregos server");
	tmuxEnv.tmuxOnSocket("default", ["kill-server"]);

	cleanupDir(projectDir);
	cleanupDir(runsBase);
});

// ---------------------------------------------------------------------------
// Scenario 2: Real isolated `-L choregos` tmux verification of the exact-match,
// single-quoted attach commands (verbatim /bin/zsh execution + literal "=" names).
// ---------------------------------------------------------------------------

test("formatAttachCommand works verbatim under /bin/zsh against the real isolated choregos tmux server", async (t) => {
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());
	const { formatAttachCommand } = await import("../lib/tmux.mjs");

	// cg-demo with two windows, a decoy session, and a literal "=eq-demo" session.
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "cg-demo", "-n", "winA", "sleep 300"]).status, 0);
	assert.equal(tmuxEnv.tmux(["new-window", "-t", "=cg-demo", "-n", "winB", "sleep 300"]).status, 0);
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "cg-demo-2", "-n", "other", "sleep 300"]).status, 0);
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "=eq-demo", "sleep 300"]).status, 0);

	// Exact expected formatting for the session:window target.
	const cmd = formatAttachCommand("cg-demo:winB");
	assert.equal(cmd, "tmux -L choregos select-window -t '=cg-demo:winB' && tmux -L choregos attach -t '=cg-demo'");

	// Execute the verbatim select-window half under /bin/zsh (EQUALS expansion host).
	const selHalf = cmd.split(" && ")[0];
	const zsh = spawnSync("/bin/zsh", ["-c", selHalf], { env: tmuxEnv.env, encoding: "utf8" });
	if (zsh.error?.code === "ENOENT") {
		// zsh not installed: bash still exercises the quoting.
		const sh = spawnSync("/bin/bash", ["-c", selHalf], { env: tmuxEnv.env, encoding: "utf8" });
		assert.equal(sh.status, 0, `select-window must exit 0: ${sh.stderr}`);
		assert.equal(sh.stderr ?? "", "");
	} else {
		assert.equal(zsh.status, 0, `select-window must exit 0 under zsh: ${zsh.stderr}`);
		assert.equal(zsh.stderr ?? "", "");
	}

	// cg-demo's active window switched to winB; the decoy session is untouched.
	// (display-message -p needs an attached client, so read window_active instead.)
	const activeOf = (session) => {
		const res = tmuxEnv.tmux(["list-windows", "-t", `=${session}`, "-F", "#{window_active}\t#{window_name}"]);
		assert.equal(res.status, 0, `list-windows failed for ${session}: ${res.stderr}`);
		const line = res.stdout.split("\n").find((l) => l.startsWith("1\t"));
		return line ? line.split("\t")[1] : "";
	};
	assert.equal(activeOf("cg-demo"), "winB", "select-window must switch cg-demo to winB");
	assert.equal(activeOf("cg-demo-2"), "other", "cg-demo-2 must be untouched");

	// Exact-match semantics on the real server: '==eq-demo' matches literal "=eq-demo",
	// '=cg-demo' matches exactly, and the prefix '=cg-dem' must NOT match.
	assert.equal(
		tmuxEnv.tmux(["has-session", "-t", "==eq-demo"]).status,
		0,
		"'==eq-demo' must exact-match the literal '=eq-demo' session",
	);
	assert.equal(tmuxEnv.tmux(["has-session", "-t", "=cg-demo"]).status, 0, "'=cg-demo' must exact-match 'cg-demo'");
	assert.notEqual(
		tmuxEnv.tmux(["has-session", "-t", "=cg-dem"]).status,
		0,
		"'=cg-dem' must NOT prefix-match 'cg-demo'",
	);

	// workflowStatus prints single-quoted dedicated-socket attach hints.
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");
	const projectDir = makeTempDir("wf-proj-");
	const runsBase = makeTempDir("wf-runs-");
	const config = await testConfig({ runsDir: join(runsBase, "runs") });
	config.workflow.runsDir = join(runsBase, "runs");
	const { runDir, state } = await stateMod.createRun(projectDir, config, "quoting test", "quote-1");
	state.orchestrator = { tmuxSession: `orch-quote-1`, pid: 424242, launchMode: "detached" };
	await stateMod.saveState(runDir, state);
	const status = await wf.workflowStatus({ config, cwd: projectDir, runId: "quote-1" });
	assert.equal(status.found, true);
	assert.match(
		status.text,
		/tmux -L choregos attach -t '=orch-quote-1'/,
		`orchestrator hint must be single-quoted: ${status.text}`,
	);
	assert.match(
		status.text,
		new RegExp(`tmux -L choregos attach -t '=${state.tmuxSession.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`),
		`run-session hint must be single-quoted: ${status.text}`,
	);

	cleanupDir(projectDir);
	cleanupDir(runsBase);
});
