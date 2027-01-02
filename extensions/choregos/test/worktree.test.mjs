/**
 * Repo-local git worktree isolation + automatic draft-PR finalization tests.
 *
 * Covers: repo-local <repoRoot>/.choregos/worktrees/<runId> creation,
 * .git/info/exclude cleanliness (never .gitignore), default-branch basing even
 * when the main checkout sits on an unmerged feature branch, local vs
 * remote-tracking ref selection, explicit base_branch overrides, parallel runs,
 * multi-cycle reuse & recovery re-attach, subdirectory launches, full
 * implement -> audit isolation with draft-PR guidance, SAFE_GIT_FLAGS hook /
 * fsmonitor blocking, removeRunWorktree containment guards, graceful
 * degradation, branch sanitization/collisions, and abort cleanup policies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cleanupDir, loadTs, makeTempDir, testConfig } from "./helpers.mjs";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function git(cwd, args) {
	return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function writeAt(file, content) {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, content);
}

/**
 * Create a temp git repo with one commit (branch `main`). `-b main` is required:
 * assertions downstream hardcode `main`, and a machine with
 * init.defaultBranch=master would otherwise break them.
 *
 * Returns the REALPATH'd directory so callers match worktree paths exactly
 * (macOS resolves $TMPDIR through /private, and `repoRoot` is a realpath by design).
 */
function makeGitRepo(prefix = "wf-wt-repo-", files = { "README.md": "# repo\n" }) {
	const dir = realpathSync(makeTempDir(prefix));
	git(dir, ["init", "-q", "-b", "main"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "choregos test"]);
	for (const [name, content] of Object.entries(files)) writeAt(join(dir, name), content);
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-qm", "initial commit"]);
	return dir;
}

/** Executable fake `pi`/`agy` binary running an arbitrary bash body. */
function fakeAgentBin(dir, body) {
	const file = join(dir, "fake-agent.sh");
	writeFileSync(file, `#!/bin/bash\n${body}\n`);
	chmodSync(file, 0o755);
	return file;
}

/** pi headless event line parsePiOutput accepts (assistant message_end). */
function piAssistantLine(text) {
	return JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
}

/** Fake worker: records $PWD, writes a file, and emits valid pi output. */
function fakeWorker(pwdLog, fileName = "greeting.txt") {
	return fakeAgentBin(
		makeTempDir("wf-wt-bin-"),
		[
			`pwd > ${JSON.stringify(pwdLog)}`,
			`echo "hello" > ${JSON.stringify(fileName)}`,
			`echo ${JSON.stringify(piAssistantLine("worker implemented the change"))}`,
		].join("\n"),
	);
}

/** Fake agy auditor: emits a SUCCESS result event carrying VERDICT: APPROVE. */
function fakeAuditor() {
	const response = JSON.stringify({ status: "SUCCESS", response: "VERDICT: APPROVE\nSUMMARY: spec satisfied" });
	return fakeAgentBin(makeTempDir("wf-wt-auditbin-"), `echo ${JSON.stringify(response)}`);
}

/** Config with tmux disabled (no real agents in isolation tests). */
async function isoConfig(overrides = {}) {
	const config = await testConfig(overrides);
	config.tmux.enabled = false;
	return config;
}

/** Create an approved run (locked spec.md) under `cwd`. */
async function makeApprovedRun(stateMod, config, cwd, runId, task = "Add a greeting helper") {
	const { runDir } = await stateMod.createRun(cwd, config, task, runId);
	const st = await stateMod.loadState(runDir);
	st.phase = "awaiting_plan_approval";
	st.planRevision = 1;
	await stateMod.saveState(runDir, st);
	const spec = `# Greeting helper\n\nAdd a helper that returns a greeting.\n`;
	await writeFile(join(runDir, "spec.md"), spec, "utf8");
	st.specHash = createHash("sha256").update(spec).digest("hex");
	st.phase = "approved";
	await stateMod.saveState(runDir, st);
	// A plan v1 with a title drives the branch slug.
	await mkdir(join(runDir, "plans", "v1"), { recursive: true });
	await writeFile(join(runDir, "plans", "v1", "plan.json"), JSON.stringify({ title: "Greeting Helper" }), "utf8");
	await writeFile(join(runDir, "plan.md"), "# Greeting Helper\n", "utf8");
	return runDir;
}

// ---------------------------------------------------------------------------
// 1. End-to-end repo-local worktree isolation across implement + audit
// ---------------------------------------------------------------------------

