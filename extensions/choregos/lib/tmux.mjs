/**
 * Shared, pure-ESM tmux controller for the choregos extension.
 *
 * Single tmux abstraction used by both the Pi extension (via jiti) and the
 * standalone web viewer / CLI. Zero dependencies.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findBinary } from "./config-core.mjs";

export const SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const WINDOW_RE = /^(@\d+|[A-Za-z0-9._-]{1,64})$/;
export const PANE_RE = /^%\d+$/;

/**
 * Phase 0 security: ALL choregos tmux traffic runs on a dedicated socket
 * (`tmux -L choregos`), never the user's default tmux server. Subagents must
 * not be able to reach personal sessions via `tmux send-keys` and friends.
 */
export const DEFAULT_TMUX_SOCKET = "choregos";
export const SOCKET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidSocket(value) {
	return typeof value === "string" && SOCKET_RE.test(value);
}

/** Config socket when valid, else the safe dedicated default. */
export function resolveTmuxSocket(config) {
	const socket = config?.tmux?.socket;
	return isValidSocket(socket) ? socket : DEFAULT_TMUX_SOCKET;
}

/** tmux CLI args selecting the dedicated socket (must precede any subcommand). */
export function tmuxSocketArgs(config) {
	return ["-L", resolveTmuxSocket(config)];
}

/**
 * POSIX single-quote shell helper: neutralizes all expansions (zsh EQUALS, $var,
 * $(...), globs, word splitting, quote injection) across zsh/bash/sh/dash/fish.
 */
export function shQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Format a shell-safe tmux attach command for the given target on the dedicated socket.
 *
 * Target forms:
 *   - "session"       -> tmux -L <socket> attach -t '=session'
 *   - "=session"      -> tmux -L <socket> attach -t '==session' (literal = in name)
 *   - "session:win"   -> tmux -L <socket> select-window -t '=session:win' && attach
 *   - "=session:win"  -> tmux -L <socket> select-window -t '==session:win' && attach
 *   - "" or null      -> ""
 *
 * The '=' prefix is tmux's exact-match flag (prevents prefix-collision between
 * orch-1 and orch-123). Single-quoting neutralizes all shell expansions.
 *
 * @param {string} target - tmux target (session, =session, session:window, etc.)
 * @param {Object|string} configOrSocket - config object or socket name string
 * @returns {string} shell-safe attach command, or "" for invalid/empty targets
 */
export function formatAttachCommand(target, configOrSocket) {
	// Socket resolution: string arg is a socket name; object arg extracts config.tmux.socket.
	let socket;
	if (typeof configOrSocket === "string") {
		socket = isValidSocket(configOrSocket) ? configOrSocket : DEFAULT_TMUX_SOCKET;
	} else if (configOrSocket && typeof configOrSocket === "object" && typeof configOrSocket.socket === "string") {
		socket = isValidSocket(configOrSocket.socket) ? configOrSocket.socket : DEFAULT_TMUX_SOCKET;
	} else {
		socket = resolveTmuxSocket(configOrSocket);
	}

	const raw = String(target ?? "").trim();
	if (!raw) return "";

	const bin = "tmux";
	// Split on first colon only (session:window form).
	const colon = raw.indexOf(":");

	if (colon !== -1) {
		const session = raw.slice(0, colon);
		const win = raw.slice(colon + 1);

		// Guard against malformed ":" or ":@1" (empty session).
		if (!session) return "";

		if (win) {
			// session:window -> select-window then attach to session
			return `${bin} -L ${socket} select-window -t ${shQuote(`=${session}:${win}`)} && ${bin} -L ${socket} attach -t ${shQuote(`=${session}`)}`;
		} else {
			// Trailing colon (e.g. "cg-run:") -> treat as session-only
			return `${bin} -L ${socket} attach -t ${shQuote(`=${session}`)}`;
		}
	}

	// Session-only (with or without leading '=').
	return `${bin} -L ${socket} attach -t ${shQuote(`=${raw}`)}`;
}

/**
 * Backward-compatible alias for formatAttachCommand.
 * @deprecated Use formatAttachCommand(target, config) instead
 */
export function formatTmuxAttach(config, target) {
	return formatAttachCommand(target, config);
}

