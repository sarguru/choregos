/**
 * Shared test helpers for the choregos test suite.
 *
 * - Thin jiti loader so tests can import the TypeScript extension modules
 *   (lib/*.ts) exactly the way Pi loads them.
 * - Isolated tmux servers via TMUX_TMPDIR (never touches the user's real tmux).
 * - Temp run/config fixtures with fake pi/agy binaries.
 */
import { spawnSync } from "node:child_process";
import * as nodeHttp from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const EXT_DIR = resolve(THIS_DIR, "..");

/** Locate the jiti bundled with the installed pi release (for loading .ts modules). */
function findJitiPath() {
	const releasesDir = join(homedir(), ".pi/agent/install/releases");
	if (existsSync(releasesDir)) {
		const releases = readdirSync(releasesDir).sort().reverse();
		for (const release of releases) {
			const candidate = join(releasesDir, release, "node_modules/jiti/lib/jiti.mjs");
			if (existsSync(candidate)) return candidate;
		}
	}
	throw new Error("Could not locate jiti (pi installation) for TypeScript test imports.");
}

/** file:// URL of the bundled jiti (for launcher child processes). */
export function findJitiHref() {
	return pathToFileURL(findJitiPath()).href;
}

let jitiInstance;
/** Load a TypeScript (or JS) module from the extension directory via jiti. */
export async function loadTs(relativePath) {
	if (!jitiInstance) {
		const { createJiti } = await import(pathToFileURL(findJitiPath()).href);
		jitiInstance = createJiti(import.meta.url, { interopDefault: true });
	}
	return jitiInstance.import(join(EXT_DIR, relativePath));
}

/** Every temp dir created by the suite, so nothing leaks when a test forgets cleanup. */
const TRACKED_DIRS = new Set();

export function makeTempDir(prefix = "wf-test-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	TRACKED_DIRS.add(dir);
	return dir;
}

export function cleanupDir(dir) {
	TRACKED_DIRS.delete(dir);
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* ignore */
	}
}

