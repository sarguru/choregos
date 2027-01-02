/**
 * Web viewer tests (spec scenarios 8 & 9):
 * - Discovery health classification with a MOCKED tmux inventory (no real tmux).
 * - Server security on an ephemeral localhost bind (CSRF/Host/traversal/tmux scope)
 *   and on a simulated non-localhost (Tailscale) bind with mandatory token auth.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { request as nodeRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { defaultConfig } from "../lib/config-core.mjs";
import { discoverWorkflows } from "../web/discovery.mjs";
import { createViewerServer } from "../web/server.mjs";
import { cleanupDir, httpRequest, makeTempDir } from "./helpers.mjs";

function iso(msAgo) {
	return new Date(Date.now() - msAgo).toISOString();
}

function makeRun(runsRootDir, projectKey, runId, statePatch) {
	const runDir = join(runsRootDir, projectKey, runId);
	mkdirSync(runDir, { recursive: true });
	const now = new Date().toISOString();
	const state = {
		version: 1,
		runId,
		task: `fixture ${runId}`,
		cwd: "/tmp/fake-project",
		createdAt: now,
		updatedAt: now,
		planRevision: 0,
		auditCycles: 0,
		workerCycles: 0,
		workerRestarts: 0,
		...statePatch,
	};
	writeFileSync(join(runDir, "state.json"), JSON.stringify(state, null, 2));
	return runDir;
}

function makeStep(runDir, stepId, patch = {}) {
	const stepDir = join(runDir, "steps", stepId);
	mkdirSync(stepDir, { recursive: true });
	writeFileSync(
		join(stepDir, "step.json"),
		JSON.stringify(
			{
				stepId,
				status: "running",
				roleName: patch.roleName ?? "worker",
				model: "test-model",
				startedAt: patch.startedAt ?? new Date().toISOString(),
				timeoutMinutes: 30,
				tmuxWindowId: patch.tmuxWindowId,
			},
			null,
			2,
		),
	);
	return stepDir;
}

function pane(sessionName, windowId, paneDead) {
	return {
		sessionName,
		windowId,
		paneId: `%${windowId.slice(1)}`,
		paneDead,
		panePid: 424242,
		panePath: "/tmp",
		windowActive: false,
	};
}

test("discovery classifies stuck/needs_input/running/done and sorts by triage urgency", async (t) => {
	const base = makeTempDir("wf-web-disc-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	// 1. Dead orchestrator while awaiting_plan_approval -> stuck (dead-orch first).
	makeRun(runs, "proj-aaaa1111", "run-deadorch", {
		phase: "awaiting_plan_approval",
		updatedAt: iso(30 * 60_000),
		orchestrator: { pid: -1, tmuxSession: "orch-run-deadorch", launchMode: "detached" },
	});

	// 2. Dead worker pane while implementing -> stuck (pane dead, no exit.code).
	const r2 = makeRun(runs, "proj-bbbb2222", "run-deadpane", {
		phase: "implementing",
		tmuxSession: "wf-run-deadpane",
		orchestrator: { pid: -1, tmuxSession: "orch-run-deadpane", tmuxWindowId: "@8", launchMode: "detached" },
		activeStep: {
			stepId: "worker-c1",
			roleName: "worker",
			model: "test-model",
			stepDir: join(runs, "proj-bbbb2222", "run-deadpane", "steps", "worker-c1"),
			startedAt: iso(60_000),
			timeoutMinutes: 30,
			tmuxSession: "wf-run-deadpane",
			tmuxWindowId: "@9",
		},
	});
	makeStep(r2, "worker-c1", { roleName: "worker", tmuxWindowId: "@9" });

	// 3. Silent planning step (last log activity 5m ago >= 180s threshold) -> stuck.
	const r3 = makeRun(runs, "proj-cccc3333", "run-silent", {
		phase: "planning",
		tmuxSession: "wf-run-silent",
		orchestrator: { pid: -1, tmuxSession: "orch-run-silent", tmuxWindowId: "@6", launchMode: "detached" },
		activeStep: {
			stepId: "plan-v2",
			roleName: "planner",
			model: "test-model",
			stepDir: join(runs, "proj-cccc3333", "run-silent", "steps", "plan-v2"),
			startedAt: iso(10 * 60_000),
			timeoutMinutes: 30,
			tmuxSession: "wf-run-silent",
			tmuxWindowId: "@7",
		},
	});
	const stepDir3 = makeStep(r3, "plan-v2", { roleName: "planner", tmuxWindowId: "@7", startedAt: iso(10 * 60_000) });
	const log3 = join(stepDir3, "progress.log");
	writeFileSync(log3, "planner researching the repo...\n");
	const oldTime = new Date(Date.now() - 5 * 60_000);
	utimesSync(log3, oldTime, oldTime);

	// 4. Live orchestrator awaiting plan approval -> needs_input (orchestrator primary target).
	makeRun(runs, "proj-dddd4444", "run-approval", {
		phase: "awaiting_plan_approval",
		updatedAt: iso(2 * 3600_000),
		orchestrator: { pid: -1, tmuxSession: "orch-run-approval", tmuxWindowId: "@10", launchMode: "detached" },
	});

	// 5. Live orchestrator + live active step -> running (subagent primary target).
	const r5 = makeRun(runs, "proj-eeee5555", "run-active", {
		phase: "implementing",
		tmuxSession: "wf-run-active",
		orchestrator: { pid: -1, tmuxSession: "orch-run-active", tmuxWindowId: "@4", launchMode: "detached" },
		activeStep: {
			stepId: "worker-c1",
			roleName: "worker",
			model: "test-model",
			stepDir: join(runs, "proj-eeee5555", "run-active", "steps", "worker-c1"),
			startedAt: new Date().toISOString(),
			timeoutMinutes: 30,
			tmuxSession: "wf-run-active",
			tmuxWindowId: "@5",
		},
	});
	const stepDir5 = makeStep(r5, "worker-c1", { roleName: "worker", tmuxWindowId: "@5" });
	writeFileSync(join(stepDir5, "progress.log"), "worker editing files...\n");

	// 6. done with a lingering orchestrator tmux session.
	makeRun(runs, "proj-ffff6666", "run-done", {
		phase: "done",
		tmuxSession: "wf-run-done",
		orchestrator: { pid: -1, tmuxSession: "orch-run-done", launchMode: "detached" },
	});

	const inventory = {
		available: true,
		sessions: [
			{ sessionId: "$1", name: "orch-run-deadorch" },
			{ sessionId: "$2", name: "wf-run-deadpane" },
			{ sessionId: "$3", name: "orch-run-deadpane" },
			{ sessionId: "$4", name: "wf-run-silent" },
			{ sessionId: "$5", name: "orch-run-silent" },
			{ sessionId: "$6", name: "orch-run-approval" },
			{ sessionId: "$7", name: "wf-run-active" },
			{ sessionId: "$8", name: "orch-run-active" },
			{ sessionId: "$9", name: "orch-run-done" },
			{ sessionId: "$A", name: "orch-orphan-9" }, // unlinked orphan
		],
		windows: [],
		panes: [
			pane("orch-run-deadpane", "@8", false), // f2 orchestrator alive
			pane("wf-run-deadpane", "@9", true), // f2 worker pane DEAD
			pane("orch-run-silent", "@6", false), // f3 orchestrator alive
			pane("wf-run-silent", "@7", false), // f3 planner pane alive (but silent)
			pane("orch-run-approval", "@10", false), // f4 orchestrator alive
			pane("orch-run-active", "@4", false), // f5 orchestrator alive
			pane("wf-run-active", "@5", false), // f5 worker pane alive
		],
		clients: [],
	};

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	const snapshot = await discoverWorkflows({ config, inventory });

	const order = snapshot.runs.map((r) => `${r.runId}:${r.health}`);
	assert.deepEqual(order, [
		"run-deadorch:stuck",
		"run-silent:stuck",
		"run-deadpane:stuck",
		"run-approval:needs_input",
		"run-active:running",
		"run-done:done",
	]);

	const byId = Object.fromEntries(snapshot.runs.map((r) => [r.runId, r]));

	// Dead orchestrator: stuck + resumable, with the exact reason.
	assert.equal(byId["run-deadorch"].orchestratorAlive, false);
	assert.equal(byId["run-deadorch"].canResumeOrchestrator, true);
	assert.ok(
		byId["run-deadorch"].reasons.some((r) => /Orchestrator exited\/missing while phase=awaiting_plan_approval/.test(r)),
		`reasons: ${byId["run-deadorch"].reasons.join("; ")}`,
	);

	// Dead pane: stuck on the dead step pane without exit.code.
	assert.ok(
		byId["run-deadpane"].reasons.some((r) => /Active step pane \(@9\) missing or dead without exit\.code/.test(r)),
		`reasons: ${byId["run-deadpane"].reasons.join("; ")}`,
	);

	// Silent step: stuck on idle >= stall threshold (180s).
	assert.ok(
		byId["run-silent"].reasons.some((r) => /No activity for \d+s \(threshold 180s\)/.test(r)),
		`reasons: ${byId["run-silent"].reasons.join("; ")}`,
	);

	// needs_input: live orchestrator waiting for approval; primary target = orchestrator.
	assert.equal(byId["run-approval"].orchestratorAlive, true);
	assert.equal(byId["run-approval"].primaryTmuxTarget, "orch-run-approval");

	// running: primary target = live subagent window; orchestrator one click away.
	assert.equal(byId["run-active"].primaryTmuxTarget, "wf-run-active:@5");
	assert.equal(byId["run-active"].secondaryTmuxTarget, "orch-run-active");

	// done with lingering tmux.
	assert.equal(byId["run-done"].lingeringTmux, true);

	// Unlinked orphan tmux session surfaced.
	assert.ok(
		snapshot.unlinkedSessions.some((s) => s.name === "orch-orphan-9"),
		"orphan session must be surfaced",
	);
});

test("inline-mode runs are never classified as stuck/dead-orchestrator", async (t) => {
	const base = makeTempDir("wf-web-inline-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const r1 = makeRun(runs, "proj-9999aaaa", "run-inline-active", {
		phase: "implementing",
		tmuxSession: "wf-run-inline-active",
		orchestrator: { pid: -1, tmuxSession: "orch-run-inline-active", launchMode: "inline" },
		activeStep: {
			stepId: "worker-c1",
			roleName: "worker",
			model: "test-model",
			stepDir: join(runs, "proj-9999aaaa", "run-inline-active", "steps", "worker-c1"),
			startedAt: new Date().toISOString(),
			timeoutMinutes: 30,
			tmuxSession: "wf-run-inline-active",
			tmuxWindowId: "@21",
		},
	});
	const stepDir = makeStep(r1, "worker-c1", { roleName: "worker", tmuxWindowId: "@21" });
	writeFileSync(join(stepDir, "progress.log"), "worker working...\n");

	const inventory = {
		available: true,
		sessions: [{ sessionId: "$1", name: "wf-run-inline-active" }],
		windows: [],
		panes: [pane("wf-run-inline-active", "@21", false)],
		clients: [],
	};

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	const snapshot = await discoverWorkflows({ config, inventory });
	const run = snapshot.runs.find((r) => r.runId === "run-inline-active");
	assert.ok(run, "inline run must be discovered");
	assert.notEqual(run.health, "stuck", `inline run must not be stuck: ${run.reasons.join("; ")}`);
	assert.equal(run.health, "running");
	assert.equal(run.canResumeOrchestrator, false, "inline runs must never offer an orchestrator resume");
});

test("server security on localhost bind: token, Origin, Host, traversal, tmux scope", async (t) => {
	const base = makeTempDir("wf-web-server-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	const runDir = makeRun(runs, "proj-1111aaaa", "run-x", { phase: "awaiting_plan_approval" });
	writeFileSync(join(runDir, "task.md"), "# Task\n\nhello artifact\n");

	const config = defaultConfig();
	config.workflow.runsDir = runs;

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());
	const port = info.port;
	const token = viewer.token;

	// Open GET endpoints on localhost with a valid Host.
	assert.equal((await httpRequest(port, "/api/health")).status, 200);
	assert.equal((await httpRequest(port, "/api/workflows")).status, 200);

	// Mutation without X-WF-Token -> 403.
	assert.equal(
		(await httpRequest(port, "/api/tmux/send", { method: "POST", body: { target: "wf-run-x:@1", text: "hi" } })).status,
		403,
	);

	// Mutation with token but foreign Origin -> 403.
	assert.equal(
		(
			await httpRequest(port, "/api/tmux/send", {
				method: "POST",
				headers: { "X-WF-Token": token, Origin: "http://evil.example.com" },
				body: { target: "wf-run-x:@1", text: "hi" },
			})
		).status,
		403,
	);

	// Bad Host header -> 403 (DNS-rebinding protection).
	assert.equal((await httpRequest(port, "/api/workflows", { headers: { Host: "evil.example.com" } })).status, 403);

	// Artifact path traversal -> 403 (relative escape and absolute path).
	assert.equal(
		(
			await httpRequest(
				port,
				"/api/workflows/proj-1111aaaa/run-x/artifact?path=../../../../../../../../../../etc/passwd",
			)
		).status,
		403,
	);
	assert.equal((await httpRequest(port, "/api/workflows/proj-1111aaaa/run-x/artifact?path=/etc/passwd")).status, 403);

	// Valid artifact read -> 200.
	const artifact = await httpRequest(port, "/api/workflows/proj-1111aaaa/run-x/artifact?path=task.md");
	assert.equal(artifact.status, 200);
	assert.match(JSON.parse(artifact.body).content, /hello artifact/);

	// Non-workflow tmux session mutations -> 403 (send + kill).
	assert.equal(
		(
			await httpRequest(port, "/api/tmux/send", {
				method: "POST",
				headers: { "X-WF-Token": token },
				body: { target: "personal-dev:0", text: "hi" },
			})
		).status,
		403,
	);
	assert.equal(
		(
			await httpRequest(port, "/api/tmux/kill", {
				method: "POST",
				headers: { "X-WF-Token": token },
				body: { targets: [{ session: "personal-dev" }] },
			})
		).status,
		403,
	);

	// Malformed Host header (space) -> 400, and the server process stays alive.
	const malformed = await rawRequest(
		port,
		"GET /api/workflows HTTP/1.1\r\nHost: evil example.com\r\nConnection: close\r\n\r\n",
	);
	assert.equal(malformed.status, 400);
	assert.equal((await httpRequest(port, "/api/health")).status, 200, "server must survive a malformed Host header");

	// SSE stream opens with the correct content type.
	const sse = await openSse(port, "/api/events");
	assert.equal(sse.status, 200);
	assert.match(String(sse.headers["content-type"] ?? ""), /text\/event-stream/);
	sse.res.destroy();

	// Phase 0: unauthenticated localhost GET / is a read-only dashboard and must
	// NEVER embed the server token; authenticated GET / does (safely escaped).
	const dashAnon = await httpRequest(port, "/");
	assert.equal(dashAnon.status, 200);
	assert.ok(!dashAnon.body.includes(token), "unauthenticated localhost dashboard must NOT leak the token");
	assert.match(dashAnon.body, /const TOKEN = ""/);
	const dash = await httpRequest(port, "/", { headers: { "X-WF-Token": token } });
	assert.equal(dash.status, 200);
	assert.ok(dash.body.includes(token), "authenticated dashboard must embed the token");

	// Security headers present.
	assert.equal(dash.headers["x-content-type-options"], "nosniff");
	assert.equal(dash.headers["x-frame-options"], "DENY");
	assert.equal(dash.headers["cache-control"], "no-store");
});

test("server security on non-localhost (Tailscale-simulated) bind: mandatory token auth", async (t) => {
	const base = makeTempDir("wf-web-remote-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const config = defaultConfig();
	config.workflow.runsDir = runs;

	const viewer = createViewerServer({
		config,
		host: "100.64.0.9", // simulated Tailscale IP
		port: 0,
		bindHost: "127.0.0.1", // actually bind loopback for the test
		remoteMode: true,
		allowedHosts: ["100.64.0.9"],
	});
	const info = await viewer.start();
	t.after(() => viewer.stop());
	const port = info.port;
	const token = viewer.token;

	// Health is always open.
	assert.equal((await httpRequest(port, "/api/health")).status, 200);

	// Unauthenticated requests -> 401 (Host 127.0.0.1:port allowed via bindHost).
	assert.equal((await httpRequest(port, "/")).status, 401);
	assert.equal((await httpRequest(port, "/api/workflows")).status, 401);

	// Bad Host -> 403 even with a valid token (Host check precedes auth).
	assert.equal(
		(await httpRequest(port, "/api/workflows", { headers: { Host: "evil.example.com", "X-WF-Token": token } })).status,
		403,
	);

	// Configured Tailscale host passes the Host check but still requires auth.
	assert.equal((await httpRequest(port, "/api/workflows", { headers: { Host: `100.64.0.9:${port}` } })).status, 401);

	// ?token= bootstraps: 302 to / + HttpOnly SameSite=Strict cookie.
	const bootstrap = await httpRequest(port, `/?token=${encodeURIComponent(token)}`);
	assert.equal(bootstrap.status, 302);
	assert.equal(bootstrap.headers.location, "/");
	const cookie = String(bootstrap.headers["set-cookie"] ?? "");
	assert.match(cookie, /wf_token=/);
	assert.match(cookie, /HttpOnly/);
	assert.match(cookie, /SameSite=Strict/);

	// Invalid token -> 401.
	assert.equal((await httpRequest(port, "/?token=deadbeef")).status, 401);

	// ?token= bootstraps ONLY on GET /; other endpoints require header/cookie auth.
	assert.equal((await httpRequest(port, `/api/workflows?token=${encodeURIComponent(token)}`)).status, 401);

	// Bearer / X-WF-Token / cookie all authenticate.
	assert.equal(
		(await httpRequest(port, "/api/workflows", { headers: { Authorization: `Bearer ${token}` } })).status,
		200,
	);
	assert.equal((await httpRequest(port, "/api/workflows", { headers: { "X-WF-Token": token } })).status, 200);
	const cookieValue = cookie.split(";")[0];
	assert.equal((await httpRequest(port, "/api/workflows", { headers: { Cookie: cookieValue } })).status, 200);

	// Authenticated dashboard embeds the token for X-WF-Token fetches.
	const dash = await httpRequest(port, "/", { headers: { Cookie: cookieValue } });
	assert.equal(dash.status, 200);
	assert.ok(dash.body.includes(token));
});

function openSse(port, path) {
	return new Promise((resolvePromise, rejectPromise) => {
		const req = nodeRequest({ host: "127.0.0.1", port, path }, (res) => {
			resolvePromise({ status: res.statusCode, headers: res.headers, res });
		});
		req.on("error", rejectPromise);
		req.end();
	});
}

/** Raw-socket HTTP request (allows Host headers Node's client would normalize). */
function rawRequest(port, raw) {
	return new Promise((resolvePromise, rejectPromise) => {
		const socket = netConnect({ host: "127.0.0.1", port }, () => socket.write(raw));
		let data = "";
		socket.on("data", (d) => (data += d));
		socket.on("close", () => {
			const m = data.match(/^HTTP\/\d\.\d (\d{3})/);
			resolvePromise({ status: m ? Number.parseInt(m[1], 10) : 0, body: data });
		});
		socket.on("error", rejectPromise);
		setTimeout(() => socket.destroy(), 5000).unref?.();
	});
}
test("web/ui.html module script passes node --check (no syntax errors)", async () => {
	const { readFileSync, writeFileSync } = await import("node:fs");
	const { spawnSync } = await import("node:child_process");
	const { EXT_DIR } = await import("./helpers.mjs");
	const html = readFileSync(join(EXT_DIR, "web/ui.html"), "utf8");
	const m = html.match(/<script type="module">([\s\S]*?)<\/script>/);
	assert.ok(m, 'ui.html must contain a <script type="module"> block');
	const dir = makeTempDir("wf-uicheck-");
	const file = join(dir, "ui-script.mjs");
	writeFileSync(file, m[1]);
	const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
	assert.equal(res.status, 0, `ui.html module script must parse: ${res.stderr}`);
	// Intentionally removed worktrees must render "(removed)", never "(missing)".
	const pill = m[1].match(/function workspacePill\([\s\S]*?\n}\/\* |function workspacePill\([\s\S]*?\n\}/);
	assert.ok(pill, "ui.html must render a workspacePill");
	const removedIdx = pill[0].indexOf("ws.removedAt");
	const missingIdx = pill[0].indexOf("ws.exists === false");
	assert.ok(removedIdx !== -1 && missingIdx !== -1, `workspacePill must handle both states: ${pill[0]}`);
	assert.ok(removedIdx < missingIdx, "'(removed)' must be checked BEFORE '(missing)'");
	cleanupDir(dir);
});