/**
 * UTF-8 locale forced into every tmux child environment.
 *
 * Under the C/POSIX locale (Linux containers, launchd jobs with LANG unset) tmux
 * 3.x collapses the tab separators in `-F` format output, which would corrupt
 * every machine-readable inventory/pane read. `C.UTF-8` exists on both Debian/
 * Ubuntu and macOS, so it is the safest portable value.
 */
export const DEFAULT_UTF8_LOCALE = "C.UTF-8";
const UTF8_LOCALE_RE = /utf-?8$/i;

/** True when a locale value already selects a UTF-8 charset (e.g. "C.UTF-8", "en_US.UTF-8"). */
function isUtf8Locale(value) {
	return typeof value === "string" && UTF8_LOCALE_RE.test(value);
}

/**
 * Return a COPY of `env` whose locale variables select UTF-8 (never mutates the
 * input). POSIX precedence LC_ALL > LC_CTYPE > LANG decides whether a locale is
 * already in effect; anything non-UTF-8 (missing, empty, C, POSIX) is upgraded.
 * Values that are already UTF-8 are preserved untouched.
 */
export function ensureUtf8Locale(env = {}) {
	const out = { ...env };
	const effective = out.LC_ALL || out.LC_CTYPE || out.LANG || "";
	if (isUtf8Locale(effective)) return out;
	if (!out.LANG || !isUtf8Locale(out.LANG)) out.LANG = DEFAULT_UTF8_LOCALE;
	if (out.LC_CTYPE && !isUtf8Locale(out.LC_CTYPE)) out.LC_CTYPE = DEFAULT_UTF8_LOCALE;
	if (out.LC_ALL && !isUtf8Locale(out.LC_ALL)) out.LC_ALL = DEFAULT_UTF8_LOCALE;
	return out;
}

/**
 * Copy of env with tmux CLIENT-binding vars removed (TMUX/TMUX_PANE would make
 * a nested tmux client join the parent server instead of resolving via
 * TMUX_TMPDIR / -L). TMUX_TMPDIR is PRESERVED: it isolates the socket path.
 *
 * Also normalizes the locale to UTF-8 so tmux `-F` output keeps its tab
 * separators on every platform (env only: tmux argv is never modified).
 */
export function cleanTmuxEnv(env = process.env) {
	const out = {};
	for (const [key, value] of Object.entries(env)) {
		if (key === "TMUX" || key === "TMUX_PANE" || key === "TMUX_PLUGIN_MANAGER_PATH") continue;
		if (value === undefined) continue;
		out[key] = value;
	}
	return ensureUtf8Locale(out);
}

export function isValidSession(value) {
	return typeof value === "string" && SESSION_RE.test(value);
}
export function isValidWindow(value) {
	return typeof value === "string" && WINDOW_RE.test(value);
}
export function isValidPane(value) {
	return typeof value === "string" && PANE_RE.test(value);
}

/**
 * Parse and strictly validate a tmux target string.
 * Accepted forms: "session", "=session", "session:window", "session:@N",
 * "session:%M" (pane), or a bare pane id "%M".
 * Returns { session, window?, pane? } or throws on any invalid component.
 */
export function parseTmuxTarget(target) {
	if (typeof target !== "string" || !target) throw new Error("invalid tmux target: empty");
	if (PANE_RE.test(target)) return { pane: target };
	const text = target.startsWith("=") ? target.slice(1) : target;
	const colon = text.indexOf(":");
	const session = colon === -1 ? text : text.slice(0, colon);
	const rest = colon === -1 ? undefined : text.slice(colon + 1);
	if (!isValidSession(session)) throw new Error(`invalid tmux target: bad session "${session}"`);
	if (rest === undefined) return { session };
	if (!rest) throw new Error(`invalid tmux target: empty window in "${target}"`);
	if (PANE_RE.test(rest)) return { session, pane: rest };
	if (!isValidWindow(rest)) throw new Error(`invalid tmux target: bad window "${rest}"`);
	return { session, window: rest };
}

/** Resolve the tmux binary from config or PATH. Throws when unavailable. */
export function resolveTmuxBin(config) {
	const tmux = config?.tmuxBin || process.env.WF_TMUX_BIN || findBinary("tmux");
	if (!tmux) throw new Error("tmux binary not found (install tmux or set tmux.enabled=false in workflow.json)");
	return tmux;
}

