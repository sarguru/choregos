#!/usr/bin/env node
/**
 * Unified choregos CLI.
 *
 *   choregos [-m MODEL] [-C DIR] [-n NAME] [-a] <task...>
 *       Start a workflow. Default: detached orchestrator in tmux (orch-<runId>),
 *       linked to state.json from millisecond zero. -a attaches immediately.
 *   choregos resume <runId> [-C DIR] [-m MODEL] [-f|--fresh] [-a]
 *       Resume a dead orchestrator (searches all projects when -C is omitted).
 *   choregos ui [--port PORT] [--host HOST] [--open] [--background] [--status] [--stop]
 *       Manage Theatron, the lightweight web viewer.
 *   choregos ls [--json]
 *       Machine-wide workflow status table, stuck-first.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config-core.mjs";
import { resumeOrchestrator, spawnDetachedOrchestrator } from "../lib/orchestrator.mjs";
import { createRun, findRunDirById, runsRoot } from "../lib/state-core.mjs";
import { formatAttachCommand, resolveTmuxBin, tmuxSocketArgs } from "../lib/tmux.mjs";
import { discoverWorkflows } from "./discovery.mjs";
import { createViewerServer, viewerStatus } from "./server.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

function printHelp() {
	console.log(`choregos — orchestrated workflow launcher

Usage:
  choregos [-m MODEL] [-C DIR] [-n NAME] [-a] <task...>
      Start a workflow (default: detached orchestrator in tmux orch-<runId>).
      -m, --model MODEL    Orchestrator pi model
      -C, --cwd DIR        Working directory (default: current directory)
      -n, --name NAME      Orchestrator tmux session name (default: orch-<runId>)
      -a, --attach         Attach to the orchestrator tmux session after launching

  choregos resume <runId> [-C DIR] [-m MODEL] [-f|--fresh] [-a]
      Resume a dead orchestrator. -f/--fresh starts a clean pi conversation.
      (Inline execution is available from pi via /workflow with mode "inline".)

  choregos ui [--port PORT] [--host HOST] [--open] [--background] [--status] [--stop]
      Manage Theatron, the web viewer (default http://127.0.0.1:7745).

  choregos ls [--json]
      Show all workflow runs machine-wide, stuck-first.

  choregos help | --help
      Show this help.`);
}

function parseFlags(argv, known) {
	// Returns { flags: {}, positional: [] }
	const flags = {};
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") {
			positional.push(...argv.slice(i + 1));
			break;
		}
		let match = known.find((k) => k.flag === arg || (k.short && k.short === arg));
		// Tolerate single-dash long options (e.g. `-status` for `--status`).
		if (!match && arg.startsWith("-") && !arg.startsWith("--")) {
			match = known.find((k) => k.flag === `--${arg.slice(1)}`);
		}
		if (match) {
			if (match.boolean) {
				flags[match.key] = true;
			} else {
				const value = argv[++i];
				if (value === undefined) throw new Error(`choregos: missing value for ${arg}`);
				flags[match.key] = value;
			}
			continue;
		}
		positional.push(arg);
	}
	return { flags, positional };
}

async function cmdStart(argv) {
	const { flags, positional } = parseFlags(argv, [
		{ key: "model", flag: "--model", short: "-m" },
		{ key: "cwd", flag: "--cwd", short: "-C" },
		{ key: "name", flag: "--name", short: "-n" },
		{ key: "attach", flag: "--attach", short: "-a", boolean: true },
	]);
	const task = positional.join(" ").trim();
	if (!task) {
		console.error("usage: choregos [-m MODEL] [-C DIR] [-n NAME] [-a] <task...>");
		process.exit(2);
	}
	const cwd = resolve(flags.cwd ?? process.cwd());
	if (!existsSync(cwd)) {
		console.error(`choregos: directory not found: ${cwd}`);
		process.exit(2);
	}
	const { config, warnings } = await loadConfig(cwd, false);
	for (const w of warnings) console.error(`warning: ${w}`);
	const model = flags.model ?? config.roles?.orchestrator?.model;

	let tmuxBin;
	try {
		tmuxBin = resolveTmuxBin(config);
	} catch (error) {
		console.error(`choregos: ${error.message}`);
		process.exit(1);
	}

	const { runDir, state } = await createRun(cwd, config, task, undefined, { phase: "initializing" });
	const spawned = await spawnDetachedOrchestrator({
		config,
		cwd,
		runDir,
		state,
		model,
		sessionNameOverride: flags.name,
	});
	console.log(`Started workflow run ${state.runId}`);
	console.log(`Working directory: ${cwd}`);
	console.log(`Orchestrator model: ${spawned.model}`);
	console.log(`Run artifacts: ${runDir}`);
	console.log(`Attach orchestrator: ${spawned.attachCommand}   (detach: Ctrl-b d)`);
	console.log(`Web viewer: choregos ui  (http://${config.viewer?.host ?? "127.0.0.1"}:${config.viewer?.port ?? 7745})`);
	console.log(`Status table: choregos ls`);
	if (flags.attach) {
		const { execFileSync } = await import("node:child_process");
		try {
			execFileSync(tmuxBin, [...tmuxSocketArgs(config), "attach-session", "-t", `=${spawned.orchestratorSession}`], {
				stdio: "inherit",
			});
		} catch {
			/* user detached */
		}
	}
}