test("tmux session tags are per-session: personal sessions never inherit @wf_role and get 403", async (t) => {
	const { isolatedTmuxEnv } = await import("./helpers.mjs");
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	const base = makeTempDir("wf-tagiso-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	const runDir = makeRun(runs, "proj-1111aaaa", "run-x", { phase: "awaiting_plan_approval" });
	writeFileSync(join(runDir, "task.md"), "# Task\n\ntag isolation\n");

	// A personal session and a workflow session on the SAME isolated server.
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "personal-dev", "sleep 60"]).status, 0);
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "wf-run-x", "sleep 60"]).status, 0);

	const { tagTmuxSession } = await import("../lib/tmux.mjs");
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	// Production tmux calls inherit process.env; isolatedTmuxEnv pointed
	// TMUX_TMPDIR at the private server.
	tagTmuxSession(config, "wf-run-x", { "@wf_role": "run", "@wf_run_id": "run-x" });

	const listing = tmuxEnv.tmux(["list-sessions", "-F", "#{session_name}\t#{@wf_role}"]).stdout;
	const personalLine = listing.split("\n").find((l) => l.startsWith("personal-dev\t"));
	const wfLine = listing.split("\n").find((l) => l.startsWith("wf-run-x\t"));
	assert.ok(personalLine, "personal session must exist");
	assert.equal(
		personalLine.split("\t")[1] ?? "",
		"",
		"personal session must NOT inherit @wf_role (no server-option leak)",
	);
	assert.equal(wfLine.split("\t")[1], "run", "workflow session must carry its per-session @wf_role tag");

	// The viewer rejects mutations against the untagged personal session.
	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());
	const sendRes = await httpRequest(info.port, "/api/tmux/send", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { target: "personal-dev:0", text: "hi" },
	});
	assert.equal(sendRes.status, 403);
	const killRes = await httpRequest(info.port, "/api/tmux/kill", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { targets: [{ session: "personal-dev" }] },
	});
	assert.equal(killRes.status, 403);
});

