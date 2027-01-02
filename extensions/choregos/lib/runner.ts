import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgyRole, PiRole, RoleConfig, WorkflowConfig } from "./config.js";
import { findBinary } from "./config-core.mjs";
import { killProcessGroup, readTailBytes, resolveTmuxBin, tagTmuxSession, tmuxRun } from "./tmux.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const EXTENSION_INDEX_PATH = resolve(THIS_DIR, "..", "index.ts");
const STREAMFMT_PATH = resolve(THIS_DIR, "streamfmt.mjs");

export interface StepOptions {
	roleName: string;
	role: RoleConfig;
	config: WorkflowConfig;
	runDir: string;
	stepDir: string;
	stepId: string;
	cwd: string;
	prompt: string;
	tmuxSession?: string;
	windowName?: string;
	systemPrompt?: string;
	schema?: Record<string, unknown>;
	conversationId?: string;
	env?: Record<string, string>;
	signal?: AbortSignal;
	onUpdate?: (text: string) => void;
	/** Called once the step is launched (tmux window/pane ids known). */
	onLaunched?: (info: {
		tmuxSession?: string;
		tmuxWindow?: string;
		tmuxWindowId?: string;
		tmuxPaneId?: string;
	}) => void | Promise<void>;
	extraTitle?: string;
}

export interface StepResult {
	ok: boolean;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	durationMs: number;
	stepDir: string;
	stdoutPath: string;
	stderrPath: string;
	rawPath: string;
	prettyPath: string;
	text: string;
	structured?: unknown;
	conversationId?: string;
	meta?: Record<string, unknown>;
	error?: string;
	deniedActions?: unknown[];
	tmuxWindow?: string;
	tmuxWindowId?: string;
	tmuxPaneId?: string;
}

export { findBinary };

function shQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

function truncateTail(text: string, max: number): string {
	if (text.length <= max) return text;
	return `…${text.slice(-max)}`;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Phase 0 security: environment variable prefixes scrubbed from subagent
 * shells (cloud credentials & CI variables agents never need).
 */
export const SCRUB_ENV_PREFIXES: readonly string[] = [
	"AWS_",
	"AZURE_",
	"GCP_",
	"GCLOUD_",
	"CLOUDSDK_AUTH_",
	"TF_VAR_",
	"OP_SESSION_",
];

/**
 * Exact-name environment variables scrubbed from subagent shells. LLM provider
 * API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...) are deliberately NOT
 * scrubbed: pi/agy subagents may rely on them.
 */
export const SCRUB_ENV_VARS: readonly string[] = [
	// SSH / GPG agent
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GPG_AGENT_INFO",
	// GitHub / GitLab / VCS
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"GH_ENTERPRISE_TOKEN",
	"GITHUB_ENTERPRISE_TOKEN",
	"GITLAB_TOKEN",
	"GL_TOKEN",
	"BITBUCKET_TOKEN",
	// Cloud / Infra / K8s / Vault
	"GOOGLE_APPLICATION_CREDENTIALS",
	"ARM_CLIENT_SECRET",
	"ARM_CLIENT_ID",
	"ARM_TENANT_ID",
	"ARM_SUBSCRIPTION_ID",
	"DIGITALOCEAN_ACCESS_TOKEN",
	"DO_TOKEN",
	"FLY_API_TOKEN",
	"VERCEL_TOKEN",
	"NETLIFY_AUTH_TOKEN",
	"HEROKU_API_KEY",
	"CLOUDFLARE_API_TOKEN",
	"CLOUDFLARE_API_KEY",
	"VAULT_TOKEN",
	"OP_SERVICE_ACCOUNT_TOKEN",
	"KUBECONFIG",
	// Package / container registries
	"NPM_TOKEN",
	"NODE_AUTH_TOKEN",
	"PYPI_TOKEN",
	"TWINE_PASSWORD",
	"CARGO_REGISTRY_TOKEN",
	"RUBYGEMS_API_KEY",
	"DOCKER_PASSWORD",
	"DOCKER_TOKEN",
	// SaaS / DB secrets
	"STRIPE_API_KEY",
	"STRIPE_SECRET_KEY",
	"SENTRY_AUTH_TOKEN",
	"DATADOG_API_KEY",
	"DD_API_KEY",
	"DD_APP_KEY",
	"SLACK_TOKEN",
	"SLACK_BOT_TOKEN",
	"SLACK_WEBHOOK_URL",
	"TWILIO_AUTH_TOKEN",
	"SENDGRID_API_KEY",
	"DATABASE_URL",
	"POSTGRES_PASSWORD",
	"PGPASSWORD",
	"MYSQL_PWD",
	"REDIS_PASSWORD",
];

/** tmux client-binding vars stripped from non-tmux direct spawns. */
export const TMUX_ENV_VARS: readonly string[] = ["TMUX", "TMUX_PANE", "TMUX_PLUGIN_MANAGER_PATH"];

/**
 * bash script (macOS /bin/bash 3.2-compatible) that unsets sensitive env vars
 * inherited from the tmux server global environment or the parent process.
 * TMUX is NOT unset: inside a choregos tmux pane $TMUX points at the dedicated
 * socket, and unsetting it would make a nested plain `tmux` fall back to the
 * user's personal default socket.
 */
export function buildEnvScrubScript(): string {
	return [
		"# Scrub sensitive environment variables inherited from shell/tmux server",
		`unset ${SCRUB_ENV_VARS.join(" ")}`,
		`for _v in ${SCRUB_ENV_PREFIXES.map((p) => `"\${!${p}@}"`).join(" ")}; do`,
		'  [ -n "$_v" ] && unset "$_v"',
		"done",
		"unset _v",
	].join("\n");
}

/**
 * Shallow copy of `env` without scrubbed secret keys (optionally also without
 * tmux client-binding vars, preserving TMUX_TMPDIR). Used for the non-tmux
 * direct-spawn defense-in-depth path.
 */
export function scrubEnvObject(env: NodeJS.ProcessEnv, opts?: { stripTmux?: boolean }): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (SCRUB_ENV_VARS.includes(key)) continue;
		if (SCRUB_ENV_PREFIXES.some((p) => key.startsWith(p))) continue;
		if (opts?.stripTmux && TMUX_ENV_VARS.includes(key)) continue;
		out[key] = value;
	}
	return out;
}