test("implementWorkflow isolates the worker in <repoRoot>/.choregos/worktrees/<runId> and keeps main clean", async () => {
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");
	const repo = makeGitRepo();
	// A configured remote exercises the full push + draft-PR finalization path.
	git(repo, ["remote", "add", "origin", join(repo, "origin.git")]);
	const pwdLog = join(makeTempDir("wf-wt-log-"), "worker-pwd.log");
	const workerBin = fakeWorker(pwdLog, "greeting.txt");

	const auditorBin = fakeAuditor();
	const config = await isoConfig();
	config.piBin = workerBin;
	config.roles.worker = { kind: "pi", model: "fake-worker", timeoutMinutes: 5 };
	// The auditor is an "agy" role with its OWN binary: piBin is shared by every
	// pi-kind role, so the auditor must not reuse the worker's script.
	config.agyBin = auditorBin;
	config.roles.auditor = { kind: "agy", model: "fake-auditor", timeoutMinutes: 5 };
	// Keep the automatic fallback review cheap and offline too.
	config.roles.reviewer = { kind: "pi", model: "fake-reviewer", timeoutMinutes: 5 };
	const runDir = await makeApprovedRun(stateMod, config, repo, "run-e2e");

	const result = await wf.implementWorkflow({ config, cwd: repo, runId: "run-e2e" });
	assert.equal(result.ok, true, `implementWorkflow failed: ${result.error ?? result.workerError}`);

	const ws = result.workspace;
	assert.ok(ws, "workspace metadata must be present");
	assert.equal(ws.isolated, true);
	assert.equal(ws.mode, "worktree");
	assert.equal(ws.repoRoot, repo);
	assert.equal(ws.worktreePath, join(repo, ".choregos", "worktrees", "run-e2e"));
	assert.equal(ws.workCwd, ws.worktreePath);
	assert.match(ws.branch ?? "", /^choregos\/run-e2e-greeting-helper$/);
	assert.equal(ws.baseRef, "refs/heads/main");
	assert.equal(ws.defaultBranch, "main");
	assert.equal(ws.prBaseBranch, "main");
	assert.equal(ws.hasRemote, true, "the fixture configures an origin remote");
	assert.equal(ws.remoteName, "origin");

	// The worker really ran inside the worktree.
	assert.equal(readFileSync(pwdLog, "utf8").trim(), ws.worktreePath, "worker $PWD must be the worktree");

	// .choregos/ is ignored via the LOCAL exclude file, never .gitignore.
	const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
	assert.match(exclude, /(^|\n)\.choregos\/\n/);
	assert.equal(existsSync(join(repo, ".gitignore")), false, ".gitignore must never be created/edited");
	assert.equal(git(repo, ["status", "--porcelain"]).stdout.trim(), "", "main checkout must stay clean");
	assert.equal(git(repo, ["branch", "--show-current"]).stdout.trim(), "main", "main checkout must stay on main");

	// The worker's edit exists ONLY inside the worktree.
	assert.equal(existsSync(join(repo, "greeting.txt")), false);
	assert.equal(existsSync(join(ws.worktreePath, "greeting.txt")), true);

	// diff.patch + workspace.json capture the worktree state.
	const cycleDir = join(runDir, "workers", "cycle-1");
	const wsJson = JSON.parse(await readFile(join(cycleDir, "workspace.json"), "utf8"));
	assert.equal(wsJson.worktreePath, ws.worktreePath);
	assert.equal(wsJson.baseRef, "refs/heads/main");
	assert.equal(wsJson.branch, ws.branch);
	assert.equal(wsJson.baseCommit, ws.baseCommit);
	assert.equal(wsJson.cwd, ws.worktreePath);
	assert.ok((await readFile(join(cycleDir, "diff.patch"), "utf8")).includes("greeting.txt"));

	// The auditor runs inside the worktree and its snapshot is worktree-scoped.
	const st = await stateMod.loadState(runDir);
	assert.equal(st.phase, "implemented");
	const auditResult = await wf.auditWorkflow({ config, cwd: repo, runId: "run-e2e" });
	assert.equal(auditResult.ok, true, `auditWorkflow failed: ${auditResult.error}`);
	assert.equal(auditResult.verdict, "APPROVE");
	assert.equal(auditResult.workspace.worktreePath, ws.worktreePath);
	const afterAudit = await stateMod.loadState(runDir);
	assert.equal(afterAudit.phase, "done", "APPROVE must move the run to done");

	const auditWs = JSON.parse(
		await readFile(join(runDir, "workers", `cycle-${st.workerCycles}`, "workspace.json"), "utf8"),
	);
	assert.equal(auditWs.worktreePath, ws.worktreePath);
	assert.equal(auditWs.baseCommit, ws.baseCommit);
	// The auditor's own step.json records the worktree as its cwd.
	const auditStep = JSON.parse(await readFile(join(runDir, "audits", `audit-1`, "step.json"), "utf8"));
	assert.equal(auditStep.cwd, ws.worktreePath);

	// The APPROVE result carries the automatic draft-PR finalization instruction.
	assert.match(auditResult.nextHint ?? "", /--draft/, "APPROVE nextHint must require a draft PR");

	// A done + isolated run yields the automatic draft-PR finalization hint.
	const { doneNextHint } = wf;
	const hint = doneNextHint({ phase: "done", workspace: ws }, config);
	assert.match(hint, /--draft/, "auto-finalize hint must require a draft PR");
	assert.match(hint, /Choregos-Run/, "auto-finalize hint must mention the forbidden trailer");
	assert.match(hint, /Do NOT add a "Choregos-Run:" trailer/);
	assert.match(hint, /gh pr create --draft/, "hint must give the exact draft PR command");
	assert.match(hint, /KEEP the worktree/, "hint must keep the worktree for follow-up edits");

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 2. .git/info/exclude cleanliness + idempotency (never .gitignore)
// ---------------------------------------------------------------------------

test("ensureWorktreeExcluded is idempotent and never touches .gitignore (also from a linked worktree)", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo();
	const config = await testConfig();

	const run1 = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-a", task: "Task A" } });
	assert.equal(run1.ok, true, run1.error);
	const excludePath = join(repo, ".git", "info", "exclude");
	assert.equal(
		readFileSync(excludePath, "utf8").match(/(^|\n)\.choregos\/\n/g)?.length,
		1,
		"pattern must appear exactly once",
	);
	assert.equal(existsSync(join(repo, ".gitignore")), false);
	assert.equal(git(repo, ["status", "--porcelain"]).stdout.trim(), "");

	const run2 = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-b", task: "Task B" } });
	assert.equal(run2.ok, true, run2.error);
	assert.equal(
		readFileSync(excludePath, "utf8").match(/(^|\n)\.choregos\/\n/g)?.length,
		1,
		"must stay idempotent across runs",
	);
	assert.equal(existsSync(join(run1.workspace.worktreePath, ".git")), true);
	assert.equal(existsSync(join(run2.workspace.worktreePath, ".git")), true);

	// A non-default repo-local worktrees dir gets its own exclude pattern.
	const custom = await testConfig();
	custom.workspace.worktreesDir = ".wt-local";
	const run3 = wt.ensureRunWorktree({ config: custom, cwd: repo, state: { runId: "run-c", task: "Task C" } });
	assert.equal(run3.ok, true, run3.error);
	assert.match(readFileSync(excludePath, "utf8"), /(^|\n)\.wt-local\/\n/);

	// Running the helper from INSIDE a linked worktree resolves the COMMON git
	// dir's info/exclude without ENOTDIR.
	// Create a fresh linked worktree where .git is a file and .choregos/ is NOT yet excluded.
	const linkedRoot = join(repo, "linked-worktree");
	git(repo, ["worktree", "add", "-b", "test-linked", linkedRoot, "HEAD"]);
	assert.ok(existsSync(join(linkedRoot, ".git")), "linked worktree must have .git");
	assert.ok(
		!readFileSync(join(linkedRoot, ".git"), "utf8").includes("[core]"),
		".git in linked worktree must be a file, not a dir",
	);
	// Ensure .choregos/ is NOT already in the exclude file for this test.
	const freshExcludePath = join(repo, ".git", "info", "exclude");
	const freshContent = existsSync(freshExcludePath) ? readFileSync(freshExcludePath, "utf8") : "";
	if (freshContent.includes(".choregos/")) {
		// Remove it temporarily for this test.
		const lines = freshContent.split("\n").filter((l) => l.trim() !== ".choregos/");
		writeFileSync(freshExcludePath, lines.join("\n"), "utf8");
	}
	const fromInside = wt.ensureWorktreeExcluded(linkedRoot, join(linkedRoot, ".choregos", "worktrees"));
	assert.ok(
		fromInside.ok || fromInside.skipped,
		`linked-worktree exclude must not crash: ${JSON.stringify(fromInside)}`,
	);
	// Verify .choregos/ was written to the COMMON git dir's exclude file.
	assert.match(readFileSync(freshExcludePath, "utf8"), /\.choregos\//, ".choregos/ must be added to common exclude");
	const direct = wt.ensureWorktreeExcluded(repo, join(repo, ".choregos", "worktrees"));
	assert.equal(direct.ok, true);
	// Patterns are never duplicated.
	assert.equal(readFileSync(excludePath, "utf8").match(/(^|\n)\.choregos\/\n/g)?.length, 1);

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 3. Worktree always starts from the default branch (+ ref selection + override)
// ---------------------------------------------------------------------------

test("worktrees always start from the default branch even when main is on an unmerged feature branch", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo();
	git(repo, ["checkout", "-q", "-b", "feat-unmerged"]);
	writeFileSync(join(repo, "feature-only.txt"), "secret feature\n");
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-qm", "feature work"]);
	const mainSha = git(repo, ["rev-parse", "refs/heads/main"]).stdout.trim();

	const config = await testConfig();
	const created = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-base", task: "Base branch test" } });
	assert.equal(created.ok, true, created.error);
	const ws = created.workspace;
	assert.equal(ws.baseRef, "refs/heads/main");
	assert.equal(ws.baseCommit, mainSha);
	assert.equal(ws.defaultBranch, "main");
	assert.equal(ws.prBaseBranch, "main");
	assert.equal(ws.mainHeadBranch, "feat-unmerged");
	assert.equal(ws.mainBranchDiverged, true);
	assert.equal(
		existsSync(join(ws.worktreePath, "feature-only.txt")),
		false,
		"unmerged feature file must NOT be in the worktree",
	);
	assert.equal(
		git(repo, ["branch", "--show-current"]).stdout.trim(),
		"feat-unmerged",
		"main checkout must stay on its branch",
	);
	assert.equal(existsSync(join(repo, "feature-only.txt")), true);
	// The divergence warning names the checked-out branch.
	assert.match(wt.workspaceDivergenceWarning(ws) ?? "", /feat-unmerged/);

	// Explicit base_branch override.
	const overridden = wt.ensureRunWorktree({
		config,
		cwd: repo,
		state: { runId: "run-explicit", task: "Explicit base" },
		baseBranch: "feat-unmerged",
	});
	assert.equal(overridden.ok, true, overridden.error);
	assert.equal(existsSync(join(overridden.workspace.worktreePath, "feature-only.txt")), true);
	assert.equal(overridden.workspace.baseRef, "refs/heads/feat-unmerged");
	assert.equal(overridden.workspace.prBaseBranch, "feat-unmerged");

	// (b) local refs/heads/main BEHIND a locally-created refs/remotes/origin/main.
	const behind = makeGitRepo("wf-wt-behind-");
	git(behind, ["remote", "add", "origin", behind]);
	git(behind, ["checkout", "-q", "-b", "tmp-ahead"]);
	writeFileSync(join(behind, "ahead.txt"), "ahead\n");
	git(behind, ["add", "-A"]);
	git(behind, ["commit", "-qm", "ahead commit"]);
	const aheadSha = git(behind, ["rev-parse", "HEAD"]).stdout.trim();
	git(behind, ["update-ref", "refs/remotes/origin/main", aheadSha]);
	git(behind, ["checkout", "-q", "main"]);
	const localMainSha = git(behind, ["rev-parse", "refs/heads/main"]).stdout.trim();
	assert.notEqual(localMainSha, aheadSha);
	const behindRes = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: behind,
		state: { runId: "run-behind", task: "Stale local main" },
	});
	assert.equal(behindRes.ok, true, behindRes.error);
	assert.equal(
		behindRes.workspace.baseRef,
		"refs/remotes/origin/main",
		"stale local default must yield to the remote-tracking ref",
	);
	assert.equal(behindRes.workspace.baseCommit, aheadSha);

	// (c) local refs/heads/main AHEAD of refs/remotes/origin/main -> local wins.
	const ahead = makeGitRepo("wf-wt-ahead-");
	git(ahead, ["remote", "add", "origin", ahead]);
	const staleSha = git(ahead, ["rev-parse", "HEAD"]).stdout.trim();
	git(ahead, ["update-ref", "refs/remotes/origin/main", staleSha]);
	writeFileSync(join(ahead, "local-ahead.txt"), "local ahead\n");
	git(ahead, ["add", "-A"]);
	git(ahead, ["commit", "-qm", "local ahead"]);
	const localAheadSha = git(ahead, ["rev-parse", "HEAD"]).stdout.trim();
	const aheadRes = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: ahead,
		state: { runId: "run-ahead", task: "Local main ahead" },
	});
	assert.equal(aheadRes.ok, true, aheadRes.error);
	assert.equal(aheadRes.workspace.baseRef, "refs/heads/main");
	assert.equal(aheadRes.workspace.baseCommit, localAheadSha);

	// An explicit base branch that resolves to nothing fails fast (never HEAD).
	const badBase = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: ahead,
		state: { runId: "run-badb", task: "Bad base" },
		baseBranch: "nope-missing",
	});
	assert.equal(badBase.ok, false);
	assert.match(badBase.error ?? "", /does not resolve|Cannot resolve/, badBase.error);
	// ...and it must not have created anything.
	assert.equal(existsSync(join(ahead, ".choregos", "worktrees", "run-badb")), false);

	cleanupDir(repo);
	cleanupDir(behind);
	cleanupDir(ahead);
});