test("/api/tmux/kill stepPidPath containment: only step.pid/orch.pid inside runsRoot", async (t) => {
	const base = makeTempDir("wf-killpid-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	makeRun(runs, "proj-1111aaaa", "run-x", { phase: "implementing" });
	// A real step.pid inside the runs root (dead PID from a short-lived child).
	const { spawnSync } = await import("node:child_process");
	const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
	const stepDir = join(runs, "proj-1111aaaa", "run-x", "workers", "cycle-1");
	mkdirSync(stepDir, { recursive: true });
	const goodPidPath = join(stepDir, "step.pid");
	writeFileSync(goodPidPath, String(deadPid));
	// A step.pid OUTSIDE the runs root and a wrong-basename file inside it.
	const outsideDir = makeTempDir("wf-outside-");
	t.after(() => cleanupDir(outsideDir));
	const outsidePidPath = join(outsideDir, "step.pid");
	writeFileSync(outsidePidPath, String(deadPid));
	const wrongName = join(runs, "proj-1111aaaa", "run-x", "other.pid");
	writeFileSync(wrongName, String(deadPid));

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// step.pid outside runsRoot -> 403.
	assert.equal(
		(
			await httpRequest(info.port, "/api/tmux/kill", {
				method: "POST",
				headers: { "X-WF-Token": viewer.token },
				body: { targets: [{ session: "cg-run-x", stepPidPath: outsidePidPath }] },
			})
		).status,
		403,
	);
	// Wrong basename inside runsRoot -> 403.
	assert.equal(
		(
			await httpRequest(info.port, "/api/tmux/kill", {
				method: "POST",
				headers: { "X-WF-Token": viewer.token },
				body: { targets: [{ session: "cg-run-x", stepPidPath: wrongName }] },
			})
		).status,
		403,
	);
	// Nonexistent path -> 403.
	assert.equal(
		(
			await httpRequest(info.port, "/api/tmux/kill", {
				method: "POST",
				headers: { "X-WF-Token": viewer.token },
				body: { targets: [{ session: "cg-run-x", stepPidPath: join(runs, "proj-1111aaaa", "run-x", "missing.pid") }] },
			})
		).status,
		403,
	);
	// Valid step.pid inside runsRoot -> accepted (200).
	const ok = await httpRequest(info.port, "/api/tmux/kill", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { targets: [{ session: "cg-run-x", stepPidPath: goodPidPath }] },
	});
	assert.equal(ok.status, 200);
});

test("SSE: newly connected clients immediately receive the current snapshot", async (t) => {
	const base = makeTempDir("wf-sse-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	makeRun(runs, "proj-1111aaaa", "run-x", { phase: "awaiting_plan_approval" });

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// Client 1 connects and consumes the first snapshot (populating the dedupe key).
	const sse1 = await openSse(info.port, "/api/events");
	assert.equal(sse1.status, 200);
	const first = await readSseSnapshot(sse1.res);
	assert.ok(first, "first client must receive a snapshot");
	sse1.res.destroy();

	// Give the server a moment, then connect client 2: even though the state is
	// unchanged (generatedAt excluded from the diff key), client 2 must still get
	// the current snapshot directly instead of waiting for a state change.
	await new Promise((r) => setTimeout(r, 300));
	const sse2 = await openSse(info.port, "/api/events");
	assert.equal(sse2.status, 200);
	// SSE responses must carry the same security headers as every other endpoint.
	assert.equal(sse2.headers["x-content-type-options"], "nosniff");
	assert.equal(sse2.headers["x-frame-options"], "DENY");
	const second = await readSseSnapshot(sse2.res);
	assert.ok(second, "second client must receive the initial snapshot immediately");
	assert.equal(JSON.parse(second).runs.length, 1);
	sse2.res.destroy();
});

/** Read one `event: snapshot` frame from an SSE response stream. */
function readSseSnapshot(res, timeoutMs = 5000) {
	return new Promise((resolvePromise) => {
		let buf = "";
		const timer = setTimeout(() => {
			res.destroy();
			resolvePromise(null);
		}, timeoutMs);
		res.on("data", (chunk) => {
			buf += chunk;
			const m = buf.match(/event: snapshot\ndata: ([^\n]+)\n\n/);
			if (m) {
				clearTimeout(timer);
				resolvePromise(m[1]);
			}
		});
		res.on("error", () => {
			clearTimeout(timer);
			resolvePromise(null);
		});
	});
}

test("allowedHosts bare DNS entries accept Host/Origin with :port (Tailscale POST)", async (t) => {
	const base = makeTempDir("wf-web-allowed-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	makeRun(runs, "proj-2222bbbb", "run-ts", { phase: "auditing" });

	const config = defaultConfig();
	config.workflow.runsDir = runs;

	const viewer = createViewerServer({
		config,
		host: "my-machine.tailnet-1234.ts.net", // bare DNS name (no :port) in config
		port: 0,
		bindHost: "127.0.0.1", // actually bind loopback for the test
		remoteMode: true,
		allowedHosts: ["my-machine.tailnet-1234.ts.net"],
	});
	const info = await viewer.start();
	t.after(() => viewer.stop());
	const port = info.port;
	const token = viewer.token;

	// Authenticated POST with BOTH Host and Origin set to the bare allowedHosts
	// DNS name (+ port): browsers send `Origin: http://<host>:<port>`, so the
	// port-suffixed form must be in the allowed set (regression: 403 foreign Origin).
	const ok = await httpRequest(port, "/api/workflows/proj-2222bbbb/run-ts/recover", {
		method: "POST",
		headers: {
			Host: `my-machine.tailnet-1234.ts.net:${port}`,
			Origin: `http://my-machine.tailnet-1234.ts.net:${port}`,
			"X-WF-Token": token,
		},
		body: {},
	});
	assert.equal(ok.status, 200, `authenticated POST via bare allowedHost must succeed: ${ok.body}`);
	assert.equal(JSON.parse(ok.body).phase, "implemented");

	// Foreign Origin still rejected even with a valid token.
	const foreign = await httpRequest(port, "/api/workflows/proj-2222bbbb/run-ts/recover", {
		method: "POST",
		headers: { Host: `my-machine.tailnet-1234.ts.net:${port}`, Origin: "http://evil.example.com", "X-WF-Token": token },
		body: {},
	});
	assert.equal(foreign.status, 403);

	// Bare Host without port also passes the HOST check (401 = auth required,
	// not 403 = host rejected); with the token it succeeds.
	assert.equal(
		(await httpRequest(port, "/api/workflows", { headers: { Host: "my-machine.tailnet-1234.ts.net" } })).status,
		401,
	);
	assert.equal(
		(
			await httpRequest(port, "/api/workflows", {
				headers: { Host: "my-machine.tailnet-1234.ts.net", "X-WF-Token": token },
			})
		).status,
		200,
	);

	// Unrelated host with port is still rejected (no wildcard port acceptance).
	assert.equal(
		(await httpRequest(port, "/api/workflows", { headers: { Host: `evil.example.com:${port}`, "X-WF-Token": token } }))
			.status,
		403,
	);
});

test("custom authToken containing $' and </script> is safely embedded in the dashboard", async (t) => {
	const base = makeTempDir("wf-web-token-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const config = defaultConfig();
	config.workflow.runsDir = runs;

	// A nasty token: `$'` is a String.replace replacement pattern (would inject
	// the post-match HTML) and `</script>` would break out of the script tag.
	const nastyToken = "tok$'&en</script><script>alert(1)</script>";
	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0, authToken: nastyToken });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// Phase 0: unauthenticated GET / must not leak the token at all.
	const anon = await httpRequest(info.port, "/");
	assert.equal(anon.status, 200);
	assert.ok(!anon.body.includes(nastyToken), "unauthenticated dashboard must not contain the token");
	assert.ok(!anon.body.includes("tok$'&en"), "unauthenticated dashboard must not contain any part of the token");

	// Authenticated GET / embeds it safely.
	const dash = await httpRequest(info.port, "/", { headers: { "X-WF-Token": nastyToken } });
	assert.equal(dash.status, 200);
	// The RAW token (with a literal </script>) must never appear in the HTML...
	assert.ok(!dash.body.includes("tok$'&en</script>"), "raw token must not break out of the script tag");
	// ...instead "<" is escaped as < and $-patterns are not interpreted.
	assert.ok(dash.body.includes("tok$'&en\\u003c/script"), "token must be embedded with < escaped as \\u003c");

	// The served dashboard script still parses cleanly with the nasty token.
	const { spawnSync } = await import("node:child_process");
	const m = dash.body.match(/<script type="module">([\s\S]*?)<\/script>/);
	assert.ok(m, "dashboard must contain a module script");
	const dir = makeTempDir("wf-uicheck-");
	t.after(() => cleanupDir(dir));
	const file = join(dir, "ui-script.mjs");
	writeFileSync(file, m[1]);
	const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
	assert.equal(res.status, 0, `dashboard script must parse with the nasty token: ${res.stderr}`);

	// The raw token still authenticates mutations (header compare is on the raw value).
	assert.equal((await httpRequest(info.port, "/api/workflows", { headers: { "X-WF-Token": nastyToken } })).status, 200);
});

test("discovery scopes step pane lookup to the run's tmux session (recycled @N)", async (t) => {
	const base = makeTempDir("wf-disc-scope-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	await makeRun(runs, "proj-3333cccc", "run-recycle", {
		phase: "implementing",
		tmuxSession: "wf-run-recycle",
		activeStep: {
			stepId: "worker-c1",
			roleName: "worker",
			model: "test-model",
			stepDir: join(runs, "proj-3333cccc", "run-recycle", "workers", "cycle-1"),
			startedAt: new Date().toISOString(),
			timeoutMinutes: 45,
			deadlineAt: new Date(Date.now() + 60_000).toISOString(),
			tmuxSession: "wf-run-recycle",
			tmuxWindowId: "@1",
		},
	});

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	// The @1 window id was RECYCLED: it now belongs to an unrelated personal
	// session, not the run's wf-run-recycle session.
	const inventory = {
		available: true,
		sessions: [{ sessionId: "$1", name: "personal-dev" }],
		windows: [],
		panes: [pane("personal-dev", "@1", false)],
		clients: [],
	};

	const snapshot = await discoverWorkflows({ config, inventory });
	const run = snapshot.runs.find((r) => r.runId === "run-recycle");
	assert.ok(run, "run must be discovered");
	// The personal session's pane must NOT be attributed to this run: the step
	// pane is missing => stuck (not "running" with a foreign-session target).
	assert.equal(run.health, "stuck", `reasons: ${run.reasons.join("; ")}`);
	assert.ok(
		run.reasons.some((r) => /missing or dead/.test(r)),
		`reasons: ${run.reasons.join("; ")}`,
	);
	assert.notEqual(run.primaryTmuxTarget, "personal-dev:@1", "must never target a foreign personal session");
});