async function cmdResume(argv) {
	const { flags, positional } = parseFlags(argv, [
		{ key: "cwd", flag: "--cwd", short: "-C" },
		{ key: "model", flag: "--model", short: "-m" },
		{ key: "fresh", flag: "--fresh", short: "-f", boolean: true },
		{ key: "attach", flag: "--attach", short: "-a", boolean: true },
	]);
	const runId = positional[0];
	if (!runId) {
		console.error("usage: choregos resume <runId> [-C DIR] [-m MODEL] [-f|--fresh] [-a]");
		process.exit(2);
	}
	const cwd = resolve(flags.cwd ?? process.cwd());
	const { config } = await loadConfig(cwd, false);
	let runDir;
	if (flags.cwd) {
		const { projectRunsDir, isSafeRunId } = await import("../lib/state-core.mjs");
		if (!isSafeRunId(runId)) {
			console.error(`choregos: invalid run ID "${runId}"`);
			process.exit(2);
		}
		const candidate = resolve(projectRunsDir(cwd, config), runId);
		runDir = existsSync(join(candidate, "state.json")) ? candidate : undefined;
	} else {
		runDir = await findRunDirById(runsRoot(cwd, config), runId);
	}
	if (!runDir) {
		console.error(`choregos: no workflow run "${runId}" found${flags.cwd ? "" : ` under ${runsRoot(cwd, config)}`}`);
		process.exit(1);
	}
	const result = await resumeOrchestrator({
		config,
		runDir,
		mode: flags.fresh ? "fresh" : "resume",
		modelOverride: flags.model,
	});
	if (!result.ok) {
		console.error(`choregos resume failed: ${result.error}`);
		process.exit(1);
	}
	console.log(`Resumed orchestrator for run ${runId} (mode=${result.mode}, resumedCount=${result.resumedCount})`);
	console.log(`Attach: ${result.attachCommand}`);
	if (flags.attach) {
		const tmuxBin = resolveTmuxBin(config);
		try {
			spawnSync(tmuxBin, [...tmuxSocketArgs(config), "attach-session", "-t", `=${result.orchestratorSession}`], {
				stdio: "inherit",
			});
		} catch {
			/* user detached */
		}
	}
}