function parsePiOutput(raw: string): {
	text: string;
	meta: Record<string, unknown>;
	error?: string;
} {
	let lastAssistantText = "";
	let lastAssistantStop = "";
	let errorMessage: string | undefined;
	let aborted = false;
	let turns = 0;
	let toolCalls = 0;
	const models = new Set<string>();
	let usage: Record<string, number> | undefined;

	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let ev: any;
		try {
			ev = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!ev || typeof ev !== "object") continue;
		if (ev.type === "tool_execution_start") toolCalls += 1;
		if (ev.type === "agent_settled" && ev.aborted) aborted = true;
		if (ev.type === "message_end" && ev.message?.role === "assistant") {
			const msg = ev.message;
			turns += 1;
			const content = msg.content;
			let text = "";
			if (typeof content === "string") text = content;
			else if (Array.isArray(content)) {
				text = content
					.filter((p: any) => p && p.type === "text" && typeof p.text === "string")
					.map((p: any) => p.text)
					.join("\n");
			}
			lastAssistantText = text;
			lastAssistantStop = msg.stopReason ?? "";
			if (msg.model) models.add(`${msg.provider ?? ""}/${msg.model}`);
			if (msg.usage) {
				usage = usage ?? {};
				for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"]) {
					const v = msg.usage[key];
					if (typeof v === "number") usage[key] = (usage[key] ?? 0) + v;
				}
			}
			if (msg.stopReason === "error") {
				errorMessage = msg.errorMessage || text || "assistant reported an error";
			}
		}
	}
	const meta: Record<string, unknown> = {
		turns,
		toolCalls,
		models: [...models],
		stopReason: lastAssistantStop,
		aborted,
		...(usage ? { usage } : {}),
	};
	if (aborted && !errorMessage) errorMessage = "agent was aborted";
	return { text: lastAssistantText, meta, ...(errorMessage ? { error: errorMessage } : {}) };
}

