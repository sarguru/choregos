/**
 * Shared, pure-ESM run-state helpers for the choregos extension.
 *
 * Used by both the TypeScript extension modules (via jiti) and the standalone
 * Node web viewer / CLI (`web/*.mjs`, `bin/choregos`). Zero dependencies.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { expandHome } from "./config-core.mjs";

// Re-export so lib/state.ts (and anything importing state-core) can use the
// shared home-expansion helper without a second import path. Without this,
// `state.expandHome` resolved to undefined at runtime.
export { expandHome };

export const WORKFLOW_PHASES = [
	"initializing",
	"planning",
	"awaiting_plan_approval",
	"approved",
	"implementing",
	"implemented",
	"auditing",
	"changes_requested",
	"done",
	"blocked",
	"aborted",
];

export const ACTIVE_PHASES = ["planning", "implementing", "auditing"];
export const TERMINAL_PHASES = ["done", "aborted"];

/** Safe run IDs: no traversal, no separators, bounded length. */
export function isSafeRunId(id) {
	if (typeof id !== "string") return false;
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) return false;
	if (id === "." || id === "..") return false;
	if (id.includes("..")) return false;
	if (id.includes("/") || id.includes("\\")) return false;
	return true;
}

export function nowIso() {
	return new Date().toISOString();
}

export function sanitizeTmuxName(value) {
	return (
		String(value ?? "")
			.replace(/[^A-Za-z0-9_-]/g, "-")
			.replace(/-+/g, "-")
			.slice(0, 48)
			.replace(/^-+|-+$/g, "") || "cg"
	);
}

/** Root directory holding all workflow runs (configurable; ~ expands to home). */
export function runsRoot(cwd, config) {
	const raw = expandHome(config?.workflow?.runsDir || "~/.pi/agent/workflow-runs");
	return raw.startsWith("/") ? raw : resolve(cwd, raw);
}

/**
 * Per-project key derived from the absolute workspace path (name + sha1 prefix).
 * Exported so lib/worktree.mjs can namespace external absolute worktree roots
 * per project without depending on the runs root.
 */
export function projectKeyFor(cwd) {
	const abs = resolve(cwd);
	const hash = createHash("sha1").update(abs).digest("hex").slice(0, 8);
	const name =
		basename(abs)
			.replace(/[^A-Za-z0-9._-]/g, "-")
			.slice(0, 40) || "project";
	return `${name}-${hash}`;
}

/** Per-project directory under the runs root, derived from the workspace path. */
export function projectRunsDir(cwd, config) {
	return resolve(runsRoot(cwd, config), projectKeyFor(cwd));
}