// ---------------------------------------------------------------------------
// Phase 0 security: mutation auth hardening (localhost + remoteMode)
// ---------------------------------------------------------------------------

test("Phase 0: localhost mutations require explicit header token; cookie bootstrap works; GET / never leaks the token", async (t) => {
	const base = makeTempDir("wf-web-auth-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	makeRun(runs, "proj-1111aaaa", "run-audit", { phase: "auditing" });
	makeRun(runs, "proj-1111aaaa", "run-abort", { phase: "implementing" });

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());
	const port = info.port;
	const token = viewer.token;

	// (a) Unauthenticated POST with NO Origin header -> 403 on every mutation.
	for (const [path, body] of [
		["/api/tmux/send", { target: "cg-run-abort:@1", text: "hi" }],
		["/api/tmux/open", { session: "cg-run-abort" }],
		["/api/tmux/kill", { targets: [{ session: "cg-run-abort" }] }],
		["/api/workflows/proj-1111aaaa/run-abort/recover", {}],
		["/api/workflows/proj-1111aaaa/run-abort/abort", {}],
		["/api/workflows/proj-1111aaaa/run-audit/resume-orchestrator", {}],
	]) {
		const res = await httpRequest(port, path, { method: "POST", body });
		assert.equal(res.status, 403, `unauthenticated POST ${path} must be 403 (got ${res.status})`);
	}

	// (b) GET / without auth: read-only 200, token never embedded.
	const anon = await httpRequest(port, "/");
	assert.equal(anon.status, 200);
	assert.ok(!anon.body.includes(token), "unauthenticated GET / must not leak the token");

	// (c) Cookie bootstrap on localhost: 302 + HttpOnly SameSite=Strict cookie,
	// then GET / WITH the cookie embeds the token.
	const bootstrap = await httpRequest(port, `/?token=${encodeURIComponent(token)}`);
	assert.equal(bootstrap.status, 302);
	assert.equal(bootstrap.headers.location, "/");
	const cookie = String(bootstrap.headers["set-cookie"] ?? "");
	assert.match(cookie, /wf_token=/);
	assert.match(cookie, /HttpOnly/);
	assert.match(cookie, /SameSite=Strict/);
	assert.equal(bootstrap.headers["cache-control"], "no-store");
	const cookieValue = cookie.split(";")[0];
	const dashCookie = await httpRequest(port, "/", { headers: { Cookie: cookieValue } });
	assert.equal(dashCookie.status, 200);
	assert.ok(dashCookie.body.includes(token), "cookie-authenticated GET / must embed the token");
	// Non-GET ?token= never bootstraps.
	assert.equal(
		(await httpRequest(port, `/?token=${encodeURIComponent(token)}`, { method: "POST", body: {} })).status,
		403,
	);
	// Invalid token bootstrap -> 401.
	assert.equal((await httpRequest(port, "/?token=zzzz")).status, 401);

	// (d) Cookie-only POST (valid wf_token cookie, NO header token, no Origin) -> 403.
	const cookieOnly = await httpRequest(port, "/api/workflows/proj-1111aaaa/run-abort/recover", {
		method: "POST",
		headers: { Cookie: cookieValue },
		body: {},
	});
	assert.equal(cookieOnly.status, 403, "cookie-only mutation must be rejected (CSRF/absent-Origin replay)");
	// ...with a same-origin header it is STILL rejected (header token required).
	const cookieOnlyOrigin = await httpRequest(port, "/api/workflows/proj-1111aaaa/run-abort/recover", {
		method: "POST",
		headers: { Cookie: cookieValue, Origin: `http://127.0.0.1:${port}` },
		body: {},
	});
	assert.equal(cookieOnlyOrigin.status, 403);

	// (e) POST /api/health without token -> 403 (health is open for GET/HEAD only).
	assert.equal((await httpRequest(port, "/api/health", { method: "POST", body: {} })).status, 403);
	assert.equal((await httpRequest(port, "/api/health")).status, 200);

	// (f) Malformed percent-encoding in the cookie must not crash the server.
	const malformed = await httpRequest(port, "/api/tmux/send", {
		method: "POST",
		headers: { Cookie: "wf_token=%ZZ" },
		body: { target: "cg-run-abort:@1", text: "hi" },
	});
	assert.equal(malformed.status, 403);
	assert.equal((await httpRequest(port, "/api/health")).status, 200, "server must survive a malformed cookie");

	// (g) Authenticated POST with X-WF-Token succeeds for workflow-managed targets...
	const ok = await httpRequest(port, "/api/workflows/proj-1111aaaa/run-audit/recover", {
		method: "POST",
		headers: { "X-WF-Token": token },
		body: {},
	});
	assert.equal(ok.status, 200, `authenticated recover must succeed: ${ok.body}`);
	assert.equal(JSON.parse(ok.body).phase, "implemented");
	// ...with Authorization: Bearer it succeeds too (Origin absent = CLI/curl).
	const bearer = await httpRequest(port, "/api/workflows/proj-1111aaaa/run-abort/abort", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: {},
	});
	assert.equal(bearer.status, 200, `bearer abort must succeed: ${bearer.body}`);
	// ...and with a browser-sent same-origin Origin.
	const sameOrigin = await httpRequest(port, "/api/tmux/kill", {
		method: "POST",
		headers: { "X-WF-Token": token, Origin: `http://127.0.0.1:${port}` },
		body: { targets: [] },
	});
	assert.equal(sameOrigin.status, 400, "valid auth + same-origin must reach the route (missing targets = 400)");
	// Foreign Origin still rejected.
	const foreign = await httpRequest(port, "/api/workflows/proj-1111aaaa/run-audit/recover", {
		method: "POST",
		headers: { "X-WF-Token": token, Origin: "http://evil.example.com" },
		body: {},
	});
	assert.equal(foreign.status, 403);
});

test("Phase 0: remoteMode cookie-only POST is rejected while authenticated GET still works", async (t) => {
	const base = makeTempDir("wf-web-remote-auth-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });
	makeRun(runs, "proj-4444dddd", "run-remote", { phase: "auditing" });

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	const viewer = createViewerServer({
		config,
		host: "100.64.0.9",
		port: 0,
		bindHost: "127.0.0.1",
		remoteMode: true,
		allowedHosts: ["100.64.0.9"],
	});
	const info = await viewer.start();
	t.after(() => viewer.stop());
	const port = info.port;
	const token = viewer.token;

	// Bootstrap a cookie, then attempt mutations with ONLY the cookie.
	const bootstrap = await httpRequest(port, `/?token=${encodeURIComponent(token)}`);
	assert.equal(bootstrap.status, 302);
	const cookieValue = String(bootstrap.headers["set-cookie"] ?? "").split(";")[0];

	// Cookie-only POST (no Origin, no header token) -> 403.
	const cookieOnly = await httpRequest(port, "/api/workflows/proj-4444dddd/run-remote/recover", {
		method: "POST",
		headers: { Cookie: cookieValue },
		body: {},
	});
	assert.equal(cookieOnly.status, 403);
	// Cookie-only POST WITH same-origin Origin -> still 403 (header token required).
	const cookieOrigin = await httpRequest(port, "/api/workflows/proj-4444dddd/run-remote/recover", {
		method: "POST",
		headers: { Cookie: cookieValue, Origin: "http://100.64.0.9" },
		body: {},
	});
	assert.equal(cookieOrigin.status, 403);

	// Cookie-authenticated GET endpoints still work (read access preserved).
	assert.equal((await httpRequest(port, "/api/workflows", { headers: { Cookie: cookieValue } })).status, 200);

	// Explicit header token + same-origin Origin succeeds.
	const ok = await httpRequest(port, "/api/workflows/proj-4444dddd/run-remote/recover", {
		method: "POST",
		headers: { "X-WF-Token": token, Origin: `http://100.64.0.9:${port}` },
		body: {},
	});
	assert.equal(ok.status, 200, ok.body);

	// Unauthenticated POST -> 401 (remote auth check runs first).
	assert.equal(
		(await httpRequest(port, "/api/workflows/proj-4444dddd/run-remote/recover", { method: "POST", body: {} })).status,
		401,
	);

	// authenticatedUrl always carries the token (localhost AND remote).
	assert.match(info.authenticatedUrl, /\?token=/);
});

test("discoverWorkflows includes tmuxSocket: choregos in the snapshot", async (t) => {
	const base = makeTempDir("wf-web-socket-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	const snapshot = await discoverWorkflows({
		config,
		inventory: { available: false, sessions: [], windows: [], panes: [], clients: [] },
	});
	assert.equal(snapshot.tmuxSocket, "choregos");

	const custom = defaultConfig();
	custom.workflow.runsDir = runs;
	custom.tmux.socket = "custom-sock";
	const customSnapshot = await discoverWorkflows({
		config: custom,
		inventory: { available: false, sessions: [], windows: [], panes: [], clients: [] },
	});
	assert.equal(customSnapshot.tmuxSocket, "custom-sock");
});

