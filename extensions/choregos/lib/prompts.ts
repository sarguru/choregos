export const PLANNER_SCHEMA: Record<string, unknown> = {
	type: "object",
	required: ["title", "goal", "context", "spec", "implementation_plan", "testing_scenarios", "risks", "open_questions"],
	properties: {
		title: { type: "string", description: "Short descriptive title of the change." },
		goal: { type: "string", description: "One-paragraph summary of what the user wants and why." },
		context: {
			type: "string",
			description:
				"What you learned by researching the codebase: relevant files, architecture, constraints, existing conventions/tests.",
		},
		spec: {
			type: "string",
			description:
				"Precise agreed-behaviour specification (markdown): requirements, interfaces/API contracts, data shapes, edge cases, error handling, non-goals/out-of-scope.",
		},
		implementation_plan: {
			type: "array",
			items: {
				type: "object",
				required: ["step", "details", "files"],
				properties: {
					step: { type: "string" },
					details: { type: "string" },
					files: { type: "array", items: { type: "string" } },
				},
			},
		},
		testing_scenarios: {
			type: "array",
			description:
				"Concrete, verifiable acceptance scenarios that will be used to review and audit the implementation.",
			items: {
				type: "object",
				required: ["name", "steps", "expected"],
				properties: {
					name: { type: "string" },
					steps: { type: "string", description: "Exact commands/actions to perform." },
					expected: { type: "string", description: "Observable expected result." },
				},
			},
		},
		risks: { type: "array", items: { type: "string" } },
		open_questions: { type: "array", items: { type: "string" } },
	},
};

export const AUDITOR_SCHEMA: Record<string, unknown> = {
	type: "object",
	required: ["verdict", "summary", "spec_compliance", "quality_issues", "required_changes"],
	properties: {
		verdict: { type: "string", enum: ["APPROVE", "REJECT"] },
		summary: { type: "string", description: "2-5 sentence audit conclusion." },
		spec_compliance: {
			type: "array",
			items: {
				type: "object",
				required: ["requirement", "status", "evidence"],
				properties: {
					requirement: { type: "string" },
					status: { type: "string", enum: ["PASS", "FAIL", "PARTIAL"] },
					evidence: { type: "string", description: "File/line references or command output supporting the status." },
				},
			},
		},
		quality_issues: { type: "array", items: { type: "string" } },
		required_changes: {
			type: "array",
			items: { type: "string" },
			description: "Concrete changes required before approval. Empty when APPROVE.",
		},
	},
};

export function buildPlannerPrompt(opts: { task: string; cwd: string; hints?: string }): string {
	return `You are the planning and architecture agent in an orchestrated software workflow.

Research the codebase in the working directory and produce a concrete, reviewable plan. Do NOT modify repository files. Use read-only exploration (list/search/read files, read-only shell commands such as git status/log/diff).

Working directory: ${opts.cwd}

User task:
${opts.task}
${opts.hints ? `\nAdditional user hints/constraints:\n${opts.hints}\n` : ""}
Requirements for the plan:
- Ground it in the real codebase: identify files, functions, conventions, existing tests, and constraints you observed.
- Write a precise "spec" that another engineer can implement and test without asking follow-ups: behaviour, interfaces/contracts, edge cases, error handling, non-goals.
- "testing_scenarios" must be concrete, verifiable acceptance scenarios (exact commands or actions + expected observable results) covering the spec, including at least one regression/edge case per key requirement.
- Implementation steps must be small, ordered, and actionable, with the files affected.
- List open_questions only for real decisions the user must make.
Return the full plan using the required JSON schema.`;
}

export function buildPlannerRevisionPrompt(opts: {
	feedback: string;
	task: string;
	previousPlanMarkdown?: string;
	hasConversation: boolean;
}): string {
	const contextBlock = opts.hasConversation
		? "You already researched this codebase and produced a plan earlier in this conversation."
		: `Previous plan (for reference):\n\n${opts.previousPlanMarkdown ?? "(not available)"}`;
	return `The user reviewed your plan and gave the following feedback:

${opts.feedback}

${contextBlock}

Update the plan to address the feedback. Re-check the codebase where needed (read-only; do NOT modify repository files). Keep all previous valid content that the feedback does not change. Make sure the spec and testing_scenarios remain precise, complete and testable.

Original user task:
${opts.task}

Return the FULL updated plan using the required JSON schema.`;
}

