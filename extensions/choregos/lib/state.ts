import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import type { WorkflowConfig } from "./config.js";
import {
	appendEvent as appendEventImpl,
	assertInsideRoot as assertInsideRootImpl,
	createRun as createRunImpl,
	expandHome as expandHomeImpl,
	findRunDirById as findRunDirByIdImpl,
	isProcessAlive as isProcessAliveImpl,
	isSafeRunId as isSafeRunIdImpl,
	newRunId as newRunIdImpl,
	nowIso as nowIsoImpl,
	projectKeyFor as projectKeyForImpl,
	projectRunsDir as projectRunsDirImpl,
	recordHistory as recordHistoryImpl,
	recordHistorySafe as recordHistorySafeImpl,
	runDirFor as runDirForImpl,
	runsRoot as runsRootImpl,
	sanitizeTmuxName as sanitizeTmuxNameImpl,
	saveState as saveStateImpl,
	statePathOf as statePathOfImpl,
	writeFileAtomic as writeFileAtomicImpl,
} from "./state-core.mjs";

export type WorkflowPhase =
	| "initializing"
	| "planning"
	| "awaiting_plan_approval"
	| "approved"
	| "implementing"
	| "implemented"
	| "auditing"
	| "changes_requested"
	| "done"
	| "blocked"
	| "aborted";

export interface HistoryEntry {
	at: string;
	event: string;
	detail?: string;
}

/** Metadata about the detached interactive pi orchestrator session. */
export interface OrchestratorMeta {
	pid: number;
	tmuxSession?: string;
	tmuxWindowId?: string;
	tmuxPaneId?: string;
	sessionDir?: string;
	sessionId?: string;
	model?: string;
	launchMode: "detached" | "inline";
	startedAt?: string;
	resumedCount?: number;
	lastResumedAt?: string;
}

/** Metadata about the currently running subagent step (planner/worker/reviewer/auditor). */
export interface ActiveStepMeta {
	stepId: string;
	roleName: "planner" | "worker" | "reviewer" | "auditor";
	model: string;
	stepDir: string;
	startedAt: string;
	timeoutMinutes: number;
	deadlineAt: string;
	tmuxSession?: string;
	tmuxWindow?: string;
	tmuxWindowId?: string;
	tmuxPaneId?: string;
}

/**
 * Per-run workspace isolation metadata (persisted in state.json as `workspace`).
 * `state.cwd` always stays the ORIGINAL project directory so run-dir keying and
 * orchestrator resume behave exactly as before.
 */
export interface WorkspaceMeta {
	mode: "worktree" | "inplace";
	isolated: boolean;
	/** realpath from `git rev-parse --show-toplevel` (worktree mode). */
	repoRoot?: string;
	/** e.g. "<repoRoot>/.choregos/worktrees/<runId>". */
	worktreePath?: string;
	/** Directory worker/reviewer/auditor steps actually run in. */
	workCwd?: string;
	/** Relative path from repoRoot to the original cwd when launched in a subdir. */
	relSubdir?: string;
	/** e.g. "choregos/20270101-133015-a1b2-worktree-isolation". */
	branch?: string;
	/** Exact ref resolved as start point, e.g. "refs/heads/main". */
	baseRef?: string;
	/** 40-char SHA of baseRef at worktree creation. */
	baseCommit?: string;
	/** Auto-detected or configured default branch (e.g. "main"). */
	defaultBranch?: string;
	/** PR --base target (defaults to defaultBranch). */
	prBaseBranch?: string;
	/** Branch checked out in the main repo (null when detached). */
	mainHeadBranch?: string | null;
	/** true when the main checkout's HEAD != baseCommit. */
	mainBranchDiverged?: boolean;
	/** true if the main checkout had uncommitted changes at worktree creation. */
	dirtyMain?: boolean;
	remoteName?: string;
	hasRemote?: boolean;
	reason?: "not_a_git_repo" | "unborn_head" | "disabled_by_config";
	createdAt?: string;
	removedAt?: string;
}

export interface RunState {
	version: 1;
	runId: string;
	task: string;
	cwd: string;
	createdAt: string;
	updatedAt: string;
	phase: WorkflowPhase;
	planRevision: number;
	planApproved: boolean;
	specHash: string | null;
	plannerConversationId: string | null;
	auditCycles: number;
	workerCycles: number;
	workerRestarts: number;
	lastVerdict: "APPROVE" | "REJECT" | null;
	blockedReason: string | null;
	tmuxSession: string;
	orchestrator?: OrchestratorMeta | null;
	activeStep?: ActiveStepMeta | null;
	/** Workspace isolation metadata (absent for legacy runs). */
	workspace?: WorkspaceMeta | null;
	history: HistoryEntry[];
}