/**
 * Parse agy output. Supports BOTH the legacy single-object JSON
 * (`agy --output-format json`) and NDJSON stream events
 * (`agy --output-format stream-json`: init / step_update / result).
 */
export function parseAgyOutput(raw: string): {
	text: string;
	structured?: unknown;
	conversationId?: string;
	meta?: Record<string, unknown>;
	deniedActions?: unknown[];
	error?: string;
} {
	const trimmed = raw.trim();
	if (!trimmed) return { text: "", error: "agy produced no output" };

	// NDJSON stream-json: collect the terminal `result` event (or last step_update).
	let resultObj: any;
	let conversationId: string | undefined;
	let sawStreamEvent = false;
	for (const line of trimmed.split("\n")) {
		const l = line.trim();
		if (!l.startsWith("{")) continue;
		let ev: any;
		try {
			ev = JSON.parse(l);
		} catch {
			continue;
		}
		if (!ev || typeof ev !== "object" || typeof ev.event !== "string") continue;
		sawStreamEvent = true;
		if (ev.event === "init") {
			if (typeof ev.conversation_id === "string") conversationId = ev.conversation_id;
		} else if (ev.event === "step_update") {
			if (typeof ev.step_update?.conversation_id === "string") conversationId = ev.step_update.conversation_id;
		} else if (ev.event === "result") {
			resultObj = ev.result;
		}
	}

	let obj: any;
	if (resultObj && typeof resultObj === "object") {
		obj = resultObj;
	} else if (sawStreamEvent) {
		return {
			text: "",
			error: "agy stream ended without a result event",
			...(conversationId ? { conversationId } : {}),
		};
	} else {
		try {
			obj = JSON.parse(trimmed);
		} catch {
			// Try last JSON-looking line.
			const lines = trimmed.split("\n").reverse();
			for (const line of lines) {
				try {
					const candidate = JSON.parse(line);
					if (candidate && typeof candidate === "object" && ("conversation_id" in candidate || "status" in candidate)) {
						obj = candidate;
						break;
					}
				} catch {
					/* keep looking */
				}
			}
			if (!obj) return { text: trimmed, error: "Could not parse agy JSON output" };
		}
	}

	const deniedActions = Array.isArray(obj.denied_actions) ? obj.denied_actions : undefined;
	const structured = obj.structured_output;
	const text = typeof obj.response === "string" ? obj.response : "";
	if (typeof obj.conversation_id === "string") conversationId = obj.conversation_id;
	let error: string | undefined;
	if (obj.status && obj.status !== "SUCCESS") error = `agy status ${obj.status}${obj.error ? `: ${obj.error}` : ""}`;
	if (!error && deniedActions && deniedActions.length > 0 && structured === undefined && !text.trim()) {
		const names = deniedActions.map((a: any) => a?.display_name || a?.action || "?").join(", ");
		error = `agy tool actions were auto-denied: ${names}. Configure permissions.allow in the role settings (workflow.json).`;
	}
	if (!error && structured === undefined && !text.trim()) error = "agy returned an empty response";
	return {
		text,
		...(structured !== undefined ? { structured } : {}),
		...(conversationId ? { conversationId } : {}),
		meta: {
			status: obj.status,
			durationSeconds: obj.duration_seconds,
			numTurns: obj.num_turns,
			usage: obj.usage,
		},
		...(deniedActions ? { deniedActions } : {}),
		...(error ? { error } : {}),
	};
}