async function cmdUi(argv) {
	const { flags } = parseFlags(argv, [
		{ key: "port", flag: "--port" },
		{ key: "host", flag: "--host" },
		{ key: "open", flag: "--open", boolean: true },
		{ key: "background", flag: "--background", boolean: true },
		{ key: "status", flag: "--status", boolean: true },
		{ key: "stop", flag: "--stop", boolean: true },
	]);
	const cwd = process.cwd();
	const { config } = await loadConfig(cwd, false);
	if (flags.port) {
		const parsed = Number.parseInt(flags.port, 10);
		if (!Number.isInteger(parsed) || String(parsed) !== String(flags.port).trim() || parsed < 1 || parsed > 65535) {
			console.error(`choregos ui: --port must be an integer 1..65535 (got "${flags.port}")`);
			process.exit(2);
		}
		config.viewer.port = parsed;
	}
	if (flags.host) config.viewer.host = flags.host;

	const status = await viewerStatus(config);
	if (flags.status) {
		if (status.running) {
			console.log(`Viewer running: pid ${status.pid} at ${status.url}`);
			if (status.token) console.log(`Authenticated URL: ${viewerUrl(status)}`);
		} else if (status.lockPresent) {
			console.error(
				"Viewer is not running but a stale lock exists (delete <runsRoot>/.viewer.json if needed). Start it with: choregos ui",
			);
			process.exit(1);
		} else {
			console.log("Viewer is not running. Start it with: choregos ui");
			process.exit(0);
		}
		return;
	}
	if (flags.stop) {
		if (!status.running) {
			console.log("Viewer is not running.");
			return;
		}
		process.kill(status.pid, "SIGTERM");
		for (let i = 0; i < 30; i++) {
			const next = await viewerStatus(config);
			if (!next.running) break;
			await new Promise((r) => setTimeout(r, 100));
		}
		console.log(`Stopped viewer (pid ${status.pid}).`);
		return;
	}

	// WF_UI_CHILD=1 marks the background server child: it must serve in the
	// foreground instead of re-spawning another background process (infinite loop).
	if (flags.background && process.env.WF_UI_CHILD !== "1") {
		if (status.running) {
			console.log(`Viewer already running: pid ${status.pid} at ${viewerUrl(status)}`);
			if (flags.open) openBrowser(viewerUrl(status));
			return;
		}
		const child = spawn(
			process.execPath,
			[
				resolve(THIS_DIR, "cli.mjs"),
				"ui",
				...(flags.port ? ["--port", String(config.viewer.port)] : []),
				...(flags.host ? ["--host", flags.host] : []),
			],
			{ cwd, detached: true, stdio: "ignore", env: { ...process.env, WF_UI_CHILD: "1" } },
		);
		child.unref();
		for (let i = 0; i < 50; i++) {
			const next = await viewerStatus(config);
			if (next.running) {
				console.log(`Viewer started in background: pid ${next.pid} at ${next.url}`);
				// Remote binds require the token: never open an unauthenticated URL.
				if (flags.open) openBrowser(viewerUrl(next));
				return;
			}
			await new Promise((r) => setTimeout(r, 100));
		}
		console.error("choregos ui: background viewer failed to start (check logs)");
		process.exit(1);
	}

	if (status.running && status.pid !== process.pid) {
		console.log(`Viewer already running: pid ${status.pid} at ${viewerUrl(status)}`);
		if (flags.open) openBrowser(viewerUrl(status));
		return;
	}

	const viewer = createViewerServer({ config });
	const info = await viewer.start();
	console.log(`Theatron viewer: ${info.url}`);
	// The authenticated URL (?token= cookie bootstrap) works in BOTH localhost and
	// remote mode: --open/--status always use it so mutations work seamlessly.
	console.log(`Authenticated URL: ${info.authenticatedUrl}`);
	if (flags.open) openBrowser(info.authenticatedUrl);
	console.log("Press Ctrl-C to stop.");

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		try {
			await viewer.stop();
		} catch {
			/* ignore */
		}
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	// Keep the event loop alive.
	setInterval(() => {}, 1 << 30);
}

/** Authenticated URL for a running viewer (always includes the token when present). */
function viewerUrl(status) {
	return status?.token ? `${status.url}/?token=${encodeURIComponent(status.token)}` : status?.url;
}

function openBrowser(url) {
	const opener = process.platform === "darwin" ? "/usr/bin/open" : undefined;
	if (opener && existsSync(opener)) {
		spawnSync(opener, [url], { stdio: "ignore" });
	} else {
		console.log(`Open in browser: ${url}`);
	}
}

