/**
 * Shared test helpers for the choregos test suite.
 *
 * - Thin jiti loader so tests can import the TypeScript extension modules
 *   (lib/*.ts) exactly the way Pi loads them.
 * - Isolated tmux servers via TMUX_TMPDIR (never touches the user's real tmux).
 * - Temp run/config fixtures with fake pi/agy binaries.
 */
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as nodeHttp from "node:http";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureUtf8Locale } from "../lib/tmux.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const EXT_DIR = resolve(THIS_DIR, "..");
const JITI_REL = join("node_modules", "jiti", "lib", "jiti.mjs");

function isFile(value) {
	try {
		return statSync(value).isFile();
	} catch {
		return false;
	}
}

/** jiti entry point inside a node_modules root, or undefined. */
function jitiIn(root) {
	const candidate = join(root, JITI_REL);
	return isFile(candidate) ? candidate : undefined;
}

/** Explicit JITI_PATH override (a file, or a dir containing lib/jiti.mjs). */
function fromExplicitEnv(envPath) {
	if (!envPath) return undefined;
	const value = String(envPath);
	if (isFile(value)) return resolve(value);
	const nested = join(value, "lib", "jiti.mjs");
	return isFile(nested) ? resolve(nested) : undefined;
}

/** Newest pi release under ~/.pi/agent/install/releases shipping a bundled jiti. */
function fromPiReleases(releasesDir) {
	if (!existsSync(releasesDir)) return undefined;
	let releases = [];
	try {
		releases = readdirSync(releasesDir);
	} catch {
		return undefined;
	}
	for (const release of releases.sort().reverse()) {
		const candidate = join(releasesDir, release, JITI_REL);
		if (isFile(candidate)) return candidate;
	}
	return undefined;
}

/** Default `require.resolve` implementation (bound to this module's own path). */
function defaultResolvePkg(specifier) {
	return createRequire(import.meta.url).resolve(specifier);
}

/**
 * `require.resolve("jiti/package.json")` walks every ancestor node_modules (so it
 * also finds a jiti installed above the current directory, e.g. when running
 * inside `.choregos/worktrees/<runId>`). The resolved manifest lives INSIDE the
 * jiti package, so its entry point is `lib/jiti.mjs` next to it.
 */
function fromRequireResolve(resolvePkg) {
	const pkgPath = resolvePkg("jiti/package.json");
	if (!pkgPath) return undefined;
	const candidate = join(dirname(pkgPath), "lib", "jiti.mjs");
	return isFile(candidate) ? candidate : undefined;
}

/** Local node_modules fallbacks (explicit roots, then the require.resolve walk). */
function fromLocalNodeModules(candidateRoots, resolvePkg) {
	for (const root of candidateRoots) {
		const found = jitiIn(root);
		if (found) return found;
	}
	try {
		return fromRequireResolve(resolvePkg);
	} catch {
		return undefined;
	}
}

/**
 * Resolve the jiti used to load TypeScript modules in tests.
 *
 * Lookup order (first hit wins):
 *   1. explicit `JITI_PATH` env override;
 *   2. the jiti bundled with an installed pi release
 *      (`~/.pi/agent/install/releases/<newest>/node_modules/jiti`);
 *   3. a locally installed `node_modules/jiti` (extension dir, repo root, then
 *      the usual ancestor lookup via `require.resolve("jiti/package.json")`).
 *
 * Overridable inputs (`opts`): `envPath`/`env` for the JITI_PATH override,
 * `releasesDir`, `candidateRoots`, and `resolvePkg` (defaults to
 * `createRequire(import.meta.url).resolve`; set `useRequireResolve: false` or a
 * stub `resolvePkg` to exercise the fallback chain in isolation).
 */
export function resolveJitiPath(opts = {}) {
	const env = opts.env ?? process.env;
	const explicit = fromExplicitEnv(opts.envPath ?? env.JITI_PATH);
	if (explicit) return explicit;
	const releasesDir = opts.releasesDir ?? join(homedir(), ".pi/agent/install/releases");
	const fromPi = fromPiReleases(releasesDir);
	if (fromPi) return fromPi;
	const candidateRoots = opts.candidateRoots ?? [EXT_DIR, resolve(EXT_DIR, "..", "..")];
	const resolvePkg = opts.resolvePkg ?? (opts.useRequireResolve === false ? () => undefined : defaultResolvePkg);
	const local = fromLocalNodeModules(candidateRoots, resolvePkg);
	if (local) return local;
	throw new Error(
		`Could not locate jiti for TypeScript test imports. Checked: JITI_PATH env override, ${releasesDir}/*/${JITI_REL}, and ${JITI_REL} under ${candidateRoots.join(", ")}.`,
	);
}

