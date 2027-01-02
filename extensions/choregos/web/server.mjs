/**
 * Lightweight HTTP + SSE server for the choregos Theatron web viewer.
 *
 * Zero dependencies (node:http). Default bind 127.0.0.1:7745; configurable for
 * Tailscale/non-localhost exposure with mandatory token auth. Singleton lockfile
 * at <runsRoot>/.viewer.json (mode 0600).
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "../lib/config-core.mjs";
import { abortRunOnDisk, recoverRunOnDisk, resumeOrchestrator } from "../lib/orchestrator.mjs";
import { isProcessAlive, isSafeRunId, runsRoot } from "../lib/state-core.mjs";
import {
	capturePane,
	formatAttachCommand,
	isWorkflowManagedSession,
	killProcessGroup,
	killSession,
	killWindow,
	listTmuxInventory,
	openInTerminal,
	parseTmuxTarget,
	sendToPane,
} from "../lib/tmux.mjs";
import { discoverWorkflows } from "./discovery.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const UI_HTML_PATH = join(THIS_DIR, "ui.html");
export const VIEWER_VERSION = 1;
const MAX_ARTIFACT_BYTES = 512 * 1024;
const SSE_POLL_MS = 2000;
const SSE_KEEPALIVE_MS = 15_000;

function timingSafeEqualStr(a, b) {
	const ba = Buffer.from(String(a ?? ""));
	const bb = Buffer.from(String(b ?? ""));
	if (ba.length !== bb.length) return false;
	// Constant-time compare.
	let diff = 0;
	for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
	return diff === 0;
}

function isLocalHost(host) {
	const h = String(host ?? "").toLowerCase();
	return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost";
}

export function viewerLockPath(config) {
	return join(runsRoot(process.cwd(), config), ".viewer.json");
}

export async function readViewerLock(config) {
	try {
		return JSON.parse(await readFile(viewerLockPath(config), "utf8"));
	} catch {
		return undefined;
	}
}

export async function viewerStatus(config) {
	const lock = await readViewerLock(config);
	if (!lock) return { running: false, lockPresent: false };
	const alive = isProcessAlive(lock.pid);
	return { running: alive, lockPresent: true, ...lock, alive };
}

async function writeViewerLock(config, info) {
	const path = viewerLockPath(config);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(info, null, 2), "utf8");
	await chmod(path, 0o600).catch(() => {});
}

async function removeViewerLock(config) {
	const { rm } = await import("node:fs/promises");
	await rm(viewerLockPath(config), { force: true });
}

function sendJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(payload),
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
	});
	res.end(payload);
}

function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
	res.writeHead(status, {
		"Content-Type": contentType,
		"Content-Length": Buffer.byteLength(text),
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
	});
	res.end(text);
}

/**
 * Create (but do not start) the viewer server.
 * options: { config?, host?, port?, bindHost?, allowedHosts?, authToken?, remoteMode? }
 * `bindHost` overrides the address actually bound (tests simulate a Tailscale
 * bind on 127.0.0.1); `remoteMode` forces the non-localhost auth model.
 */