// ---------------------------------------------------------------------------
// Worktree visibility: discovery summary, /abort removeWorktree forwarding and
// the untouched /artifact runsDir containment boundary.
// ---------------------------------------------------------------------------

function spawnGit(cwd, args) {
	return spawnSync("git", args, { cwd, encoding: "utf8" });
}

/** Minimal real git repo with an initial commit (branch `main`). */
function makeGitRepoForViewer() {
	const dir = realpathSync(makeTempDir("wf-web-git-"));
	// `-b main`: assertions hardcode `main`, independent of init.defaultBranch.
	spawnGit(dir, ["init", "-q", "-b", "main"]);
	spawnGit(dir, ["config", "user.email", "t@t.t"]);
	spawnGit(dir, ["config", "user.name", "test"]);
	writeFileSync(join(dir, "README.md"), "# repo\n");
	spawnGit(dir, ["add", "-A"]);
	spawnGit(dir, ["commit", "-qm", "init"]);
	return dir;
}

const EMPTY_INVENTORY = { available: false, sessions: [], windows: [], panes: [], clients: [] };

test("discoverWorkflows exposes run.workspace (branch/worktree/isolated/exists)", async (t) => {
	const wt = await import("../lib/worktree.mjs");
	const base = makeTempDir("wf-web-wsdisc-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const repo = makeGitRepoForViewer();
	t.after(() => cleanupDir(repo));
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	// Pin the configured default branch so the PR base is deterministic: with no
	// init.defaultBranch on the host, auto-detection would otherwise legitimately
	// pick `master` (or any other system default). The temp repo itself is always
	// created with `-b main` by makeGitRepoForViewer().
	const created = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-ws", task: "Workspace visibility" } });
	assert.equal(created.ok, true, created.error);

	// Isolated run with a live worktree.
	makeRun(runs, "proj-wsaaaa", "run-ws", { phase: "done", workspace: created.workspace });
	// Legacy run with no workspace metadata at all.
	makeRun(runs, "proj-wsaaaa", "run-legacy", { phase: "done" });
	// Isolated run whose worktree is gone.
	makeRun(runs, "proj-wsaaaa", "run-gone", {
		phase: "aborted",
		workspace: {
			...created.workspace,
			worktreePath: join(base, "does-not-exist"),
			removedAt: new Date().toISOString(),
		},
	});

	const snapshot = await discoverWorkflows({ config, inventory: EMPTY_INVENTORY });
	const byId = new Map(snapshot.runs.map((r) => [r.runId, r]));

	assert.equal(byId.get("run-ws").workspace.isolated, true);
	assert.equal(byId.get("run-ws").workspace.branch, created.workspace.branch);
	assert.equal(byId.get("run-ws").workspace.worktreePath, created.workspace.worktreePath);
	assert.equal(byId.get("run-ws").workspace.exists, true);
	assert.equal(byId.get("run-ws").workspace.prBaseBranch, "main");
	assert.equal(byId.get("run-legacy").workspace, null, "legacy runs must expose workspace: null");
	assert.equal(byId.get("run-gone").workspace.exists, false);
	// Discovery never spawns git and never traverses worktree contents.
	assert.ok(!JSON.stringify(snapshot).includes("README.md"));
});

test("POST /api/workflows/:projectKey/:runId/abort forwards removeWorktree; /artifact stays bounded", async (t) => {
	const wt = await import("../lib/worktree.mjs");
	const base = makeTempDir("wf-web-wsabort-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const repo = makeGitRepoForViewer();
	t.after(() => cleanupDir(repo));
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	// Default policy: keep worktrees.
	assert.equal(config.workspace.cleanupOnAbort, "never");

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	const mkRun = async (runId) => {
		const stateMod = await import("../lib/state-core.mjs");
		const { runDir, state } = await stateMod.createRun(repo, config, "abort via viewer", runId);
		const created = wt.ensureRunWorktree({ config, cwd: repo, state });
		assert.equal(created.ok, true, created.error);
		state.workspace = created.workspace;
		await stateMod.saveState(runDir, state);
		writeFileSync(join(runDir, "task.md"), "# Task\n\nhello artifact\n");
		return { runDir, state, workspace: created.workspace };
	};

	await mkRun("run-keep-wt");
	const force = await mkRun("run-force-wt");

	// (1) Default abort keeps the worktree.
	const snapshot = await discoverWorkflows({ config, inventory: EMPTY_INVENTORY });
	const key = snapshot.runs.find((r) => r.runId === "run-keep-wt").projectKey;
	const res1 = await httpRequest(info.port, `/api/workflows/${encodeURIComponent(key)}/run-keep-wt/abort`, {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: {},
	});
	assert.equal(res1.status, 200, res1.body);
	assert.equal(JSON.parse(res1.body).worktree.removed, false, "default abort must keep the worktree");
	assert.equal(existsSync(force.workspace.worktreePath), true);

	// (2) removeWorktree: true removes it and is reported back.
	const res2 = await httpRequest(info.port, `/api/workflows/${encodeURIComponent(key)}/run-force-wt/abort`, {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { removeWorktree: true },
	});
	assert.equal(res2.status, 200, res2.body);
	const body2 = JSON.parse(res2.body);
	assert.equal(body2.worktree.removed, true);
	assert.equal(existsSync(force.workspace.worktreePath), false, "worktree must be removed");
	// The feature branch ref always survives.
	assert.equal(spawnGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${force.workspace.branch}`]).status, 0);

	// (3) /artifact containment is UNCHANGED: repo-local worktrees are unreachable.
	const esc = await httpRequest(
		info.port,
		`/api/workflows/${encodeURIComponent(key)}/run-keep-wt/artifact?path=${encodeURIComponent("../../../.choregos/worktrees")}`,
	);
	assert.ok(esc.status === 403 || esc.status === 404, `artifact traversal must be rejected (got ${esc.status})`);
	const ok = await httpRequest(
		info.port,
		`/api/workflows/${encodeURIComponent(key)}/run-keep-wt/artifact?path=task.md`,
	);
	assert.equal(ok.status, 200);
	assert.match(JSON.parse(ok.body).content, /hello artifact/);

	// Discovery still reports the kept worktree for the aborted run.
	const after = await discoverWorkflows({ config, inventory: EMPTY_INVENTORY });
	const keptRun = after.runs.find((r) => r.runId === "run-keep-wt");
	assert.equal(keptRun.health, "aborted");
	assert.equal(keptRun.workspace.exists, true);

	cleanupDir(base);
});

// ---------------------------------------------------------------------------
// `choregos ls` renders the worktree/branch sub-line (Scenario 13).
// ---------------------------------------------------------------------------

test("choregos ls prints the worktree branch line for isolated runs", async () => {
	const cli = await import("../web/cli.mjs");
	const config = defaultConfig();

	const lines = cli.formatRunDetails(
		{
			runId: "run-ls",
			reasons: ["worker timed out"],
			workspace: {
				isolated: true,
				branch: "choregos/run-ls-demo",
				worktreePath: "/repo/.choregos/worktrees/run-ls",
				exists: true,
				prBaseBranch: "main",
			},
			orchestrator: { tmuxSession: "orch-run-ls" },
			orchestratorAlive: true,
		},
		config,
	);
	const text = lines.join("\n");
	assert.match(text, /worktree: choregos\/run-ls-demo @ \/repo\/\.choregos\/worktrees\/run-ls -> PR base main/);
	assert.ok(!text.includes("(MISSING)"), "an existing worktree must not be marked MISSING");
	assert.match(text, /orchestrator: orch-run-ls \(live\)/);

	// A removed worktree wins over a bare "missing" marker.
	const removedLines = cli.formatRunDetails(
		{
			runId: "run-ls2",
			workspace: {
				isolated: true,
				branch: "choregos/run-ls2-demo",
				worktreePath: "/repo/.choregos/worktrees/run-ls2",
				exists: false,
				removedAt: "2027-01-01T00:00:00.000Z",
			},
		},
		config,
	);
	assert.match(removedLines.join("\n"), /\(removed 2027-01-01T00:00:00\.000Z\)/);
	assert.ok(!removedLines.join("\n").includes("(MISSING)"));

	// Missing worktree, not removed.
	const missingLines = cli.formatRunDetails(
		{
			runId: "run-ls3",
			workspace: {
				isolated: true,
				branch: "choregos/run-ls3-demo",
				worktreePath: "/repo/.choregos/worktrees/run-ls3",
				exists: false,
			},
		},
		config,
	);
	assert.match(missingLines.join("\n"), /\(MISSING\)/);

	// Non-isolated runs report the in-place reason instead.
	const inplaceLines = cli.formatRunDetails(
		{ runId: "run-ls4", workspace: { isolated: false, reason: "not_a_git_repo" } },
		config,
	);
	assert.match(inplaceLines.join("\n"), /workspace: in-place \(not_a_git_repo\)/);
});

// ---------------------------------------------------------------------------
// Scenario 3: `choregos ls` standalone jump lines + discovery attachCommand fields.
// ---------------------------------------------------------------------------

test("formatLsOutput prints standalone single-quoted jump lines beside worktree details", async () => {
	const cli = await import("../web/cli.mjs");
	const snapshot = {
		runsDir: "/tmp/fake-runs",
		tmuxSocket: "choregos",
		runs: [
			{
				runId: "r1",
				projectKey: "proj",
				task: "first task description here",
				health: "running",
				phase: "implementing",
				reasons: [],
				primaryTmuxTarget: "cg-r1:@5",
				secondaryTmuxTarget: "orch-r1",
				workspace: {
					isolated: true,
					branch: "choregos/r1",
					worktreePath: "/repo/.choregos/worktrees/r1",
					exists: true,
				},
				orchestrator: { tmuxSession: "orch-r1" },
				orchestratorAlive: true,
			},
			{
				runId: "r2",
				projectKey: "proj",
				task: "second task",
				health: "needs_input",
				phase: "awaiting_plan_approval",
				reasons: ["Waiting for plan approval in the orchestrator session"],
				primaryTmuxTarget: "orch-r2",
			},
		],
		unlinkedSessions: [{ name: "=weird-orphan", live: true }],
	};

	const lines = cli.formatLsOutput(snapshot);
	const text = lines.join("\n");
	// Worktree details preserved.
	assert.match(text, /worktree: choregos\/r1 @ \/repo\/\.choregos\/worktrees\/r1/);
	// Standalone primary jump line (no trailing annotations).
	assert.ok(
		lines.includes(
			"             jump: tmux -L choregos select-window -t '=cg-r1:@5' && tmux -L choregos attach -t '=cg-r1'",
		),
		`primary jump line missing: ${JSON.stringify(lines)}`,
	);
	// Standalone secondary jump line.
	assert.ok(
		lines.includes("             jump (orch): tmux -L choregos attach -t '=orch-r1'"),
		`secondary jump line missing: ${JSON.stringify(lines)}`,
	);
	// Approval-waiting run's orchestrator jump.
	assert.ok(
		lines.includes("             jump: tmux -L choregos attach -t '=orch-r2'"),
		`r2 jump line missing: ${JSON.stringify(lines)}`,
	);
	// Unlinked session indented jump line with NO trailing [live]/(role=...) text.
	assert.ok(
		lines.includes("    jump: tmux -L choregos attach -t '==weird-orphan'"),
		`unlinked jump line missing: ${JSON.stringify(lines)}`,
	);
	for (const l of lines.filter((x) => x.includes("jump:"))) {
		assert.ok(!/\[live\]|\(role=/.test(l), `jump lines must not carry trailing metadata: ${l}`);
	}

	// Custom socket from the snapshot is respected when no config is passed.
	const custom = cli.formatLsOutput({ ...snapshot, tmuxSocket: "custom-sock" });
	assert.ok(
		custom.join("\n").includes("tmux -L custom-sock attach -t '=orch-r2'"),
		`custom socket expected: ${JSON.stringify(custom)}`,
	);

	// Empty snapshot.
	const empty = cli.formatLsOutput({ runsDir: "/tmp/fake-runs", runs: [], unlinkedSessions: [] });
	assert.equal(empty.length, 1);
	assert.match(empty[0], /No workflow runs found under \/tmp\/fake-runs\./);

	// Explicit config socket wins over the snapshot socket.
	const cfg = cli.formatLsOutput(snapshot, { tmux: { socket: "cfg-sock" } });
	assert.ok(cfg.join("\n").includes("tmux -L cfg-sock attach -t '=orch-r2'"));
});

test("discoverWorkflows enriches runs and unlinked sessions with attachCommand fields (--json safe)", async (t) => {
	const { discoverWorkflows } = await import("../web/discovery.mjs");
	const { formatAttachCommand } = await import("../lib/tmux.mjs");
	const base = makeTempDir("wf-disc-attach-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(join(runs, "proj-attach", "run-a1"), { recursive: true });
	writeFileSync(
		join(runs, "proj-attach", "run-a1", "state.json"),
		JSON.stringify({
			version: 1,
			runId: "run-a1",
			task: "attach enrichment task",
			cwd: "/tmp/fake-project",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			planRevision: 0,
			auditCycles: 0,
			workerCycles: 0,
			workerRestarts: 0,
			phase: "awaiting_plan_approval",
			tmuxSession: "cg-run-a1",
			orchestrator: { tmuxSession: "orch-run-a1", pid: 424242, launchMode: "detached" },
		}),
		"utf8",
	);

	const config = defaultConfig();
	config.workflow.runsDir = runs;
	config.tmux.socket = "custom-disc";

	const inventory = {
		available: true,
		sessions: [{ name: "orch-run-a1" }, { name: "=weird-orphan", wfRole: "worker" }],
		windows: [],
		panes: [{ sessionName: "orch-run-a1", windowId: "@1", paneId: "%1", paneDead: false }],
		clients: [],
	};
	const snapshot = await discoverWorkflows({ config, inventory });
	assert.equal(snapshot.tmuxSocket, "custom-disc");

	const run = snapshot.runs.find((r) => r.runId === "run-a1");
	assert.ok(run, "run must be discovered");
	assert.equal(run.primaryTmuxTarget, "orch-run-a1");
	assert.equal(run.attachCommand, formatAttachCommand("orch-run-a1", config));
	assert.equal(run.secondaryAttachCommand, null, "no secondary target -> null");

	const orphan = snapshot.unlinkedSessions.find((s) => s.name === "=weird-orphan");
	assert.ok(orphan, "unlinked session must be present");
	assert.equal(orphan.attachCommand, formatAttachCommand("=weird-orphan", config));

	// --json path: JSON.stringify round-trips the enriched fields verbatim.
	const json = JSON.parse(JSON.stringify(snapshot));
	assert.equal(json.runs.find((r) => r.runId === "run-a1").attachCommand, run.attachCommand);
	assert.equal(json.unlinkedSessions.find((s) => s.name === "=weird-orphan").attachCommand, orphan.attachCommand);
});

// ---------------------------------------------------------------------------
// Scenario 4: web/ui.html helper parity, parsePaneTarget, and resilient copyText.
// ---------------------------------------------------------------------------

test("web/ui.html attachCommandFor has byte-for-byte parity with lib/tmux.mjs formatAttachCommand", async () => {
	const { loadUiHelpers } = await import("./helpers.mjs");
	const { formatAttachCommand, shQuote } = await import("../lib/tmux.mjs");
	const vectors = [
		"orch-1",
		"cg-1:@2",
		"=eq-start",
		"=eq-start:@2",
		"my session's $HOME *?[]",
		"-leading-dash",
		"$(touch /tmp/should-not-exist)",
		"cg-run:",
		"",
		null,
		":@1",
	];

	// Default socket.
	const h = await loadUiHelpers({ isSecureContext: false, clipboard: "absent" });
	for (const v of vectors) {
		assert.equal(
			h.attachCommandFor(v),
			formatAttachCommand(v),
			`parity mismatch (default socket) for ${JSON.stringify(v)}`,
		);
	}
	assert.equal(h.shQuote("a'b"), shQuote("a'b"), "shQuote parity with lib/tmux.mjs");
	assert.equal(h.shQuote("plain"), "'plain'");

	// Custom socket via state.snapshot.tmuxSocket.
	const hc = await loadUiHelpers({ isSecureContext: false, clipboard: "absent", socket: "custom-sock" });
	for (const v of vectors) {
		assert.equal(
			hc.attachCommandFor(v),
			formatAttachCommand(v, "custom-sock"),
			`parity mismatch (custom socket) for ${JSON.stringify(v)}`,
		);
	}
	// Invalid socket override falls back to choregos.
	assert.equal(hc.attachCommandFor("orch-x", "../bad"), "tmux -L choregos attach -t '=orch-x'");
	assert.equal(hc.attachCommandFor("orch-x", "other-sock"), formatAttachCommand("orch-x", "other-sock"));
});

test("web/ui.html parsePaneTarget splits on the first colon and strips a leading '='", async () => {
	const { loadUiHelpers } = await import("./helpers.mjs");
	const h = await loadUiHelpers({});
	assert.equal(h.parsePaneTarget(null), null);
	assert.equal(h.parsePaneTarget(""), null);
	assert.deepEqual(h.parsePaneTarget("=eq"), { session: "eq", window: undefined });
	assert.deepEqual(h.parsePaneTarget("cg-1:@1"), { session: "cg-1", window: "@1" });
	assert.deepEqual(h.parsePaneTarget("=cg:a:b"), { session: "cg", window: "a:b" });
	assert.deepEqual(h.parsePaneTarget("=cg-run:"), { session: "cg-run", window: undefined });
});

test("web/ui.html copyText never throws across secure, non-secure, rejecting, failing, and throwing modes", async () => {
	const { loadUiHelpers } = await import("./helpers.mjs");

	// (a) Secure context: async Clipboard API wins; execCommand untouched.
	const a = await loadUiHelpers({ isSecureContext: true, clipboard: "present" });
	const ra = await a.copyText("tmux -L choregos attach -t '=x'");
	assert.equal(ra.threw, false);
	assert.equal(ra.returned, true);
	assert.deepEqual(ra.calls.written, ["tmux -L choregos attach -t '=x'"]);
	assert.equal(ra.calls.execCommandCalls, 0);
	assert.deepEqual(ra.calls.toasts, ["Copied: tmux -L choregos attach -t '=x'"]);

	// (b) Non-secure HTTP with navigator.clipboard === undefined: synchronous
	// execCommand fallback inside the gesture; textarea removed; selection restored.
	const b = await loadUiHelpers({ isSecureContext: false, clipboard: "absent", execCommandOk: true });
	const rb = await b.copyText("cmd-b");
	assert.equal(rb.threw, false);
	assert.equal(rb.returned, true);
	assert.equal(rb.calls.execCommandCalls, 1);
	assert.equal(rb.calls.copiedText, "cmd-b");
	assert.equal(rb.calls.textareaRemoved, true);
	assert.equal(rb.calls.selectionRestored, true);
	assert.deepEqual(rb.calls.toasts, ["Copied: cmd-b"]);

	// (c) writeText rejects (NotAllowedError): falls back to execCommand.
	const c = await loadUiHelpers({ isSecureContext: true, clipboard: "reject", execCommandOk: true });
	const rc = await c.copyText("cmd-c");
	assert.equal(rc.threw, false);
	assert.equal(rc.returned, true);
	assert.equal(rc.calls.execCommandCalls, 1);

	// (d) execCommand returns false: failure toast with the command inline.
	const d = await loadUiHelpers({ isSecureContext: false, clipboard: "absent", execCommandOk: false });
	const rd = await d.copyText("cmd-d");
	assert.equal(rd.threw, false);
	assert.equal(rd.returned, false);
	assert.equal(rd.calls.textareaRemoved, true);
	assert.match(rd.calls.toasts[0] ?? "", /^Copy failed — command: cmd-d$/);

	// (e) execCommand THROWS: finally still removes the textarea and restores selection.
	const e = await loadUiHelpers({ isSecureContext: false, clipboard: "absent", execCommandOk: "throw" });
	const re = await e.copyText("cmd-e");
	assert.equal(re.threw, false, "copyText must never throw");
	assert.equal(re.returned, false);
	assert.equal(re.calls.textareaRemoved, true, "textarea removal must run in finally");
	assert.equal(re.calls.selectionRestored, true, "selection restore must run in finally");
	assert.match(re.calls.toasts[0] ?? "", /^Copy failed — command: cmd-e$/);

	// (f) Empty string: no-op, no toast.
	const f = await loadUiHelpers({ isSecureContext: true, clipboard: "present" });
	const rf = await f.copyText("");
	assert.equal(rf.threw, false);
	assert.equal(rf.returned, false);
	assert.equal(rf.calls.toasts.length, 0);

	// (g) typeof navigator === "undefined" must not throw either.
	const g = await loadUiHelpers({ isSecureContext: false, clipboard: "no-navigator", execCommandOk: true });
	const rg = await g.copyText("cmd-g");
	assert.equal(rg.threw, false);
	assert.equal(rg.returned, true);
});

test("web/ui.html source invariants: api() JSON errors, tmuxOpen verbs, parsePaneTarget usage, Phase 0 + PR #4 preserved", async () => {
	const { extractUiScript } = await import("./helpers.mjs");
	const src = extractUiScript();
	// api() parses JSON { error } bodies cleanly while keeping the Phase 0 header.
	assert.match(src, /if \(TOKEN\) headers\["X-WF-Token"\] = TOKEN;/);
	assert.match(src, /typeof parsed\.error === "string"/);
	// tmuxOpen distinguishes Focused vs Opened and surfaces result.note.
	assert.match(src, /result\.detail === "focused" \? "Focused" : "Opened"/);
	assert.match(src, /if \(result\.note\) \{ toast\(result\.note\); return; \}/);
	// parsePaneTarget is used by the card Open buttons, drawer, and the "o" shortcut.
	const uses = src.match(/parsePaneTarget\(/g) ?? [];
	assert.ok(uses.length >= 6, `parsePaneTarget must be used consistently (found ${uses.length} references)`);
	assert.match(src, /const t = parsePaneTarget\(state\.selected\.primaryTmuxTarget\);/);
	// Phase 0 read-only badge + PR #4 worktree UI preserved.
	assert.ok(src.includes('"#roBadge"') || src.includes("'#roBadge'") || src.includes("#roBadge"));
	assert.match(src, /function workspacePill\(run\)/);
	assert.ok(src.includes("removeWtChk"));
	assert.ok(src.includes("r.workspace?.branch"), "worktree search fields preserved");
	// copyText is used by Copy buttons everywhere.
	assert.ok(
		(src.match(/copyText\(attachCommandFor\(/g) ?? []).length >= 3,
		"Copy buttons must use copyText(attachCommandFor(...))",
	);
});

// ---------------------------------------------------------------------------
// Scenario 6: POST /api/tmux/open security scoping and 404-vs-403 semantics
// against a REAL isolated `-L choregos` tmux server.
// ---------------------------------------------------------------------------

test("POST /api/tmux/open: auth, workflow scoping, 404 vs 403, =session normalization, switch-client 409", async (t) => {
	const { isolatedTmuxEnv } = await import("./helpers.mjs");
	const tmuxEnv = isolatedTmuxEnv();
	t.after(() => tmuxEnv.killServer());

	// Workflow-managed sessions + one personal session on the isolated server.
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "orch-live", "sleep 300"]).status, 0);
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "cg-live", "-n", "cgwin", "sleep 300"]).status, 0);
	assert.equal(tmuxEnv.tmux(["new-session", "-d", "-s", "personal-dev", "-n", "personalwin", "sleep 300"]).status, 0);

	const base = makeTempDir("wf-openapi-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const config = defaultConfig();
	config.workflow.runsDir = runs;

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());
	const port = info.port;
	const token = viewer.token;

	const open = (body, headers = {}) =>
		httpRequest(port, "/api/tmux/open", { method: "POST", headers: { "X-WF-Token": token, ...headers }, body });

	// (1) Unauthenticated -> 403 (Phase 0 auth intact).
	assert.equal(
		(await httpRequest(port, "/api/tmux/open", { method: "POST", body: { session: "cg-live" } })).status,
		403,
	);

	// (2) Personal (non-workflow) session -> 403.
	assert.equal((await open({ session: "personal-dev" })).status, 403);

	// (3) Workflow session + a window id belonging to ANOTHER session -> 403.
	const winIds = tmuxEnv.tmux(["list-windows", "-a", "-F", "#{session_name}\t#{window_id}"]).stdout;
	const cgWin = winIds
		.split("\n")
		.find((l) => l.startsWith("cg-live\t"))
		?.split("\t")[1];
	const personalWin = winIds
		.split("\n")
		.find((l) => l.startsWith("personal-dev\t"))
		?.split("\t")[1];
	assert.ok(cgWin && personalWin, `window ids expected: ${winIds}`);
	assert.equal((await open({ session: "cg-live", window: personalWin })).status, 403);

	// (4) Nonexistent session -> 404 JSON with a dedicated-socket attachCommand.
	const r4 = await open({ session: "orch-dead" });
	assert.equal(r4.status, 404);
	const j4 = JSON.parse(r4.body);
	assert.match(j4.error ?? "", /orch-dead/);
	assert.equal(j4.attachCommand, "tmux -L choregos attach -t '=orch-dead'");

	// (5) Missing @N window on a workflow-managed session -> 404 JSON + attachCommand.
	const r5 = await open({ session: "cg-live", window: "@999" });
	assert.equal(r5.status, 404);
	const j5 = JSON.parse(r5.body);
	assert.match(j5.error ?? "", /@999/);
	assert.equal(j5.attachCommand, "tmux -L choregos attach -t '=cg-live'");

	// (6) "=orch-live" (leading '=' normalized by the server) + switch-client ->
	// 409 (no attached client on this headless server), NOT 400.
	const r6 = await open({ session: "=orch-live", mode: "switch-client" });
	assert.equal(r6.status, 409, `expected 409 for switch-client without a client: ${r6.status} ${r6.body}`);

	// (7) cg-live + its own window with switch-client -> 409 as well.
	const r7 = await open({ session: "cg-live", window: cgWin, mode: "switch-client" });
	assert.equal(r7.status, 409, `expected 409: ${r7.status} ${r7.body}`);

	// (8) Source-level: server reuses guard.inventory and passes guard.parsed.session.
	const { readFileSync } = await import("node:fs");
	const serverSrc = readFileSync(new URL("../web/server.mjs", import.meta.url), "utf8");
	assert.match(serverSrc, /notFoundForMissingTarget: true/);
	assert.match(serverSrc, /session: guard\.parsed\.session/);
	assert.match(serverSrc, /inventory: guard\.inventory/);
});

// ---------------------------------------------------------------------------
// Error sanitization tests: CodeQL js/stack-trace-exposure fix
// ---------------------------------------------------------------------------

/** Create a fake tmux binary that writes a sentinel path to stderr and exits 1. */
function makeFailingTmuxBin(dir) {
	const binPath = join(dir, "fake-tmux-fail");
	writeFileSync(
		binPath,
		`#!/bin/bash\necho "error connecting to /private/tmp/secret-tmux-sock-42/choregos (No such file or directory)" >&2\nexit 1\n`,
		"utf8",
	);
	spawnSync("chmod", ["+x", binPath]);
	return binPath;
}

/** Spy on console.error and return the spy function plus a restore function. */
function spyConsoleError() {
	const original = console.error;
	const calls = [];
	console.error = (...args) => {
		calls.push(args);
	};
	return {
		calls,
		restore: () => {
			console.error = original;
		},
	};
}

/** Check that a string contains none of the forbidden patterns. */
function assertNoLeaks(body, forbidden) {
	for (const pattern of forbidden) {
		assert.ok(!body.includes(pattern), `response body must not contain "${pattern}", got: ${body}`);
	}
}

test("GET /api/tmux/pane sanitizes capturePane errors and logs server-side", async (t) => {
	const base = makeTempDir("wf-err-sanitize-pane-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const fakeTmux = makeFailingTmuxBin(base);
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	config.tmuxBin = fakeTmux;

	const spy = spyConsoleError();
	t.after(spy.restore);

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	const res = await httpRequest(info.port, "/api/tmux/pane?target=cg-run-err");
	assert.equal(res.status, 404);
	assert.equal(res.body, "Pane not found");
	assertNoLeaks(res.body, ["secret-tmux-sock-42", "error connecting", "at "]);

	// Security headers preserved.
	assert.equal(res.headers["x-content-type-options"], "nosniff");
	assert.equal(res.headers["x-frame-options"], "DENY");
	assert.equal(res.headers["cache-control"], "no-store");

	// Server-side logging occurred with the full error.
	assert.ok(spy.calls.length > 0, "console.error must be called");
	const logEntries = spy.calls.map((args) => args.join(" "));
	assert.ok(
		logEntries.some(
			(entry) => entry.includes("viewer: tmux pane capture failed:") && entry.includes("secret-tmux-sock-42"),
		),
		`expected log with sentinel path, got: ${logEntries.join(" | ")}`,
	);
});

test("POST /api/tmux/send sanitizes tmux stderr and validation errors and logs server-side", async (t) => {
	const base = makeTempDir("wf-err-sanitize-send-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const fakeTmux = makeFailingTmuxBin(base);
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	config.tmuxBin = fakeTmux;

	const spy = spyConsoleError();
	t.after(spy.restore);

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// (1) Fake tmux stderr failure.
	const res1 = await httpRequest(info.port, "/api/tmux/send", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { target: "cg-run-err", text: "hello" },
	});
	assert.equal(res1.status, 400);
	assert.equal(res1.body, "Bad request");
	assertNoLeaks(res1.body, ["secret-tmux-sock-42", "send-keys"]);

	// (2) Unsupported special key.
	const res2 = await httpRequest(info.port, "/api/tmux/send", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { target: "cg-run-err", key: "SENTINEL_BAD_KEY" },
	});
	assert.equal(res2.status, 400);
	assert.equal(res2.body, "Bad request");
	assertNoLeaks(res2.body, ["SENTINEL_BAD_KEY", "unsupported special key", "send-keys"]);

	// Both errors logged server-side.
	const logEntries = spy.calls.map((args) => args.join(" "));
	assert.ok(
		logEntries.some((entry) => entry.includes("viewer: tmux send failed:") && entry.includes("secret-tmux-sock-42")),
		`expected log with sentinel path, got: ${logEntries.join(" | ")}`,
	);
	assert.ok(
		logEntries.some((entry) => entry.includes("viewer: tmux send failed:") && entry.includes("SENTINEL_BAD_KEY")),
		`expected log with bad key, got: ${logEntries.join(" | ")}`,
	);
});

test("POST /api/tmux/open sanitizes invalid targets, logs server-side, and returns copyable 404s", async (t) => {
	const base = makeTempDir("wf-err-sanitize-open-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const fakeTmux = makeFailingTmuxBin(base);
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	config.tmuxBin = fakeTmux;

	const spy = spyConsoleError();
	t.after(spy.restore);

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// (1) Invalid session format -> sanitized 403 (guard rejects before spawning).
	const res1 = await httpRequest(info.port, "/api/tmux/open", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { session: "bad session SENTINEL_OPEN" },
	});
	assert.equal(res1.status, 403);
	assert.equal(res1.body, "Forbidden: invalid tmux target");
	assertNoLeaks(res1.body, ["SENTINEL_OPEN", "bad session", "invalid tmux session"]);

	// (2) Invalid window format -> sanitized 403.
	const res2 = await httpRequest(info.port, "/api/tmux/open", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { session: "cg-run-err", window: "bad/window/SENTINEL_WIN" },
	});
	assert.equal(res2.status, 403);
	assert.equal(res2.body, "Forbidden: invalid tmux target");
	assertNoLeaks(res2.body, ["SENTINEL_WIN", "bad/window", "invalid tmux window"]);

	// (3) Leading '=' is normalized; a dead workflow session returns 404 JSON
	// with a copyable attachCommand instead of leaking raw tmux stderr.
	const res3 = await httpRequest(info.port, "/api/tmux/open", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { session: "=cg-run-err" },
	});
	assert.equal(res3.status, 404);
	const body3 = JSON.parse(res3.body);
	assert.match(body3.error, /tmux server is not running/);
	assert.equal(body3.attachCommand, "tmux -L choregos attach -t '=cg-run-err'");
	assertNoLeaks(res3.body, ["secret-tmux-sock-42", "error connecting", "invalid tmux session"]);

	// Invalid parse errors from (1) and (2) logged server-side.
	const logEntries = spy.calls.map((args) => args.join(" "));
	assert.ok(
		logEntries.filter((entry) => entry.includes("viewer: invalid tmux target:")).length >= 2,
		`expected guard logs for invalid session/window, got: ${logEntries.join(" | ")}`,
	);
});

test("Top-level 500 handler returns generic message, logs full error, and keeps server alive", async (t) => {
	const base = makeTempDir("wf-err-sanitize-500-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	// Create a run with corrupt state.json.
	const corruptRunDir = join(runs, "proj-5000eeee", "run-corrupt");
	mkdirSync(corruptRunDir, { recursive: true });
	writeFileSync(join(corruptRunDir, "state.json"), "{corrupt-sentinel-payload", "utf8");

	const fakeTmux = makeFailingTmuxBin(base);
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	config.tmuxBin = fakeTmux;

	const spy = spyConsoleError();
	t.after(spy.restore);

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// (1) Corrupt state.json triggers SyntaxError in loadState.
	const res1 = await httpRequest(info.port, "/api/workflows/proj-5000eeee/run-corrupt/recover", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: {},
	});
	assert.equal(res1.status, 500);
	assert.equal(res1.body, "Internal server error");
	assertNoLeaks(res1.body, ["SyntaxError", "corrupt-sentinel-payload", base]);

	// (2) null JSON body triggers TypeError on body.target.
	const res2 = await httpRequest(info.port, "/api/tmux/send", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: "null",
	});
	assert.equal(res2.status, 500);
	assert.equal(res2.body, "Internal server error");
	assertNoLeaks(res2.body, ["TypeError", "Cannot read properties"]);

	// (3) Malformed JSON body triggers parseBody rejection.
	const res3 = await httpRequest(info.port, "/api/tmux/kill", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: "{not-valid-json",
	});
	assert.equal(res3.status, 500);
	assert.equal(res3.body, "Internal server error");
	assertNoLeaks(res3.body, ["invalid JSON body"]);

	// All three errors logged server-side.
	const logEntries = spy.calls.map((args) => args.join(" "));
	assert.ok(
		logEntries.some((entry) => entry.includes("viewer: request failed:") && entry.includes("recover")),
		`expected log for recover route, got: ${logEntries.join(" | ")}`,
	);
	assert.ok(
		logEntries.some((entry) => entry.includes("viewer: request failed:") && entry.includes("send")),
		`expected log for send route, got: ${logEntries.join(" | ")}`,
	);
	assert.ok(
		logEntries.some((entry) => entry.includes("viewer: request failed:") && entry.includes("kill")),
		`expected log for kill route, got: ${logEntries.join(" | ")}`,
	);

	// Server remains healthy.
	const health = await httpRequest(info.port, "/api/health");
	assert.equal(health.status, 200);
});