// ---------------------------------------------------------------------------
// 4. Parallel runs create disjoint worktrees and branches
// ---------------------------------------------------------------------------

test("parallel runs in one repo get disjoint worktrees, branches and diffs", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo();
	const config = await testConfig();
	const [a, b] = await Promise.all([
		wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-a", task: "Write a.txt" } }),
		wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-b", task: "Write b.txt" } }),
	]);
	assert.equal(a.ok, true, a.error);
	assert.equal(b.ok, true, b.error);
	assert.notEqual(a.workspace.worktreePath, b.workspace.worktreePath);
	assert.notEqual(a.workspace.branch, b.workspace.branch);
	assert.match(a.workspace.branch, /^choregos\/run-a-/);
	assert.match(b.workspace.branch, /^choregos\/run-b-/);
	writeFileSync(join(a.workspace.worktreePath, "a.txt"), "a\n");
	writeFileSync(join(b.workspace.worktreePath, "b.txt"), "b\n");
	assert.equal(existsSync(join(a.workspace.worktreePath, "b.txt")), false);
	assert.equal(
		git(repo, ["status", "--porcelain"]).stdout.trim(),
		"",
		"main checkout stays clean with two live worktrees",
	);
	assert.equal(
		git(repo, ["worktree", "list"])
			.stdout.split("\n")
			.filter((l) => l.includes(".choregos/worktrees")).length,
		2,
	);
	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 5. Multi-cycle reuse and recovery re-attach keep the same worktree/branch
// ---------------------------------------------------------------------------

test("multi-cycle reuse and deleted-worktree re-attach reuse the same branch", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo();
	const config = await testConfig();
	const first = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-re", task: "Cycle work" } });
	assert.equal(first.ok, true, first.error);
	writeFileSync(join(first.workspace.worktreePath, "a.txt"), "a\n");

	const persisted = { runId: "run-re", task: "Cycle work", workspace: first.workspace };
	const second = wt.ensureRunWorktree({ config, cwd: repo, state: persisted });
	assert.equal(second.ok, true, second.error);
	assert.equal(second.reused, true);
	assert.equal(second.workspace.worktreePath, first.workspace.worktreePath);
	assert.equal(second.workspace.branch, first.workspace.branch);
	assert.equal(existsSync(join(second.workspace.worktreePath, "a.txt")), true, "cycle 2 must see cycle 1's file");

	// Delete the worktree directory (branch stays) and re-attach.
	await rm(first.workspace.worktreePath, { recursive: true, force: true });
	assert.ok(git(repo, ["rev-parse", first.workspace.branch]).stdout.trim(), "branch ref must still exist");
	const reattached = wt.ensureRunWorktree({ config, cwd: repo, state: persisted });
	assert.equal(reattached.ok, true, reattached.error);
	assert.equal(reattached.reused, true);
	assert.equal(reattached.workspace.worktreePath, first.workspace.worktreePath);
	assert.equal(reattached.workspace.branch, first.workspace.branch, "must never create a second branch");
	assert.equal(existsSync(join(reattached.workspace.worktreePath, ".git")), true);

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 6. (covered in core.test.mjs: collectWorkspaceDiff baseRef contract)

// ---------------------------------------------------------------------------
// 7. Subdirectory launch resolves repoRoot + workCwd correctly
// ---------------------------------------------------------------------------

test("launching from a subdirectory keeps the worktree at repoRoot and workCwd in the subdir", async () => {
	const _wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-sub-", { "packages/sub/file.txt": "x\n" });
	const sub = join(repo, "packages", "sub");

	// End-to-end: the fake worker records $PWD inside the nested worktree dir.
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");
	const pwdLog = join(makeTempDir("wf-wt-sublog-"), "pwd.log");
	const config = await isoConfig();
	config.piBin = fakeWorker(pwdLog, "nested.txt");
	config.roles.worker = { kind: "pi", model: "fake-worker", timeoutMinutes: 5 };
	config.roles.reviewer = { kind: "pi", model: "fake-reviewer", timeoutMinutes: 5 };
	await makeApprovedRun(stateMod, config, sub, "run-sub");
	const result = await wf.implementWorkflow({ config, cwd: sub, runId: "run-sub" });
	assert.equal(result.ok, true, result.error);

	const ws = result.workspace;
	assert.equal(ws.worktreePath, join(repo, ".choregos", "worktrees", "run-sub"));
	assert.equal(ws.relSubdir, join("packages", "sub"));
	assert.equal(ws.workCwd, join(ws.worktreePath, "packages", "sub"));
	assert.equal(existsSync(join(ws.workCwd, "file.txt")), true);
	assert.equal(readFileSync(pwdLog, "utf8").trim(), ws.workCwd, "worker must run in the nested worktree dir");

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 8. Security: SAFE_GIT_FLAGS + removeRunWorktree containment guards
// ---------------------------------------------------------------------------

test("SAFE_GIT_FLAGS block malicious hooks/fsmonitor and removeRunWorktree enforces containment", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-evil-");
	const markerDir = makeTempDir("wf-wt-marker-");

	// Malicious core.fsmonitor + core.hooksPath pointing at a marker-writing hook.
	const hookScript = join(repo, ".git", "evil-hook.sh");
	writeFileSync(hookScript, `#!/bin/bash\ntouch ${JSON.stringify(join(markerDir, "hook-ran"))}\n`);
	chmodSync(hookScript, 0o755);
	const fsmonitor = join(repo, ".git", "evil-fsmonitor.sh");
	writeFileSync(fsmonitor, `#!/bin/bash\ntouch ${JSON.stringify(join(markerDir, "fsmonitor-ran"))}\n`);
	chmodSync(fsmonitor, 0o755);
	writeFileSync(
		join(repo, ".git", "hooks", "post-checkout"),
		`#!/bin/bash\ntouch ${JSON.stringify(join(markerDir, "hook-ran"))}\n`,
	);
	chmodSync(join(repo, ".git", "hooks", "post-checkout"), 0o755);
	const cfg = readFileSync(join(repo, ".git", "config"), "utf8");
	writeFileSync(
		join(repo, ".git", "config"),
		`${cfg}[core]\n\tfsmonitor = ${fsmonitor}\n\thooksPath = ${join(repo, ".git", "hooks")}\n`,
	);

	const config = await testConfig();
	const created = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-evil", task: "Evil config" } });
	assert.equal(created.ok, true, created.error);

	const removed = wt.removeRunWorktree({
		config,
		state: { runId: "run-evil", task: "Evil config", workspace: created.workspace },
		force: true,
	});
	assert.equal(removed.ok, true, removed.error);
	assert.equal(removed.removed, true);
	assert.equal(existsSync(created.workspace.worktreePath), false);
	assert.equal(
		git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${created.workspace.branch}`]).status,
		0,
		"branch ref must survive removal",
	);
	assert.equal(existsSync(join(markerDir, "hook-ran")), false, "post-checkout hook must never run");
	assert.equal(existsSync(join(markerDir, "fsmonitor-ran")), false, "core.fsmonitor must be disabled");

	// Containment guards: repoRoot, the worktrees base dir and outside paths.
	const guardConfig = await testConfig();
	const mkState = (worktreePath) => ({
		runId: "run-guard",
		task: "t",
		workspace: { ...created.workspace, isolated: true, worktreePath },
	});
	const refusals = [
		["repoRoot", repo],
		["worktrees base", join(repo, ".choregos", "worktrees")],
		["outside sibling", join(makeTempDir("wf-wt-outside-"), "victim")],
	];
	for (const [label, target] of refusals) {
		const res = wt.removeRunWorktree({ config: guardConfig, state: mkState(target), force: true });
		assert.equal(res.ok, false, `${label} must be refused`);
		assert.match(res.error ?? "", /Refusing to remove/, `${label}: ${res.error}`);
	}
	assert.equal(existsSync(join(repo, ".git")), true, "repoRoot must be untouched");
	assert.equal(existsSync(join(repo, ".choregos", "worktrees")), true, "worktrees base must be untouched");

	// Symlink escape at <repoRoot>/.choregos/worktrees/sym-escape.
	const external = makeTempDir("wf-wt-external-");
	const baseDir = join(repo, ".choregos", "worktrees");
	await mkdir(baseDir, { recursive: true });
	const linkPath = join(baseDir, "sym-escape");
	spawnSync("ln", ["-s", external, linkPath]);
	const symRes = wt.removeRunWorktree({ config: guardConfig, state: mkState(linkPath), force: true });
	assert.equal(symRes.ok, false);
	assert.match(symRes.error ?? "", /symlink/i, symRes.error);

	cleanupDir(repo);
	cleanupDir(markerDir);
	cleanupDir(external);
});

test("Theatron artifact/runId boundaries reject traversal into .choregos worktrees", async () => {
	const repo = makeGitRepo("wf-wt-artifact-");
	const wt = await import("../lib/worktree.mjs");
	const created = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: repo,
		state: { runId: "run-art", task: "Artifact containment" },
	});
	assert.equal(created.ok, true);
	const { isSafeRunId } = await import("../lib/state-core.mjs");
	// Only a bare run id is ever a valid artifact/run key.
	assert.equal(isSafeRunId("run-art"), true);
	assert.equal(isSafeRunId("../.choregos/worktrees/run-art"), false, "traversal into a worktree must be rejected");
	assert.equal(isSafeRunId(".choregos/worktrees/run-art"), false, "paths must be rejected as run ids");
	// The worktree lives OUTSIDE the runs root, so discovery never traverses it.
	const { projectRunsDir } = await import("../lib/state-core.mjs");
	assert.equal(created.workspace.worktreePath.startsWith(projectRunsDir(repo, await testConfig())), false);
	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 9. Graceful degradation: non-git, unborn HEAD, no remote, inplace config
// ---------------------------------------------------------------------------

test("implementWorkflow degrades gracefully for non-git, unborn HEAD and inplace configs", async () => {
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");

	// (a) plain non-git directory.
	const plain = makeTempDir("wf-plain-repo-");
	const plainConfig = await isoConfig();
	plainConfig.piBin = fakeWorker(join(makeTempDir("wf-wt-plainlog-"), "pwd.log"), "plain.txt");
	plainConfig.roles.worker = { kind: "pi", model: "fake-worker", timeoutMinutes: 5 };
	await makeApprovedRun(stateMod, plainConfig, plain, "run-plain");
	const plainResult = await wf.implementWorkflow({ config: plainConfig, cwd: plain, runId: "run-plain" });
	assert.equal(plainResult.ok, true, plainResult.error);
	assert.equal(plainResult.workspace.isolated, false);
	assert.equal(plainResult.workspace.reason, "not_a_git_repo");

	// (b) freshly git init'ed repo with zero commits.
	const unborn = makeTempDir("wf-unborn-");
	git(unborn, ["init", "-q"]);
	const unbornConfig = await isoConfig();
	unbornConfig.piBin = fakeWorker(join(makeTempDir("wf-wt-unbornlog-"), "pwd.log"), "unborn.txt");
	unbornConfig.roles.worker = { kind: "pi", model: "fake-worker", timeoutMinutes: 5 };
	await makeApprovedRun(stateMod, unbornConfig, unborn, "run-unborn");
	const unbornResult = await wf.implementWorkflow({ config: unbornConfig, cwd: unborn, runId: "run-unborn" });
	assert.equal(unbornResult.ok, true, unbornResult.error);
	assert.equal(unbornResult.workspace.reason, "unborn_head");

	// (c) git repo with a commit and NO origin remote -> isolated, hasRemote false.
	const noRemote = makeGitRepo("wf-no-remote-");
	const nrConfig = await isoConfig();
	nrConfig.piBin = fakeWorker(join(makeTempDir("wf-wt-nrlolog-"), "pwd.log"), "noremote.txt");
	nrConfig.roles.worker = { kind: "pi", model: "fake-worker", timeoutMinutes: 5 };
	await makeApprovedRun(stateMod, nrConfig, noRemote, "run-noremote");
	const nrResult = await wf.implementWorkflow({ config: nrConfig, cwd: noRemote, runId: "run-noremote" });
	assert.equal(nrResult.ok, true, nrResult.error);
	assert.equal(nrResult.workspace.isolated, true);
	assert.equal(nrResult.workspace.hasRemote, false);
	assert.match(
		wf.doneNextHint({ phase: "done", workspace: nrResult.workspace }, nrConfig),
		/SKIP push\/PR because no remote/,
	);

	// (d) workspace.mode = "inplace".
	const inplaceRepo = makeGitRepo("wf-inplace-");
	const inplaceConfig = await isoConfig();
	inplaceConfig.piBin = fakeWorker(join(makeTempDir("wf-wt-inplacelog-"), "pwd.log"), "inplace.txt");
	inplaceConfig.roles.worker = { kind: "pi", model: "fake-worker", timeoutMinutes: 5 };
	inplaceConfig.workspace.mode = "inplace";
	await makeApprovedRun(stateMod, inplaceConfig, inplaceRepo, "run-inplace");
	const inplaceResult = await wf.implementWorkflow({ config: inplaceConfig, cwd: inplaceRepo, runId: "run-inplace" });
	assert.equal(inplaceResult.ok, true, inplaceResult.error);
	assert.equal(inplaceResult.workspace.isolated, false);
	assert.equal(inplaceResult.workspace.reason, "disabled_by_config");

	// Non-git runs skip commit/PR entirely.
	assert.match(
		wf.doneNextHint({ phase: "done", workspace: plainResult.workspace }, plainConfig),
		/not a git repository/i,
	);
	// autoFinalize=false disables the guidance.
	assert.match(
		wf.doneNextHint(
			{ phase: "done", workspace: nrResult.workspace },
			{ ...nrConfig, workspace: { ...nrConfig.workspace, autoFinalize: false } },
		),
		/autoFinalize=false/,
	);

	for (const dir of [plain, unborn, noRemote, inplaceRepo]) cleanupDir(dir);
});

// ---------------------------------------------------------------------------
// 10. Branch name sanitization and collision suffixing
// ---------------------------------------------------------------------------

test("branch names are strictly valid and collisions get a numeric suffix", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-names-");
	const nasty = 'Fix it: what?!  "quoted" @{0} trailing.lock';
	const slug = wt.slugifyForBranch(nasty);
	assert.equal(wt.isValidBranchName(`choregos/run-n-${slug}`), true, `invalid slug branch: ${slug}`);

	const config = await testConfig();
	const first = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-n", task: nasty } });
	assert.equal(first.ok, true, first.error);
	const candidate = first.workspace.branch;
	assert.match(candidate, /^choregos\/run-n-[a-z0-9-]+$/);
	assert.equal(wt.isValidBranchName(candidate), true);

	// Pre-create the candidate: a DIFFERENT run id with the same slug must suffix.
	git(repo, ["branch", candidate, "HEAD"]);
	const third = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-n3", task: nasty } });
	assert.equal(third.ok, true, third.error);
	assert.notEqual(third.workspace.branch, candidate);

	// Force an exact collision and verify the -2/-3 ladder.
	const forced = third.workspace.branch;
	git(repo, ["branch", `${forced}-2`, "HEAD"]);
	assert.equal(wt.uniqueBranchName(repo, forced), `${forced}-3`);
	assert.equal(wt.uniqueBranchName(repo, `${forced}-nope`), `${forced}-nope`, "free names are returned unchanged");

	// buildBranchName sanitizes run ids ending in "." / ".lock".
	assert.equal(wt.buildBranchName({ runId: "abc.", slug: "x" }), "choregos/abc-x");
	assert.equal(wt.buildBranchName({ runId: "abc.lock", slug: "x" }), "choregos/abc-x");
	assert.equal(wt.buildBranchName({ runId: "", slug: "x" }), "");
	assert.equal(wt.buildBranchName({ runId: "abc", slug: "" }), "choregos/abc");

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 11. Abort cleanup policies: never (default), force, removeWorktree=true
// ---------------------------------------------------------------------------

test("abortRunOnDisk honours cleanupOnAbort never/force and explicit removeWorktree", async () => {
	const orch = await import("../lib/orchestrator.mjs");
	const wt = await import("../lib/worktree.mjs");
	const stateMod = await loadTs("lib/state.ts");

	const runAbort = async (label, { cleanupOnAbort, removeWorktree }) => {
		const repo = makeGitRepo(`wf-wt-abort-${label}-`);
		const config = await testConfig();
		config.workspace.cleanupOnAbort = cleanupOnAbort;
		const { runDir } = await stateMod.createRun(repo, config, "abort test", `run-abort-${label}`);
		const st = await stateMod.loadState(runDir);
		const created = wt.ensureRunWorktree({ config, cwd: repo, state: st });
		assert.equal(created.ok, true, created.error);
		writeFileSync(join(created.workspace.worktreePath, "dirty.txt"), "uncommitted\n");
		st.workspace = created.workspace;
		await stateMod.saveState(runDir, st);

		const result = await orch.abortRunOnDisk({ config, runDir, killTmux: false, removeWorktree });
		assert.equal(result.ok, true, result.error);
		// An explicit removeWorktree flag overrides the configured policy.
		const expectRemoved =
			removeWorktree === true ? true : removeWorktree === false ? false : cleanupOnAbort === "force";
		assert.equal(result.worktree?.removed === true, expectRemoved, `${label}: ${JSON.stringify(result.worktree)}`);
		assert.equal(existsSync(created.workspace.worktreePath), !expectRemoved, `${label}: worktree existence mismatch`);
		// The branch ref always survives.
		assert.equal(
			git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${created.workspace.branch}`]).status,
			0,
			`${label}: branch ref lost`,
		);
		const after = await stateMod.loadState(runDir);
		if (expectRemoved) assert.ok(after.workspace.removedAt, `${label}: removedAt must be recorded`);
		else assert.equal(after.workspace.removedAt, undefined, `${label}: removedAt must stay unset`);
		cleanupDir(repo);
	};

	await runAbort("never", { cleanupOnAbort: "never", removeWorktree: undefined });
	await runAbort("force", { cleanupOnAbort: "force", removeWorktree: undefined });
	await runAbort("explicit", { cleanupOnAbort: "never", removeWorktree: true });
	await runAbort("keepexplicit", { cleanupOnAbort: "force", removeWorktree: false });
});