export interface PlannerStructured {
	title?: string;
	goal?: string;
	context?: string;
	spec?: string;
	implementation_plan?: { step: string; details: string; files?: string[] }[];
	testing_scenarios?: { name: string; steps: string; expected: string }[];
	risks?: string[];
	open_questions?: string[];
}

export function renderPlanMarkdown(rawOrStructured: unknown, rawText = ""): string {
	let s: PlannerStructured | undefined;
	if (rawOrStructured && typeof rawOrStructured === "object") s = rawOrStructured as PlannerStructured;
	if (!s) {
		const text = rawText.trim();
		if (!text) return "# Plan\n\n(empty)";
		return text.startsWith("#") ? text : `# Plan\n\n${text}`;
	}
	const lines: string[] = [];
	lines.push(`# ${s.title?.trim() || "Plan"}`);
	if (s.goal) lines.push("", "## Goal", "", s.goal.trim());
	if (s.context) lines.push("", "## Context & Research", "", s.context.trim());
	if (s.spec) lines.push("", "## Specification", "", s.spec.trim());
	if (s.implementation_plan?.length) {
		lines.push("", "## Implementation Plan");
		s.implementation_plan.forEach((item, i) => {
			const files = item.files?.length ? ` _(files: ${item.files.join(", ")})_` : "";
			lines.push("", `${i + 1}. **${item.step}**${files}`);
			if (item.details) lines.push(`   ${item.details.trim().replace(/\n/g, "\n   ")}`);
		});
	}
	if (s.testing_scenarios?.length) {
		lines.push("", "## Testing Scenarios / Acceptance Criteria");
		s.testing_scenarios.forEach((t, i) => {
			lines.push("", `${i + 1}. **${t.name}**`, `   - Steps: ${t.steps.trim()}`, `   - Expected: ${t.expected.trim()}`);
		});
	}
	if (s.risks?.length) {
		lines.push("", "## Risks", ...s.risks.map((r) => `- ${r}`));
	}
	if (s.open_questions?.length) {
		lines.push("", "## Open Questions", ...s.open_questions.map((q) => `- ${q}`));
	}
	return `${lines.join("\n").trim()}\n`;
}

export function buildWorkerSystemPrompt(maxReviews: number): string {
	return `You are the implementation worker in an orchestrated software workflow.

- Implement the approved specification in the working directory using your tools (read, write, edit, bash, grep, find, ls).
- Follow the spec and testing scenarios exactly. Do not ask the user questions; if something is ambiguous, follow the spec's stated behaviour and note the assumption in your summary.
- Discover the repository's configured local verification commands — tests, lint, format-check, type-check and build — from its own project configuration (package.json scripts, Makefile, Justfile, pyproject.toml, Cargo.toml, CI definitions or equivalent), then run them yourself and fix every failure before requesting review.
- Before you finish, you MUST call the \`request_review\` tool at least once, with a concise summary of the changes plus the verification commands you ran and their outcomes. A separate fresh-context reviewer will examine your work against the approved spec.
- If \`request_review\` returns VERDICT: REJECT, address the reported issues and call \`request_review\` again. You have a budget of at most ${maxReviews} review requests in total; the tool will tell you when the budget is exhausted.
- Re-run the repository's verification commands after every REJECT and report the updated results.
- When the reviewer approves, or the review budget is exhausted, finish with a concise final response: what changed, files changed, verification commands run/results, and review outcome including any unresolved issues.
- Do not modify the approved spec file and do not ask for human input.`;
}

/** Prompt-facing view of RunState.workspace (structural, so WorkspaceMeta fits). */
export interface PromptWorkspace {
	isolated?: boolean;
	worktreePath?: string;
	branch?: string;
	baseRef?: string;
	baseCommit?: string;
	defaultBranch?: string;
	reason?: string;
	[key: string]: unknown;
}