export const nowIso = nowIsoImpl;
export const sanitizeTmuxName = sanitizeTmuxNameImpl;
export const expandHome = expandHomeImpl;
export const projectKeyFor = (cwd: string): string => projectKeyForImpl(cwd);
export const runsRoot = (cwd: string, config: WorkflowConfig): string => runsRootImpl(cwd, config);
export const projectRunsDir = (cwd: string, config: WorkflowConfig): string => projectRunsDirImpl(cwd, config);
export const newRunId = newRunIdImpl;
export const runDirFor = (cwd: string, config: WorkflowConfig, runId: string): string =>
	runDirForImpl(cwd, config, runId);
export const statePathOf = statePathOfImpl;
export const writeFileAtomic = writeFileAtomicImpl;
export const isProcessAlive = isProcessAliveImpl;
export const findRunDirById = (runsRootDir: string, runId: string): Promise<string | undefined> =>
	findRunDirByIdImpl(runsRootDir, runId);
export const assertInsideRoot = (root: string, target: string): boolean => assertInsideRootImpl(root, target);

export async function createRun(
	cwd: string,
	config: WorkflowConfig,
	task: string,
	runId?: string,
	opts?: { phase?: WorkflowPhase; launchMode?: "detached" | "inline" },
): Promise<{ runDir: string; state: RunState }> {
	return (await createRunImpl(cwd, config, task, runId, opts)) as { runDir: string; state: RunState };
}

/** Safe run IDs: no traversal ("."/".."/"../"), no separators, bounded length. */
export function isSafeRunId(id: unknown): boolean {
	return isSafeRunIdImpl(id as string);
}

export async function loadState(runDir: string): Promise<RunState> {
	const raw = await readFile(statePathOf(runDir), "utf8");
	return JSON.parse(raw) as RunState;
}

export async function saveState(runDir: string, state: RunState): Promise<void> {
	await saveStateImpl(runDir, state);
}

export async function appendEvent(runDir: string, event: string, detail?: unknown): Promise<void> {
	await appendEventImpl(runDir, event, detail);
}

export async function recordHistory(runDir: string, state: RunState, event: string, detail?: string): Promise<void> {
	await recordHistoryImpl(runDir, state, event, detail);
}

export async function recordHistorySafe(runDir: string, event: string, detail?: string): Promise<void> {
	await recordHistorySafeImpl(runDir, event, detail);
}

export async function resolveRunDir(cwd: string, config: WorkflowConfig, runId?: string): Promise<string> {
	const root = projectRunsDir(cwd, config);
	if (runId) {
		if (!isSafeRunId(runId)) {
			throw new Error(`Invalid workflow run ID "${runId}".`);
		}
		const dir = resolve(root, runId);
		if (!assertInsideRootImpl(root, dir)) {
			throw new Error(`Invalid workflow run ID "${runId}": resolves outside ${root}`);
		}
		if (!existsSync(statePathOf(dir))) throw new Error(`Workflow run "${runId}" not found under ${root}`);
		return dir;
	}
	const currentFile = resolve(root, "current");
	if (existsSync(currentFile)) {
		const id = (await readFile(currentFile, "utf8")).trim();
		if (id && isSafeRunId(id)) {
			const dir = resolve(root, id);
			if (assertInsideRootImpl(root, dir) && existsSync(statePathOf(dir))) return dir;
		}
	}
	// Fallback: newest run directory containing state.json
	if (!existsSync(root)) throw new Error(`No workflow runs found under ${root}. Start one with workflow_start.`);
	const entries = await readdir(root, { withFileTypes: true });
	const candidates: { dir: string; mtime: number }[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const dir = resolve(root, entry.name);
		const sp = statePathOf(dir);
		if (!existsSync(sp)) continue;
		const { stat } = await import("node:fs/promises");
		candidates.push({ dir, mtime: (await stat(sp)).mtimeMs });
	}
	candidates.sort((a, b) => b.mtime - a.mtime);
	if (candidates.length === 0) throw new Error(`No workflow runs found under ${root}. Start one with workflow_start.`);
	return candidates[0].dir;
}

export { basename, randomBytes, resolve, sep };