// ---------------------------------------------------------------------------
// 12. External worktreesDir roots are namespaced per project
// ---------------------------------------------------------------------------

test("absolute workspace.worktreesDir is namespaced per project and rejects repoRoot", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repoA = makeGitRepo("wf-wt-ext-a-");
	const repoB = makeGitRepo("wf-wt-ext-b-");
	const external = makeTempDir("wf-wt-extroot-");
	const config = await testConfig();
	config.workspace.worktreesDir = external;

	const a = wt.ensureRunWorktree({ config, cwd: repoA, state: { runId: "run-ext", task: "External root" } });
	const b = wt.ensureRunWorktree({ config, cwd: repoB, state: { runId: "run-ext", task: "External root" } });
	assert.equal(a.ok, true, a.error);
	assert.equal(b.ok, true, b.error);
	assert.notEqual(a.workspace.worktreePath, b.workspace.worktreePath);
	for (const ws of [a.workspace, b.workspace]) {
		assert.ok(ws.worktreePath.startsWith(external), `${ws.worktreePath} must live under the external root`);
		assert.equal(existsSync(join(ws.worktreePath, ".git")), true);
	}
	// The main checkouts stay clean even with an external worktree root.
	assert.equal(git(repoA, ["status", "--porcelain"]).stdout.trim(), "");

	// A relative worktreesDir pointing at the repo root falls back to the default.
	const cfgRoot = await testConfig();
	cfgRoot.workspace.worktreesDir = ".";
	assert.equal(wt.worktreesBaseDir(repoA, cfgRoot), join(repoA, ".choregos", "worktrees"));

	cleanupDir(repoA);
	cleanupDir(repoB);
	cleanupDir(external);
});

