/**
 * Shared, pure-ESM configuration core for the choregos extension.
 *
 * Zero dependencies; runs under both standalone `node` (web viewer, bin/choregos CLI)
 * and Pi's bundled jiti (the TypeScript extension modules import this file).
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PROJECT_CONFIG_REL_PATH = join(".pi", "workflow.json");

const EXTRA_BIN_DIRS = [
	join(homedir(), ".pi/agent/bin"),
	join(homedir(), ".local/bin"),
	"/opt/homebrew/bin",
	"/usr/local/bin",
];

/** Locate a binary on PATH plus well-known extra dirs (no shell involved). */
export function findBinary(name) {
	const envPath = process.env.PATH ?? "";
	const dirs = [...envPath.split(":"), ...EXTRA_BIN_DIRS].filter(Boolean);
	for (const dir of dirs) {
		const candidate = resolve(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

export function expandHome(path) {
	if (path === "~") return homedir();
	if (typeof path === "string" && path.startsWith("~/")) return resolve(homedir(), path.slice(2));
	return path;
}

export function defaultConfig() {
	return {
		roles: {
			planner: {
				kind: "agy",
				model: "gemini-4-neon-xhigh",
				effort: "xhigh",
				timeoutMinutes: 25,
				settings: { permissions: { allow: ["read_file(*)"] } },
			},
			auditor: {
				kind: "agy",
				model: "gemini-4-neon-xhigh",
				effort: "xhigh",
				timeoutMinutes: 25,
				settings: { permissions: { allow: ["read_file(*)"] } },
			},
			worker: {
				kind: "pi",
				model: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
				thinking: "medium",
				timeoutMinutes: 45,
				tools: ["read", "write", "edit", "bash", "grep", "find", "ls", "request_review"],
			},
			reviewer: {
				kind: "pi",
				model: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
				thinking: "medium",
				timeoutMinutes: 20,
				tools: ["read", "grep", "find", "ls", "bash"],
			},
			orchestrator: {
				kind: "pi",
				model: process.env.WF_ORCHESTRATOR_MODEL || "deepseek-direct/deepseek-flash",
				thinking: undefined,
				timeoutMinutes: undefined,
			},
		},
		limits: {
			maxPlanRevisions: 8,
			maxWorkerReviewCycles: 3,
			maxAuditCycles: 3,
			maxWorkerRestarts: 2,
		},
		tmux: {
			enabled: true,
			sessionPrefix: "cg",
			orchestratorPrefix: "orch",
			remainOnExit: false,
			/** Dedicated tmux socket (Phase 0 isolation): `tmux -L choregos`. */
			socket: "choregos",
		},
		workflow: {
			runsDir: "~/.pi/agent/workflow-runs",
			defaultMode: "detached",
		},
		// Repo-local git worktree isolation + automatic draft-PR finalization.
		// Global-config-only: a project config can never weaken it.
		workspace: {
			mode: "worktree",
			worktreesDir: ".choregos/worktrees",
			branchPrefix: "choregos",
			remote: "origin",
			autoFinalize: true,
			cleanupOnAbort: "never",
		},
		viewer: {
			host: "127.0.0.1",
			port: 7745,
			stallThresholdSeconds: 180,
			terminal: "auto",
		},
	};
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeDeep(base, patch) {
	if (!isPlainObject(base) || !isPlainObject(patch)) {
		return patch === undefined ? base : patch;
	}
	const out = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		const current = base[key];
		out[key] = isPlainObject(current) && isPlainObject(value) ? mergeDeep(current, value) : value;
	}
	return out;
}

const ROLE_NAMES = ["planner", "auditor", "worker", "reviewer", "orchestrator"];
/**
 * Keys that are ONLY ever accepted from the global config: binary paths plus
 * the security-relevant `sandbox` and `workspace` blocks (a project config can
 * never weaken sandboxing or override workspace isolation).
 */
export const GLOBAL_ONLY_KEYS = ["agyBin", "piBin", "tmuxBin", "sandbox", "workspace"];
const GLOBAL_BIN_KEYS = ["agyBin", "piBin", "tmuxBin"];
const GLOBAL_OBJECT_KEYS = ["sandbox", "workspace"];

/** Socket name validation, identical to lib/tmux.mjs SOCKET_RE (no cyclic import). */
const SOCKET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Safe git ref fragment (mirrors lib/worktree.mjs SAFE_REF_RE). */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
/** Safe git branch prefix: max 40 chars per spec §2. */
const BRANCH_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
/** Safe remote name: no leading dash (blocks flag injection), no slashes. */
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function startsWithSlash(value) {
	return value.charCodeAt(0) === 47; // '/'
}

function endsWithSlash(value) {
	return value.endsWith("/");
}

function isUnsafeRef(value) {
	return (
		value.includes("..") ||
		value.includes("//") ||
		startsWithSlash(value) ||
		endsWithSlash(value) ||
		value.endsWith(".")
	);
}

/** Validate a relative repo-local worktrees dir (rejects .. / . / .git paths). */
function validateRelativeWorktreesDir(value) {
	const segments = value.split("/").filter((s) => s !== "" && s !== ".");
	if (segments.length === 0) return false;
	if (segments.includes("..")) return false;
	// Reject any .git component (the git dir itself or anything inside it).
	if (segments.some((s) => s === ".git")) return false;
	return true;
}

export function mergeConfig(base, patch) {
	const defaults = defaultConfig();
	const out = {
		...base,
		roles: { ...base.roles },
		limits: { ...base.limits },
		tmux: { ...base.tmux },
		workflow: { ...base.workflow },
		viewer: { ...defaults.viewer, ...(base.viewer ?? {}) },
		workspace: { ...defaults.workspace, ...(isPlainObject(base.workspace) ? base.workspace : {}) },
	};
	if (!isPlainObject(patch)) return out;

	if (isPlainObject(patch.roles)) {
		for (const name of ROLE_NAMES) {
			const rolePatch = patch.roles[name];
			if (!isPlainObject(rolePatch)) continue;
			const baseRole = out.roles[name] ?? defaults.roles[name];
			const roleBase = { ...baseRole };
			const kind = rolePatch.kind === "pi" || rolePatch.kind === "agy" ? rolePatch.kind : roleBase.kind;
			if (kind !== roleBase.kind) {
				// Kind changed: rebuild a sane base for the new kind.
				if (kind === "pi") {
					Object.assign(roleBase, {
						kind: "pi",
						model: roleBase.model ?? defaults.roles.worker.model,
						thinking: "medium",
						timeoutMinutes: roleBase.timeoutMinutes ?? 30,
					});
				} else {
					Object.assign(roleBase, {
						kind: "agy",
						model: roleBase.model ?? defaults.roles.planner.model,
						effort: "high",
						timeoutMinutes: roleBase.timeoutMinutes ?? 25,
						settings: { permissions: { allow: ["read_file(*)"] } },
					});
				}
			}
			out.roles[name] = mergeDeep(roleBase, rolePatch);
		}
	}
	if (isPlainObject(patch.limits)) out.limits = mergeDeep(out.limits, patch.limits);
	if (isPlainObject(patch.tmux)) out.tmux = mergeDeep(out.tmux, patch.tmux);
	if (isPlainObject(patch.workflow)) out.workflow = mergeDeep(out.workflow, patch.workflow);
	if (isPlainObject(patch.viewer)) out.viewer = mergeDeep(out.viewer, patch.viewer);
	// Binary overrides: non-empty strings only.
	for (const key of GLOBAL_BIN_KEYS) {
		if (typeof patch[key] === "string" && patch[key].trim()) out[key] = patch[key];
	}
	// Structured global-only keys (sandbox/workspace): deep-merge plain objects
	// without mutating base.
	for (const key of GLOBAL_OBJECT_KEYS) {
		if (!isPlainObject(patch[key])) continue;
		out[key] = mergeDeep(isPlainObject(out[key]) ? out[key] : {}, patch[key]);
	}
	return out;
}

function isFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}

/**
 * Validate and repair the config in place. Invalid values revert to defaults
 * with a warning appended to `warnings`. NaN/Infinity timeouts are rejected so
 * they can never silently disable step deadlines.
 */
export function validateConfig(config, warnings = []) {
	const defaults = defaultConfig();
	config.roles ??= {};
	for (const name of ROLE_NAMES) {
		const role = config.roles[name];
		if (!role || typeof role !== "object") {
			warnings.push(`workflow config: role "${name}" is missing; using default.`);
			config.roles[name] = defaults.roles[name];
			continue;
		}
		if (role.kind !== "agy" && role.kind !== "pi") {
			warnings.push(`workflow config: role "${name}" has unknown kind "${role.kind}"; using default.`);
			config.roles[name] = defaults.roles[name];
			continue;
		}
		// The detached orchestrator ALWAYS launches the pi CLI (interactive tmux
		// session); "agy" is a headless subagent kind and cannot drive the workflow.
		if (name === "orchestrator" && role.kind !== "pi") {
			warnings.push(
				`workflow config: roles.orchestrator always runs the pi CLI; kind "${role.kind}" is not supported, using "pi".`,
			);
			role.kind = "pi";
		}
		if (typeof role.model !== "string" || !role.model.trim()) {
			warnings.push(`workflow config: role "${name}" has no model; using default.`);
			config.roles[name] = defaults.roles[name];
			continue;
		}
		if (role.timeoutMinutes !== undefined && role.timeoutMinutes !== null) {
			if (!isFiniteNumber(role.timeoutMinutes) || role.timeoutMinutes <= 0) {
				const fallback = defaults.roles[name]?.timeoutMinutes;
				warnings.push(
					`workflow config: role "${name}" timeoutMinutes must be a finite number > 0 (got ${role.timeoutMinutes}); using ${fallback ?? "unset"}.`,
				);
				// Revert to the DEFAULT ROLE timeout (not "delete"): deleting would
				// make downstream `role.timeoutMinutes ?? 30` disagree with the
				// role's real default (e.g. 25/45m) and mismatch step deadlines.
				if (fallback !== undefined && fallback !== null) role.timeoutMinutes = fallback;
				else delete role.timeoutMinutes;
			}
		}
	}

	config.limits ??= { ...defaults.limits };
	for (const key of Object.keys(defaults.limits)) {
		const value = config.limits[key];
		if (value === undefined) {
			config.limits[key] = defaults.limits[key];
			continue;
		}
		if (!Number.isInteger(value) || value < 1) {
			warnings.push(
				`workflow config: limits.${key} must be an integer >= 1 (got ${value}); using default ${defaults.limits[key]}.`,
			);
			config.limits[key] = defaults.limits[key];
		}
	}

	config.tmux ??= { ...defaults.tmux };
	if (typeof config.tmux.sessionPrefix !== "string" || !config.tmux.sessionPrefix.trim()) {
		config.tmux.sessionPrefix = defaults.tmux.sessionPrefix;
	}
	if (typeof config.tmux.orchestratorPrefix !== "string" || !config.tmux.orchestratorPrefix.trim()) {
		config.tmux.orchestratorPrefix = defaults.tmux.orchestratorPrefix;
	}
	// Dedicated tmux socket: missing/empty/invalid values revert to "choregos"
	// (a project or global config must never point choregos at the user's
	// default tmux server, which would defeat socket isolation).
	if (typeof config.tmux.socket !== "string" || !SOCKET_RE.test(config.tmux.socket)) {
		if (config.tmux.socket !== undefined) {
			warnings.push(
				`workflow config: tmux.socket must match ${SOCKET_RE} (got ${JSON.stringify(config.tmux.socket)}); using "${defaults.tmux.socket}".`,
			);
		}
		config.tmux.socket = defaults.tmux.socket;
	}

	config.workflow ??= { ...defaults.workflow };
	if (config.workflow.defaultMode !== "detached" && config.workflow.defaultMode !== "inline") {
		warnings.push(
			`workflow config: workflow.defaultMode must be "detached" or "inline" (got ${config.workflow.defaultMode}); using "detached".`,
		);
		config.workflow.defaultMode = defaults.workflow.defaultMode;
	}

	// --- workspace: repo-local git worktree isolation (global-config-only) ---
	const wsDefaults = defaults.workspace;
	// A non-plain-object `workspace` (array/string/number, or validateConfig called
	// directly with a malformed value) is replaced wholesale by the defaults.
	if (!isPlainObject(config.workspace)) {
		if (config.workspace !== undefined) {
			warnings.push(
				`workflow config: workspace must be an object (got ${JSON.stringify(config.workspace)}); using defaults.`,
			);
		}
		config.workspace = { ...wsDefaults };
	} else {
		for (const key of Object.keys(wsDefaults)) {
			if (config.workspace[key] === undefined) config.workspace[key] = wsDefaults[key];
		}
	}
	if (config.workspace.mode !== "worktree" && config.workspace.mode !== "inplace") {
		warnings.push(
			`workflow config: workspace.mode must be "worktree" or "inplace" (got ${JSON.stringify(config.workspace.mode)}); using "${wsDefaults.mode}".`,
		);
		config.workspace.mode = wsDefaults.mode;
	}
	{
		const raw = config.workspace.worktreesDir;
		if (typeof raw !== "string" || !raw.trim()) {
			if (raw !== undefined)
				warnings.push(
					`workflow config: workspace.worktreesDir must be a non-empty string (got ${JSON.stringify(raw)}); using "${wsDefaults.worktreesDir}".`,
				);
			config.workspace.worktreesDir = wsDefaults.worktreesDir;
		} else if (raw.startsWith("/") || raw.startsWith("~")) {
			// Absolute/`~` roots are allowed but must not be the filesystem root
			// (normalized, so "//", "/./", or "~//" cannot sneak past the check).
			if (resolve(expandHome(raw)) === "/") {
				warnings.push(
					`workflow config: workspace.worktreesDir must not be the filesystem root (got ${JSON.stringify(raw)}); using "${wsDefaults.worktreesDir}".`,
				);
				config.workspace.worktreesDir = wsDefaults.worktreesDir;
			}
		} else if (!validateRelativeWorktreesDir(raw)) {
			warnings.push(
				`workflow config: workspace.worktreesDir must be a relative path without ".." segments, ".", or any ".git" component (got ${JSON.stringify(raw)}); using "${wsDefaults.worktreesDir}".`,
			);
			config.workspace.worktreesDir = wsDefaults.worktreesDir;
		}
	}
	{
		const raw = config.workspace.branchPrefix;
		if (typeof raw !== "string" || !BRANCH_PREFIX_RE.test(raw) || isUnsafeRef(raw) || raw.endsWith(".lock")) {
			if (raw !== undefined) {
				warnings.push(
					`workflow config: workspace.branchPrefix must be a safe git ref prefix matching ${BRANCH_PREFIX_RE} (max 40 chars) with no "..", "//", leading/trailing "/" or ".", and not ending in ".lock" (got ${JSON.stringify(raw)}); using "${wsDefaults.branchPrefix}".`,
				);
			}
			config.workspace.branchPrefix = wsDefaults.branchPrefix;
		}
	}
	{
		const raw = config.workspace.remote;
		if (typeof raw !== "string" || !REMOTE_RE.test(raw)) {
			if (raw !== undefined) {
				warnings.push(
					`workflow config: workspace.remote must match ${REMOTE_RE} (no leading "-" flag injection) (got ${JSON.stringify(raw)}); using "${wsDefaults.remote}".`,
				);
			}
			config.workspace.remote = wsDefaults.remote;
		}
	}
	if (config.workspace.defaultBranch !== undefined) {
		const raw = config.workspace.defaultBranch;
		if (typeof raw !== "string" || !raw.trim() || !REF_RE.test(raw) || isUnsafeRef(raw) || raw.endsWith(".lock")) {
			warnings.push(
				`workflow config: workspace.defaultBranch must be a safe git ref (got ${JSON.stringify(raw)}); ignoring it and auto-detecting instead.`,
			);
			delete config.workspace.defaultBranch;
		}
	}
	if (typeof config.workspace.autoFinalize !== "boolean") {
		if (config.workspace.autoFinalize !== undefined) {
			warnings.push(
				`workflow config: workspace.autoFinalize must be a boolean (got ${JSON.stringify(config.workspace.autoFinalize)}); using ${wsDefaults.autoFinalize}.`,
			);
		}
		config.workspace.autoFinalize = wsDefaults.autoFinalize;
	}
	if (config.workspace.cleanupOnAbort !== "never" && config.workspace.cleanupOnAbort !== "force") {
		if (config.workspace.cleanupOnAbort !== undefined) {
			warnings.push(
				`workflow config: workspace.cleanupOnAbort must be "never" or "force" (got ${JSON.stringify(config.workspace.cleanupOnAbort)}); using "${wsDefaults.cleanupOnAbort}".`,
			);
		}
		config.workspace.cleanupOnAbort = wsDefaults.cleanupOnAbort;
	}

	config.viewer ??= { ...defaults.viewer };
	const viewerDefaults = defaults.viewer;
	if (!Number.isInteger(config.viewer.port) || config.viewer.port < 1 || config.viewer.port > 65535) {
		warnings.push(
			`workflow config: viewer.port must be an integer 1..65535 (got ${config.viewer.port}); using ${viewerDefaults.port}.`,
		);
		config.viewer.port = viewerDefaults.port;
	}
	if (!isFiniteNumber(config.viewer.stallThresholdSeconds) || config.viewer.stallThresholdSeconds < 10) {
		warnings.push(
			`workflow config: viewer.stallThresholdSeconds must be a finite number >= 10 (got ${config.viewer.stallThresholdSeconds}); using ${viewerDefaults.stallThresholdSeconds}.`,
		);
		config.viewer.stallThresholdSeconds = viewerDefaults.stallThresholdSeconds;
	}
	if (!["auto", "terminal", "iterm", "ghostty", "tmux-switch"].includes(config.viewer.terminal)) {
		warnings.push(
			`workflow config: viewer.terminal must be auto|terminal|iterm|ghostty|tmux-switch (got ${config.viewer.terminal}); using "auto".`,
		);
		config.viewer.terminal = viewerDefaults.terminal;
	}
	if (typeof config.viewer.host !== "string" || !config.viewer.host.trim()) {
		config.viewer.host = viewerDefaults.host;
	}
	if (config.viewer.allowedHosts !== undefined && !Array.isArray(config.viewer.allowedHosts)) {
		warnings.push("workflow config: viewer.allowedHosts must be an array; ignoring.");
		delete config.viewer.allowedHosts;
	}
	return config;
}

async function readJsonIfExists(path) {
	if (!existsSync(path)) return undefined;
	const raw = await readFile(path, "utf8");
	if (!raw.trim()) return undefined;
	return JSON.parse(raw);
}

export function globalConfigPath() {
	return join(homedir(), ".pi", "agent", "workflow.json");
}

/**
 * Load + merge config. Project configs are only trusted when explicitly opted
 * in (default: false), and even then binary overrides (agyBin/piBin/tmuxBin)
 * from the project config are ignored with a warning.
 */
export async function loadConfig(cwd, projectTrusted = false) {
	const warnings = [];
	const sources = [];
	let config = defaultConfig();

	const globalPath = globalConfigPath();
	try {
		const patch = await readJsonIfExists(globalPath);
		if (patch !== undefined) {
			config = mergeConfig(config, patch);
			sources.push(globalPath);
		}
	} catch (error) {
		warnings.push(`Failed to read ${globalPath}: ${error instanceof Error ? error.message : String(error)}`);
	}

	if (projectTrusted) {
		const projectPath = resolve(cwd, PROJECT_CONFIG_REL_PATH);
		try {
			const patch = await readJsonIfExists(projectPath);
			if (patch !== undefined) {
				// Strip EVERY defined global-only key regardless of value type
				// (object, boolean, string, null, number) — a trusted project
				// config can never weaken sandbox/workspace or swap binaries.
				const ignored = GLOBAL_ONLY_KEYS.filter((k) => isPlainObject(patch) && patch[k] !== undefined);
				const sanitized = { ...patch };
				for (const key of ignored) delete sanitized[key];
				// tmux.socket is global-only too: a trusted project config must
				// never point choregos at (e.g.) the default personal socket.
				let socketStripped = false;
				if (isPlainObject(sanitized.tmux) && sanitized.tmux.socket !== undefined) {
					sanitized.tmux = { ...sanitized.tmux };
					delete sanitized.tmux.socket;
					socketStripped = true;
				}
				if (ignored.length) {
					warnings.push(
						`Ignored project config global-only override(s) [${ignored.join(", ")}] in ${projectPath}; binary overrides, sandbox, and workspace settings are only accepted from the global config.`,
					);
				}
				if (socketStripped) {
					warnings.push(
						`Ignored project config override [tmux.socket] in ${projectPath}; tmux.socket is only accepted from the global config.`,
					);
				}
				config = mergeConfig(config, sanitized);
				sources.push(projectPath);
			}
		} catch (error) {
			warnings.push(`Failed to read ${projectPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	validateConfig(config, warnings);
	return { config, sources, warnings };
}

/**
 * Serialize the config for worker environments (PI_WORKFLOW_CONFIG_JSON).
 * The Theatron viewer auth token is REDACTED: worker subagents receive this
 * JSON verbatim, so the server secret must never be written into run.sh.
 */
export function safeJsonConfigForEnv(config) {
	const clone = { ...config };
	if (isPlainObject(clone.viewer)) {
		const viewer = { ...clone.viewer };
		delete viewer.authToken;
		clone.viewer = viewer;
	}
	return JSON.stringify(clone);
}
