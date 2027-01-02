/**
 * Config types + loader for the choregos extension.
 *
 * The actual defaults/merging/validation live in the shared pure-ESM module
 * `lib/config-core.mjs` so the standalone web viewer / CLI (plain node) and
 * this TypeScript extension execute identical logic.
 */
import {
	defaultConfig as defaultConfigImpl,
	findBinary as findBinaryImpl,
	GLOBAL_ONLY_KEYS as GLOBAL_ONLY_KEYS_IMPL,
	globalConfigPath,
	loadConfig as loadConfigImpl,
	mergeConfig as mergeConfigImpl,
	PROJECT_CONFIG_REL_PATH as PROJECT_CONFIG_REL_PATH_IMPL,
	safeJsonConfigForEnv as safeJsonConfigForEnvImpl,
	validateConfig as validateConfigImpl,
} from "./config-core.mjs";

export interface AgyRole {
	kind: "agy";
	model: string;
	effort?: "low" | "medium" | "high" | "xhigh" | "max";
	timeoutMinutes?: number;
	/** Passed to agy via --settings (merged over global agy settings). */
	settings?: Record<string, unknown>;
	extraArgs?: string[];
}

export interface PiRole {
	kind: "pi";
	/** Pi model selector, e.g. "omlx/Qwen4-35B-A3B-oQ4e-mtp" or "deepseek-direct/deepseek-flash". */
	model: string;
	thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	timeoutMinutes?: number;
	tools?: string[];
	extraArgs?: string[];
}

export type RoleConfig = AgyRole | PiRole;

export interface OrchestratorRole {
	kind: "pi";
	model: string;
	thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	timeoutMinutes?: number;
	extraArgs?: string[];
}

export interface LimitsConfig {
	maxPlanRevisions: number;
	maxWorkerReviewCycles: number;
	maxAuditCycles: number;
	maxWorkerRestarts: number;
}

export interface TmuxConfig {
	enabled: boolean;
	sessionPrefix: string;
	orchestratorPrefix: string;
	remainOnExit: boolean;
	/** Dedicated tmux socket for all choregos sessions (default "choregos"). */
	socket: string;
}

export interface ViewerConfig {
	host: string;
	port: number;
	stallThresholdSeconds: number;
	terminal: "auto" | "terminal" | "iterm" | "ghostty" | "tmux-switch";
	/** Optional extra Host/Origin allowlist (e.g. Tailscale IP/DNS). */
	allowedHosts?: string[];
	/** Optional static token; random 32-byte hex generated per launch if unset. */
	authToken?: string;
}

/**
 * Repo-local git worktree isolation + automatic draft-PR finalization settings.
 * GLOBAL-CONFIG-ONLY: project `.pi/workflow.json` overrides are always stripped.
 */
export interface WorkspaceConfig {
	/** "worktree" (default) isolates each run in its own git worktree; "inplace" uses the main checkout. */
	mode: "worktree" | "inplace";
	/** Repo-local (relative) or absolute/`~` worktrees root. Default ".choregos/worktrees". */
	worktreesDir: string;
	/** Feature branch prefix. Default "choregos". */
	branchPrefix: string;
	/** Remote used for base resolution + push. Default "origin". */
	remote: string;
	/** Optional explicit default branch (auto-detected when unset). */
	defaultBranch?: string;
	/** Commit + push + open a draft PR automatically after audit APPROVE. Default true. */
	autoFinalize: boolean;
	/** Worktree cleanup policy on abort. "never" (default) keeps worktrees; "force" removes them. */
	cleanupOnAbort: "never" | "force";
}

export interface WorkflowConfig {
	roles: {
		planner: RoleConfig;
		auditor: RoleConfig;
		/** Worker supports kind "pi" or "agy" (RoleConfig), not just PiRole. */
		worker: RoleConfig;
		reviewer: RoleConfig;
		orchestrator: OrchestratorRole;
	};
	limits: LimitsConfig;
	tmux: TmuxConfig;
	workflow: {
		runsDir: string;
		defaultMode: "detached" | "inline";
	};
	viewer: ViewerConfig;
	agyBin?: string;
	piBin?: string;
	tmuxBin?: string;
	/** Reserved for Phase 1 kernel sandboxing; global-config-only. */
	sandbox?: Record<string, unknown>;
	/** Repo-local worktree isolation; global-config-only. */
	workspace: WorkspaceConfig;
}

export interface LoadedConfig {
	config: WorkflowConfig;
	sources: string[];
	warnings: string[];
}

export const PROJECT_CONFIG_REL_PATH = PROJECT_CONFIG_REL_PATH_IMPL as string;

/** Keys only ever accepted from the global config (never project configs). */
export const GLOBAL_ONLY_KEYS = GLOBAL_ONLY_KEYS_IMPL as string[];

export function defaultConfig(): WorkflowConfig {
	return defaultConfigImpl() as WorkflowConfig;
}

export function validateConfig(config: WorkflowConfig, warnings: string[] = []): WorkflowConfig {
	return validateConfigImpl(config, warnings) as WorkflowConfig;
}

export function mergeConfig(base: WorkflowConfig, patch: unknown): WorkflowConfig {
	return mergeConfigImpl(base, patch) as WorkflowConfig;
}

/**
 * Load + merge config. Project configs are only trusted when explicitly opted
 * in (default: false); binary overrides from project configs are always ignored.
 */
export async function loadConfig(cwd: string, projectTrusted = false): Promise<LoadedConfig> {
	const result = (await loadConfigImpl(cwd, projectTrusted)) as {
		config: WorkflowConfig;
		sources: string[];
		warnings: string[];
	};
	return result;
}

export function safeJsonConfigForEnv(config: WorkflowConfig): string {
	return safeJsonConfigForEnvImpl(config);
}

export function findBinary(name: string): string | undefined {
	return findBinaryImpl(name);
}

export { globalConfigPath };