test("guardTmuxTarget sanitizes parseTmuxTarget errors across all callers while preserving scope errors", async (t) => {
	const base = makeTempDir("wf-err-sanitize-guard-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const fakeTmux = makeFailingTmuxBin(base);
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	config.tmuxBin = fakeTmux;

	const spy = spyConsoleError();
	t.after(spy.restore);

	const viewer = createViewerServer({ config, host: "127.0.0.1", port: 0 });
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// (1) Invalid session with sentinel string.
	const res1 = await httpRequest(info.port, "/api/tmux/pane?target=bad%20session%20SENTINEL_SESS");
	assert.equal(res1.status, 403);
	assert.equal(res1.body, "Forbidden: invalid tmux target");
	assertNoLeaks(res1.body, ["SENTINEL_SESS", "bad session"]);

	// (2) Empty target.
	const res2 = await httpRequest(info.port, "/api/tmux/pane");
	assert.equal(res2.status, 403);
	assert.equal(res2.body, "Forbidden: invalid tmux target");
	assertNoLeaks(res2.body, ["invalid tmux target: empty"]);

	// (3) Invalid window with sentinel string.
	const res3 = await httpRequest(info.port, "/api/tmux/send", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { target: "cg-run-err:bad/window/SENTINEL_WIN", text: "hi" },
	});
	assert.equal(res3.status, 403);
	assert.equal(res3.body, "Forbidden: invalid tmux target");
	assertNoLeaks(res3.body, ["SENTINEL_WIN", "bad window"]);

	// (4) Invalid session in open endpoint.
	const res4 = await httpRequest(info.port, "/api/tmux/open", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: { session: "bad session SENTINEL_OPEN" },
	});
	assert.equal(res4.status, 403);
	assert.equal(res4.body, "Forbidden: invalid tmux target");
	assertNoLeaks(res4.body, ["SENTINEL_OPEN", "bad session"]);

	// (5) Regression: valid non-workflow session still returns 403 with scope error.
	const res5 = await httpRequest(info.port, "/api/tmux/pane?target=personal-dev:0");
	assert.equal(res5.status, 403);
	assert.equal(res5.body, "Forbidden: session is not workflow-managed");

	// All parse errors logged server-side.
	const logEntries = spy.calls.map((args) => args.join(" "));
	assert.ok(
		logEntries.filter((entry) => entry.includes("viewer: invalid tmux target:")).length >= 4,
		`expected at least 4 guard logs, got: ${logEntries.join(" | ")}`,
	);
});