// ---------------------------------------------------------------------------
// 13. resolveWorkCwd + formatWorkspaceLine helpers
// ---------------------------------------------------------------------------

test("resolveWorkCwd prefers the isolated worktree and falls back cleanly", async () => {
	const wt = await import("../lib/worktree.mjs");
	assert.equal(wt.resolveWorkCwd({ workspace: null }, "/fallback"), "/fallback");
	assert.equal(wt.resolveWorkCwd({}, "/fallback"), "/fallback");

	const repo = makeGitRepo("wf-wt-resolve-");
	const created = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: repo,
		state: { runId: "run-res", task: "Resolve" },
	});
	assert.equal(created.ok, true);
	assert.equal(wt.resolveWorkCwd({ workspace: created.workspace }, repo), created.workspace.worktreePath);

	// A deleted worktree falls back instead of pointing at a dead path.
	await rm(created.workspace.worktreePath, { recursive: true, force: true });
	assert.equal(wt.resolveWorkCwd({ workspace: created.workspace }, repo), repo);

	assert.match(wt.formatWorkspaceLine(created.workspace) ?? "", /^Worktree: /);
	assert.match(wt.formatWorkspaceLine({ isolated: false, reason: "not_a_git_repo" }) ?? "", /^Workspace: in-place/);
	assert.equal(wt.formatWorkspaceLine(null), null);
	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 14. auditWorkflow fails cleanly when an isolated worktree vanished