export function tmuxRun(config, args, opts = {}) {
	const tmux = resolveTmuxBin(config);
	// The dedicated socket args ALWAYS come before any subcommand so no personal
	// tmux server is ever touched, even when the caller passes extra args.
	const res = spawnSync(tmux, [...tmuxSocketArgs(config), ...args], {
		encoding: "utf8",
		timeout: opts.timeoutMs ?? 10_000,
		...opts.spawn,
		env: cleanTmuxEnv(opts.spawn?.env ?? process.env),
	});
	return {
		status: res.status ?? (res.error ? 1 : 0),
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		error: res.error,
	};
}

function tmuxOk(config, args) {
	try {
		const res = tmuxRun(config, args);
		return res.status === 0 ? res : undefined;
	} catch {
		return undefined;
	}
}

export function hasSession(config, session) {
	if (!isValidSession(session)) return false;
	return Boolean(tmuxOk(config, ["has-session", "-t", `=${session}`]));
}

export function killSession(config, session) {
	if (!isValidSession(session)) return false;
	const res = tmuxRun(config, ["kill-session", "-t", `=${session}`]);
	return res.status === 0;
}

export function killWindow(config, target) {
	try {
		parseTmuxTarget(target);
	} catch {
		return false;
	}
	const res = tmuxRun(config, ["kill-window", "-t", target]);
	return res.status === 0;
}

/**
 * Batched machine-wide tmux inventory: sessions (with @wf_* tags), windows,
 * panes, and clients. Four fast calls total; returns empty structures when
 * tmux is unavailable.
 */
export function listTmuxInventory(config) {
	const inventory = { available: false, sessions: [], windows: [], panes: [], clients: [] };
	const sess = tmuxOk(config, [
		"list-sessions",
		"-F",
		"#{session_id}\t#{session_name}\t#{@wf_role}\t#{@wf_run_id}\t#{@wf_run_dir}\t#{@wf_cwd}\t#{@wf_model}",
	]);
	if (!sess) return inventory;
	inventory.available = true;
	for (const line of sess.stdout.split("\n")) {
		if (!line.trim()) continue;
		const [sessionId, name, role, runId, runDir, cwd, model] = line.split("\t");
		// Defensive: in a C-locale environment (e.g. launchd without LANG) tmux may
		// mangle tab separators in -F output, collapsing fields. Skip malformed lines
		// instead of emitting entries with undefined names (which crash consumers).
		if (!sessionId || !name) continue;
		inventory.sessions.push({
			sessionId,
			name,
			wfRole: role && role !== "" ? role : undefined,
			wfRunId: runId && runId !== "" ? runId : undefined,
			wfRunDir: runDir && runDir !== "" ? runDir : undefined,
			wfCwd: cwd && cwd !== "" ? cwd : undefined,
			wfModel: model && model !== "" ? model : undefined,
		});
	}
	const wins = tmuxOk(config, [
		"list-windows",
		"-a",
		"-F",
		"#{session_name}\t#{window_id}\t#{window_name}\t#{@wf_step_id}",
	]);
	if (wins) {
		for (const line of wins.stdout.split("\n")) {
			if (!line.trim()) continue;
			const [sessionName, windowId, windowName, stepId] = line.split("\t");
			inventory.windows.push({
				sessionName,
				windowId,
				windowName,
				wfStepId: stepId && stepId !== "" ? stepId : undefined,
			});
		}
	}
	const panes = tmuxOk(config, [
		"list-panes",
		"-a",
		"-F",
		"#{session_name}\t#{window_id}\t#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_path}\t#{window_active}",
	]);
	if (panes) {
		for (const line of panes.stdout.split("\n")) {
			if (!line.trim()) continue;
			const [sessionName, windowId, paneId, paneDead, panePid, panePath, windowActive] = line.split("\t");
			inventory.panes.push({
				sessionName,
				windowId,
				paneId,
				paneDead: paneDead === "1",
				panePid: Number.parseInt(panePid, 10) || undefined,
				panePath,
				windowActive: windowActive === "1",
			});
		}
	}
	const clients = tmuxOk(config, ["list-clients", "-F", "#{client_tty}\t#{session_name}\t#{history_size}"]);
	if (clients) {
		for (const line of clients.stdout.split("\n")) {
			if (!line.trim()) continue;
			const [tty, sessionName] = line.split("\t");
			inventory.clients.push({ tty, sessionName });
		}
	}
	return inventory;
}