function buildShellCommand(
	opts: StepOptions,
	promptPath: string,
	schemaPath?: string,
	systemPromptPath?: string,
): { parts: string[]; promptViaStdin: boolean } {
	const role = opts.role;
	if (role.kind === "agy") {
		const agy = opts.config.agyBin || process.env.AGY_BIN || findBinary("agy");
		if (!agy) throw new Error("agy binary not found (set config.agyBin or install agy on PATH)");
		const r = role as AgyRole;
		const timeoutMin = r.timeoutMinutes ?? 25;
		const extras = r.extraArgs ?? [];
		// Live streaming by default; respect an explicit --output-format in extraArgs.
		const hasOutputFormat = extras.some((a) => a === "--output-format" || a.startsWith("--output-format="));
		const parts: string[] = [shQuote(agy), "-p", `"$(cat ${shQuote(promptPath)})"`];
		if (!hasOutputFormat) parts.push("--output-format", "stream-json");
		parts.push("--print-timeout", shQuote(`${timeoutMin}m`), "--model", shQuote(r.model), "--disable-slash-commands");
		if (r.effort) parts.push("--effort", shQuote(r.effort));
		if (r.settings) parts.push("--settings", shQuote(JSON.stringify(r.settings)));
		if (schemaPath) parts.push("--json-schema", shQuote(schemaPath));
		if (opts.conversationId) parts.push("--conversation", shQuote(opts.conversationId));
		for (const extra of extras) parts.push(shQuote(extra));
		return { parts, promptViaStdin: false };
	}

	const piRole = role as PiRole;
	const pi = opts.config.piBin || process.env.PI_BIN || findBinary("pi") || resolve(homedir(), ".pi/agent/bin/pi");
	const parts: string[] = [shQuote(pi), "--mode", "json", "--print", "--no-session", "--model", shQuote(piRole.model)];
	if (piRole.thinking) parts.push("--thinking", shQuote(piRole.thinking));
	if (opts.roleName === "worker" || opts.roleName === "reviewer") {
		parts.push("--no-extensions", "--no-skills", "--no-prompt-templates");
		if (opts.roleName === "worker") {
			parts.push("--extension", shQuote(EXTENSION_INDEX_PATH));
		}
	} else if (opts.roleName === "planner" || opts.roleName === "auditor") {
		parts.push("--no-extensions", "--no-skills", "--no-prompt-templates");
	}
	const tools = [...(piRole.tools ?? [])];
	if (opts.roleName === "worker" && tools.length > 0 && !tools.includes("request_review")) tools.push("request_review");
	if (tools.length > 0) parts.push("--tools", shQuote(tools.join(",")));
	if (systemPromptPath) parts.push("--append-system-prompt", shQuote(systemPromptPath));
	for (const extra of piRole.extraArgs ?? []) parts.push(shQuote(extra));
	// Headless pi accepts the prompt via stdin redirection (avoids ARG_MAX and
	// flag injection from prompts starting with "-" or "@").
	return { parts, promptViaStdin: true };
}

function launchInTmux(
	opts: StepOptions,
	runScript: string,
	windowName: string,
	sessionName: string,
): { launched: boolean; windowId?: string; paneId?: string; error?: string } {
	try {
		resolveTmuxBin(opts.config); // throws clearly when tmux is unavailable
	} catch (error) {
		return { launched: false, error: error instanceof Error ? error.message : String(error) };
	}
	const shellCmd = `bash ${shQuote(runScript)}`;
	let create: { status: number | null; stdout: string; stderr: string; error?: Error };
	const has = tmuxRun(opts.config, ["has-session", "-t", `=${sessionName}`]);
	if (has.status !== 0) {
		create = tmuxRun(opts.config, [
			"new-session",
			"-d",
			"-s",
			sessionName,
			"-n",
			windowName,
			"-c",
			opts.cwd,
			"-P",
			"-F",
			"#{window_id}\t#{pane_id}",
			shellCmd,
		]);
		if (create.status !== 0)
			return {
				launched: false,
				error: create.stderr || (create.error as Error | undefined)?.message || "tmux new-session failed",
			};
	} else {
		create = tmuxRun(opts.config, [
			"new-window",
			"-d",
			"-t",
			`=${sessionName}`,
			"-n",
			windowName,
			"-c",
			opts.cwd,
			"-P",
			"-F",
			"#{window_id}\t#{pane_id}",
			shellCmd,
		]);
		if (create.status !== 0)
			return {
				launched: false,
				error: create.stderr || (create.error as Error | undefined)?.message || "tmux new-window failed",
			};
	}
	const [windowId, paneId] = (create.stdout || "").trim().split("\t");
	// Tag the run session so external tools (web viewer) can link it to its run.
	tagTmuxSession(opts.config, sessionName, {
		"@wf_role": "run",
		"@wf_run_id": basename(opts.runDir),
		"@wf_run_dir": opts.runDir,
	});
	if (opts.config.tmux.remainOnExit) {
		tmuxRun(opts.config, [
			"set-option",
			"-w",
			"-t",
			windowId || `${sessionName}:${windowName}`,
			"remain-on-exit",
			"on",
		]);
	}
	return { launched: true, windowId: windowId || undefined, paneId: paneId || undefined };
}