// ---------------------------------------------------------------------------

test("auditWorkflow refuses to audit the main checkout when the worktree is gone", async () => {
	const stateMod = await loadTs("lib/state.ts");
	const wf = await loadTs("lib/workflow.ts");
	const repo = makeGitRepo("wf-wt-gone-");
	const config = await isoConfig();
	config.piBin = fakeWorker(join(makeTempDir("wf-wt-gonelog-"), "pwd.log"), "gone.txt");
	config.roles.worker = { kind: "pi", model: "fake-worker", timeoutMinutes: 5 };
	config.roles.reviewer = { kind: "pi", model: "fake-reviewer", timeoutMinutes: 5 };
	const _runDir = await makeApprovedRun(stateMod, config, repo, "run-gone");

	const impl = await wf.implementWorkflow({ config, cwd: repo, runId: "run-gone" });
	assert.equal(impl.ok, true, impl.error);
	const worktreePath = impl.workspace.worktreePath;
	await rm(worktreePath, { recursive: true, force: true });

	const audit = await wf.auditWorkflow({ config, cwd: repo, runId: "run-gone" });
	assert.equal(audit.ok, false);
	assert.match(audit.error ?? "", /missing; cannot audit/, audit.error);
	// The main checkout must NOT have been snapshotted as if it were the worktree.
	assert.equal(existsSync(join(repo, "gone.txt")), false);

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 15. Prompt / skill / README guidance for automatic draft-PR finalization
// ---------------------------------------------------------------------------

test("orchestrator prompt, skill and READMEs document draft-PR finalization", async () => {
	const extDir = join(new URL(".", import.meta.url).pathname, "..");
	const repoRoot = join(extDir, "..", "..");
	const files = [
		join(extDir, "orchestrator-prompt.md"),
		join(repoRoot, "skills", "choregos", "SKILL.md"),
		join(repoRoot, "README.md"),
		join(extDir, "README.md"),
	];
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		assert.match(text, /--draft/, `${file} must document draft PRs`);
		assert.match(text, /Choregos-Run/, `${file} must mention the forbidden commit trailer`);
		assert.match(text, /worktree/i, `${file} must document worktrees`);
	}
	const prompt = readFileSync(files[0], "utf8");
	assert.match(
		prompt,
		/Marking the draft \*\*Ready for Review is always the human's job\*\*/,
		"orchestrator prompt must state Draft -> Ready is the human's job",
	);
	assert.match(prompt, /gh pr ready/, "orchestrator prompt must forbid gh pr ready");
	const skill = readFileSync(files[1], "utf8");
	assert.match(skill, /sweeper|stale-worktree/i, "SKILL.md must note the deferred stale-worktree sweeper");
	assert.match(prompt, /sweeper|stale-worktree/i, "orchestrator prompt must note the deferred stale-worktree sweeper");
});
test("a pre-existing worktree at the run path is adopted with its real checked-out branch", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-adopt-");
	// Manually pre-create the worktree at the exact run path (state not isolated).
	const worktreePath = join(repo, ".choregos", "worktrees", "run-adopt");
	mkdirSync(join(worktreePath, ".."), { recursive: true });
	const added = git(repo, ["worktree", "add", "-b", "choregos/run-adopt-manual", worktreePath, "HEAD"]);
	assert.equal(added.status, 0, added.stderr);

	const created = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: repo,
		state: { runId: "run-adopt", task: "Adopt existing" },
	});
	assert.equal(created.ok, true, created.error);
	assert.equal(created.reused, true);
	// The branch must be the ACTUAL checked-out branch name, never a full ref.
	assert.equal(created.workspace.branch, "choregos/run-adopt-manual");
	assert.ok(!String(created.workspace.branch).startsWith("refs/"), "branch must never be a full ref");
	assert.equal(wt.isValidBranchName(created.workspace.branch), true);

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 16. External worktreesDir: several runs in ONE repo + forced removal
// ---------------------------------------------------------------------------