export function tagTmuxSession(config, session, tags) {
	if (!isValidSession(session)) return;
	for (const [key, value] of Object.entries(tags ?? {})) {
		// tmux user options REQUIRE the leading "@" (e.g. @wf_role); validate that
		// shape rather than rejecting it.
		if (!/^@[A-Za-z0-9_]+$/.test(key)) continue;
		// Per-SESSION options only. The "-s" flag would write SERVER options,
		// leaking @wf_role onto every personal tmux session on the server and
		// bypassing isWorkflowManagedSession scoping. NOTE: tmux 3.8's set-option
		// rejects the "=" exact-match prefix ("no such session"), so use the
		// validated plain session name (tmux resolves exact matches first).
		tmuxRun(config, ["set-option", "-t", session, key, String(value ?? "")]);
	}
}

/**
 * Pane liveness for a specific window id (@N).
 *
 * tmux @N window IDs are RECYCLED across sessions (e.g. after a tmux server
 * restart or reboot): @0 in one session may belong to a completely unrelated
 * personal session later. When `expectedSession` is provided, the window must
 * belong to exactly that session or we return undefined — never report (or act
 * on) a recycled @N owned by another session.
 */
export function paneStatus(config, windowId, expectedSession) {
	if (!isValidWindow(windowId)) return undefined;
	const res = tmuxOk(config, [
		"list-panes",
		"-t",
		windowId,
		"-F",
		"#{session_name}\t#{pane_id}\t#{pane_dead}\t#{pane_pid}",
	]);
	if (!res) return undefined;
	const line = res.stdout.split("\n").find((l) => l.trim());
	if (!line) return undefined;
	const [sessionName, paneId, paneDead, panePid] = line.split("\t");
	if (expectedSession !== undefined && expectedSession !== null && expectedSession !== "") {
		if (sessionName !== expectedSession) return undefined; // recycled/wrong-session window id
	}
	return { sessionName, paneId, paneDead: paneDead === "1", panePid: Number.parseInt(panePid, 10) || undefined };
}

/** True when window id (@N or name) currently belongs to the given session. */
export function windowBelongsToSession(config, session, windowId) {
	if (!isValidSession(session) || !isValidWindow(windowId)) return false;
	const status = paneStatus(config, windowId, session);
	return Boolean(status);
}

export function capturePane(config, target, lines = 250) {
	parseTmuxTarget(target); // strict session/window/pane validation
	const n = Math.max(10, Math.min(1000, Number.parseInt(String(lines), 10) || 250));
	const res = tmuxRun(config, ["capture-pane", "-e", "-p", "-J", "-S", `-${n}`, "-t", target]);
	if (res.status !== 0) throw new Error(res.stderr.trim() || `tmux capture-pane failed for ${target}`);
	return res.stdout;
}

/** Sessions considered workflow-managed (linked to a run or tagged/prefixed). */
export function isWorkflowManagedSession(session, { inventory, orchestratorPrefix, sessionPrefix } = {}) {
	if (typeof session !== "string" || !session) return false;
	const orchPrefix = orchestratorPrefix ?? "orch";
	const runPrefix = sessionPrefix ?? "cg";
	if (session.startsWith(`${orchPrefix}-`) || session.startsWith(`${runPrefix}-`)) return true;
	const entry = inventory?.sessions?.find((s) => s.name === session);
	return Boolean(entry?.wfRole);
}

const SPECIAL_KEYS = new Set(["Enter", "C-c", "C-d", "Escape", "Up", "Down", "Space", "Tab", "BSpace"]);