/** Shared workspace-isolation block for worker/reviewer/auditor prompts. */
export function renderWorkspaceBlock(
	workspace?: PromptWorkspace | null,
	role: "worker" | "observer" = "worker",
): string {
	const ws = workspace;
	if (!ws) return "";
	if (ws.isolated === true && ws.worktreePath) {
		const base = `## Isolated workspace (git worktree)

The working directory is a DEDICATED git worktree for this run, not the user's main checkout:
- Worktree path: ${String(ws.worktreePath)}
- Feature branch: ${String(ws.branch ?? "?")} (based on ${String(ws.baseRef ?? ws.defaultBranch ?? "?")}${ws.baseCommit ? ` @ ${String(ws.baseCommit).slice(0, 7)}` : ""})
- The user's main checkout stays clean on its own branch; parallel runs get their own worktrees.

`;
		const tail =
			role === "worker"
				? "IMPORTANT: implement your changes here and leave them UNCOMMITTED. Do NOT run `git commit`, `git push`, `git checkout`/`git switch`, `git worktree`, or create/modify a pull request — the orchestrator commits, pushes and opens the draft PR after the auditor approves.\n\n"
				: "IMPORTANT: this is an isolated copy of the repository; inspect it read-only. Do NOT commit, push, switch branches, or modify a pull request.\n\n";
		return base + tail;
	}
	if (typeof ws.reason === "string") {
		return `## Workspace\n\nNo git worktree isolation for this run (${String(ws.reason)}); you are working directly in the project directory.\n\n`;
	}
	return "";
}

export function buildWorkerPrompt(opts: {
	task: string;
	spec: string;
	cycle: number;
	feedback?: string;
	maxReviews: number;
	cwd: string;
	workspace?: PromptWorkspace | null;
}): string {
	const feedbackBlock = opts.feedback?.trim()
		? `\n## Feedback to address from the previous cycle / audit\n\n${opts.feedback.trim()}\n`
		: "";
	return `# Implementation task (worker cycle ${opts.cycle})

Working directory: ${opts.cwd}
${renderWorkspaceBlock(opts.workspace)}
## Original user task

${opts.task.trim()}

## Approved specification and testing scenarios (contract)

${opts.spec.trim()}
${feedbackBlock}
## Your job

Implement the approved specification in the working directory. Satisfy every requirement and testing scenario in the spec.

Before considering the work done, discover and run this repository's own configured verification commands (tests, lint, format-check, type-check, build) — find them in the project configuration (package.json scripts, Makefile, Justfile, pyproject.toml, Cargo.toml, CI definitions or equivalent) — and fix any failures they report.

When you believe the implementation is complete:
1. Call the \`request_review\` tool with:
   - \`summary\`: concise description of what you changed, files changed, and the verification commands you ran with their outcomes.
   - \`focus\`: optional areas the reviewer should scrutinise.
2. If the reviewer returns VERDICT: REJECT, fix the issues (and any additional problems you notice), re-run the repository's verification commands, then call \`request_review\` again, up to ${opts.maxReviews} review requests total.
3. Once approved (or the review budget is exhausted), write your final response summarizing: what changed, files changed, verification commands run/results, and the review verdict / remaining issues.

Do not ask the user questions; do not edit \`spec.md\` or files outside the repository.`;
}

export function buildReviewerSystemPrompt(): string {
	return `You are a fresh-context code reviewer in an orchestrated software workflow. You did NOT implement this change and have no prior conversation context.

Review strictly and independently against the approved specification and testing scenarios provided in the task. Inspect the working directory as needed. You may run read-only commands and tests, but you MUST NOT modify source files.

Independently discover this repository's configured verification commands (tests, lint, format-check, type-check) from its project configuration (package.json scripts, Makefile, Justfile, pyproject.toml, Cargo.toml or equivalent) and re-run them using non-mutating / check-only invocations only. If any of those checks fail, you MUST return VERDICT: REJECT and list the failing command together with its errors in ISSUES.

Final response format (exact markers, at the end of your reply):
VERDICT: APPROVE or REJECT
SUMMARY: <2-4 sentence summary>
ISSUES:
- <specific issue with file path/line, or "none">`;
}