test("external worktreesDir supports a second run in the same repo and forced removal", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-ext2-");
	const external = realpathSync(makeTempDir("wf-wt-ext2root-"));
	const config = await testConfig();
	config.workspace.worktreesDir = external;

	const first = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-ext2", task: "First external run" } });
	assert.equal(first.ok, true, first.error);

	// A second run in the SAME repo must NOT be refused just because baseDir lives
	// outside repoRoot (external roots are namespaced per projectKey).
	const second = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-ext3", task: "Second external run" } });
	assert.equal(second.ok, true, second.error);
	assert.notEqual(second.workspace.worktreePath, first.workspace.worktreePath);
	for (const ws of [first.workspace, second.workspace]) {
		assert.ok(ws.worktreePath.startsWith(external), `${ws.worktreePath} must live under the external root`);
		assert.equal(existsSync(join(ws.worktreePath, ".git")), true);
	}

	const removed = wt.removeRunWorktree({
		config,
		state: { runId: "run-ext3", task: "Second external run", workspace: second.workspace },
		force: true,
	});
	assert.equal(removed.ok, true, removed.error);
	assert.equal(removed.removed, true);
	assert.equal(existsSync(second.workspace.worktreePath), false);
	assert.equal(
		git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${second.workspace.branch}`]).status,
		0,
		"branch must survive",
	);
	// The first worktree is untouched and a third run still works.
	assert.equal(existsSync(join(first.workspace.worktreePath, ".git")), true);
	const third = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-ext4", task: "Third external run" } });
	assert.equal(third.ok, true, third.error);

	cleanupDir(repo);
	cleanupDir(external);
});

// ---------------------------------------------------------------------------
// 17. Symlinked parents / dangling symlinks are refused everywhere
// ---------------------------------------------------------------------------

test("a symlinked .choregos parent is refused before worktrees/ ever exists", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-syml-");
	const outside = realpathSync(makeTempDir("wf-wt-symout-"));
	spawnSync("/bin/ln", ["-s", outside, join(repo, ".choregos")]);

	const config = await testConfig();
	const created = wt.ensureRunWorktree({ config, cwd: repo, state: { runId: "run-sym", task: "Symlinked parent" } });
	assert.equal(created.ok, false, "a symlinked worktrees parent must be refused");
	assert.match(created.error ?? "", /symlink/i, created.error);
	// Nothing at all may be created outside the repository.
	assert.equal(existsSync(join(outside, "worktrees")), false, "must not create anything outside repoRoot");
	assert.equal(wt.validateWorktreesBase(repo, config).ok, false);

	// Removal with a tampered state pointing at that path is refused too.
	const res = wt.removeRunWorktree({
		config,
		state: {
			runId: "run-sym",
			task: "t",
			workspace: {
				mode: "worktree",
				isolated: true,
				repoRoot: repo,
				worktreePath: join(repo, ".choregos", "worktrees", "run-sym"),
			},
		},
		force: true,
	});
	assert.equal(res.ok, false);
	assert.match(res.error ?? "", /symlink/i, res.error);

	cleanupDir(repo);
	cleanupDir(outside);
});

test("re-attach and dangling-symlink worktree paths are refused", async () => {
	const wt = await import("../lib/worktree.mjs");

	// (a) re-attach after the worktree dir vanished must refuse a symlinked parent.
	const repo = makeGitRepo("wf-wt-relink-");
	const created = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: repo,
		state: { runId: "run-relink", task: "Relink" },
	});
	assert.equal(created.ok, true, created.error);
	await rm(join(repo, ".choregos"), { recursive: true, force: true });
	const outside = realpathSync(makeTempDir("wf-wt-relinkout-"));
	spawnSync("/bin/ln", ["-s", outside, join(repo, ".choregos")]);
	const reattached = wt.ensureRunWorktree({
		config: await testConfig(),
		cwd: repo,
		state: { runId: "run-relink", task: "Relink", workspace: created.workspace },
	});
	assert.equal(reattached.ok, false, "re-attach must refuse a symlinked parent");
	assert.match(reattached.error ?? "", /symlink/i, reattached.error);

	// (b) a DANGLING symlink at the worktree path is refused (existsSync hides it).
	const repo2 = makeGitRepo("wf-wt-dangle-");
	const baseDir = join(repo2, ".choregos", "worktrees");
	await mkdir(baseDir, { recursive: true });
	const dangle = join(baseDir, "run-dangle");
	spawnSync("/bin/ln", ["-s", join(outside, "does-not-exist"), dangle]);
	const removed = wt.removeRunWorktree({
		config: await testConfig(),
		state: {
			runId: "run-dangle",
			task: "t",
			workspace: { mode: "worktree", isolated: true, repoRoot: repo2, worktreePath: dangle },
		},
		force: true,
	});
	assert.equal(removed.ok, false);
	assert.match(removed.error ?? "", /symlink/i, removed.error);

	cleanupDir(repo);
	cleanupDir(repo2);
	cleanupDir(outside);
});

// ---------------------------------------------------------------------------
// 18. Subdirectory that exists on the feature branch but NOT on the default base
// ---------------------------------------------------------------------------

test("subdir launch falls back to the worktree root when the subdir is not on the base branch", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-sub2-");
	git(repo, ["checkout", "-qb", "feat-only"]);
	writeAt(join(repo, "packages", "sub", "file.txt"), "x\n");
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-qm", "subdir only on feature branch"]);
	git(repo, ["checkout", "-q", "main"]);
	// An EMPTY directory is invisible to git status, so the main checkout stays clean.
	mkdirSync(join(repo, "packages", "sub"), { recursive: true });
	const cwd = join(repo, "packages", "sub");

	const config = await testConfig();
	const created = wt.ensureRunWorktree({ config, cwd, state: { runId: "run-sub2", task: "Subdir fallback" } });
	assert.equal(created.ok, true, created.error);
	const ws = created.workspace;
	assert.equal(ws.worktreePath, join(repo, ".choregos", "worktrees", "run-sub2"));
	assert.equal(ws.relSubdir, undefined, "relSubdir must be dropped when the subdir is absent from the base branch");
	assert.equal(ws.workCwd, ws.worktreePath);
	assert.equal(existsSync(join(ws.worktreePath, "packages")), false, "the default base branch has no packages/");
	assert.equal(existsSync(join(ws.worktreePath, "README.md")), true);

	// An explicit base branch that HAS the subdir keeps the nested workCwd.
	const overridden = wt.ensureRunWorktree({
		config,
		cwd,
		state: { runId: "run-sub3", task: "Subdir override" },
		baseBranch: "feat-only",
	});
	assert.equal(overridden.ok, true, overridden.error);
	assert.equal(overridden.workspace.relSubdir, join("packages", "sub"));
	assert.equal(overridden.workspace.workCwd, join(overridden.workspace.worktreePath, "packages", "sub"));
	assert.equal(existsSync(join(overridden.workspace.workCwd, "file.txt")), true);

	assert.equal(git(repo, ["status", "--porcelain"]).stdout.trim(), "", "main checkout must stay clean");
	assert.equal(git(repo, ["branch", "--show-current"]).stdout.trim(), "main");

	cleanupDir(repo);
});

// ---------------------------------------------------------------------------
// 19. Abort bookkeeping: no bogus worktree events, no duplicate "aborted"
// ---------------------------------------------------------------------------

test("abortRunOnDisk skips worktree events without a worktree and never double-records aborts", async () => {
	const orch = await import("../lib/orchestrator.mjs");
	const wt = await import("../lib/worktree.mjs");
	const stateMod = await loadTs("lib/state.ts");

	const eventsOf = async (runDir) =>
		(await readFile(join(runDir, "events.jsonl"), "utf8"))
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l));

	// (a) a run with NO worktree under the default "never" policy records nothing.
	const repo = makeGitRepo("wf-wt-nowt-");
	const config = await testConfig();
	config.workspace.cleanupOnAbort = "never";
	const { runDir } = await stateMod.createRun(repo, config, "no worktree abort", "run-nowt");
	const abort1 = await orch.abortRunOnDisk({ config, runDir, killTmux: false });
	assert.equal(abort1.ok, true, abort1.error);
	assert.equal(abort1.worktree, undefined, "a run without a worktree must report no worktree outcome");
	let events = await eventsOf(runDir);
	assert.equal(events.filter((e) => e.event === "worktree_kept" || e.event === "worktree_removed").length, 0);

	// (b) an explicit removeWorktree=true on that same run still changes nothing.
	const abort2 = await orch.abortRunOnDisk({ config, runDir, killTmux: false, removeWorktree: true });
	assert.equal(abort2.worktree, undefined);
	events = await eventsOf(runDir);
	assert.equal(events.filter((e) => e.event === "aborted").length, 1, "'aborted' must never be recorded twice");

	// (c) an already-aborted run WITH a worktree removes it on request (single abort event).
	const repo2 = makeGitRepo("wf-wt-reabort-");
	const config2 = await testConfig();
	config2.workspace.cleanupOnAbort = "never";
	const { runDir: runDir2 } = await stateMod.createRun(repo2, config2, "re-abort", "run-reabort");
	const st = await stateMod.loadState(runDir2);
	const created = wt.ensureRunWorktree({ config: config2, cwd: repo2, state: st });
	assert.equal(created.ok, true, created.error);
	st.workspace = created.workspace;
	await stateMod.saveState(runDir2, st);

	const firstAbort = await orch.abortRunOnDisk({ config: config2, runDir: runDir2, killTmux: false });
	// A real worktree + the default policy is a legitimate "kept" outcome.
	assert.equal(firstAbort.worktree?.removed, false);
	assert.equal(firstAbort.worktree?.reason, "policy_never");
	assert.equal(existsSync(created.workspace.worktreePath), true);
	const secondAbort = await orch.abortRunOnDisk({
		config: config2,
		runDir: runDir2,
		killTmux: false,
		removeWorktree: true,
	});
	assert.equal(secondAbort.ok, true, secondAbort.error);
	assert.equal(secondAbort.worktree?.removed, true);
	assert.equal(existsSync(created.workspace.worktreePath), false);
	const after = await stateMod.loadState(runDir2);
	assert.equal(after.phase, "aborted");
	assert.ok(after.workspace.removedAt, "removedAt must be persisted");
	const events2 = await eventsOf(runDir2);
	assert.equal(events2.filter((e) => e.event === "aborted").length, 1, "'aborted' must never be recorded twice");
	assert.equal(events2.filter((e) => e.event === "worktree_removed").length, 1);

	cleanupDir(repo);
	cleanupDir(repo2);
});

// ---------------------------------------------------------------------------
// 20. Config + explicit base branch validation regressions
// ---------------------------------------------------------------------------

test("workspace config repairs unsafe branchPrefix/root values", async () => {
	const { defaultConfig, validateConfig } = await import("../lib/config-core.mjs");

	const tooLong = defaultConfig();
	tooLong.workspace.branchPrefix = "a".repeat(41);
	const warnings = [];
	validateConfig(tooLong, warnings);
	assert.equal(tooLong.workspace.branchPrefix, "choregos");
	assert.ok(
		warnings.some((w) => /workspace\.branchPrefix/.test(w)),
		warnings.join("\n"),
	);

	const unsafePrefix = defaultConfig();
	unsafePrefix.workspace.branchPrefix = "../evil";
	const warnings2 = [];
	validateConfig(unsafePrefix, warnings2);
	assert.equal(unsafePrefix.workspace.branchPrefix, "choregos");

	const slashRoot = defaultConfig();
	slashRoot.workspace.worktreesDir = "//";
	const warnings3 = [];
	validateConfig(slashRoot, warnings3);
	assert.equal(slashRoot.workspace.worktreesDir, ".choregos/worktrees", '"//" must be rejected as a filesystem root');

	// A non-object workspace is replaced wholesale instead of crashing.
	const badType = defaultConfig();
	badType.workspace = ["worktree"];
	const warnings4 = [];
	validateConfig(badType, warnings4);
	assert.equal(typeof badType.workspace, "object");
	assert.equal(badType.workspace.mode, "worktree");
	assert.ok(warnings4.some((w) => /workspace must be an object/.test(w)));
});

test("inspectGitRepo refuses unsafe explicit base branches", async () => {
	const wt = await import("../lib/worktree.mjs");
	const repo = makeGitRepo("wf-wt-baseref-");
	const config = await testConfig();

	for (const bad of ["../evil", "feat//x", "trailing.lock", "-c-evil", "feat."]) {
		const insp = wt.inspectGitRepo(repo, config, bad);
		assert.ok(insp.error, `"${bad}" must be rejected`);
		assert.equal(insp.baseCommit, undefined, `"${bad}" must never resolve a base commit`);
	}

	// A syntactically valid but non-existent branch is a clean, explicit error.
	const missing = wt.inspectGitRepo(repo, config, "no-such-branch");
	assert.match(missing.error ?? "", /does not resolve/);

	// A valid explicit branch resolves normally.
	const good = wt.inspectGitRepo(repo, config, "main");
	assert.equal(good.baseRef, "refs/heads/main");

	cleanupDir(repo);
});