export function createViewerServer(options = {}) {
	const config = options.config ?? defaultConfig();
	const viewerCfg = config.viewer ?? {};
	const host = options.host ?? viewerCfg.host ?? "127.0.0.1";
	const port = options.port ?? viewerCfg.port ?? 7745;
	const bindHost = options.bindHost ?? host;
	const remoteMode = options.remoteMode ?? !isLocalHost(host);
	const allowedHosts = [...(options.allowedHosts ?? viewerCfg.allowedHosts ?? [])];
	const token = options.authToken ?? viewerCfg.authToken ?? randomBytes(32).toString("hex");
	const startedAt = new Date().toISOString();

	const sseClients = new Set();
	let pollTimer = null;
	let lastSnapshotJson = "";
	// Last emitted snapshot (generatedAt excluded from the diff key so volatile
	// timestamps never trigger spurious SSE frames).
	let lastSnapshot = null;
	// Updated in start() when binding an ephemeral port (port 0).
	let effectivePort = port;

	function buildAllowedHostSet() {
		const set = new Set();
		const addExact = (value) => {
			const v = String(value ?? "")
				.trim()
				.toLowerCase();
			if (v) set.add(v);
		};
		// Exact host:port forms (with the configured/loopback ports).
		for (const h of [
			`127.0.0.1:${effectivePort}`,
			`localhost:${effectivePort}`,
			`[::1]:${effectivePort}`,
			`${host}:${effectivePort}`,
			`${bindHost}:${effectivePort}`,
			...allowedHosts,
		]) {
			addExact(h);
		}
		// Bare (portless) forms of the CONFIGURED hosts only — never arbitrary hosts.
		for (const h of [host, bindHost, ...allowedHosts]) {
			const bare = String(h ?? "")
				.trim()
				.toLowerCase()
				.replace(/:\d+$/, "");
			if (bare) set.add(bare);
		}
		// Bare allowedHosts entries (hostname or IP WITHOUT an explicit :port) also
		// need their port-suffixed form: browsers send `Origin: http://<host>:<port>`
		// on POSTs, and sameOrigin() compares against `URL.host` (which includes the
		// port). Without this, an authenticated POST to a Tailscale host listed bare
		// in allowedHosts would be rejected as "foreign Origin" (403).
		for (const h of allowedHosts) {
			const raw = String(h ?? "")
				.trim()
				.toLowerCase();
			if (!raw) continue;
			if (/^\[[0-9a-f:.]+\]$/.test(raw)) {
				// Bracketed IPv6 literal: host:port form is [addr]:port.
				set.add(`${raw}:${effectivePort}`);
			} else if (!raw.includes(":")) {
				// Bare hostname or IPv4: add host:port form.
				set.add(`${raw}:${effectivePort}`);
			}
		}
		return set;
	}
	let allowedHostSet = buildAllowedHostSet();

	function hostAllowed(req) {
		const raw = String(req.headers.host ?? "").trim();
		if (!raw) return false;
		const lower = raw.toLowerCase();
		if (allowedHostSet.has(lower)) return true;
		// Also accept the bare hostname without port for common local cases.
		const bare = lower.replace(/:\d+$/, "");
		if (allowedHostSet.has(bare)) return true;
		// Localhost binds only: any localhost/127.0.0.1/[::1] Host form is fine.
		// Remote binds (e.g. Tailscale) must NEVER accept arbitrary Host headers —
		// the previous `isLocalHost(bare) === !remoteMode` check inverted this and
		// allowed any non-localhost Host in remote mode (DNS-rebinding hole).
		if (!remoteMode && isLocalHost(bare)) return true;
		return false;
	}

	/** Token from headers ONLY (X-WF-Token or Authorization: Bearer). Never cookies. */
	function extractHeaderToken(req) {
		const header = req.headers["x-wf-token"];
		if (typeof header === "string" && header) return header;
		const auth = req.headers.authorization;
		if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7);
		return undefined;
	}

	/** Token from the wf_token cookie; malformed percent-encoding never throws. */
	function extractCookieToken(req) {
		const cookie = req.headers.cookie ?? "";
		for (const part of cookie.split(";")) {
			const [k, ...v] = part.trim().split("=");
			if (k === "wf_token") {
				try {
					return decodeURIComponent(v.join("="));
				} catch {
					return undefined;
				}
			}
		}
		return undefined;
	}

	function extractToken(req) {
		return extractHeaderToken(req) ?? extractCookieToken(req);
	}

	function authed(req) {
		const provided = extractToken(req);
		return provided !== undefined && timingSafeEqualStr(provided, token);
	}

	/** Mutations require an EXPLICIT header token (cookie-only POSTs are rejected). */
	function hasValidHeaderToken(req) {
		const provided = extractHeaderToken(req);
		return provided !== undefined && timingSafeEqualStr(provided, token);
	}

	function sameOrigin(req) {
		const origin = req.headers.origin;
		if (!origin) return true; // non-browser clients (curl, CLI) send no Origin
		try {
			const u = new URL(origin);
			return (
				allowedHostSet.has(u.host) ||
				allowedHostSet.has(`${u.hostname}:${u.port || (u.protocol === "https:" ? 443 : 80)}`)
			);
		} catch {
			return false;
		}
	}

	function findRunDir(projectKey, runId) {
		if (!isSafeRunId(runId)) return undefined;
		const root = runsRoot(process.cwd(), config);
		if (!/^[A-Za-z0-9._-]{1,64}$/.test(projectKey)) return undefined;
		const dir = resolve(root, projectKey, runId);
		if (!dir.startsWith(resolve(root) + sep)) return undefined;
		return existsSync(join(dir, "state.json")) ? dir : undefined;
	}

	function parseBody(req) {
		return new Promise((resolvePromise, rejectPromise) => {
			let data = "";
			req.on("data", (chunk) => {
				data += chunk;
				if (data.length > 64 * 1024) {
					rejectPromise(new Error("body too large"));
					req.destroy();
				}
			});
			req.on("end", () => {
				if (!data.trim()) return resolvePromise({});
				try {
					resolvePromise(JSON.parse(data));
				} catch (_error) {
					rejectPromise(new Error("invalid JSON body"));
				}
			});
			req.on("error", rejectPromise);
		});
	}

	function emitSnapshot(snapshot) {
		const { generatedAt: _volatile, ...stable } = snapshot;
		const json = JSON.stringify(stable);
		if (json === lastSnapshotJson) return;
		lastSnapshotJson = json;
		lastSnapshot = snapshot;
		const payload = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
		for (const res of sseClients) {
			try {
				res.write(payload);
			} catch {
				sseClients.delete(res);
			}
		}
	}

	async function pollOnce() {
		try {
			const snapshot = await discoverWorkflows({ config });
			emitSnapshot(snapshot);
		} catch {
			/* keep SSE alive even if a scan fails */
		}
	}

	function ensurePolling() {
		if (pollTimer || sseClients.size === 0) return;
		pollTimer = setInterval(() => {
			if (sseClients.size === 0) {
				clearInterval(pollTimer);
				pollTimer = null;
				return;
			}
			pollOnce();
		}, SSE_POLL_MS);
		pollTimer.unref?.();
	}

	const server = createServer(async (req, res) => {
		let url;
		try {
			url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
		} catch {
			// Malformed URL/Host header (e.g. a space in Host): reject cleanly instead
			// of throwing an unhandled rejection that crashes the whole server.
			return sendText(res, 400, "Bad request: malformed URL or Host header");
		}
		const path = url.pathname;

		// The ENTIRE handler body lives inside try/catch: no malformed header
		// (cookie, Origin, ...) may ever crash the server via an unhandled rejection.
		try {
			// Health is open WITHOUT auth, but ONLY for liveness probes (GET/HEAD):
			// POST /api/health must fall through to the mutation auth checks.
			if (path === "/api/health" && (req.method === "GET" || req.method === "HEAD")) {
				return sendJson(res, 200, { ok: true, pid: process.pid, version: VIEWER_VERSION, startedAt, remoteMode });
			}

			if (!hostAllowed(req)) {
				return sendText(res, 403, "Forbidden: invalid Host header");
			}

			// Cookie bootstrap on GET /?token=<token> (BOTH localhost and remote):
			// the token is stripped from history via the 302; non-GET requests never
			// trigger bootstrap.
			if (req.method === "GET" && path === "/" && url.searchParams.has("token")) {
				const q = url.searchParams.get("token");
				if (!q || !timingSafeEqualStr(q, token)) return sendText(res, 401, "Unauthorized: invalid token");
				res.writeHead(302, {
					Location: "/",
					"Set-Cookie": `wf_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
					"X-Frame-Options": "DENY",
				});
				res.end();
				return;
			}

			if (remoteMode) {
				// Non-localhost bind (e.g. Tailscale): EVERY endpoint except GET/HEAD
				// /api/health requires valid auth (header, cookie, or the ?token=
				// bootstrap above).
				if (!authed(req)) {
					return sendText(
						res,
						401,
						"Unauthorized: provide X-WF-Token header, Authorization: Bearer <token>, wf_token cookie, or ?token=<token> on GET /",
					);
				}
			}

			// Phase 0 hardening: EVERY mutation (in localhost AND remote mode) must
			// carry an EXPLICIT header token (X-WF-Token / Authorization: Bearer).
			// - Unauthenticated POSTs with no Origin header ALWAYS fail (403).
			// - Cookie-only POSTs (CSRF-style replay) ALWAYS fail (403).
			if (req.method !== "GET" && req.method !== "HEAD") {
				if (!hasValidHeaderToken(req)) {
					return sendText(res, 403, "Forbidden: missing or invalid X-WF-Token");
				}
				if (!sameOrigin(req)) {
					return sendText(res, 403, "Forbidden: foreign Origin");
				}
			}

			if (req.method === "GET" && path === "/") {
				let html = await readFile(UI_HTML_PATH, "utf8");
				// Phase 0 hardening: the auth token is embedded ONLY for
				// authenticated requests. An unauthenticated local process (including
				// a subagent) gets a read-only dashboard with `const TOKEN = ""` and
				// can never scrape the server secret in one GET.
				const embeddedToken = authed(req) ? token : "";
				// JSON.stringify safely escapes the token for JS string embedding, BUT
				// a custom viewer.authToken containing "$'", "$&", or "</script>" could
				// still corrupt String.replace semantics or break out of the script tag.
				// Use a replacement CALLBACK (no $-pattern interpretation) and escape
				// "<" as \u003c so no literal "</script>" can ever appear in the output.
				html = html
					.replace('"__WF_TOKEN__"', () => JSON.stringify(embeddedToken).replace(/</g, "\\u003c"))
					.replaceAll("__WF_PORT__", String(effectivePort));
				return sendText(res, 200, html, "text/html; charset=utf-8");
			}

			if (req.method === "GET" && path === "/api/workflows") {
				const snapshot = await discoverWorkflows({ config });
				return sendJson(res, 200, snapshot);
			}

			if (req.method === "GET" && path === "/api/events") {
				res.writeHead(200, {
					"Content-Type": "text/event-stream",
					"Cache-Control": "no-store",
					Connection: "keep-alive",
					"X-Accel-Buffering": "no",
					// Same security headers as every other response (SSE streams must
					// never be sniffed as HTML or framed).
					"X-Content-Type-Options": "nosniff",
					"X-Frame-Options": "DENY",
				});
				sseClients.add(res);
				// Send the CURRENT snapshot directly to this client (the shared
				// lastSnapshotJson dedupe must not starve newly connected clients).
				if (lastSnapshot) {
					try {
						res.write(`event: snapshot\ndata: ${JSON.stringify(lastSnapshot)}\n\n`);
					} catch {
						sseClients.delete(res);
					}
				}
				ensurePolling();
				const keepalive = setInterval(() => {
					try {
						res.write(": keepalive\n\n");
					} catch {
						/* ignore */
					}
				}, SSE_KEEPALIVE_MS);
				keepalive.unref?.();
				pollOnce().catch(() => {});
				req.on("close", () => {
					clearInterval(keepalive);
					sseClients.delete(res);
				});
				return;
			}

			if (req.method === "GET" && path === "/api/tmux/pane") {
				const target = url.searchParams.get("target") ?? "";
				const lines = Number.parseInt(url.searchParams.get("lines") ?? "250", 10);
				const guard = guardTmuxTarget(config, target);
				if (!guard.ok) {
					return sendText(res, 403, guard.error);
				}
				try {
					const text = capturePane(config, target, Number.isFinite(lines) ? lines : 250);
					return sendJson(res, 200, { target, lines: Number.isFinite(lines) ? lines : 250, text });
				} catch (error) {
					console.error("viewer: tmux pane capture failed:", error);
					return sendText(res, 404, "Pane not found");
				}
			}

			const artifactMatch = path.match(/^\/api\/workflows\/([^/]+)\/([^/]+)\/artifact$/);
			if (req.method === "GET" && artifactMatch) {
				const [, projectKey, runId] = artifactMatch;
				const runDir = findRunDir(projectKey, runId);
				if (!runDir) return sendText(res, 404, "Run not found");
				const rel = url.searchParams.get("path") ?? "";
				if (!rel) return sendText(res, 400, "missing path");
				const realRoot = await realpath(runDir);
				// Normalized-path containment check BEFORE realpath: nonexistent
				// traversal paths (e.g. ../../etc/passwd) must be rejected as 403,
				// not fall through to a 404 "not found".
				const normalized = resolve(realRoot, rel);
				if (normalized !== realRoot && !normalized.startsWith(realRoot + sep)) {
					return sendText(res, 403, "Forbidden: artifact path escapes the run directory");
				}
				let realCandidate;
				try {
					realCandidate = await realpath(normalized);
				} catch {
					return sendText(res, 404, "Artifact not found");
				}
				if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
					return sendText(res, 403, "Forbidden: artifact path escapes the run directory");
				}
				const info = await stat(realCandidate).catch(() => undefined);
				if (!info?.isFile()) return sendText(res, 404, "Artifact is not a file");
				if (info.size > MAX_ARTIFACT_BYTES)
					return sendText(res, 413, `Artifact too large (cap ${MAX_ARTIFACT_BYTES} bytes)`);
				const content = await readFile(realCandidate);
				return sendJson(res, 200, { path: rel, size: info.size, content: content.toString("utf8") });
			}

			if (req.method === "POST" && path === "/api/tmux/open") {
				const body = await parseBody(req);
				const rawTarget = `${body.session ?? ""}${body.window ? `:${body.window}` : ""}`;
				const guard = guardTmuxTarget(config, rawTarget, { notFoundForMissingTarget: true });
				if (!guard.ok) {
					// 404 with JSON body (includes attachCommand), or 403 as text.
					if (guard.status === 404) {
						return sendJson(res, 404, {
							error: guard.error,
							...(guard.attachCommand ? { attachCommand: guard.attachCommand } : {}),
						});
					}
					return sendText(res, 403, guard.error);
				}
				try {
					const result = openInTerminal(config, {
						session: guard.parsed.session,
						window: guard.parsed.window,
						mode: body.mode === "switch-client" ? "switch-client" : "terminal",
						terminalPreference: body.terminal ?? config.viewer?.terminal,
						inventory: guard.inventory,
					});
					if (!result.ok) {
						const status = result.status ?? 500;
						const extra = result.attachCommand ? { attachCommand: result.attachCommand } : {};
						if (status >= 500) {
							console.error("viewer: tmux open failed:", result.error);
							return sendJson(res, status, { error: "Failed to open terminal", ...extra });
						}
						return sendJson(res, status, { error: result.error, ...extra });
					}
					return sendJson(res, 200, result);
				} catch (error) {
					console.error("viewer: tmux open failed:", error);
					return sendText(res, 400, "Bad request");
				}
			}

			if (req.method === "POST" && path === "/api/tmux/send") {
				const body = await parseBody(req);
				const target = String(body.target ?? "");
				const guard = guardTmuxTarget(config, target);
				if (!guard.ok) {
					return sendText(res, 403, guard.error);
				}
				try {
					const result = sendToPane(config, { target, text: body.text, key: body.key, enter: body.enter !== false });
					return sendJson(res, 200, result);
				} catch (error) {
					console.error("viewer: tmux send failed:", error);
					return sendText(res, 400, "Bad request");
				}
			}

			if (req.method === "POST" && path === "/api/tmux/kill") {
				const body = await parseBody(req);
				const targets = Array.isArray(body.targets) ? body.targets : [];
				if (!targets.length) return sendText(res, 400, "missing targets");
				const inventory = listTmuxInventory(config);
				const guardOpts = {
					inventory,
					orchestratorPrefix: config.tmux?.orchestratorPrefix ?? "orch",
					sessionPrefix: config.tmux?.sessionPrefix ?? "cg",
				};
				const runsRootDir = resolve(runsRoot(process.cwd(), config));
				// realpath the root as well: on macOS tmpdir lives under /var which is
				// a symlink to /private/var, so realpath-ed pid paths would otherwise
				// never match the unresolved root.
				let realRunsRoot = runsRootDir;
				try {
					realRunsRoot = await realpath(runsRootDir);
				} catch {
					/* root may not exist yet; keep unresolved form */
				}
				// Pre-validate EVERY target: unrelated personal tmux sessions are
				// rejected outright (403) instead of being silently skipped.
				for (const t of targets) {
					if (!isWorkflowManagedSession(String(t.session ?? ""), guardOpts)) {
						return sendText(res, 403, `Forbidden: session "${t.session ?? ""}" is not workflow-managed`);
					}
					// Explicit window ids must belong to the (workflow-managed) session.
					if (t.windowId !== undefined && t.windowId !== null && String(t.windowId) !== "") {
						const win = (inventory.windows ?? []).find((w) => w.windowId === String(t.windowId));
						if (!win || win.sessionName !== String(t.session)) {
							return sendText(res, 403, `Forbidden: window ${t.windowId} does not belong to session ${t.session}`);
						}
					}
					// stepPidPath must be a real step.pid/orch.pid strictly inside the
					// runs root (no arbitrary process-group kills).
					if (t.stepPidPath) {
						let realPidPath;
						try {
							realPidPath = await realpath(String(t.stepPidPath));
						} catch {
							return sendText(res, 403, "Forbidden: stepPidPath does not exist");
						}
						const base = basename(realPidPath);
						if ((base !== "step.pid" && base !== "orch.pid") || !realPidPath.startsWith(realRunsRoot + sep)) {
							return sendText(
								res,
								403,
								"Forbidden: stepPidPath must be a step.pid/orch.pid inside the workflow runs directory",
							);
						}
					}
				}
				const results = [];
				for (const t of targets) {
					const session = String(t.session ?? "");
					if (t.stepPidPath) killProcessGroup(await realpath(String(t.stepPidPath)));
					let ok = false;
					if (t.windowId) ok = killWindow(config, `${session}:${t.windowId}`);
					else ok = killSession(config, session);
					results.push({ session, windowId: t.windowId, ok });
				}
				return sendJson(res, 200, { results });
			}

			const runAction = path.match(/^\/api\/workflows\/([^/]+)\/([^/]+)\/(resume-orchestrator|recover|abort)$/);
			if (req.method === "POST" && runAction) {
				const [, projectKey, runId, action] = runAction;
				const runDir = findRunDir(projectKey, runId);
				if (!runDir) return sendText(res, 404, "Run not found");
				const body = await parseBody(req);
				if (action === "resume-orchestrator") {
					const result = await resumeOrchestrator({
						config,
						runDir,
						mode: body.mode === "fresh" ? "fresh" : "resume",
						recoverStep: body.recoverStep === true,
						forceRestart: body.forceRestart === true,
					});
					return result.ok ? sendJson(res, 200, result) : sendJson(res, 409, result);
				}
				if (action === "recover") {
					const result = await recoverRunOnDisk({ config, runDir, forceKillStep: body.forceKillStep === true });
					return result.ok ? sendJson(res, 200, result) : sendJson(res, 409, result);
				}
				// abort: defaults kill the subagent tmux session, keep the orchestrator.
				// removeWorktree: true forces worktree removal for THIS abort only
				// (the /artifact and /api/tmux/kill runsDir containment is unchanged).
				const result = await abortRunOnDisk({
					config,
					runDir,
					killTmux: body.killTmux !== false,
					killOrchestrator: body.killOrchestrator === true,
					removeWorktree: body.removeWorktree === true ? true : body.removeWorktree === false ? false : undefined,
				});
				return result.ok ? sendJson(res, 200, result) : sendJson(res, 404, result);
			}

			return sendText(res, 404, "Not found");
		} catch (error) {
			console.error("viewer: request failed:", path, error);
			if (res.headersSent) {
				try {
					res.end();
				} catch {
					/* ignore */
				}
				return;
			}
			return sendText(res, 500, "Internal server error");
		}
	});

	server.on("close", () => {
		if (pollTimer) clearInterval(pollTimer);
		pollTimer = null;
		for (const res of sseClients) {
			try {
				res.end();
			} catch {
				/* ignore */
			}
		}
		sseClients.clear();
	});

	return {
		server,
		token,
		host,
		port,
		bindHost,
		remoteMode,
		config,
		startedAt,
		async start() {
			await new Promise((resolvePromise, rejectPromise) => {
				server.once("error", rejectPromise);
				server.listen(port, bindHost, resolvePromise);
			});
			const address = server.address();
			const actualPort = typeof address === "object" && address ? address.port : port;
			// Rebuild the Host allowlist against the actually-bound (ephemeral) port.
			effectivePort = actualPort;
			allowedHostSet = buildAllowedHostSet();
			const displayHost = isLocalHost(bindHost) ? (bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost) : host;
			const baseUrl = `http://${displayHost.includes(":") ? `[${displayHost}]` : displayHost}:${actualPort}`;
			const authenticatedUrl = `${baseUrl}/?token=${encodeURIComponent(token)}`;
			// Localhost also gets an authenticated URL (?token= cookie bootstrap): the
			// CLI/viewer UX opens it so mutations work seamlessly after Phase 0.
			const url = remoteMode ? authenticatedUrl : baseUrl;
			await writeViewerLock(config, {
				pid: process.pid,
				host: displayHost,
				port: actualPort,
				url: baseUrl,
				token,
				startedAt,
				remoteMode,
			});
			return { url, authenticatedUrl, token, port: actualPort };
		},
		async stop() {
			await removeViewerLock(config);
			await new Promise((resolvePromise) => {
				server.close(() => resolvePromise());
				// Force-close lingering SSE/keep-alive connections so close() completes.
				server.closeAllConnections?.();
			});
		},
	};
}

function guardTmuxTarget(config, target, opts = {}) {
	let parsed;
	try {
		parsed = parseTmuxTarget(target);
	} catch (error) {
		console.error("viewer: invalid tmux target:", error);
		return { ok: false, status: 403, error: "Forbidden: invalid tmux target" };
	}
	const inventory = opts.inventory ?? listTmuxInventory(config);
	const guardOpts = {
		inventory,
		orchestratorPrefix: config.tmux?.orchestratorPrefix ?? "orch",
		sessionPrefix: config.tmux?.sessionPrefix ?? "cg",
	};
	let session = parsed.session;
	// Bare pane targets ("%M"): resolve the owning session from the inventory.
	if (!session && parsed.pane) {
		const paneEntry = (inventory.panes ?? []).find((p) => p.paneId === parsed.pane);
		if (!paneEntry) return { ok: false, status: 403, error: `Forbidden: pane ${parsed.pane} not found` };
		session = paneEntry.sessionName;
	}
	if (!session || !isWorkflowManagedSession(session, guardOpts)) {
		return { ok: false, status: 403, error: "Forbidden: session is not workflow-managed" };
	}
	// Explicit @N window / %M pane ids must belong to a workflow-managed session
	// in the live inventory (blocks "cg-fake:%99" style cross-session targeting).
	if (parsed.window?.startsWith("@")) {
		const win = (inventory.windows ?? []).find((w) => w.windowId === parsed.window);
		if (!win || win.sessionName !== session) {
			// 404 semantics when notFoundForMissingTarget is set: the window doesn't exist
			// on a workflow-managed session (return 404 with attachCommand instead of 403).
			if (opts.notFoundForMissingTarget && win === undefined) {
				const sessionLive = (inventory.sessions ?? []).some((s) => s.name === session);
				return {
					ok: false,
					status: 404,
					error: sessionLive
						? `tmux window "${parsed.window}" is not open in session "${session}".`
						: `tmux session "${session}" is not running.`,
					attachCommand: formatAttachCommand(session, config),
				};
			}
			return {
				ok: false,
				status: 403,
				error: `Forbidden: window ${parsed.window} does not belong to session ${session}`,
			};
		}
	}
	if (parsed.pane && parsed.session) {
		const pane = (inventory.panes ?? []).find((p) => p.paneId === parsed.pane);
		if (!pane || pane.sessionName !== session) {
			return { ok: false, status: 403, error: `Forbidden: pane ${parsed.pane} does not belong to session ${session}` };
		}
	}
	// Normalize parsed: strip leading '=', populate session.
	return { ok: true, parsed: { ...parsed, session }, inventory };
}

export { isLocalHost, timingSafeEqualStr };