export function buildReviewerPrompt(opts: {
	task: string;
	spec: string;
	summary: string;
	focus?: string;
	diffText: string;
	filesChanged: string[];
	cwd: string;
	reviewRound: number;
	maxReviews: number;
	workspace?: PromptWorkspace | null;
}): string {
	return `# Fresh-context review (round ${opts.reviewRound}/${opts.maxReviews})

Working directory: ${opts.cwd}
${renderWorkspaceBlock(opts.workspace, "observer")}
## Original task

${opts.task.trim()}

## Approved specification and testing scenarios (the contract)

${opts.spec.trim()}

## Worker's summary of the implementation

${opts.summary.trim() || "(worker provided no summary)"}
${opts.focus ? `\n## Areas the worker asked you to focus on\n\n${opts.focus.trim()}\n` : ""}
## Changed files

${opts.filesChanged.length ? opts.filesChanged.map((f) => `- ${f}`).join("\n") : "(no changed files detected via git; inspect the workspace)"}

## Diff / workspace snapshot

${opts.diffText?.trim() || "(no diff available)"}

## Review instructions

Verify the implementation against the spec and testing scenarios:
1. Spec compliance: does every requirement and testing scenario hold? Check actual code, and run tests/read-only checks if useful.
2. Correctness: bugs, missing edge cases, regressions, error handling.
3. Quality: readability, consistency with existing code conventions, maintainability, security.
4. Tests: are the required tests present and meaningful?
5. Local checks: discover this repository's configured lint, format-check, type-check and test commands from its project configuration (package.json scripts, Makefile, Justfile, pyproject.toml, Cargo.toml or equivalent) and re-run them yourself with read-only / check-only invocations — never modify source files. Any failing check is grounds for REJECT (name the command and its errors in ISSUES).

Set VERDICT: APPROVE only if the spec is fully satisfied, quality is acceptable, and every configured local check passes. Otherwise VERDICT: REJECT with concrete issues that must be fixed. End with the exact format:
VERDICT: APPROVE|REJECT
SUMMARY: <2-4 sentences>
ISSUES:
- <issue>`;
}

export interface ParsedReview {
	verdict: "APPROVE" | "REJECT";
	summary: string;
	issues: string[];
	parseWarning?: string;
}

export function parseReviewOutput(text: string): ParsedReview {
	const cleaned = (text ?? "").trim();
	// Strict verdict parsing: only explicit standalone "VERDICT: APPROVE|REJECT"
	// marker lines count (last one wins). Prose like "I cannot APPROVE this yet"
	// must NEVER match — a loose /\b(APPROVE|REJECT)\b/i fallback caused false approvals.
	const verdictMatches = [...cleaned.matchAll(/^\s*[*_`]*VERDICT[*_`]*\s*[:=]\s*[*_`]*\s*(APPROVE|REJECT)\b/gim)];
	let verdict: "APPROVE" | "REJECT" | undefined;
	if (verdictMatches.length > 0) {
		verdict = verdictMatches[verdictMatches.length - 1][1].toUpperCase() as "APPROVE" | "REJECT";
	}
	let parseWarning: string | undefined;
	if (!verdict) {
		verdict = "REJECT";
		parseWarning = "Reviewer did not return a parseable VERDICT marker; treating as REJECT.";
	}
	let summary = "";
	const sumMatch = cleaned.match(/SUMMARY\s*[:=]\s*([\s\S]*?)(?=\n\s*ISSUES\s*[:=]|\n\s*VERDICT\s*[:=]|$)/i);
	if (sumMatch) summary = sumMatch[1].trim();
	const issues: string[] = [];
	const issuesMatch = cleaned.match(/ISSUES\s*[:=]\s*([\s\S]*)$/i);
	if (issuesMatch) {
		for (const line of issuesMatch[1].split("\n")) {
			const item = line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim();
			if (!item) continue;
			if (/^(VERDICT|SUMMARY)\s*[:=]/i.test(item)) continue;
			if (/^(none|no issues?|n\/a)\.?$/i.test(item)) continue;
			issues.push(item.slice(0, 600));
		}
	}
	if (!summary) {
		// Use text before the issues/verdict marker, shortened.
		summary =
			cleaned
				.replace(/VERDICT\s*[:=][\s\S]*$/i, "")
				.trim()
				.slice(0, 800) || "(no summary provided)";
	}
	if (verdict === "REJECT" && issues.length === 0) {
		issues.push(summary || "Reviewer rejected the implementation without listing specific issues.");
	}
	return { verdict, summary, issues: issues.slice(0, 25), ...(parseWarning ? { parseWarning } : {}) };
}