export function sendToPane(config, { target, text, key, enter = true }) {
	parseTmuxTarget(target); // strict session/window/pane validation
	if (key !== undefined && key !== null && key !== "") {
		if (!SPECIAL_KEYS.has(key)) throw new Error(`unsupported special key: ${key}`);
		const res = tmuxRun(config, ["send-keys", "-t", target, key]);
		if (res.status !== 0) throw new Error(res.stderr.trim() || "tmux send-keys failed");
		return { ok: true };
	}
	if (typeof text === "string" && text.length > 0) {
		if (text.length > 4096) throw new Error("send text exceeds 4096 characters");
		if (text.includes("\0")) throw new Error("send text must not contain NUL bytes");
		// Literal text FIRST (`-l` makes tmux type the string verbatim), then a
		// SEPARATE Enter invocation. Appending "Enter" to the same `-l` call would
		// type the literal characters E-n-t-e-r into the pane.
		const textRes = tmuxRun(config, ["send-keys", "-t", target, "-l", "--", text]);
		if (textRes.status !== 0) throw new Error(textRes.stderr.trim() || "tmux send-keys failed");
		if (enter) {
			const enterRes = tmuxRun(config, ["send-keys", "-t", target, "Enter"]);
			if (enterRes.status !== 0) throw new Error(enterRes.stderr.trim() || "tmux send-keys Enter failed");
		}
		return { ok: true };
	}
	throw new Error("sendToPane requires either text or a supported special key");
}