function killTmuxWindow(config: WorkflowConfig, target: string): void {
	tmuxRun(config, ["kill-window", "-t", target]);
}

function dedupedPathEntries(): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	// process.env.PATH is a colon-separated list; each entry must be deduped
	// individually (previously the whole string was appended as one "dir",
	// duplicating every PATH entry across nested steps).
	for (const dir of [
		resolve(homedir(), ".pi/agent/bin"),
		resolve(homedir(), ".local/bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		...(process.env.PATH ?? "").split(":"),
	]) {
		if (!dir || seen.has(dir)) continue;
		seen.add(dir);
		out.push(dir);
	}
	return out;
}

export async function runStep(opts: StepOptions): Promise<StepResult> {
	const started = Date.now();
	await mkdir(opts.stepDir, { recursive: true });
	const promptPath = resolve(opts.stepDir, "prompt.md");
	const rawPath = resolve(opts.stepDir, "stdout.raw");
	const stderrPath = resolve(opts.stepDir, "stderr.log");
	const prettyPath = resolve(opts.stepDir, "progress.log");
	const exitPath = resolve(opts.stepDir, "exit.code");
	const runScriptPath = resolve(opts.stepDir, "run.sh");
	const metaPath = resolve(opts.stepDir, "step.json");
	const pidPath = resolve(opts.stepDir, "step.pid");

	await writeFile(promptPath, opts.prompt, "utf8");
	// Clear any stale artifacts if a step dir is reused.
	await Promise.all([
		writeFile(rawPath, "", "utf8"),
		writeFile(stderrPath, "", "utf8"),
		writeFile(prettyPath, "", "utf8"),
	]);
	try {
		const { rm } = await import("node:fs/promises");
		await rm(exitPath, { force: true });
		await rm(pidPath, { force: true });
	} catch {
		/* ignore */
	}

	let schemaPath: string | undefined;
	if (opts.schema) {
		schemaPath = resolve(opts.stepDir, "schema.json");
		await writeFile(schemaPath, JSON.stringify(opts.schema, null, 2), "utf8");
	}
	let systemPromptPath: string | undefined;
	if (opts.systemPrompt) {
		systemPromptPath = resolve(opts.stepDir, "system-prompt.md");
		await writeFile(systemPromptPath, opts.systemPrompt, "utf8");
	}

	const { parts: cmdParts, promptViaStdin } = buildShellCommand(opts, promptPath, schemaPath, systemPromptPath);
	const pathEntries = dedupedPathEntries();
	const envExports = Object.entries(opts.env ?? {})
		.filter(([k]) => ENV_KEY_RE.test(k))
		.map(([k, v]) => `export ${k}=${shQuote(v)}`);
	const nodeBin = process.execPath;
	const cmdLine = cmdParts.join(" ");
	const invocation = promptViaStdin ? `${cmdLine} < ${shQuote(promptPath)}` : cmdLine;

	const script = `#!/bin/bash
# Automated workflow step: ${opts.stepId} (${opts.roleName})
cd ${shQuote(opts.cwd)} || exit 1
${buildEnvScrubScript()}
export PATH=${shQuote(pathEntries.join(":"))}
${envExports.join("\n")}
echo $$ > ${shQuote(pidPath)}
echo ${shQuote(`[choregos] step ${opts.stepId} role=${opts.roleName} model=${opts.role.model} started in ${opts.cwd}`)}
echo ${shQuote(`[choregos] logs: ${opts.stepDir}`)}
${invocation} 2> ${shQuote(stderrPath)} | ${shQuote(nodeBin)} ${shQuote(STREAMFMT_PATH)} --raw ${shQuote(rawPath)} --pretty ${shQuote(prettyPath)}
code=\${PIPESTATUS[0]}
echo "$code" > ${shQuote(`${exitPath}.tmp`)} && mv ${shQuote(`${exitPath}.tmp`)} ${shQuote(exitPath)}
echo "[choregos] step ${opts.stepId} finished exit=$code"
exit $code
`;
	await writeFile(runScriptPath, script, "utf8");
	await chmod(runScriptPath, 0o755);

	const timeoutMinutes = opts.role.timeoutMinutes ?? 30;
	const deadlineAt = new Date(started + timeoutMinutes * 60_000).toISOString();
	await writeFile(
		metaPath,
		JSON.stringify(
			{
				stepId: opts.stepId,
				roleName: opts.roleName,
				roleKind: opts.role.kind,
				model: opts.role.model,
				cwd: opts.cwd,
				status: "running",
				startedAt: new Date(started).toISOString(),
				timeoutMinutes,
				deadlineAt,
				command: cmdLine,
			},
			null,
			2,
		),
		"utf8",
	);

	const deadline = started + timeoutMinutes * 60_000;
	const useTmux = opts.config.tmux.enabled;
	const sessionName = opts.tmuxSession;
	const windowName = (opts.windowName || opts.stepId).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40);
	let tmuxWindow: string | undefined;
	let tmuxWindowId: string | undefined;
	let tmuxPaneId: string | undefined;
	let child: ReturnType<typeof spawn> | undefined;
	let spawnError: string | undefined;

	if (useTmux) {
		if (!sessionName) {
			spawnError = "tmux.enabled is true but no tmux session name was provided";
		} else {
			const launched = launchInTmux(opts, runScriptPath, windowName, sessionName);
			if (!launched.launched) spawnError = launched.error || "failed to launch tmux window";
			else {
				tmuxWindow = `${sessionName}:${launched.windowId ?? windowName}`;
				tmuxWindowId = launched.windowId;
				tmuxPaneId = launched.paneId;
			}
		}
	}
	if (!useTmux && !spawnError) {
		// Defense in depth: scrub inherited secrets even when run.sh is executed
		// directly (no tmux); TMUX client vars never leak into a direct child.
		const env = { ...scrubEnvObject(process.env, { stripTmux: true }), ...(opts.env ?? {}) };
		const PATH = pathEntries.join(":");
		child = spawn("bash", [runScriptPath], {
			cwd: opts.cwd,
			env: { ...env, PATH },
			stdio: "ignore",
			detached: true,
		});
		child.on("error", (err) => {
			spawnError = err.message;
		});
	}
	let childExited = false;
	child?.on("exit", () => {
		childExited = true;
	});

	if (!spawnError) {
		// Backfill the launch metadata into step.json (it is written pre-launch).
		try {
			const meta = JSON.parse(await readFile(metaPath, "utf8"));
			meta.tmuxSession = sessionName;
			meta.tmuxWindow = tmuxWindow;
			meta.tmuxWindowId = tmuxWindowId;
			meta.tmuxPaneId = tmuxPaneId;
			// Persist the step PID (written by run.sh's `echo $$`) so external tools
			// can track/kill the process group without re-reading step.pid.
			for (let i = 0; i < 20; i++) {
				const pidRaw = await readFile(pidPath, "utf8").catch(() => undefined);
				const pid = Number.parseInt((pidRaw ?? "").trim(), 10);
				if (Number.isFinite(pid) && pid > 0) {
					meta.pid = pid;
					break;
				}
				await new Promise((r) => setTimeout(r, 100));
			}
			await writeFile(metaPath, JSON.stringify(meta, null, 2), "utf8");
		} catch {
			/* best-effort metadata */
		}
		try {
			await opts.onLaunched?.({ tmuxSession: sessionName, tmuxWindow, tmuxWindowId, tmuxPaneId });
		} catch {
			/* best-effort metadata */
		}
	}

	let timedOut = false;
	let aborted = false;
	let lastUpdateAt = 0;
	let lastProgress = "";
	let lastTmuxCheckAt = 0;
	let killIssued = false;
	const kill = () => {
		if (killIssued) return;
		killIssued = true;
		// Terminate the step's process group with the spec'd SIGTERM -> 1500ms ->
		// SIGKILL escalation (children can survive SIGHUP), then tear down the tmux
		// window. killProcessGroup handles both the tmux path (pid from run.sh's $$)
		// and the direct-child path.
		killProcessGroup(pidPath);
		if (useTmux && tmuxWindowId) {
			killTmuxWindow(opts.config, tmuxWindowId);
		} else if (useTmux && sessionName) {
			killTmuxWindow(opts.config, `${sessionName}:${windowName}`);
		}
		if (child && child.exitCode === null) {
			try {
				child.kill("SIGKILL");
			} catch {
				/* already gone */
			}
		}
	};

	const headerText = `[${opts.roleName}/${opts.role.model}] step ${opts.stepId}`;

	while (true) {
		if (existsSync(exitPath)) break;
		// FIX: fail fast on ANY spawn error (previously `!useTmux` let tmux launch
		// failures spin until the step timeout expired).
		if (spawnError) break;
		const now = Date.now();
		if (opts.signal?.aborted) {
			aborted = true;
			kill();
		} else if (now > deadline) {
			timedOut = true;
			kill();
		}
		if ((timedOut || aborted) && killIssued) {
			// Give the runner a brief moment to record the exit code.
			for (let i = 0; i < 8; i++) {
				if (existsSync(exitPath)) break;
				await sleep(150);
			}
			if (!existsSync(exitPath)) {
				spawnError = spawnError ?? (timedOut ? "step timed out" : "step aborted");
			}
			break;
		}
		if (!useTmux && childExited) {
			// Runner process exited: give exit.code a brief moment to appear.
			for (let i = 0; i < 6; i++) {
				if (existsSync(exitPath)) break;
				await sleep(100);
			}
			if (existsSync(exitPath)) break;
			spawnError = "runner exited before recording an exit code";
			break;
		}
		if (useTmux && tmuxWindowId && !timedOut && !aborted && now - lastTmuxCheckAt >= 1000) {
			lastTmuxCheckAt = now;
			try {
				// Track the unique window id and detect dead panes explicitly
				// (remain-on-exit leaves windows alive with pane_dead=1).
				const list = tmuxRun(opts.config, ["list-panes", "-t", tmuxWindowId, "-F", "#{pane_id}\t#{pane_dead}"]);
				const paneLines = (list.stdout ?? "").split("\n").filter((l) => l.trim());
				if (list.status !== 0 || paneLines.length === 0) {
					// Window vanished: wait briefly for exit.code (normal completion race).
					for (let i = 0; i < 6; i++) {
						if (existsSync(exitPath)) break;
						await sleep(120);
					}
					if (existsSync(exitPath)) break;
					spawnError = "tmux window exited before the runner recorded an exit code";
					break;
				}
				if (paneLines.some((l) => l.split("\t")[1] === "1")) {
					// Pane died without recording an exit code (killed pane / crash).
					for (let i = 0; i < 4; i++) {
						if (existsSync(exitPath)) break;
						await sleep(120);
					}
					if (existsSync(exitPath)) break;
					spawnError = "tmux pane died before the runner recorded an exit code";
					break;
				}
			} catch {
				/* tmux unavailable: rely on exit.code / deadline */
			}
		}
		if (opts.onUpdate && now - lastUpdateAt >= 1200) {
			lastUpdateAt = now;
			// Read only the tail of progress.log (never the unbounded full file).
			const progress = readTailBytes(prettyPath, 8192);
			const elapsed = ((now - started) / 1000).toFixed(1);
			const tail = truncateTail(progress, 1400);
			const text = `… ${headerText} running (${elapsed}s, window ${tmuxWindow ?? "direct"})\n${tail}`;
			if (text !== lastProgress) {
				lastProgress = text;
				try {
					opts.onUpdate(text);
				} catch {
					/* ignore */
				}
			}
		}
		await sleep(250);
	}

	let exitCode: number | null = null;
	try {
		const rawExit = (await readFile(exitPath, "utf8")).trim();
		if (rawExit) exitCode = Number.parseInt(rawExit, 10);
	} catch {
		/* ignore */
	}
	if (exitCode === null && timedOut) exitCode = 124;
	if (exitCode === null && aborted) exitCode = 130;
	if (exitCode === null && child?.exitCode !== null && child?.exitCode !== undefined) exitCode = child.exitCode;

	const rawOutput = await readFile(rawPath, "utf8").catch(() => "");
	const stderr = await readFile(stderrPath, "utf8").catch(() => "");
	const durationMs = Date.now() - started;

	let text = "";
	let structured: unknown;
	let conversationId: string | undefined;
	let meta: Record<string, unknown> | undefined;
	let deniedActions: unknown[] | undefined;
	let error: string | undefined;

	if (spawnError) {
		error = spawnError;
	} else if (opts.role.kind === "agy") {
		const parsed = parseAgyOutput(rawOutput);
		text = parsed.text;
		structured = parsed.structured;
		conversationId = parsed.conversationId;
		meta = parsed.meta;
		deniedActions = parsed.deniedActions;
		error = parsed.error;
	} else {
		const parsed = parsePiOutput(rawOutput);
		text = parsed.text;
		meta = parsed.meta;
		error = parsed.error;
	}

	if (!error && timedOut) error = `step timed out after ${timeoutMinutes} minute(s)`;
	if (!error && aborted) error = "step aborted";
	if (!error && exitCode !== 0) {
		const stderrTail = truncateTail(stderr.trim(), 800);
		error = `step exited with code ${exitCode}${stderrTail ? `: ${stderrTail}` : ""}`;
	}
	if (!error && !text.trim() && structured === undefined) error = "step produced no output";

	const status = timedOut ? "timed_out" : aborted ? "aborted" : error ? "failed" : "completed";
	// Preserve the launch-backfilled `pid` field: this final overwrite replaces
	// step.json wholesale and would otherwise drop the PID written at launch.
	let existingPid: number | undefined;
	try {
		const prev = JSON.parse(await readFile(metaPath, "utf8"));
		if (Number.isFinite(prev?.pid) && prev.pid > 0) existingPid = prev.pid;
	} catch {
		/* no prior metadata; nothing to preserve */
	}
	await writeFile(
		metaPath,
		JSON.stringify(
			{
				stepId: opts.stepId,
				roleName: opts.roleName,
				roleKind: opts.role.kind,
				model: opts.role.model,
				cwd: opts.cwd,
				status,
				...(existingPid !== undefined ? { pid: existingPid } : {}),
				startedAt: new Date(started).toISOString(),
				finishedAt: new Date().toISOString(),
				durationMs,
				exitCode,
				timeoutMinutes,
				deadlineAt,
				tmuxSession: sessionName,
				tmuxWindow,
				tmuxWindowId,
				tmuxPaneId,
				...(error ? { error } : {}),
			},
			null,
			2,
		),
		"utf8",
	).catch(() => {});

	const result: StepResult = {
		ok: !error,
		exitCode,
		timedOut,
		aborted,
		durationMs,
		stepDir: opts.stepDir,
		stdoutPath: rawPath,
		stderrPath,
		rawPath,
		prettyPath,
		text,
		...(structured !== undefined ? { structured } : {}),
		...(conversationId ? { conversationId } : {}),
		...(meta ? { meta } : {}),
		...(error ? { error } : {}),
		...(deniedActions ? { deniedActions } : {}),
		...(tmuxWindow ? { tmuxWindow } : {}),
		...(tmuxWindowId ? { tmuxWindowId } : {}),
		...(tmuxPaneId ? { tmuxPaneId } : {}),
	};
	await writeFile(
		resolve(opts.stepDir, "result.json"),
		JSON.stringify({ ...result, text: undefined }, null, 2),
		"utf8",
	).catch(() => {});
	await writeFile(resolve(opts.stepDir, "output.md"), text || "", "utf8").catch(() => {});
	return result;
}

export async function killTmuxSession(config: WorkflowConfig, sessionName: string): Promise<void> {
	tmuxRun(config, ["kill-session", "-t", `=${sessionName}`]);
}