/** Locate the jiti used for loading .ts modules (see resolveJitiPath). */
export function findJitiPath() {
	return resolveJitiPath();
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
 *
 *  The locale is also normalized to UTF-8 (shared with production code via
 *  ensureUtf8Locale) so tmux `-F` output keeps its tab separators.
 */
export function stripTmuxVars(env) {
	const out = {};
	for (const [key, value] of Object.entries(env)) {
		if (TMUX_STRIP_KEYS.has(key)) continue;
		out[key] = value;
	}
	return ensureUtf8Locale(out);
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

/**
 * ============================== UI HELPER HARNESS ==============================
 * Unit-test web/ui.html's real browser-module helpers outside a browser by
 * extracting them from the <script type="module"> block and evaluating them
 * inside stubbed DOM globals (document/window/navigator/toast).
 */

/** The <script type="module"> body of web/ui.html (throws when missing). */
export function extractUiScript() {
	const html = readFileSync(join(EXT_DIR, "web/ui.html"), "utf8");
	const m = html.match(/<script type="module">([\s\S]*?)<\/script>/);
	if (!m) throw new Error('web/ui.html must contain a <script type="module"> block');
	return m[1];
}

/** Index of a top-level `function NAME(` or `async function NAME(` declaration. */
function topLevelFnIndex(source, name) {
	const re = new RegExp(`^(?:async\\s+)?function\\s+${name}\\s*\\(`, "m");
	const m = re.exec(source);
	return m ? m.index : -1;
}

/**
 * End index (exclusive) of a function body: first brace-balanced closing brace,
 * ignoring braces inside comments, string literals, and template literals
 * (including `${...}` nested expressions and backticks inside them). Uses an
 * explicit stack of template-literal nesting levels so `${` opens a new level
 * whose braces count toward the balance.
 */
function braceBalancedEnd(source, start) {
	let i = source.indexOf("{", start);
	if (i === -1) return -1;
	// Each stack entry: { kind: "code" | "template", depth }. Starts at -1 so the
	// function body's own opening `{` brings it to 0 and its closing `}` returns.
	const stack = [{ kind: "code", depth: -1 }];
	while (i < source.length) {
		const top = stack[stack.length - 1];
		const ch = source[i];
		if (top.kind === "template") {
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === "`") {
				stack.pop();
				i++;
				continue;
			}
			if (ch === "$" && source[i + 1] === "{") {
				stack.push({ kind: "code", depth: 0 });
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		// kind === "code"
		if (ch === "/" && source[i + 1] === "/") {
			const nl = source.indexOf("\n", i);
			if (nl === -1) return -1;
			i = nl;
		} else if (ch === "/" && source[i + 1] === "*") {
			const end = source.indexOf("*/", i + 2);
			if (end === -1) return -1;
			i = end + 1;
		} else if (ch === "/") {
			// Regex literal: scan to the closing unescaped `/` (bracket classes
			// may contain `/`). Only when the previous code character makes a regex
			// plausible (never treat division as a regex).
			let j = i - 1;
			while (j >= 0 && /\s/.test(source[j])) j--;
			const prev = j >= 0 ? source[j] : "";
			if (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev)) {
				let k = i + 1;
				let inClass = false;
				while (k < source.length) {
					const c3 = source[k];
					if (c3 === "\\") {
						k += 2;
						continue;
					}
					if (c3 === "[") inClass = true;
					else if (c3 === "]") inClass = false;
					else if (c3 === "/" && !inClass) break;
					else if (c3 === "\n") break; // not a regex after all
					k++;
				}
				if (k < source.length && source[k] === "/") {
					i = k + 1;
					continue;
				}
			}
			i++;
		} else if (ch === '"' || ch === "'") {
			i++;
			while (i < source.length && source[i] !== ch) {
				if (source[i] === "\\") i++;
				i++;
			}
			i++;
		} else if (ch === "`") {
			stack.push({ kind: "template", depth: 0 });
			i++;
		} else if (ch === "{") {
			top.depth++;
			i++;
		} else if (ch === "}") {
			if (stack.length === 1) {
				if (top.depth === 0) return i + 1; // closing the function body
				top.depth--;
			} else {
				// Closing a `${...}` expression: pop back into the template level.
				if (top.depth === 0) stack.pop();
				else top.depth--;
			}
			i++;
		} else {
			i++;
		}
	}
	return -1;
}

/** Fresh call log for one ui.html helper harness instance. */
function freshCallLog() {
	return {
		written: [],
		toasts: [],
		execCommandCalls: 0,
		copiedText: null,
		textareaRemoved: false,
		selectionRestored: false,
		rangesAdded: 0,
	};
}

/**
 * Evaluate web/ui.html's real browser-module helpers inside a stubbed DOM so the
 * dashboard logic can be unit-tested outside a browser.
 *
 * opts: {
 *   socket          - value for state.snapshot.tmuxSocket (undefined -> "choregos" default)
 *   clipboard       - "present" | "absent" (navigator.clipboard === undefined, as over
 *                     non-secure HTTP) | "reject" (writeText rejects NotAllowedError)
 *                     | "no-navigator" (typeof navigator === "undefined")
 *   execCommandOk   - true | false | "throw" (document.execCommand behavior)
 * }
 * Returns { attachCommandFor, parsePaneTarget, shQuote, tmuxSocket,
 *           fallbackCopyText, copyText(text) -> { threw, returned, calls } }.
 */
export async function loadUiHelpers(opts = {}) {
	const isSecureContext = opts.isSecureContext === true;
	const clipboardMode = opts.clipboard ?? "present";
	const execCommandOk = opts.execCommandOk !== false && opts.execCommandOk !== "throw" ? true : opts.execCommandOk;
	// Literal injected into the prelude: `true` / `false` / `"throw"`.
	const execLiteral = execCommandOk === "throw" ? '"throw"' : String(execCommandOk === true);
	const socket = opts.socket;
	const calls = freshCallLog();

	const source = extractUiScript();
	// Extract the SOCKET_RE constant declaration (a single line; brace scanning
	// does not apply to regex literals like {0,63} inside it).
	const sockReLine = source.match(/^const SOCKET_RE = .*$/m);
	if (!sockReLine) throw new Error("web/ui.html must define const SOCKET_RE");
	const wanted = ["tmuxSocket", "shQuote", "attachCommandFor", "fallbackCopyText", "copyText", "parsePaneTarget"];
	const blocks = [sockReLine[0]];
	for (const name of wanted) {
		const idx = topLevelFnIndex(source, name);
		if (idx === -1) throw new Error(`web/ui.html must define function ${name}()`);
		const end = braceBalancedEnd(source, idx);
		if (end === -1) throw new Error(`web/ui.html: could not find the end of ${name}()`);
		blocks.push(source.slice(idx, end));
	}

	const dir = makeTempDir("wf-uihelpers-");
	const file = join(dir, `ui-helpers-${randomBytes(4).toString("hex")}.mjs`);
	writeFileSync(
		file,
		`${blocks.join("\n\n")}\nglobalThis.__ui = { tmuxSocket, shQuote, attachCommandFor, fallbackCopyText, parsePaneTarget, copyText };\n`,
	);

	// Stub DOM factories live HERE (not in the module prelude) because they must
	// exist before the extracted module code is imported and invoked.
	const makeStubDoc = () => {
		let lastTextarea = null;
		return {
			createElement(tag) {
				const node = {
					tag,
					style: {},
					attrs: {},
					setAttribute(k, v) {
						this.attrs[k] = v;
					},
					append() {},
					remove() {
						if (lastTextarea === node) calls.textareaRemoved = true;
					},
					focus() {},
					select() {},
					setSelectionRange(a, b) {
						this.range = [a, b];
					},
				};
				let v = "";
				Object.defineProperty(node, "value", {
					get: () => v,
					set: (nv) => {
						v = String(nv);
					},
				});
				if (tag === "textarea") lastTextarea = node;
				return node;
			},
			body: { append() {} },
			execCommand(name) {
				if (name !== "copy") return false;
				calls.execCommandCalls++;
				calls.copiedText = lastTextarea ? lastTextarea.value : null;
				if (execLiteral === '"throw"') throw new Error("execCommand copy exploded");
				return execLiteral === "true";
			},
		};
	};
	const makeStubWindow = () => ({
		isSecureContext,
		getSelection() {
			return {
				rangeCount: 1,
				getRangeAt() {
					return {
						cloneRange() {
							return { __saved: true };
						},
					};
				},
				removeAllRanges() {},
				addRange() {
					calls.rangesAdded++;
					calls.selectionRestored = true;
				},
			};
		},
	});

	// Install stubs before import (module body runs the extracted code paths).
	const installStubs = () => {
		// tmuxSocket() reads `state.snapshot?.tmuxSocket`; install it per call so the
		// configured socket is visible even after module-load cleanup.
		globalThis.state = { snapshot: socket === undefined ? null : { tmuxSocket: socket } };
		globalThis.document = makeStubDoc();
		globalThis.window = makeStubWindow();
		const navValue =
			clipboardMode === "no-navigator"
				? undefined
				: clipboardMode === "absent"
					? { clipboard: undefined }
					: clipboardMode === "reject"
						? {
								clipboard: {
									writeText: async (t) => {
										calls.written.push(t);
										const e = new Error("NotAllowedError: write failed");
										e.name = "NotAllowedError";
										throw e;
									},
								},
							}
						: {
								clipboard: {
									writeText: async (t) => {
										calls.written.push(t);
									},
								},
							};
		Object.defineProperty(globalThis, "navigator", { configurable: true, value: navValue });
	};
	const restoreGlobals = (saved) => {
		delete globalThis.state;
		for (const key of ["document", "window"]) {
			if (saved[key] === undefined) delete globalThis[key];
			else globalThis[key] = saved[key];
		}
		if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
		else delete globalThis.navigator;
		delete globalThis.toast;
	};

	const saved = {
		document: globalThis.document,
		window: globalThis.window,
		navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
	};
	let mod;
	try {
		installStubs();
		globalThis.toast = (message) => calls.toasts.push(String(message));
		// Unique module URL per instance: Node must never hand back a cached copy.
		mod = await import(`${pathToFileURL(file).href}?v=${randomBytes(4).toString("hex")}`);
	} finally {
		restoreGlobals(saved);
		cleanupDir(dir);
	}
	const api = globalThis.__ui ?? mod?.__ui;
	delete globalThis.__ui;

	const run = async (fn) => {
		const saved2 = {
			document: globalThis.document,
			window: globalThis.window,
			navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
		};
		try {
			installStubs();
			globalThis.toast = (message) => calls.toasts.push(String(message));
			return await fn();
		} finally {
			restoreGlobals(saved2);
		}
	};

	return {
		calls,
		isSecureContext,
		clipboardMode,
		tmuxSocket: (override) => {
			globalThis.state = { snapshot: socket === undefined ? null : { tmuxSocket: socket } };
			try {
				return api.tmuxSocket(override);
			} finally {
				delete globalThis.state;
			}
		},
		shQuote: (value) => api.shQuote(value),
		attachCommandFor: (target, override) => {
			globalThis.state = { snapshot: socket === undefined ? null : { tmuxSocket: socket } };
			try {
				return api.attachCommandFor(target, override);
			} finally {
				delete globalThis.state;
			}
		},
		parsePaneTarget: (target) => api.parsePaneTarget(target),
		fallbackCopyText: (text) =>
			run(() => {
				try {
					const returned = api.fallbackCopyText(text);
					return { threw: false, returned, calls };
				} catch (error) {
					return { threw: true, error: String(error), calls };
				}
			}),
		copyText: (text) =>
			run(async () => {
				try {
					const returned = await api.copyText(text);
					return { threw: false, returned, calls };
				} catch (error) {
					return { threw: true, error: error instanceof Error ? (error.stack ?? String(error)) : String(error), calls };
				}
			}),
	};
}

/** Minimal HTTP request helper that allows custom Host headers (undici forbids them). */
export function httpRequest(port, path, { method = "GET", headers = {}, body, host = "127.0.0.1" } = {}) {
	return new Promise((resolvePromise, rejectPromise) => {
		const req = nodeHttp.request({ host, port, path, method, headers }, (res) => {
			let data = "";
			res.on("data", (chunk) => (data += chunk));
			res.on("end", () => resolvePromise({ status: res.statusCode, headers: res.headers, body: data }));
		});
		req.on("error", rejectPromise);
		if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
		req.end();
	});
}