// Safety net: when the test process exits, kill any isolated tmux servers still
// running on tracked sockets (EVERY socket in <dir>/tmux-<uid>/, e.g. both
// "choregos" and "default") and remove every temp dir a test forgot to clean up.
process.on("exit", () => {
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	for (const dir of [...TRACKED_DIRS]) {
		try {
			if (/^wf-tmux-/.test(basename(dir))) {
				const sockRoot = join(dir, `tmux-${uid}`);
				if (existsSync(sockRoot)) {
					for (const sock of readdirSync(sockRoot)) {
						spawnSync("tmux", ["-S", join(sockRoot, sock), "kill-server"], {
							env: stripTmuxVars(process.env),
							encoding: "utf8",
							timeout: 5000,
						});
					}
				}
			}
		} catch {
			/* best-effort */
		}
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
});

/**
 * Snapshot of the environment BEFORE sanitization. Used by guard helpers that
 * need to (read-only) query the user's real tmux server for sanity checks.
 */
export const PRE_SANITIZED_ENV = { ...process.env };

/**
 * The ONLY tmux vars that make clients join the parent/real server. TMUX_TMPDIR
 * is deliberately NOT stripped: it is how isolated test servers are targeted,
 * and stripping it made `tmux kill-server` fall back to the REAL server in an
 * earlier cycle (killing the worker's own session).
 */
export const TMUX_STRIP_KEYS = new Set(["TMUX", "TMUX_PANE", "TMUX_PLUGIN_MANAGER_PATH"]);

/** Copy an env object with TMUX/TMUX_PANE/TMUX_PLUGIN_MANAGER_PATH stripped.
 *  TMUX_TMPDIR is PRESERVED (it points at the isolated socket dir). When TMUX
 *  is set, tmux clients join the parent server and ignore TMUX_TMPDIR — the
 *  root cause of earlier cycles killing the worker's own tmux session.
 */
export function stripTmuxVars(env) {
	const out = {};
	for (const [key, value] of Object.entries(env)) {
		if (TMUX_STRIP_KEYS.has(key)) continue;
		out[key] = value;
	}
	return out;
}

// Sanitize THIS process immediately at import time: production code
// (lib/tmux.mjs, lib/orchestrator.mjs) spawns tmux with the inherited
// process.env. Leaving TMUX/TMUX_PANE set here would make every tmux call in
// tests connect to the user's real tmux server, so cleanup (kill-server)
// would destroy the worker's own session. TMUX_TMPDIR is preserved.
for (const key of Object.keys(process.env)) {
	if (TMUX_STRIP_KEYS.has(key)) delete process.env[key];
}

/** Name of the tmux session this process was launched from (or undefined). */
export function workerOwnSession() {
	if (!PRE_SANITIZED_ENV.TMUX) return undefined;
	const res = spawnSync("tmux", ["display-message", "-p", "#S"], { env: PRE_SANITIZED_ENV, encoding: "utf8" });
	return res.status === 0 ? res.stdout.trim() : undefined;
}

/** Guard: fail loudly if the tests ever kill the worker's own tmux session. */
export function assertWorkerSessionIntact(sessionName) {
	if (!sessionName) return; // not running inside tmux — nothing to guard
	const res = spawnSync("tmux", ["has-session", "-t", `=${sessionName}`], { env: PRE_SANITIZED_ENV, encoding: "utf8" });
	if (res.status !== 0) {
		throw new Error(`FATAL: the worker's own tmux session "${sessionName}" was killed by the test suite!`);
	}
}

/**
 * Create an isolated tmux environment: every tmux invocation made with this
 * env (sanitized + private TMUX_TMPDIR) uses a private socket server, never
 * the user's real one. Also points THIS process at the same isolated server,
 * because production code spawns tmux with inherited process.env.
 *
 * Phase 0: production code targets the DEDICATED socket `tmux -L choregos`,
 * which resolves (via TMUX_TMPDIR) to <dir>/tmux-<uid>/choregos. The helper
 * `tmux(args)` targets that SAME socket via explicit -S; `tmuxOnSocket(name,
 * args)` can target any other socket in the same TMUX_TMPDIR (e.g. "default",
 * simulating the user's personal tmux server) to prove cross-socket isolation.
 *
 * Safety layers (cycles 2+3 died by killing the REAL server):
 * - TMUX/TMUX_PANE are stripped everywhere (they would force the parent server).
 * - TMUX_TMPDIR=<temp dir> isolates every socket to $dir/tmux-<uid>/<name>.
 * - `tmuxEnv.tmux(args)` passes an explicit `-S <dir>/tmux-<uid>/choregos`.
 * - `killServer()` refuses to run unless the dir is a verified temp dir and
 *   TMUX_TMPDIR points at it, and kills EVERY socket in <dir>/tmux-<uid>/ via
 *   explicit -S paths.
 */
export const ISOLATED_TMUX_SOCKET = "choregos";

export function isolatedTmuxEnv(baseEnv = process.env) {
	const dir = makeTempDir("wf-tmux-");
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	const sockDir = join(dir, `tmux-${uid}`);
	mkdirSync(sockDir, { recursive: true });
	// tmux refuses to use socket directories with unsafe permissions (umask would
	// leave this 0755); force 0700 exactly like tmux's own socket dir.
	chmodSync(sockDir, 0o700);
	const sock = join(sockDir, ISOLATED_TMUX_SOCKET);
	const env = { ...stripTmuxVars(baseEnv), TMUX_TMPDIR: dir };
	// Point the current process at the same private server so production code
	// (which inherits process.env) targets the isolated socket too.
	for (const key of Object.keys(process.env)) {
		if (TMUX_STRIP_KEYS.has(key)) delete process.env[key];
	}
	process.env.TMUX_TMPDIR = dir;
	return {
		dir,
		sockDir,
		sock,
		env,
		/** Run tmux against the isolated choregos server ONLY (explicit -S socket path). */
		tmux(args) {
			return spawnSync("tmux", ["-S", sock, ...args], { env: stripTmuxVars(env), encoding: "utf8" });
		},
		/** Run tmux against ANOTHER socket in the same TMUX_TMPDIR (e.g. "default"). */
		tmuxOnSocket(name, args) {
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error(`invalid tmux socket name: ${name}`);
			return spawnSync("tmux", ["-S", join(sockDir, name), ...args], { env: stripTmuxVars(env), encoding: "utf8" });
		},
		killServer() {
			// Hard safety assertions before any kill-server: never target the
			// real/user tmux server.
			if (!dir.startsWith(tmpdir()) || !basename(dir).startsWith("wf-tmux-")) {
				throw new Error(`refusing to kill tmux server: unexpected temp dir ${dir}`);
			}
			const cleanEnv = stripTmuxVars(env);
			if (cleanEnv.TMUX_TMPDIR !== dir) {
				throw new Error("refusing to kill tmux server: sanitized env lost TMUX_TMPDIR");
			}
			if (cleanEnv.TMUX || cleanEnv.TMUX_PANE) {
				throw new Error("refusing to kill tmux server: TMUX/TMUX_PANE leaked into env");
			}
			// Explicit -S sockets (every socket in the isolated dir): even a
			// misconfigured env cannot reach the real server.
			for (const name of existsSync(sockDir) ? readdirSync(sockDir) : []) {
				spawnSync("tmux", ["-S", join(sockDir, name), "kill-server"], { env: cleanEnv, encoding: "utf8" });
			}
			cleanupDir(dir);
		},
	};
}

/** Write an executable fake `pi` binary script. */
export function writeFakePi(dir, body) {
	const file = join(dir, "fake-pi.sh");
	writeFileSync(file, `#!/bin/bash\n${body}\n`, "utf8");
	chmodSync(file, 0o755);
	return file;
}

/** Fake pi that records its env/args, traps SIGHUP, and sleeps (survives tests). */
export function writeSleepingFakePi(dir, envLogPath) {
	return writeFakePi(
		dir,
		`{
  echo "DETACHED=$PI_WORKFLOW_DETACHED"
  echo "RUN_ID=$PI_WORKFLOW_RUN_ID"
  echo "RUN_DIR=$PI_WORKFLOW_RUN_DIR"
  echo "ROLE=$PI_WORKFLOW_ROLE"
  echo "ORCH_SESSION=$PI_WORKFLOW_ORCH_SESSION"
  echo "ARGS=$*"
} > ${JSON.stringify(envLogPath)}
trap 'echo HUP >> ${JSON.stringify(envLogPath)}; exit 0' HUP
sleep 300
`,
	);
}

/** Fake pi that exits immediately with status 1 (simulates an orchestrator crash). */
export function writeCrashingFakePi(dir, envLogPath) {
	return writeFakePi(
		dir,
		`echo "ARGS=$*" >> ${JSON.stringify(envLogPath)}
exit 1
`,
	);
}

/** Build a config object for tests (isolated runsDir, fake binaries).
 *  The runs dir is tracked and removed automatically when the test process exits. */
export async function testConfig(overrides = {}) {
	const { defaultConfig } = await import("../lib/config-core.mjs");
	const config = defaultConfig();
	config.workflow.runsDir = overrides.runsDir ?? join(makeTempDir("wf-runs-"), "runs");
	config.tmux.enabled = true;
	if (overrides.piBin) config.piBin = overrides.piBin;
	if (overrides.tmuxBin) config.tmuxBin = overrides.tmuxBin;
	if (overrides.viewer) Object.assign(config.viewer, overrides.viewer);
	return config;
}

export function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

export function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

/** Wait until predicate() is true or timeout; returns boolean. */
export async function waitFor(predicate, timeoutMs = 5000, intervalMs = 100) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await sleep(intervalMs);
	}
	return await predicate();
}

/** Minimal HTTP request helper that allows custom Host headers (undici forbids them). */
export function httpRequest(port, path, { method = "GET", headers = {}, body, host = "127.0.0.1" } = {}) {
	return new Promise((resolvePromise, rejectPromise) => {
		const req = nodeHttp.request(
			{ host, port, path, method, headers },
			(res) => {
				let data = "";
				res.on("data", (chunk) => (data += chunk));
				res.on("end", () => resolvePromise({ status: res.statusCode, headers: res.headers, body: data }));
			},
		);
		req.on("error", rejectPromise);
		if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
		req.end();
	});
}