/**
 * Sub-lines printed under a run row in `choregos ls` (reasons, worktree/branch,
 * orchestrator liveness, jump commands). Exported for direct testing.
 */
export function formatRunDetails(run, configOrSocket) {
	const lines = [];
	for (const reason of run.reasons ?? []) lines.push(`             └─ ${reason}`);
	if (run.workspace?.isolated && run.workspace.worktreePath) {
		lines.push(
			`             worktree: ${run.workspace.branch ?? "?"} @ ${run.workspace.worktreePath}${run.workspace.removedAt ? ` (removed ${run.workspace.removedAt})` : run.workspace.exists ? "" : " (MISSING)"}${run.workspace.prBaseBranch ? ` -> PR base ${run.workspace.prBaseBranch}` : ""}`,
		);
	} else if (run.workspace?.reason) {
		lines.push(`             workspace: in-place (${run.workspace.reason})`);
	}
	if (run.orchestrator?.tmuxSession) {
		lines.push(
			`             orchestrator: ${run.orchestrator.tmuxSession} (${run.orchestratorAlive ? "live" : "DEAD"})`,
		);
	}
	if (run.primaryTmuxTarget) {
		lines.push(`             jump: ${formatAttachCommand(run.primaryTmuxTarget, configOrSocket)}`);
	}
	if (run.secondaryTmuxTarget) {
		lines.push(`             jump (orch): ${formatAttachCommand(run.secondaryTmuxTarget, configOrSocket)}`);
	}
	return lines;
}

/**
 * Format the complete `choregos ls` output (non-JSON mode).
 * @param {Object} snapshot - discovery snapshot from discoverWorkflows()
 * @param {Object|string} config - config object or socket name
 * @returns {string[]} array of output lines
 */
export function formatLsOutput(snapshot, config) {
	const socketArg = config ?? snapshot?.tmuxSocket;
	const runs = snapshot?.runs ?? [];
	const unlinked = snapshot?.unlinkedSessions ?? [];

	if (!runs.length && !unlinked.length) {
		return [`No workflow runs found under ${snapshot?.runsDir ?? ""}.`.trimEnd()];
	}

	const pad = (s, n) => String(s).padEnd(n);
	const lines = [`${pad("HEALTH", 12)} ${pad("PHASE", 22)} ${pad("RUN", 22)} ${pad("PROJECT", 28)} TASK`];

	for (const run of runs) {
		const health = String(run.health ?? "").toUpperCase();
		lines.push(
			`${pad(health, 12)} ${pad(run.phase, 22)} ${pad(run.runId, 22)} ${pad(run.projectKey, 28)} ${String(run.task ?? "").slice(0, 80)}`,
		);
		for (const line of formatRunDetails(run, socketArg)) lines.push(line);
	}

	if (unlinked.length) {
		lines.push("");
		lines.push("Unlinked workflow tmux sessions:");
		for (const s of unlinked) {
			lines.push(`  - ${s.name}${s.wfRole ? ` (role=${s.wfRole})` : ""}${s.live ? " [live]" : " [dead]"}`);
			lines.push(`    jump: ${formatAttachCommand(s.name, socketArg)}`);
		}
	}

	return lines;
}

async function cmdLs(argv) {
	const { flags } = parseFlags(argv, [{ key: "json", flag: "--json", boolean: true }]);
	const { config } = await loadConfig(process.cwd(), false);
	const snapshot = await discoverWorkflows({ config });
	if (flags.json) {
		console.log(JSON.stringify(snapshot, null, 2));
		return;
	}
	for (const line of formatLsOutput(snapshot, config)) {
		console.log(line);
	}
}

export async function cliMain(argv = process.argv.slice(2)) {
	const [command, ...rest] = argv;
	if (!command || command === "help" || command === "--help" || command === "-h") {
		printHelp();
		return;
	}
	if (command === "resume") return cmdResume(rest);
	if (command === "ui") return cmdUi(rest);
	if (command === "ls") return cmdLs(rest);
	return cmdStart(argv);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === resolve(THIS_DIR, "cli.mjs")) {
	cliMain().catch((error) => {
		console.error(`choregos: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	});
}
