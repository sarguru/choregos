/**
 * Runner + stream formatter regression tests:
 * - runStep fails fast when tmux launch fails (no timeout spin).
 * - agy stream-json NDJSON parsing in runner.ts and lib/streamfmt.mjs.
 * - Legacy single-object agy JSON still parses identically.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanupDir, loadTs, testConfig, waitFor } from "./helpers.mjs";

test("runStep fails fast (<2s) when tmux launch fails with useTmux=true", async () => {
	const { runStep } = await loadTs("lib/runner.ts");
	const config = await testConfig();
	config.tmux.enabled = true;
	config.tmuxBin = "/nonexistent/tmux-bin";
	// The launch fails before anything is executed, but the runner still resolves
	// `agy` while building the command: stub it so contributors without agy on
	// PATH can run this test.
	config.agyBin = "/bin/sh";
	const stepDir = join(mkdtempSync(join(tmpdir(), "wf-step-")), "step");
	const started = Date.now();
	const result = await runStep({
		roleName: "planner",
		role: { kind: "agy", model: "m", timeoutMinutes: 5 },
		config,
		runDir: stepDir,
		stepDir,
		stepId: "plan-v1",
		cwd: process.cwd(),
		prompt: "test prompt",
		tmuxSession: "wf-test",
	});
	const elapsed = Date.now() - started;
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /tmux/i);
	assert.ok(elapsed < 2000, `expected fail-fast < 2000ms, took ${elapsed}ms`);
	cleanupDir(join(stepDir, ".."));
});

test("runStep writes step.json lifecycle metadata and step.pid", async () => {
	const { runStep } = await loadTs("lib/runner.ts");
	const config = await testConfig();
	config.tmux.enabled = false; // direct child process path
	const base = mkdtempSync(join(tmpdir(), "wf-step-"));
	// Fake pi that fails: step must record failed status + metadata.
	const { writeFileSync, chmodSync } = await import("node:fs");
	const fakePi = join(base, "fake-pi.sh");
	writeFileSync(fakePi, "#!/bin/bash\ncat > /dev/null\necho 'boom' >&2\nexit 3\n", "utf8");
	chmodSync(fakePi, 0o755);
	config.piBin = fakePi;
	const stepDir = join(base, "step");
	const result = await runStep({
		roleName: "worker",
		role: { kind: "pi", model: "m", timeoutMinutes: 5 },
		config,
		runDir: base,
		stepDir,
		stepId: "worker-c1",
		cwd: process.cwd(),
		prompt: "test prompt",
	});
	assert.equal(result.ok, false);
	assert.equal(result.exitCode, 3);
	const stepJson = JSON.parse(readFileSync(join(stepDir, "step.json"), "utf8"));
	assert.equal(stepJson.status, "failed");
	assert.ok(stepJson.deadlineAt, "deadlineAt must be recorded");
	assert.ok(stepJson.finishedAt, "finishedAt must be recorded on exit");
	assert.equal(result.stepDir, stepDir);
	cleanupDir(base);
});

const NDJSON_FIXTURE = [
	JSON.stringify({
		event: "init",
		conversation_id: "conv-123",
		init: { cwd: "/tmp/x", tools: ["read_file"], permission_mode: "default", model: "gemini-x" },
	}),
	JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "conv-123",
			step_index: 0,
			state: "ACTIVE",
			step_type: "tool",
			tool_name: "read_file",
			tool_info: { name: "read_file", parameters: { path: "a.ts" } },
		},
	}),
	JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "conv-123",
			step_index: 0,
			state: "DONE",
			step_type: "tool",
			tool_name: "read_file",
			duration_seconds: 1.5,
		},
	}),
	JSON.stringify({
		event: "result",
		result: {
			conversation_id: "conv-123",
			status: "SUCCESS",
			response: "All done.",
			duration_seconds: 12.5,
			num_turns: 3,
			structured_output: { verdict: "APPROVE", summary: "ok" },
			usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 155 },
		},
	}),
].join("\n");

const LEGACY_FIXTURE = JSON.stringify({
	conversation_id: "conv-456",
	status: "SUCCESS",
	response: "Legacy done.",
	duration_seconds: 8,
	num_turns: 2,
	structured_output: { verdict: "REJECT", summary: "no" },
	usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 },
});

test("parseAgyOutput handles NDJSON stream-json and legacy single-object JSON", async () => {
	const { parseAgyOutput } = await loadTs("lib/runner.ts");

	const stream = parseAgyOutput(NDJSON_FIXTURE);
	assert.equal(stream.text, "All done.");
	assert.deepEqual(stream.structured, { verdict: "APPROVE", summary: "ok" });
	assert.equal(stream.conversationId, "conv-123");
	assert.equal(stream.meta.status, "SUCCESS");
	assert.equal(stream.meta.numTurns, 3);
	assert.ok(stream.meta.usage && stream.meta.usage.total_tokens === 155);
	assert.equal(stream.error, undefined);

	const legacy = parseAgyOutput(LEGACY_FIXTURE);
	assert.equal(legacy.text, "Legacy done.");
	assert.deepEqual(legacy.structured, { verdict: "REJECT", summary: "no" });
	assert.equal(legacy.conversationId, "conv-456");
	assert.equal(legacy.meta.status, "SUCCESS");
	assert.equal(legacy.error, undefined);

	const failed = parseAgyOutput(
		JSON.stringify({ event: "result", result: { conversation_id: "c", status: "ERROR", response: "", error: "boom" } }),
	);
	assert.match(failed.error ?? "", /agy status ERROR/);
});

test("streamfmt.mjs formats live NDJSON progress and tees raw lines", async () => {
	const base = mkdtempSync(join(tmpdir(), "wf-fmt-"));
	const rawPath = join(base, "stdout.raw");
	const prettyPath = join(base, "progress.log");
	const res = spawnSync(
		process.execPath,
		[new URL("../lib/streamfmt.mjs", import.meta.url).pathname, "--raw", rawPath, "--pretty", prettyPath],
		{
			input: `${NDJSON_FIXTURE}\n`,
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	assert.equal(res.status, 0, res.stderr);
	const pretty = readFileSync(prettyPath, "utf8");
	assert.match(pretty, /\[agy\] init model=gemini-x/, "init event formatted");
	assert.match(pretty, /\[agy\] active read_file/, "ACTIVE step_update formatted");
	assert.match(pretty, /\[agy\] done read_file/, "DONE step_update formatted");
	assert.match(pretty, /\[agy\] status=SUCCESS/, "result formatted");
	assert.match(pretty, /All done\./, "final response shown");
	const raw = readFileSync(rawPath, "utf8");
	for (const line of NDJSON_FIXTURE.split("\n")) {
		assert.ok(raw.includes(line), "raw line teed verbatim");
	}
	cleanupDir(base);
});

test("streamfmt.mjs still handles legacy single-object agy JSON and pi events", async () => {
	const base = mkdtempSync(join(tmpdir(), "wf-fmt-"));
	const prettyPath = join(base, "progress.log");
	const input = [
		JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } }),
		JSON.stringify({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop" },
		}),
	].join("\n");
	const res = spawnSync(
		process.execPath,
		[new URL("../lib/streamfmt.mjs", import.meta.url).pathname, "--pretty", prettyPath],
		{
			input: `${input}\n${LEGACY_FIXTURE}\n`,
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	assert.equal(res.status, 0, res.stderr);
	const pretty = readFileSync(prettyPath, "utf8");
	assert.match(pretty, /→ bash/);
	assert.match(pretty, /\[assistant #1\] hello/);
	assert.match(pretty, /\[agy\] status=SUCCESS/);
	cleanupDir(base);
});

test("runStep uses agy stream-json by default and honors explicit --output-format", async () => {
	const { runStep } = await loadTs("lib/runner.ts");
	const config = await testConfig();
	config.tmux.enabled = false;
	// Fake agy that just echoes a legacy JSON result so the step succeeds.
	const fakeAgy = join(config.workflow.runsDir, "..", "fake-agy.sh");
	const { writeFileSync, chmodSync, mkdirSync } = await import("node:fs");
	mkdirSync(join(config.workflow.runsDir, ".."), { recursive: true });
	writeFileSync(
		fakeAgy,
		`#!/bin/bash\necho '{"conversation_id":"c1","status":"SUCCESS","response":"ok","structured_output":{"v":1},"num_turns":1,"duration_seconds":1}'\n`,
		"utf8",
	);
	chmodSync(fakeAgy, 0o755);
	config.agyBin = fakeAgy;

	const base = mkdtempSync(join(tmpdir(), "wf-step-"));
	const stepDir = join(base, "s1");
	const result = await runStep({
		roleName: "planner",
		role: { kind: "agy", model: "m", timeoutMinutes: 5 },
		config,
		runDir: base,
		stepDir,
		stepId: "plan-v1",
		cwd: process.cwd(),
		prompt: "test",
	});
	assert.equal(result.ok, true, result.error);
	assert.deepEqual(result.structured, { v: 1 });
	const script = readFileSync(join(stepDir, "run.sh"), "utf8");
	assert.match(script, /--output-format stream-json/, "default must be stream-json");

	// Explicit --output-format in extraArgs is respected (no duplicate flag).
	const stepDir2 = join(base, "s2");
	const result2 = await runStep({
		roleName: "planner",
		role: { kind: "agy", model: "m", timeoutMinutes: 5, extraArgs: ["--output-format", "json"] },
		config,
		runDir: base,
		stepDir: stepDir2,
		stepId: "plan-v1",
		cwd: process.cwd(),
		prompt: "test",
	});
	assert.equal(result2.ok, true, result2.error);
	const script2 = readFileSync(join(stepDir2, "run.sh"), "utf8");
	assert.doesNotMatch(script2, /stream-json/, "explicit output-format must win");
	cleanupDir(base);
});

test("headless pi prompt is fed via stdin redirection (no argv injection)", async () => {
	const { runStep } = await loadTs("lib/runner.ts");
	const config = await testConfig();
	config.tmux.enabled = false;
	const base = mkdtempSync(join(tmpdir(), "wf-step-"));
	const stepDir = join(base, "s1");
	// Fake pi that reads stdin and emits a pi JSONL event.
	const { writeFileSync, chmodSync } = await import("node:fs");
	const fakePi = join(base, "fake-pi.sh");
	writeFileSync(
		fakePi,
		`#!/bin/bash\nprompt=$(cat)\necho "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"saw: $prompt\\"}],\\"stopReason\\":\\"stop\\"}}"\n`,
		"utf8",
	);
	chmodSync(fakePi, 0o755);
	config.piBin = fakePi;
	const result = await runStep({
		roleName: "worker",
		role: { kind: "pi", model: "m", timeoutMinutes: 5 },
		config,
		runDir: base,
		stepDir,
		stepId: "worker-c1",
		cwd: process.cwd(),
		prompt: "--dangerously-inject -x",
	});
	assert.equal(result.ok, true, result.error);
	assert.match(result.text, /saw: --dangerously-inject -x/, "prompt delivered via stdin verbatim");
	const script = readFileSync(join(stepDir, "run.sh"), "utf8");
	assert.match(script, /< .*prompt\.md/, "pi prompt must use stdin redirection");
	cleanupDir(base);
});

test("killProcessGroup escalates SIGTERM -> SIGKILL for a TERM-ignoring process", async () => {
	const { killProcessGroup } = await import("../lib/tmux.mjs");
	const { isProcessAlive } = await import("../lib/state-core.mjs");
	const dir = mkdtempSync(join(tmpdir(), "wf-kill-"));
	try {
		const pidFile = join(dir, "step.pid");
		// A detached process group leader that ignores SIGTERM (simulates an agent
		// child that survives SIGHUP/SIGTERM); only SIGKILL can reap it.
		const child = spawn("/bin/bash", ["-c", `echo $$ > ${JSON.stringify(pidFile)}; trap '' TERM; sleep 60`], {
			detached: true,
			stdio: "ignore",
		});
		child.unref();
		const ready = await waitFor(() => existsSync(pidFile), 5000);
		assert.ok(ready, "pid file must appear");
		const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
		assert.ok(pid > 0, "pid must be recorded");

		const t0 = Date.now();
		killProcessGroup(pidFile);
		const elapsed = Date.now() - t0;
		// The spec'd escalation waits through a ~1500ms SIGTERM grace window before SIGKILL.
		assert.ok(elapsed >= 1400, `must honor the SIGTERM grace window (took ${elapsed}ms)`);
		// The process is SIGKILLed; wait for Node to reap it (zombies still answer kill -0).
		const reaped = await waitFor(() => child.exitCode !== null || child.signalCode !== null, 3000);
		assert.ok(reaped, "process must be dead after the SIGTERM -> SIGKILL escalation");
		assert.equal(
			child.signalCode,
			"SIGKILL",
			`expected SIGKILL escalation, got signal=${child.signalCode} code=${child.exitCode}`,
		);
		assert.equal(isProcessAlive(pid), false, "pid must no longer exist once reaped");
	} finally {
		cleanupDir(dir);
	}
});
// ---------------------------------------------------------------------------
// Phase 0 security: env scrubbing in run.sh / direct spawn, dedicated tmux socket
// ---------------------------------------------------------------------------

const SECRETS_TO_SET = {
	AWS_ACCESS_KEY_ID: "aws-key-id-secret",
	AWS_SECRET_ACCESS_KEY: "aws-secret-secret",
	AWS_SESSION_TOKEN: "aws-session-secret",
	AWS_PROFILE: "aws-profile-secret",
	SSH_AUTH_SOCK: "/tmp/fake-agent.sock",
	GITHUB_TOKEN: "ghp_leaked",
	GH_TOKEN: "ghs_leaked",
	NPM_TOKEN: "npm_leaked",
	GOOGLE_APPLICATION_CREDENTIALS: "/tmp/fake-gcp.json",
	AZURE_CLIENT_SECRET: "azure_leaked",
	KUBECONFIG: "/tmp/fake-kubeconfig",
	ANTHROPIC_API_KEY: "keep-llm-key",
};

async function runScrubStep(config, stepDir, envLogPath, tmuxSession) {
	const { runStep } = await loadTs("lib/runner.ts");
	// Fake pi that dumps the relevant env into a log file (read from stdin).
	const { writeFileSync, chmodSync, mkdirSync } = await import("node:fs");
	mkdirSync(stepDir, { recursive: true });
	const fakePi = join(stepDir, "..", "fake-pi.sh");
	writeFileSync(
		fakePi,
		`#!/bin/bash\ncat > /dev/null\n{\n  echo "AWS_ACCESS_KEY_ID=$AWS_ACCESS_KEY_ID"\n  echo "AWS_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY"\n  echo "AWS_SESSION_TOKEN=$AWS_SESSION_TOKEN"\n  echo "AWS_PROFILE=$AWS_PROFILE"\n  echo "SSH_AUTH_SOCK=$SSH_AUTH_SOCK"\n  echo "GITHUB_TOKEN=$GITHUB_TOKEN"\n  echo "GH_TOKEN=$GH_TOKEN"\n  echo "NPM_TOKEN=$NPM_TOKEN"\n  echo "GOOGLE_APPLICATION_CREDENTIALS=$GOOGLE_APPLICATION_CREDENTIALS"\n  echo "AZURE_CLIENT_SECRET=$AZURE_CLIENT_SECRET"\n  echo "KUBECONFIG=$KUBECONFIG"\n  echo "ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY"\n  echo "PI_WORKFLOW_ROLE=$PI_WORKFLOW_ROLE"\n  [ -n "$PATH" ] && echo "PATH_PRESENT=yes"\n  [ -n "$HOME" ] && echo "HOME_PRESENT=yes"\n} > ${JSON.stringify(envLogPath)}\necho '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"stopReason":"stop"}}'\n`,
		"utf8",
	);
	chmodSync(fakePi, 0o755);
	config.piBin = fakePi;
	return runStep({
		roleName: "worker",
		role: { kind: "pi", model: "m", timeoutMinutes: 5 },
		config,
		runDir: join(stepDir, ".."),
		stepDir,
		stepId: "worker-c1",
		cwd: process.cwd(),
		prompt: "test prompt",
		env: { PI_WORKFLOW_ROLE: "worker" },
		tmuxSession,
	});
}

test("runStep direct spawn scrubs secrets but keeps runtime + LLM env vars", async (t) => {
	const saved = {};
	for (const [key, value] of Object.entries(SECRETS_TO_SET)) {
		saved[key] = process.env[key];
		process.env[key] = value;
	}
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	const config = await testConfig();
	config.tmux.enabled = false; // direct spawn path (scrubEnvObject defense in depth)
	config.viewer.authToken = "super-secret-viewer-token";
	const base = mkdtempSync(join(tmpdir(), "wf-scrub-"));
	const stepDir = join(base, "step");
	const envLogPath = join(base, "child-env.log");
	const result = await runScrubStep(config, stepDir, envLogPath);
	assert.equal(result.ok, true, result.error);

	const childEnv = readFileSync(envLogPath, "utf8");
	for (const key of [
		"AWS_ACCESS_KEY_ID",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_SESSION_TOKEN",
		"AWS_PROFILE",
		"SSH_AUTH_SOCK",
		"GITHUB_TOKEN",
		"GH_TOKEN",
		"NPM_TOKEN",
		"GOOGLE_APPLICATION_CREDENTIALS",
		"AZURE_CLIENT_SECRET",
		"KUBECONFIG",
	]) {
		const line = childEnv.split("\n").find((l) => l.startsWith(`${key}=`));
		assert.ok(line, `${key} must still be reported`);
		assert.equal(line.split("=").slice(1).join("="), "", `${key} must be unset in the child env`);
	}
	assert.match(childEnv, /ANTHROPIC_API_KEY=keep-llm-key/, "LLM provider keys are deliberately preserved");
	assert.match(childEnv, /PI_WORKFLOW_ROLE=worker/, "explicit step env exports survive the scrub");
	assert.match(childEnv, /PATH_PRESENT=yes/);
	assert.match(childEnv, /HOME_PRESENT=yes/);

	// run.sh: scrub block present BEFORE export PATH / env exports; viewer token redacted.
	const script = readFileSync(join(stepDir, "run.sh"), "utf8");
	assert.match(script, /# Scrub sensitive environment variables inherited from shell\/tmux server/);
	const unsetIdx = script.indexOf("unset SSH_AUTH_SOCK");
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal bash parameter-expansion text "${!AWS_@}" is exactly what must be searched for.
	const prefixLoopIdx = script.indexOf('"${!AWS_@}"');
	const pathIdx = script.indexOf("export PATH=");
	assert.ok(unsetIdx !== -1 && unsetIdx < pathIdx, "unset block must precede export PATH");
	assert.ok(prefixLoopIdx !== -1 && prefixLoopIdx < pathIdx, "$!PREFIX@ loop must precede export PATH");
	assert.match(script, /\[ -n "\$_v" \] && unset "\$_v"/);
	assert.doesNotMatch(script, /super-secret-viewer-token/, "viewer.authToken must never reach run.sh");

	// safeJsonConfigForEnv redaction (what PI_WORKFLOW_CONFIG_JSON carries).
	const { safeJsonConfigForEnv } = await import("../lib/config-core.mjs");
	assert.ok(!safeJsonConfigForEnv(config).includes("super-secret-viewer-token"));
	cleanupDir(base);
});

test("runStep tmux path scrubs secrets inherited from the tmux server and keeps $TMUX on choregos", async (t) => {
	const saved = {};
	for (const [key, value] of Object.entries(SECRETS_TO_SET)) {
		saved[key] = process.env[key];
		process.env[key] = value;
	}
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	const { isolatedTmuxEnv } = await import("./helpers.mjs");
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	// Seed the isolated tmux SERVER with leaked secrets in its global env:
	// every pane (including production-launched ones on -L choregos) inherits them.
	const seed = spawnSync("tmux", ["-S", tmuxEnv.sock, "new-session", "-d", "-s", "seed-env", "sleep 60"], {
		env: { ...tmuxEnv.env, AWS_SECRET_ACCESS_KEY: "leaked", SSH_AUTH_SOCK: "/tmp/fake.sock", GH_TOKEN: "ghp_leaked" },
		encoding: "utf8",
	});
	assert.equal(seed.status, 0, seed.stderr);

	const config = await testConfig();
	config.tmux.enabled = true;
	const base = mkdtempSync(join(tmpdir(), "wf-scrub-tmux-"));
	const stepDir = join(base, "step");
	const envLogPath = join(base, "pane-env.log");
	const result = await runScrubStep(config, stepDir, envLogPath, "cg-scrub-tmux");
	assert.equal(result.ok, true, result.error);

	const paneEnv = readFileSync(envLogPath, "utf8");
	for (const key of ["AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK", "GH_TOKEN"]) {
		const line = paneEnv.split("\n").find((l) => l.startsWith(`${key}=`));
		assert.ok(line, `${key} must still be reported`);
		assert.equal(line.split("=").slice(1).join("="), "", `${key} must be scrubbed inside the tmux pane too`);
	}
	assert.match(paneEnv, /ANTHROPIC_API_KEY=keep-llm-key/);
	// run.sh must NOT unset TMUX: inside the pane it still points at the
	// dedicated choregos socket (unsetting would fall back to default).
	const script = readFileSync(join(stepDir, "run.sh"), "utf8");
	assert.doesNotMatch(script, /unset[^\n]*\bTMUX\b(?!_TMPDIR)/);
	cleanupDir(base);
});

test("runStep (tmux) and workflowStatus route every tmux call through -L choregos", async () => {
	const { runStep } = await loadTs("lib/runner.ts");
	const dir = mkdtempSync(join(tmpdir(), "wf-socketlog-"));
	const logPath = join(dir, "tmux.log");
	const fakeTmux = join(dir, "fake-tmux.sh");
	writeFileSync(
		fakeTmux,
		`#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nsub="$1"; [ "$1" = "-L" ] && sub="$3"\ncase "$sub" in\n  has-session) exit 1 ;;\n  new-session|new-window) printf '@9\\t%%9\\n' ;;\n  list-panes) printf '%%9\\t1\\n' ;; # dead pane: ends the step quickly\n  *) exit 0 ;;\nesac\n`,
		"utf8",
	);
	const { chmodSync } = await import("node:fs");
	chmodSync(fakeTmux, 0o755);

	const config = await testConfig();
	config.tmux.enabled = true;
	config.tmuxBin = fakeTmux;
	// The fake tmux never executes the step script, so `agy` is only looked up to
	// build the command: supply a stub so contributors without agy installed can
	// still run this tmux-routing test.
	config.agyBin = "/bin/sh";
	const stepDir = join(dir, "step");
	const result = await runStep({
		roleName: "planner",
		role: { kind: "agy", model: "m", timeoutMinutes: 1 },
		config,
		runDir: dir,
		stepDir,
		stepId: "plan-v1",
		cwd: process.cwd(),
		prompt: "test",
		tmuxSession: "cg-socketlog",
	});
	// The fake tmux never executes the step script, so the runner reports the
	// dead-pane teardown; what matters is the recorded argv stream.
	assert.equal(result.ok, false);
	const calls = readFileSync(logPath, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	assert.ok(calls.length > 0, "fake tmux must have been invoked");
	for (const call of calls) {
		assert.ok(call.startsWith("-L choregos "), `every tmux call must start with -L choregos: ${call}`);
	}

	// Custom socket config is respected.
	const customConfig = await testConfig();
	customConfig.tmux.enabled = true;
	customConfig.tmuxBin = fakeTmux;
	customConfig.tmux.socket = "custom-sock";
	customConfig.agyBin = "/bin/sh";
	writeFileSync(logPath, "", "utf8");
	await runStep({
		roleName: "planner",
		role: { kind: "agy", model: "m", timeoutMinutes: 1 },
		config: customConfig,
		runDir: dir,
		stepDir: join(dir, "step2"),
		stepId: "plan-v1",
		cwd: process.cwd(),
		prompt: "test",
		tmuxSession: "cg-socketlog2",
	});
	const customCalls = readFileSync(logPath, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	assert.ok(customCalls.length > 0);
	for (const call of customCalls) {
		assert.ok(call.startsWith("-L custom-sock "), `custom tmux.socket must be respected: ${call}`);
	}

	// workflowStatus list-windows also goes through tmuxRun (-L <socket>).
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");
	writeFileSync(logPath, "", "utf8");
	await stateMod.createRun(dir, config, "socket test", "sock-1");
	const status = await wf.workflowStatus({ config, cwd: dir, runId: "sock-1" });
	assert.equal(status.found, true);
	const statusCalls = readFileSync(logPath, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	assert.ok(
		statusCalls.some((c) => c.startsWith("-L choregos list-windows")),
		`workflowStatus must use -L choregos: ${JSON.stringify(statusCalls)}`,
	);
	assert.match(status.text, /tmux -L choregos attach -t '=cg-sock-1'/);
	cleanupDir(dir);
});
