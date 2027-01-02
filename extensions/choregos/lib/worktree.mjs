/**
 * Repo-local git worktree isolation for the choregos workflow.
 *
 * Pure ESM, zero runtime dependencies: every consumer (the TypeScript pi
 * extension via jiti, `web/*.mjs`, and the standalone CLI) executes IDENTICAL
 * logic. Every git invocation prepends SAFE_GIT_FLAGS so a malicious
 * `.git/config` (fsmonitor, hooksPath, pager, external diff) can never execute
 * code while choregos inspects or manipulates a worker-controlled repository.
 *
 * Layout:
 *   <repoRoot>/.choregos/worktrees/<runId>    (repo-local by default)
 *   choregos/<runId>-<slug>                   (feature branch)
 *
 * The repo-local directory is added to the LOCAL exclude file
 * (`.git/info/exclude`, resolved via `git rev-parse --git-path info/exclude`)
 * so the user's main checkout stays clean WITHOUT ever editing a tracked
 * `.gitignore`.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve as pathResolve } from "node:path";
import { expandHome } from "./config-core.mjs";
import { assertInsideRoot, isSafeRunId, nowIso, projectKeyFor } from "./state-core.mjs";

/**
 * Safe git config overrides prepended to EVERY git invocation. A malicious
 * `.git/config` must never execute code via fsmonitor hooks, git hooks,
 * external pagers, or external diff drivers.
 */
export const SAFE_GIT_FLAGS = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.pager=cat",
	"-c",
	"diff.external=",
];

/** Defaults mirrored by lib/config-core.mjs defaultConfig().workspace. */
export const WORKSPACE_DEFAULTS = {
	mode: "worktree",
	worktreesDir: ".choregos/worktrees",
	branchPrefix: "choregos",
	remote: "origin",
	autoFinalize: true,
	cleanupOnAbort: "never",
};

/** Safe git ref-ish fragment (no leading dash => no flag injection). */
export const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
/** Remote names may not contain "/" and must not start with "-". */
export const SAFE_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isRelativePath(value) {
	return !value.startsWith("/") && !value.startsWith("~");
}

function hasUnsafeSegments(value) {
	return value.split("/").includes("..");
}

/** Validate a git ref-ish string (no .., //, trailing / or ., no .lock). */
function isUnsafeRef(value) {
	return (
		value.includes("..") ||
		value.includes("//") ||
		value.endsWith("/") ||
		value.endsWith(".") ||
		value.endsWith(".lock")
	);
}

/** Run git with SAFE_GIT_FLAGS (never via a shell; argv only). */
function git(args, cwd) {
	return spawnSync("git", [...SAFE_GIT_FLAGS, ...args], { cwd, encoding: "utf8" });
}

function gitText(args, cwd) {
	const res = git(args, cwd);
	return res.status === 0 ? String(res.stdout ?? "").trim() : "";
}

function refExists(repoRoot, ref) {
	return git(["rev-parse", "--verify", "--quiet", ref], repoRoot).status === 0;
}

/**
 * Base directory holding per-run worktrees for a repository.
 * - Relative `workspace.worktreesDir` resolves INSIDE repoRoot (repo-local).
 * - Absolute / `~` paths are namespaced per projectKey so several repos sharing
 *   one external root never collide.
 */
export function worktreesBaseDir(repoRoot, config) {
	const raw = String(config?.workspace?.worktreesDir || WORKSPACE_DEFAULTS.worktreesDir);
	if (!isRelativePath(raw)) {
		const expanded = expandHome(raw) || raw;
		return pathResolve(expanded, projectKeyFor(repoRoot));
	}
	const base = pathResolve(repoRoot, raw);
	if (!assertInsideRoot(repoRoot, base) || pathResolve(base) === pathResolve(repoRoot)) {
		return pathResolve(repoRoot, WORKSPACE_DEFAULTS.worktreesDir);
	}
	return base;
}