/** Read the last `bytes` of a file (tail read; never loads unbounded content). */
export function readTailBytes(path, bytes = 8192) {
	try {
		const stat = statSync(path);
		if (!stat.isFile()) return "";
		const fd = openSync(path, "r");
		try {
			const start = Math.max(0, stat.size - bytes);
			const length = stat.size - start;
			const buf = Buffer.alloc(length);
			const read = readSync(fd, buf, 0, length, start);
			return buf.subarray(0, read).toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return "";
	}
}

function writeCommandFile(content) {
	const dir = join(tmpdir(), `choregos-open-${process.pid}`);
	const file = join(dir, `open-${Date.now()}-${randomBytes(3).toString("hex")}.command`);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch {
		/* ignore */
	}
	writeFileSync(file, content, { mode: 0o600 });
	chmodSync(file, 0o700);
	return file;
}

/**
 * Self-cleaning .command file: removes itself before executing the attach command.
 */
function commandFileBody(attachCmd) {
	return `#!/bin/bash\nrm -f -- "$0"; ${attachCmd}\n`;
}

function runAppleScript(script, args = []) {
	// The '--' terminator separates the script from any positional arguments.
	const res = spawnSync("/usr/bin/osascript", ["-e", script, "--", ...args], { encoding: "utf8", timeout: 10_000 });
	return {
		status: res.status ?? (res.error ? 1 : 0),
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		error: res.error,
	};
}

/**
 * Open (or focus) a terminal attached to the given tmux session/window.
 * mode: "terminal" (default) | "switch-client".
 * terminalPreference: auto | terminal | iterm | ghostty | tmux-switch.
 *
 * @param {Object} config - workflow config
 * @param {Object} opts - options object
 * @returns {Object} result with ok, status, error?, attachCommand?, etc.
 */
export function openInTerminal(
	config,
	{ session, window, mode = "terminal", terminalPreference, inventory, hooks, platform = process.platform } = {},
) {
	// `hooks` allows tests to capture the generated osascript/open commands
	// without touching real applications: { runAppleScript(script, args), openApp(app, file) }.
	const runAs = hooks?.runAppleScript ?? ((script, args) => runAppleScript(script, args));
	const openApp =
		hooks?.openApp ?? ((app, file) => spawnSync("/usr/bin/open", ["-a", app, file], { encoding: "utf8" }));

	if (!isValidSession(session)) throw new Error(`invalid tmux session: ${session}`);
	const hasWindow = window !== undefined && window !== null && window !== "";
	if (hasWindow && !isValidWindow(window)) throw new Error(`invalid tmux window: ${window}`);

	// Build the copyable error command (dedicated socket + single-quoted).
	const copyCmd = formatAttachCommand(hasWindow ? `${session}:${window}` : session, config);

	// Session existence check BEFORE touching any GUI app.
	if (inventory !== undefined && inventory !== null) {
		if (!inventory.available) {
			return {
				ok: false,
				status: 404,
				error: "tmux server is not running (no live sessions).",
				attachCommand: copyCmd,
			};
		}
		if (!(inventory.sessions ?? []).some((s) => s.name === session)) {
			return { ok: false, status: 404, error: `tmux session "${session}" is not running.`, attachCommand: copyCmd };
		}
	} else {
		if (!hasSession(config, session)) {
			return { ok: false, status: 404, error: `tmux session "${session}" is not running.`, attachCommand: copyCmd };
		}
	}

	// Window selection error check.
	if (hasWindow) {
		const sel = tmuxRun(config, ["select-window", "-t", `${session}:${window}`]);
		if (sel.status !== 0) {
			return {
				ok: false,
				status: 404,
				error:
					(sel.stderr ?? sel.error?.message ?? "").trim() ||
					`tmux window "${window}" not found in session "${session}".`,
				attachCommand: formatAttachCommand(session, config),
			};
		}
	}

	const preference = terminalPreference ?? config?.viewer?.terminal ?? "auto";

	// switch-client mode: attach an already-running tmux client to the session.
	if (mode === "switch-client" || preference === "tmux-switch") {
		let inv = inventory;
		if (!inv) {
			try {
				inv = listTmuxInventory(config);
			} catch {
				inv = { available: false, sessions: [], windows: [], panes: [], clients: [] };
			}
		}
		const client = inv?.clients?.find((c) => c.sessionName)?.tty;
		if (!client) {
			return {
				ok: false,
				status: 409,
				error: "No attached tmux client to switch (open a tmux client first, or use terminal mode).",
			};
		}
		const res = tmuxRun(config, ["switch-client", "-c", client, "-t", `=${session}`]);
		if (res.status !== 0) {
			return {
				ok: false,
				status: 409,
				error: (res.stderr ?? res.error?.message ?? "").trim() || "tmux switch-client failed",
			};
		}
		return { ok: true, mode: "switch-client", session };
	}

	// Non-macOS guard (before attempting any GUI launches).
	if (!hooks && platform !== "darwin") {
		return {
			ok: false,
			status: 501,
			error: "Open in Terminal is only supported on macOS. Copy and run the tmux attach command manually.",
			attachCommand: copyCmd,
		};
	}

	// Fetch inventory if omitted (for terminal modes that need attachedTtys).
	let inv = inventory;
	if (!inv) {
		try {
			inv = listTmuxInventory(config);
		} catch {
			inv = { available: false, sessions: [], windows: [], panes: [], clients: [] };
		}
	}
	const attachedTtys = (inv?.clients ?? []).filter((c) => c.sessionName === session).map((c) => c.tty);

	// Build the nested-TMUX-safe attach command (env -u TMUX, dedicated socket,
	// exact match). resolveTmuxBin runs HERE (after the 404/501 guards) so
	// environments without tmux on PATH still return clean JSON errors.
	const tmuxBin = resolveTmuxBin(config);
	const socketName = resolveTmuxSocket(config);
	const attachCmd = `exec env -u TMUX ${shQuote(tmuxBin)} -L ${shQuote(socketName)} attach-session -t ${shQuote(`=${session}`)}`;

	if (preference === "auto" || preference === "terminal") {
		// AppleScript with zero string interpolation (all values passed via argv).
		// Terminal.sdef valid: no 'select t' (invalid); use set selected of t, unminiaturize,
		// set index/frontmost. The window/tab scan is guarded by `(count of ttyList) > 0`
		// so an empty tty list falls straight through to `do script`.
		const script = [
			"on run argv",
			"  set targetSession to item 1 of argv",
			"  set attachCmd to item 2 of argv",
			"  set ttyList to my splitList(item 3 of argv)",
			'  tell application "Terminal"',
			"    activate",
			"    if (count of ttyList) > 0 then",
			"      repeat with w in windows",
			"        repeat with t in tabs of w",
			"          try",
			"            if tty of t is in ttyList then",
			"              set selected of t to true",
			"              try",
			"                set miniaturized of w to false",
			"              end try",
			"              set index of w to 1",
			"              set frontmost of w to true",
			'              return "focused"',
			"            end if",
			"          end try",
			"        end repeat",
			"      end repeat",
			"    end if",
			"    do script attachCmd",
			'    return "opened"',
			"  end tell",
			"end run",
			"",
			"on splitList(textValue)",
			'  if textValue is "" then return {}',
			"  return paragraphs of textValue",
			"end splitList",
		].join("\n");
		const res = runAs(script, [session, attachCmd, attachedTtys.join("\n")]);
		if (res.status === 0) {
			return {
				ok: true,
				mode: "terminal",
				app: "Terminal",
				detail: (res.stdout ?? "").trim() || "opened",
				attachCommand: attachCmd,
			};
		}
		// Fallback (e.g. macOS Automation permission denied, -1743): self-cleaning .command launcher.
		const file = writeCommandFile(commandFileBody(attachCmd));
		const openRes = openApp("Terminal", file);
		if (openRes.status !== 0) {
			return {
				ok: false,
				status: 500,
				error: `Failed to open Terminal (${(res.stderr ?? res.error?.message ?? "").trim() || res.status}; open fallback: ${(openRes.stderr ?? openRes.error?.message ?? "").trim() || openRes.status})`,
				attachCommand: copyCmd,
			};
		}
		return {
			ok: true,
			mode: "terminal",
			app: "Terminal",
			fallback: true,
			attachCommand: attachCmd,
			note: "Opened a new Terminal window via .command fallback. To let the viewer focus existing Terminal tabs, grant Automation permission to Terminal.app when macOS prompts.",
		};
	}

	if (preference === "iterm") {
		// iTerm2 requires an explicit shell wrapper (not bare 'exec ...').
		const itermCmd = `/bin/bash -c ${shQuote(attachCmd)}`;
		const script = [
			"on run argv",
			"  set itermCmd to item 1 of argv",
			'  tell application "iTerm"',
			"    activate",
			"    create window with default profile command itermCmd",
			'    return "opened"',
			"  end tell",
			"end run",
		].join("\n");
		const res = runAs(script, [itermCmd]);
		if (res.status === 0) {
			return {
				ok: true,
				mode: "terminal",
				app: "iTerm",
				detail: (res.stdout ?? "").trim() || "opened",
				attachCommand: attachCmd,
			};
		}
		const file = writeCommandFile(commandFileBody(attachCmd));
		const openRes = openApp("iTerm", file);
		if (openRes.status !== 0) {
			return {
				ok: false,
				status: 500,
				error: `Failed to open iTerm (${(res.stderr ?? res.error?.message ?? "").trim() || res.status}; open fallback: ${(openRes.stderr ?? openRes.error?.message ?? "").trim() || openRes.status})`,
				attachCommand: copyCmd,
			};
		}
		return { ok: true, mode: "terminal", app: "iTerm", fallback: true, attachCommand: attachCmd };
	}

	if (preference === "ghostty") {
		const file = writeCommandFile(commandFileBody(attachCmd));
		const openRes = openApp("Ghostty", file);
		if (openRes.status !== 0) {
			return {
				ok: false,
				status: 500,
				error: `Failed to open Ghostty (${(openRes.stderr ?? openRes.error?.message ?? "").trim() || openRes.status})`,
				attachCommand: copyCmd,
			};
		}
		return { ok: true, mode: "terminal", app: "Ghostty", fallback: true, attachCommand: attachCmd };
	}

	return { ok: false, status: 400, error: `unknown terminal preference: ${preference}`, attachCommand: copyCmd };
}

/**
 * Terminate a process group started from a step.pid file (SIGTERM -> 1500ms -> SIGKILL).
 * Returns true when a PID file was found and signalled.
 */
export function killProcessGroup(pidFilePath) {
	try {
		if (!existsSync(pidFilePath)) return false;
		const pid = Number.parseInt(readFileSync(pidFilePath, "utf8").trim(), 10);
		if (!Number.isFinite(pid) || pid <= 0) return false;
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				return false;
			}
		}
		const deadline = Date.now() + 1500;
		while (Date.now() < deadline) {
			try {
				process.kill(pid, 0);
			} catch {
				return true;
			}
			const wait = spawnSync("/bin/sleep", ["0.1"], { timeout: 500 });
			if (wait.error) break;
		}
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* already gone */
			}
		}
		return true;
	} catch {
		return false;
	}
}

export { existsSync, resolve };