export function buildAuditorPrompt(opts: {
	task: string;
	spec: string;
	workerSummary: string;
	reviewsText: string;
	diffText: string;
	filesChanged: string[];
	cwd: string;
	workspace?: PromptWorkspace | null;
	auditRound: number;
	maxAuditCycles: number;
	workerCycle: number;
}): string {
	return `You are the senior auditor in an orchestrated software workflow. Another model implemented the change; a separate reviewer also reviewed it. Your job is a final, rigorous audit of quality and spec compliance.

Working directory: ${opts.cwd}
${renderWorkspaceBlock(opts.workspace, "observer")}Audit round: ${opts.auditRound} of ${opts.maxAuditCycles} (implementation cycle ${opts.workerCycle})

## Original user task

${opts.task.trim()}

## Approved specification and testing scenarios (the contract)

${opts.spec.trim()}

## Worker's implementation summary (cycle ${opts.workerCycle})

${opts.workerSummary.trim() || "(no summary provided)"}

## Internal review reports

${opts.reviewsText.trim() || "(no review reports)"}

## Changed files

${opts.filesChanged.length ? opts.filesChanged.map((f) => `- ${f}`).join("\n") : "(no changed files detected via git; inspect the workspace)"}

## Diff / workspace snapshot

${opts.diffText?.trim() || "(no diff available)"}

## Audit instructions

Inspect the actual repository (read files, run tests/read-only checks; do NOT modify repository files). Verify:
1. Spec compliance: every requirement and testing scenario in the approved spec holds. Mark each requirement PASS/FAIL/PARTIAL with concrete evidence (file/line or test output).
2. Correctness and edge cases: bugs, regressions, error handling, security issues.
3. Code quality: readability, structure, conventions of the repo, maintainability, test quality.
4. Did the worker actually implement the plan, or are there shortcuts/placeholders/unfinished parts?
5. Local quality checks: independently discover this repository's configured local checks (tests, lint, format-check, type-check, where configured — from package.json scripts, Makefile, Justfile, pyproject.toml, Cargo.toml or equivalent) and re-run them read-only, without modifying repository files. Treat any failing check as grounds for REJECT with concrete required_changes.

Return APPROVE only if the specification is fully satisfied, quality is acceptable, and every configured local check passes. Otherwise return REJECT with concrete, actionable required_changes. Return the result using the required JSON schema.`;
}

export interface AuditStructured {
	verdict: "APPROVE" | "REJECT";
	summary?: string;
	spec_compliance?: { requirement: string; status: string; evidence: string }[];
	quality_issues?: string[];
	required_changes?: string[];
}

export function renderAuditMarkdown(structured: AuditStructured | undefined, rawText = ""): string {
	if (!structured) {
		const t = rawText.trim();
		return t ? `# Audit\n\n${t}` : "# Audit\n\n(empty)";
	}
	const lines: string[] = [`# Audit verdict: ${structured.verdict}`];
	if (structured.summary) lines.push("", "## Summary", "", structured.summary.trim());
	if (structured.spec_compliance?.length) {
		lines.push("", "## Spec compliance");
		for (const item of structured.spec_compliance) {
			lines.push(`- [${item.status}] ${item.requirement} — ${item.evidence}`);
		}
	}
	if (structured.quality_issues?.length) {
		lines.push("", "## Quality issues", ...structured.quality_issues.map((x) => `- ${x}`));
	}
	if (structured.required_changes?.length) {
		lines.push("", "## Required changes", ...structured.required_changes.map((x) => `- ${x}`));
	}
	return `${lines.join("\n").trim()}\n`;
}