/** Lowercase, dash-separated slug safe for a git ref component. */
export function slugifyForBranch(text, maxLen = 40) {
	let s = String(text ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (s.length > maxLen) s = s.slice(0, maxLen);
	s = s.replace(/-+$/g, "");
	while (s.endsWith(".lock")) s = s.slice(0, -".lock".length).replace(/-+$/g, "");
	return s;
}

function firstMarkdownHeading(text) {
	for (const rawLine of String(text ?? "").split("\n")) {
		const m = rawLine.match(/^\s*#\s+(.+?)\s*#*\s*$/);
		if (!m) continue;
		const title = m[1].trim();
		if (!title || /^plan$/i.test(title)) continue;
		return title;
	}
	return undefined;
}

function firstNonEmptyLine(text) {
	for (const rawLine of String(text ?? "").split("\n")) {
		const line = rawLine.trim();
		if (line) return line;
	}
	return "";
}

/**
 * Resolve the human-readable slug for a run's branch: plan.json `title` first,
 * then the first `# Heading` of plan.md / spec.md, then the task's first line.
 */
export function resolveBranchSlug({ runDir, state } = {}) {
	if (runDir) {
		const planJson = join(runDir, "plans", `v${state?.planRevision || 1}`, "plan.json");
		try {
			const parsed = JSON.parse(readFileSync(planJson, "utf8"));
			if (typeof parsed?.title === "string" && parsed.title.trim()) return slugifyForBranch(parsed.title);
		} catch {
			/* no plan.json (or malformed): fall through */
		}
		for (const rel of ["plan.md", "spec.md"]) {
			try {
				const heading = firstMarkdownHeading(readFileSync(join(runDir, rel), "utf8"));
				if (heading) return slugifyForBranch(heading);
			} catch {
				/* file missing: try the next source */
			}
		}
	}
	return slugifyForBranch(firstNonEmptyLine(state?.task));
}

/** Strip characters that would make a ref component ambiguous (trailing "." / ".lock"). */
function sanitizeRefSegment(value) {
	let s = String(value ?? "").replace(/[^A-Za-z0-9._-]/g, "-");
	let changed = true;
	while (changed) {
		changed = false;
		if (s.endsWith(".")) {
			s = s.slice(0, -1);
			changed = true;
		}
		if (s.endsWith(".lock")) {
			s = s.slice(0, -".lock".length);
			changed = true;
		}
	}
	return s;
}

/** Candidate branch name `choregos/<runId>-<slug>` (or `choregos/<runId>`). */
export function buildBranchName({ prefix, runId, slug } = {}) {
	const p =
		String(prefix || WORKSPACE_DEFAULTS.branchPrefix).replace(/^\/+|\/+$/g, "") || WORKSPACE_DEFAULTS.branchPrefix;
	const id = sanitizeRefSegment(runId);
	if (!id) return "";
	const s = slugifyForBranch(slug);
	return s ? `${p}/${id}-${s}` : `${p}/${id}`;
}

function branchExists(repoRoot, branch) {
	return git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot).status === 0;
}

/** Collision guard: `<candidate>`, `<candidate>-2` … `-99`, then a hex suffix. */
export function uniqueBranchName(repoRoot, candidate) {
	if (!candidate || !branchExists(repoRoot, candidate)) return candidate;
	for (let i = 2; i <= 99; i++) {
		const next = `${candidate}-${i}`;
		if (!branchExists(repoRoot, next)) return next;
	}
	return `${candidate}-${randomBytes(2).toString("hex")}`;
}

/** True when `branch` is a syntactically valid git branch name. */
export function isValidBranchName(branch) {
	if (typeof branch !== "string" || !branch) return false;
	if (!SAFE_REF_RE.test(branch)) return false;
	if (hasUnsafeSegments(branch) || branch.includes("//")) return false;
	if (/^\/|\/$/.test(branch)) return false;
	return git(["check-ref-format", "--branch", branch], process.cwd()).status === 0;
}

/** Resolve the repo's default branch (config > remote HEAD > main/master probes). */
export function detectDefaultBranch(repoRoot, remoteName, configured) {
	if (typeof configured === "string" && configured.trim()) return configured.trim();
	const remoteHead = gitText(["symbolic-ref", "--quiet", `refs/remotes/${remoteName}/HEAD`], repoRoot);
	if (remoteHead) return remoteHead.replace(/^refs\/remotes\/[^/]+\//, "");
	const probes = [
		["refs/heads/main", "main"],
		[`refs/remotes/${remoteName}/main`, "main"],
		["refs/heads/master", "master"],
		[`refs/remotes/${remoteName}/master`, "master"],
	];
	for (const [ref, name] of probes) {
		if (refExists(repoRoot, ref)) return name;
	}
	return gitText(["symbolic-ref", "--short", "--quiet", "HEAD"], repoRoot) || "HEAD";
}

/**
 * Resolve `baseRef` / `baseCommit` LOCALLY (zero network fetch):
 *   - only local ref          -> refs/heads/<branch>
 *   - only remote-tracking    -> refs/remotes/<remote>/<branch>
 *   - both, local strictly behind remote-tracking -> the remote-tracking ref
 *   - otherwise (equal / local ahead / diverged)  -> the local ref
 */
export function resolveBaseRef(repoRoot, remoteName, targetBranch) {
	if (!targetBranch || targetBranch === "HEAD") {
		const sha = gitText(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], repoRoot);
		if (!sha) return { error: "Cannot resolve a start commit: HEAD is unborn and no default branch exists." };
		return { baseRef: "HEAD", baseCommit: sha };
	}
	const localSha = gitText(["rev-parse", "--verify", "--quiet", `refs/heads/${targetBranch}^{commit}`], repoRoot);
	const remoteSha = gitText(
		["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteName}/${targetBranch}^{commit}`],
		repoRoot,
	);
	if (localSha && remoteSha) {
		const ancestor = git(["merge-base", "--is-ancestor", localSha, remoteSha], repoRoot);
		if (localSha !== remoteSha && ancestor.status === 0) {
			return { baseRef: `refs/remotes/${remoteName}/${targetBranch}`, baseCommit: remoteSha };
		}
		return { baseRef: `refs/heads/${targetBranch}`, baseCommit: localSha };
	}
	if (localSha) return { baseRef: `refs/heads/${targetBranch}`, baseCommit: localSha };
	if (remoteSha) return { baseRef: `refs/remotes/${remoteName}/${targetBranch}`, baseCommit: remoteSha };
	return {
		error: `Cannot resolve start ref "${targetBranch}": neither refs/heads/${targetBranch} nor refs/remotes/${remoteName}/${targetBranch} exists locally.`,
	};
}

function safeRealpath(path) {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function isMissing(error) {
	return Boolean(error) && error.code === "ENOENT";
}

/**
 * Walk from `root` down to `target` refusing ANY symlink component along the
 * way — including a DANGLING symlink, which `existsSync` cannot see (a symlink
 * at `<repoRoot>/.choregos -> /tmp/escape` would otherwise be created before
 * `worktrees/` ever exists). Also asserts realpath containment at the end.
 * Returns an error message, or undefined when the chain is safe.
 */
function assertNoSymlinkChain(root, target) {
	const rel = relative(pathResolve(root), pathResolve(target));
	if (rel.startsWith("..") || isAbsolute(rel)) return `${target} is outside ${root}`;
	let cur = pathResolve(root);
	for (const part of rel.split("/").filter(Boolean)) {
		cur = join(cur, part);
		let st;
		try {
			st = lstatSync(cur);
		} catch (error) {
			// Nothing exists here yet, so nothing deeper can either.
			if (isMissing(error)) break;
			return `Cannot inspect ${cur}: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (st.isSymbolicLink()) return `Refusing to descend through symlinked path component ${cur}`;
		if (!st.isDirectory()) return `Refusing to descend through non-directory path component ${cur}`;
	}
	const realRoot = safeRealpath(root);
	const realTarget = safeRealpath(target);
	if (realRoot && realTarget && !assertInsideRoot(realRoot, realTarget)) {
		return `Refusing to use ${target}: it resolves outside ${root}`;
	}
	return undefined;
}

/**
 * Validate the configured worktrees base directory BEFORE anything is created.
 * Returns `{ ok: true, baseDir, kind }` or `{ ok: false, error }`.
 * - repo-local (relative `worktreesDir`): baseDir must stay strictly INSIDE
 *   repoRoot (containment against the repository).
 * - external (absolute / `~`-prefixed `worktreesDir`): baseDir must stay inside
 *   the configured EXTERNAL root; repoRoot containment does NOT apply (several
 *   repositories deliberately share one external root). A second run in the
 *   same repo must therefore still work.
 * Both refuse symlinked path components (e.g. `<repoRoot>/.choregos -> /tmp`).
 */
export function validateWorktreesBase(repoRoot, config) {
	const raw = String(config?.workspace?.worktreesDir || WORKSPACE_DEFAULTS.worktreesDir);
	const baseDir = worktreesBaseDir(repoRoot, config);
	if (isRelativePath(raw)) {
		if (!assertInsideRoot(repoRoot, baseDir))
			return { ok: false, error: `Worktrees directory ${baseDir} resolves outside ${repoRoot}` };
		if (pathResolve(baseDir) === pathResolve(repoRoot))
			return { ok: false, error: "Refusing to use the repository root as the worktrees directory" };
		const err = assertNoSymlinkChain(repoRoot, baseDir);
		return err ? { ok: false, error: err } : { ok: true, baseDir, kind: "repo-local" };
	}
	const extRoot = pathResolve(expandHome(raw) || raw);
	if (extRoot === "/") return { ok: false, error: "Refusing to use the filesystem root as the worktrees directory" };
	const err = assertNoSymlinkChain(extRoot, baseDir);
	if (err) return { ok: false, error: err };
	const realBase = safeRealpath(baseDir);
	const realRepo = safeRealpath(repoRoot);
	if (realBase && realRepo && realBase === realRepo)
		return { ok: false, error: "Refusing to use the repository as its own worktrees root" };
	return { ok: true, baseDir, kind: "external", externalRoot: extRoot };
}

/**
 * Validate a per-run worktree path against its base directory: lexical
 * containment, refusal of the base/repo root themselves, refusal of symlinks at
 * the target (dangling included), and realpath containment.
 */
function validateWorktreeTarget(baseDir, repoRoot, target) {
	if (!assertInsideRoot(baseDir, target))
		return `Refusing to use ${target}: it is outside the worktrees directory ${baseDir}`;
	if (pathResolve(target) === pathResolve(baseDir))
		return "Refusing to use the worktrees base directory as a run worktree";
	if (pathResolve(target) === pathResolve(repoRoot)) return "Refusing to use the repository root as a run worktree";
	let st;
	try {
		st = lstatSync(target);
	} catch (error) {
		// Does not exist yet: nothing to refuse. A dangling symlink IS caught here.
		if (isMissing(error)) return undefined;
		return `Cannot inspect ${target}: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (st.isSymbolicLink()) return `Refusing to use symlink path ${target}`;
	const realBase = safeRealpath(baseDir) ?? pathResolve(baseDir);
	const realTarget = safeRealpath(target);
	if (realTarget && !assertInsideRoot(realBase, realTarget))
		return `Refusing to use ${target}: it resolves outside ${baseDir}`;
	const realRepo = safeRealpath(repoRoot);
	if (realTarget && (realTarget === realBase || (realRepo && realTarget === realRepo))) {
		return "Refusing to use the worktrees base directory or the repository root as a run worktree";
	}
	return undefined;
}

/**
 * Inspect the git repository containing `cwd`. Never throws: returns
 * `{ isGit: false }` for non-git directories so callers degrade gracefully.
 */
export function inspectGitRepo(cwd, config, explicitBaseBranch) {
	const remoteName = SAFE_REMOTE_RE.test(String(config?.workspace?.remote ?? ""))
		? String(config.workspace.remote)
		: WORKSPACE_DEFAULTS.remote;
	const inside = git(["rev-parse", "--is-inside-work-tree"], cwd);
	if (inside.status !== 0 || String(inside.stdout ?? "").trim() !== "true") {
		return { isGit: false, remoteName };
	}
	const topLevel = gitText(["rev-parse", "--show-toplevel"], cwd);
	const repoRoot = safeRealpath(topLevel) || (topLevel ? pathResolve(cwd, topLevel) : undefined);
	if (!repoRoot) return { isGit: false, remoteName };

	const hasRemote = git(["remote", "get-url", remoteName], repoRoot).status === 0;
	const configuredDefault =
		typeof config?.workspace?.defaultBranch === "string" ? config.workspace.defaultBranch.trim() : "";
	const defaultBranch = detectDefaultBranch(repoRoot, remoteName, configuredDefault);

	// An explicit base branch is an intentional override; anything else ALWAYS
	// starts from the repo's default branch (never the user's current branch).
	const explicit = typeof explicitBaseBranch === "string" && explicitBaseBranch.trim() ? explicitBaseBranch.trim() : "";
	if (explicit && (!SAFE_REF_RE.test(explicit) || isUnsafeRef(explicit))) {
		return {
			isGit: true,
			repoRoot,
			remoteName,
			hasRemote,
			error: `Invalid base branch "${explicit}": must match ${SAFE_REF_RE} with no "..", "//", trailing "/" or ".", and not ending in ".lock".`,
		};
	}
	const targetBranch = explicit || defaultBranch;

	let resolved;
	if (explicit) {
		const asRef =
			refExists(repoRoot, `refs/heads/${targetBranch}`) ||
			refExists(repoRoot, `refs/remotes/${remoteName}/${targetBranch}`);
		if (!asRef) {
			// An explicit base may also be a raw commit/sha or tag.
			const direct = gitText(["rev-parse", "--verify", "--quiet", `${targetBranch}^{commit}`], repoRoot);
			if (!direct) {
				return {
					isGit: true,
					repoRoot,
					remoteName,
					hasRemote,
					defaultBranch,
					targetBranch,
					prBaseBranch: targetBranch,
					error: `Explicit base branch "${explicit}" does not resolve to any local or remote-tracking ref.`,
				};
			}
			resolved = { baseRef: targetBranch, baseCommit: direct };
		}
	}
	if (!resolved) resolved = resolveBaseRef(repoRoot, remoteName, targetBranch);

	const headSha = gitText(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], repoRoot);
	const mainHeadBranch = gitText(["symbolic-ref", "--short", "--quiet", "HEAD"], repoRoot) || null;
	const status = git(["status", "--porcelain=v1"], repoRoot);
	// A freshly `git init`'d repo has an unborn HEAD and no refs at all: that is a
	// GRACEFUL degradation (`reason: "unborn_head"`), never a hard error. An
	// explicit baseBranch that resolves to nothing stays a hard error.
	const unborn = !headSha && !resolved?.baseCommit;
	if (unborn && !explicit) {
		return {
			isGit: true,
			repoRoot,
			remoteName,
			hasRemote,
			defaultBranch,
			targetBranch,
			prBaseBranch: targetBranch,
			headSha: undefined,
			mainHeadBranch,
			mainBranchDiverged: false,
			dirtyMain: Boolean(status.status === 0 && String(status.stdout ?? "").trim()),
			unborn: true,
		};
	}
	return {
		isGit: true,
		repoRoot,
		remoteName,
		hasRemote,
		defaultBranch,
		targetBranch,
		prBaseBranch: explicit || defaultBranch,
		baseRef: resolved?.baseRef,
		baseCommit: resolved?.baseCommit,
		error: resolved?.error,
		headSha: headSha || undefined,
		mainHeadBranch,
		mainBranchDiverged: Boolean(headSha && resolved?.baseCommit && headSha !== resolved.baseCommit),
		dirtyMain: Boolean(status.status === 0 && String(status.stdout ?? "").trim()),
		unborn,
	};
}

function isDirEmpty(dir) {
	try {
		return readdirSync(dir).length === 0;
	} catch {
		return false;
	}
}

/**
 * Keep the main checkout clean: ensure the repo-local worktrees directory is
 * ignored via the LOCAL exclude file (`.git/info/exclude`). Tracked `.gitignore`
 * files are NEVER edited. Idempotent.
 */
export function ensureWorktreeExcluded(repoRoot, worktreesBase) {
	if (!repoRoot || !worktreesBase) return { ok: false, reason: "missing_paths" };
	if (!assertInsideRoot(repoRoot, worktreesBase)) return { ok: false, skipped: true, reason: "outside_repo" };
	const relBase = relative(repoRoot, worktreesBase).split("\\").join("/");
	if (!relBase) return { ok: false, skipped: true, reason: "repo_root" };
	const pattern =
		relBase === ".choregos" || relBase.startsWith(".choregos/") ? ".choregos/" : `${relBase.replace(/\/+$/, "")}/`;
	// Already ignored (.gitignore, info/exclude, or a global gitignore)?
	if (git(["check-ignore", "-q", pattern], repoRoot).status === 0) return { ok: true, skipped: true, pattern };
	const gitPath = gitText(["rev-parse", "--git-path", "info/exclude"], repoRoot);
	if (!gitPath) return { ok: false, error: "could not resolve info/exclude path" };
	const excludePath = isAbsolute(gitPath) ? gitPath : pathResolve(repoRoot, gitPath);
	try {
		mkdirSync(dirname(excludePath), { recursive: true });
		const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
		const lines = existing.split("\n").map((l) => l.trim());
		if (lines.includes(pattern) || lines.includes(`/${pattern}`)) return { ok: true, skipped: true, pattern };
		let content = existing;
		if (content && !content.endsWith("\n")) content += "\n";
		content += `# choregos local worktrees\n${pattern}\n`;
		writeFileSync(excludePath, content, "utf8");
		return { ok: true, pattern, appended: true, path: excludePath };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error), path: excludePath };
	}
}

function inplaceMeta(reason, extra = {}) {
	return { mode: "inplace", isolated: false, reason, createdAt: nowIso(), ...extra };
}

function buildMeta({ insp, repoRoot, worktreePath, workCwd, relSubdir, branch }) {
	return {
		mode: "worktree",
		isolated: true,
		repoRoot,
		worktreePath,
		workCwd,
		...(relSubdir ? { relSubdir } : {}),
		branch,
		baseRef: insp.baseRef,
		baseCommit: insp.baseCommit,
		defaultBranch: insp.defaultBranch,
		prBaseBranch: insp.prBaseBranch ?? insp.defaultBranch,
		mainHeadBranch: insp.mainHeadBranch ?? null,
		mainBranchDiverged: Boolean(insp.mainBranchDiverged),
		dirtyMain: Boolean(insp.dirtyMain),
		remoteName: insp.remoteName,
		hasRemote: Boolean(insp.hasRemote),
		createdAt: nowIso(),
	};
}

/** Re-attach an existing branch after its worktree directory was deleted. */
function reattachWorktree({ config, existing }) {
	const repoRoot = existing.repoRoot;
	if (!repoRoot || !existsSync(repoRoot)) return { ok: false, error: "repoRoot is gone" };
	if (!existing.branch || !branchExists(repoRoot, existing.branch)) {
		return { ok: false, error: `branch ${existing.branch} no longer exists` };
	}
	const baseCheck = validateWorktreesBase(repoRoot, config);
	if (!baseCheck.ok) return { ok: false, error: baseCheck.error };
	const baseDir = baseCheck.baseDir;
	const worktreePath = pathResolve(existing.worktreePath);
	const targetError = validateWorktreeTarget(baseDir, repoRoot, worktreePath);
	if (targetError) return { ok: false, error: targetError };
	let st;
	try {
		st = lstatSync(worktreePath);
	} catch (error) {
		if (!isMissing(error))
			return {
				ok: false,
				error: `Cannot inspect ${worktreePath}: ${error instanceof Error ? error.message : String(error)}`,
			};
	}
	if (st?.isSymbolicLink()) return { ok: false, error: `Refusing to re-attach at symlink path ${worktreePath}` };
	if (st?.isDirectory() && existsSync(join(worktreePath, ".git"))) {
		const ws = { ...existing };
		delete ws.removedAt;
		return { ok: true, workspace: ws, reused: true };
	}
	if (st?.isDirectory() && isDirEmpty(worktreePath)) {
		try {
			rmdirSync(worktreePath);
		} catch {
			return { ok: false, error: `Cannot clear leftover empty directory ${worktreePath}` };
		}
	} else if (st) {
		return { ok: false, error: `worktree path ${worktreePath} exists and is not empty; refusing to overwrite it` };
	}
	ensureWorktreeExcluded(repoRoot, baseDir);
	// Only create the parent directory AFTER every containment check has passed.
	mkdirSync(dirname(worktreePath), { recursive: true });
	git(["worktree", "prune"], repoRoot);
	const added = git(["worktree", "add", worktreePath, existing.branch], repoRoot);
	if (added.status !== 0)
		return {
			ok: false,
			error: `git worktree add failed: ${String(added.stderr || added.stdout || "unknown error").trim()}`,
		};
	const ws = { ...existing };
	delete ws.removedAt;
	return { ok: true, workspace: ws, reused: true };
}

/**
 * Create (or reuse) the dedicated worktree for a run.
 * Returns `{ ok, workspace?, created?, reused?, error? }`. Never mutates the
 * user's main checkout.
 */
export function ensureRunWorktree({ config, cwd, runDir, state, baseBranch } = {}) {
	if (!state || !isSafeRunId(state.runId)) return { ok: false, error: "ensureRunWorktree: invalid run state / run id" };
	const mode = config?.workspace?.mode === "inplace" ? "inplace" : "worktree";

	// --- Reuse an existing isolated worktree (multi-cycle + crash recovery) ---
	const existing = state.workspace;
	if (existing && existing.isolated === true && existing.worktreePath) {
		if (existsSync(join(existing.worktreePath, ".git"))) {
			const ws = { ...existing };
			delete ws.removedAt;
			return { ok: true, workspace: ws, reused: true };
		}
		const reattached = reattachWorktree({ config, existing });
		if (reattached.ok) return reattached;
	}

	if (mode === "inplace") {
		const insp = inspectGitRepo(cwd, config);
		return {
			ok: true,
			workspace: inplaceMeta(
				"disabled_by_config",
				insp.isGit
					? {
							repoRoot: insp.repoRoot,
							defaultBranch: insp.defaultBranch,
							remoteName: insp.remoteName,
							hasRemote: insp.hasRemote,
						}
					: {},
			),
		};
	}

	const insp = inspectGitRepo(cwd, config, baseBranch);
	if (!insp.isGit) return { ok: true, workspace: inplaceMeta("not_a_git_repo") };
	if (insp.error && !insp.baseCommit) return { ok: false, error: insp.error };
	if (insp.unborn || !insp.baseCommit) {
		return {
			ok: true,
			workspace: inplaceMeta("unborn_head", {
				repoRoot: insp.repoRoot,
				defaultBranch: insp.defaultBranch,
				remoteName: insp.remoteName,
				hasRemote: insp.hasRemote,
			}),
		};
	}

	const repoRoot = insp.repoRoot;
	// Validate the base directory (and every component leading to it) BEFORE any
	// worktree, exclude entry, or directory is created.
	const baseCheck = validateWorktreesBase(repoRoot, config);
	if (!baseCheck.ok) return { ok: false, error: baseCheck.error };
	const baseDir = baseCheck.baseDir;
	const worktreePath = pathResolve(baseDir, state.runId);
	const targetError = validateWorktreeTarget(baseDir, repoRoot, worktreePath);
	if (targetError) return { ok: false, error: targetError };

	const realCwd = safeRealpath(cwd);
	const relSubdirRaw = realCwd ? relative(repoRoot, realCwd) : "";
	const relSubdir = relSubdirRaw && !relSubdirRaw.startsWith("..") ? relSubdirRaw.split("\\").join("/") : undefined;
	// We'll check if the subdirectory exists AFTER creating the worktree.
	const tentativeWorkCwd = relSubdir ? pathResolve(worktreePath, relSubdir) : worktreePath;

	const excluded = ensureWorktreeExcluded(repoRoot, baseDir);
	if (!excluded.ok && !excluded.skipped) {
		return { ok: false, error: `Failed to exclude the worktrees directory from git status: ${excluded.error}` };
	}

	if (existsSync(worktreePath)) {
		let st;
		try {
			st = lstatSync(worktreePath);
		} catch (error) {
			return {
				ok: false,
				error: `Cannot inspect existing worktree path ${worktreePath}: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (st.isSymbolicLink())
			return { ok: false, error: `Refusing to create a worktree at symlink path ${worktreePath}` };
		if (st.isDirectory() && existsSync(join(worktreePath, ".git"))) {
			// Adopt the branch actually checked out in that worktree (never a full
			// `refs/heads/...` ref), so the finalize protocol always has a valid
			// branch name even if the run state was not marked isolated.
			const checkedOut = gitText(["-C", worktreePath, "branch", "--show-current"], repoRoot);
			const branch =
				existing?.branch ||
				checkedOut ||
				uniqueBranchName(
					repoRoot,
					buildBranchName({
						prefix: config?.workspace?.branchPrefix || WORKSPACE_DEFAULTS.branchPrefix,
						runId: state.runId,
						slug: resolveBranchSlug({ runDir, state }),
					}),
				);
			// Same subdirectory fallback as the post-`git worktree add` path: only
			// keep relSubdir when it actually exists in this worktree.
			const hasSubdir = Boolean(relSubdir) && existsSync(tentativeWorkCwd);
			return {
				ok: true,
				workspace: buildMeta({
					insp,
					repoRoot,
					worktreePath,
					workCwd: hasSubdir ? tentativeWorkCwd : worktreePath,
					relSubdir: hasSubdir ? relSubdir : undefined,
					branch,
				}),
				reused: true,
			};
		}
		git(["worktree", "prune"], repoRoot);
		if (st.isDirectory() && isDirEmpty(worktreePath)) {
			try {
				rmdirSync(worktreePath);
			} catch (error) {
				return {
					ok: false,
					error: `Cannot clear leftover empty directory ${worktreePath}: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		} else {
			return {
				ok: false,
				error: `Worktree path ${worktreePath} already exists and is not an empty choregos worktree; refusing to remove unexpected files. Delete it manually or start a new run.`,
			};
		}
	}

	const slug = resolveBranchSlug({ runDir, state });
	const candidate = buildBranchName({
		prefix: config?.workspace?.branchPrefix || WORKSPACE_DEFAULTS.branchPrefix,
		runId: state.runId,
		slug,
	});
	if (!candidate) return { ok: false, error: "Cannot derive a feature branch name for this run" };
	const branch = uniqueBranchName(repoRoot, candidate);

	mkdirSync(dirname(worktreePath), { recursive: true });
	const added = git(["worktree", "add", "-b", branch, worktreePath, insp.baseCommit], repoRoot);
	if (added.status !== 0) {
		return {
			ok: false,
			error: `git worktree add failed: ${String(added.stderr || added.stdout || "unknown error").trim()}`,
		};
	}
	// AFTER creating the worktree, check if the subdirectory exists. If it does NOT exist
	// on the base branch (e.g., created on a feature branch), fall back to worktree root.
	let effectiveRelSubdir = relSubdir;
	let effectiveWorkCwd = tentativeWorkCwd;
	if (relSubdir) {
		const subdirExists = existsSync(tentativeWorkCwd);
		if (!subdirExists) {
			// The subdirectory does NOT exist on the base branch; fall back to root.
			effectiveRelSubdir = undefined;
			effectiveWorkCwd = worktreePath;
		}
	}
	return {
		ok: true,
		workspace: buildMeta({
			insp,
			repoRoot,
			worktreePath,
			workCwd: effectiveWorkCwd,
			relSubdir: effectiveRelSubdir,
			branch,
		}),
		created: true,
	};
}

/**
 * Remove a run's worktree. The git BRANCH REF is always preserved so committed
 * work is never silently lost. Only "never" (default) and "force" exist.
 */
export function removeRunWorktree({ config, state, force = false, policy } = {}) {
	// Check for a worktree FIRST: a run without one has nothing to clean up, so
	// `cleanupOnAbort: "never"` (the default) must NOT report a bogus
	// `worktree_kept: policy_never` outcome.
	const ws = state?.workspace;
	if (ws?.isolated !== true || !ws.worktreePath || !ws.repoRoot) {
		return { ok: true, removed: false, skipped: true, reason: "no_worktree" };
	}
	const effective = force === true ? "force" : (policy ?? config?.workspace?.cleanupOnAbort ?? "never");
	if (effective !== "force") return { ok: true, removed: false, skipped: true, reason: "policy_never" };
	const repoRoot = ws.repoRoot;
	// Enforce containment for BOTH repo-local and external worktrees roots.
	const baseCheck = validateWorktreesBase(repoRoot, config);
	if (!baseCheck.ok) return { ok: false, error: baseCheck.error };
	const baseDir = baseCheck.baseDir;
	const target = pathResolve(ws.worktreePath);
	// Symlink-safe containment (lexical + realpath, dangling symlinks included) so
	// a tampered state.json or symlinked parent can never delete unrelated files.
	const targetError = validateWorktreeTarget(baseDir, repoRoot, target);
	if (targetError) return { ok: false, error: `Refusing to remove ${target}: ${targetError}` };

	if (!existsSync(repoRoot)) {
		// Repo is gone: nothing to prune, and never delete the directory ourselves.
		return { ok: false, error: `Repository ${repoRoot} no longer exists; leaving ${target} untouched.` };
	}
	if (existsSync(target)) {
		const removed = git(["worktree", "remove", "--force", target], repoRoot);
		if (removed.status !== 0 && existsSync(target)) {
			return {
				ok: false,
				error: `git worktree remove failed: ${String(removed.stderr || removed.stdout || "unknown error").trim()}`,
			};
		}
	}
	git(["worktree", "prune"], repoRoot);
	if (state.workspace) state.workspace.removedAt = nowIso();
	return { ok: true, removed: !existsSync(target), worktreePath: target };
}

/** Working directory for worker/reviewer/auditor steps (worktree when isolated). */
export function resolveWorkCwd(state, fallbackCwd) {
	const ws = state?.workspace;
	if (ws && ws.isolated === true) {
		// Prefer workCwd, then fall back to worktreePath (NOT the main checkout).
		if (typeof ws.workCwd === "string" && existsSync(ws.workCwd)) return ws.workCwd;
		if (typeof ws.worktreePath === "string" && existsSync(ws.worktreePath)) return ws.worktreePath;
	}
	return fallbackCwd;
}

/** Human-readable one-line workspace summary for tool output / status. */
export function formatWorkspaceLine(workspace) {
	const ws = workspace;
	if (!ws) return null;
	if (ws.isolated && ws.worktreePath) {
		const shortSha = typeof ws.baseCommit === "string" ? ws.baseCommit.slice(0, 7) : "?";
		return `Worktree: ${ws.worktreePath} (branch: ${ws.branch ?? "?"}, base: ${ws.baseRef ?? "?"} @ ${shortSha}, PR base: ${ws.prBaseBranch ?? ws.defaultBranch ?? "?"})`;
	}
	return `Workspace: in-place (${ws.reason ?? "unspecified"})`;
}

/** Compact warning text when the main checkout differs from the run's base. */
export function workspaceDivergenceWarning(workspace) {
	const ws = workspace;
	if (!ws?.isolated) return null;
	const parts = [];
	if (ws.mainBranchDiverged && ws.mainHeadBranch)
		parts.push(`main checkout is on "${ws.mainHeadBranch}" (not the run base ${ws.defaultBranch ?? "?"})`);
	if (ws.dirtyMain) parts.push("main checkout had uncommitted changes");
	if (!parts.length) return null;
	return `Note: ${parts.join(" and ")}. The worktree always starts from ${ws.baseRef ?? ws.defaultBranch ?? "the default branch"}; unmerged/uncommitted work in your main checkout is NOT part of this run.`;
}