export function newRunId() {
	const d = new Date();
	const pad = (n, w = 2) => String(n).padStart(w, "0");
	const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
	return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export function runDirFor(cwd, config, runId) {
	return resolve(projectRunsDir(cwd, config), runId);
}

export function statePathOf(runDir) {
	return resolve(runDir, "state.json");
}

export async function writeFileAtomic(path, content) {
	const tmp = `${path}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
	await writeFile(tmp, content, "utf8");
	await rename(tmp, path);
}

export async function loadState(runDir) {
	const raw = await readFile(statePathOf(runDir), "utf8");
	return JSON.parse(raw);
}

export async function saveState(runDir, state) {
	state.updatedAt = nowIso();
	await writeFileAtomic(statePathOf(runDir), JSON.stringify(state, null, 2));
}

export async function appendEvent(runDir, event, detail) {
	const line = JSON.stringify({ at: nowIso(), event, ...(detail === undefined ? {} : { detail }) });
	const path = resolve(runDir, "events.jsonl");
	await mkdir(resolve(runDir), { recursive: true });
	const { appendFile } = await import("node:fs/promises");
	await appendFile(path, `${line}\n`, "utf8");
}

export async function recordHistory(runDir, state, event, detail) {
	state.history ??= [];
	state.history.push({ at: nowIso(), event, ...(detail ? { detail } : {}) });
	if (state.history.length > 200) state.history = state.history.slice(-200);
	await appendEvent(runDir, event, detail);
}

export async function recordHistorySafe(runDir, event, detail) {
	try {
		await appendEvent(runDir, event, detail);
	} catch {
		/* best-effort history event from subprocesses */
	}
}

/** True when a PID currently exists (kill -0 probe; ESRCH => dead). */
export function isProcessAlive(pid) {
	const n = Number.parseInt(String(pid ?? ""), 10);
	if (!Number.isFinite(n) || n <= 0) return false;
	try {
		process.kill(n, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

/**
 * Find a run directory by run ID across all projects under the runs root.
 * Returns the absolute run dir or undefined.
 */
export async function findRunDirById(runsRootDir, runId) {
	if (!isSafeRunId(runId)) return undefined;
	if (!existsSync(runsRootDir)) return undefined;
	let entries;
	try {
		entries = await readdir(runsRootDir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const candidate = resolve(runsRootDir, entry.name, runId);
		if (candidate.startsWith(resolve(runsRootDir) + sep) && existsSync(statePathOf(candidate))) {
			return candidate;
		}
	}
	return undefined;
}

/** Enforce that a resolved path stays inside its root directory. */
export function assertInsideRoot(root, target) {
	const resolvedRoot = resolve(root);
	const resolvedTarget = resolve(target);
	return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + sep);
}

/**
 * Create a new run directory + state.json under <runsRoot>/<projectKey>/<runId>.
 * Validates the run ID (no traversal) and enforces root containment.
 */
export async function createRun(cwd, config, task, runId, opts = {}) {
	const id = runId !== undefined && runId !== "" ? runId : newRunId();
	if (!isSafeRunId(id)) {
		throw new Error(
			`Invalid workflow run ID "${id}": must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/ with no path separators or "."/"..".`,
		);
	}
	const root = projectRunsDir(cwd, config);
	const runDir = resolve(root, id);
	if (!assertInsideRoot(root, runDir)) {
		throw new Error(`Invalid workflow run ID "${id}": resolves outside ${root}`);
	}
	if (existsSync(statePathOf(runDir))) {
		throw new Error(`Workflow run "${id}" already exists at ${runDir}`);
	}
	await mkdir(runDir, { recursive: true });
	const sessionPrefix = sanitizeTmuxName(config.tmux?.sessionPrefix || "cg");
	const orchestratorPrefix = sanitizeTmuxName(config.tmux?.orchestratorPrefix || "orch");
	const state = {
		version: 1,
		runId: id,
		task,
		cwd,
		createdAt: nowIso(),
		updatedAt: nowIso(),
		phase: opts.phase ?? "planning",
		planRevision: 0,
		planApproved: false,
		specHash: null,
		plannerConversationId: null,
		auditCycles: 0,
		workerCycles: 0,
		workerRestarts: 0,
		lastVerdict: null,
		blockedReason: null,
		tmuxSession: sanitizeTmuxName(`${sessionPrefix}-${id}`),
		// Detached runs get a spawned orch-<runId> tmux orchestrator. Inline runs
		// record THIS process as the orchestrator (no tmux session exists, so we
		// must not invent an orch-<id> tmuxSession that discovery/viewers would
		// report as a dead orchestrator).
		orchestrator:
			opts.launchMode === "inline"
				? {
						pid: process.pid,
						launchMode: "inline",
						startedAt: nowIso(),
					}
				: {
						pid: -1,
						tmuxSession: sanitizeTmuxName(`${orchestratorPrefix}-${id}`),
						launchMode: "detached",
					},
		activeStep: null,
		history: [],
	};
	await writeFile(resolve(runDir, "task.md"), `# Task\n\n${task}\n`, "utf8");
	await saveState(runDir, state);
	await mkdir(root, { recursive: true });
	await writeFileAtomic(resolve(root, "current"), id);
	await recordHistory(runDir, state, "run_created", `run ${id}`);
	await saveState(runDir, state);
	return { runDir, state };
}