test("Remote mode (Tailscale-simulated) also returns sanitized errors without leaking internals", async (t) => {
	const base = makeTempDir("wf-err-sanitize-remote-");
	t.after(() => cleanupDir(base));
	const runs = join(base, "runs");
	mkdirSync(runs, { recursive: true });

	const fakeTmux = makeFailingTmuxBin(base);
	const config = defaultConfig();
	config.workflow.runsDir = runs;
	config.tmuxBin = fakeTmux;

	const spy = spyConsoleError();
	t.after(spy.restore);

	const viewer = createViewerServer({
		config,
		host: "100.64.0.9",
		port: 0,
		bindHost: "127.0.0.1",
		remoteMode: true,
		allowedHosts: ["100.64.0.9"],
	});
	const info = await viewer.start();
	t.after(() => viewer.stop());

	// (1) capturePane error sanitized.
	const res1 = await httpRequest(info.port, "/api/tmux/pane?target=cg-run-err", {
		headers: { "X-WF-Token": viewer.token },
	});
	assert.equal(res1.status, 404);
	assert.equal(res1.body, "Pane not found");
	assertNoLeaks(res1.body, ["secret-tmux-sock-42"]);

	// (2) parseTmuxTarget error sanitized.
	const res2 = await httpRequest(info.port, "/api/tmux/pane?target=bad%20SENTINEL", {
		headers: { "X-WF-Token": viewer.token },
	});
	assert.equal(res2.status, 403);
	assert.equal(res2.body, "Forbidden: invalid tmux target");
	assertNoLeaks(res2.body, ["SENTINEL", "bad"]);

	// (3) Top-level 500 error sanitized.
	const res3 = await httpRequest(info.port, "/api/tmux/send", {
		method: "POST",
		headers: { "X-WF-Token": viewer.token },
		body: "null",
	});
	assert.equal(res3.status, 500);
	assert.equal(res3.body, "Internal server error");
	assertNoLeaks(res3.body, ["TypeError", "Cannot read properties"]);
});
