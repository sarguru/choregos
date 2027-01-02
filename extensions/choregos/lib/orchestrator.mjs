/**
 * Detached, resumable orchestrator engine for the choregos.
 *
 * Pure ESM (zero dependencies) so both the Pi extension (via jiti) and the
 * standalone web viewer / CLI execute identical code:
 *   - spawnDetachedOrchestrator(): launch a fully detached interactive pi
 *     orchestrator in its own tmux session (orch-<runId>), independent of the
 *     launcher process.
 *   - resumeOrchestrator(): revive a dead/missing orchestrator (respawn-pane
 *     or fresh session), optionally resuming the exact prior pi conversation.
 *   - recoverRunOnDisk() / abortRunOnDisk(): shared atomic state transitions
 *     used by lib/workflow.ts and web/server.mjs.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findBinary } from "./config-core.mjs";
import {
	isProcessAlive,
	isSafeRunId,
	loadState,
	nowIso,
	recordHistory,
	sanitizeTmuxName,
	saveState,
} from "./state-core.mjs";
import {
	formatAttachCommand,
	hasSession,
	isValidPane,
	isValidSession,
	isValidWindow,
	killProcessGroup,
	killSession,
	killWindow,
	paneStatus,
	resolveTmuxBin,
	tagTmuxSession,
	tmuxRun,
	windowBelongsToSession,
} from "./tmux.mjs";
import { removeRunWorktree } from "./worktree.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const EXTENSION_DIR = resolve(THIS_DIR, "..");
export const ORCHESTRATOR_PROMPT_PATH = join(EXTENSION_DIR, "orchestrator-prompt.md");

const EXTRA_BIN_DIRS = [
	join(homedir(), ".pi/agent/bin"),
	join(homedir(), ".local/bin"),
	"/opt/homebrew/bin",
	"/usr/local/bin",
];

export function dedupedPath() {
	const seen = new Set();
	const out = [];
	for (const dir of [...(process.env.PATH ?? "").split(":"), ...EXTRA_BIN_DIRS]) {
		if (!dir || seen.has(dir)) continue;
		seen.add(dir);
		out.push(dir);
	}
	return out.join(":");
}

function shQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function orchestratorDir(runDir) {
	return resolve(runDir, "orchestrator");
}

function orchestratorSessionName(config, runId) {
	const prefix = config?.tmux?.orchestratorPrefix || "orch";
	// Sanitize exactly like createRun() (lib/state-core.mjs) so the spawned tmux
	// session name always matches the recorded state.orchestrator.tmuxSession.
	return sanitizeTmuxName(`${prefix}-${runId}`);
}

function resolvePiBin(config) {
	return config?.piBin || process.env.PI_BIN || findBinary("pi") || resolve(homedir(), ".pi/agent/bin/pi");
}

function orchestratorModel(config, override) {
	return (
		override ||
		config?.roles?.orchestrator?.model ||
		process.env.WF_ORCHESTRATOR_MODEL ||
		"deepseek-direct/deepseek-flash"
	);
}

function piExtraArgs(config) {
	const role = config?.roles?.orchestrator ?? {};
	const args = [];
	if (role.thinking) args.push("--thinking", String(role.thinking));
	for (const extra of role.extraArgs ?? []) args.push(String(extra));
	return args;
}

async function readPidFile(path) {
	try {
		const pid = Number.parseInt((await readFile(path, "utf8")).trim(), 10);
		return Number.isFinite(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Query the live pane PID for a tmux window id (@N), scoped to its session. */
function panePid(config, windowId, expectedSession) {
	const status = paneStatus(config, windowId, expectedSession);
	return status?.panePid;
}

/** Find the first DEAD pane in a session (under remain-on-exit). */
function findDeadPaneInSession(config, session) {
	if (!isValidSession(session)) return undefined;
	const res = tmuxRun(config, ["list-panes", "-t", `=${session}`, "-F", "#{pane_id}\t#{pane_dead}"]);
	if (res.status !== 0) return undefined;
	for (const line of res.stdout.split("\n")) {
		const [paneId, paneDead] = line.split("\t");
		if (paneId && paneDead === "1") return paneId;
	}
	return undefined;
}

/** Locate the window id owning a pane id (%M) within a session. */
function locatePane(config, paneId) {
	if (!isValidPane(paneId)) return undefined;
	const res = tmuxRun(config, ["list-panes", "-a", "-F", "#{session_name}\t#{window_id}\t#{pane_id}"]);
	if (res.status !== 0) return undefined;
	for (const line of res.stdout.split("\n")) {
		const [sessionName, windowId, pid] = line.split("\t");
		if (pid === paneId) return { sessionName, windowId };
	}
	return undefined;
}

function buildOrchestratorScript({
	runDir,
	runId,
	orchSession,
	promptFile,
	piBin,
	model,
	sessionId,
	sessionDir,
	extraArgs,
}) {
	const orchDir = orchestratorDir(runDir);
	return `#!/bin/bash
# Detached choregos orchestrator (run ${runId}).
# Unset any leaked subagent/launcher vars so this session starts clean.
unset PI_WORKFLOW_WORKER_CYCLE PI_WORKFLOW_CONFIG_JSON PI_WORKFLOW_TMUX_SESSION
export PATH=${shQuote(dedupedPath())}
export PI_WORKFLOW_ROLE=orchestrator
export PI_WORKFLOW_DETACHED=1
export PI_WORKFLOW_RUN_ID=${shQuote(runId)}
export PI_WORKFLOW_RUN_DIR=${shQuote(runDir)}
export PI_WORKFLOW_ORCH_SESSION=${shQuote(orchSession ?? "")}
echo $$ > ${shQuote(join(orchDir, "orch.pid"))}
mkdir -p ${shQuote(sessionDir)}
exec ${shQuote(piBin)} --model ${shQuote(model)} --session-dir ${shQuote(sessionDir)} --session-id ${shQuote(sessionId)} --name ${shQuote(`choregos:${runId}`)}${extraArgs.map((a) => ` ${shQuote(a)}`).join("")} --append-system-prompt ${shQuote(ORCHESTRATOR_PROMPT_PATH)} -- "$(cat ${shQuote(promptFile)})"
`;
}

/**
 * Spawn a fully detached interactive pi orchestrator for an existing run.
 * The tmux server daemonizes the session PTY in its own process tree, so the
 * orchestrator inherits zero file descriptors, pipes, or TTYs from the caller.
 */
export async function spawnDetachedOrchestrator({
	config,
	cwd,
	runDir,
	state,
	model: modelOverride,
	sessionNameOverride,
	hints,
} = {}) {
	if (!state || !isSafeRunId(state.runId)) throw new Error("spawnDetachedOrchestrator: invalid run state");
	resolveTmuxBin(config); // throws clearly when tmux is unavailable (fail fast before any side effects)
	const orchDir = orchestratorDir(runDir);
	await mkdir(orchDir, { recursive: true });
	const sessionDir = join(orchDir, "pi-sessions");
	const orchSession =
		sessionNameOverride && isValidSession(sessionNameOverride)
			? sessionNameOverride
			: orchestratorSessionName(config, state.runId);
	const sessionId = `orch-${state.runId}`;
	const model = orchestratorModel(config, modelOverride);
	const piBin = resolvePiBin(config);

	const promptLines = [
		`You are resuming the orchestrated workflow run **${state.runId}** in detached mode.`,
		"",
		`Immediately call the \`workflow_start\` tool with:`,
		`- run_id: "${state.runId}"`,
		`- task: the task below (verbatim)`,
		...(hints && String(hints).trim() ? [`- hints: ${String(hints).trim()}`] : []),
		"",
		"This attaches to the pre-created run, runs the planner, and returns plan v1.",
		"After that, present the plan (spec + testing scenarios) to me and wait for my approval or feedback. Do not implement anything until I approve the plan.",
		"",
		"## Task",
		"",
		state.task,
		...(hints && String(hints).trim() ? ["", "## Hints / constraints", "", String(hints).trim()] : []),
		"",
	];
	const promptFile = join(orchDir, "initial-prompt.md");
	await writeFile(promptFile, promptLines.join("\n"), "utf8");

	const scriptFile = join(orchDir, "run.sh");
	await writeFile(
		scriptFile,
		buildOrchestratorScript({
			runDir,
			runId: state.runId,
			orchSession,
			promptFile,
			piBin,
			model,
			sessionId,
			sessionDir,
			extraArgs: piExtraArgs(config),
		}),
		"utf8",
	);
	await writeFile(join(orchDir, "run.sh.env"), `PI_WORKFLOW_DETACHED=1\nPI_WORKFLOW_RUN_ID=${state.runId}\n`, "utf8");
	await import("node:fs/promises").then(({ chmod }) => chmod(scriptFile, 0o755));

	const res = tmuxRun(config, [
		"new-session",
		"-d",
		"-s",
		orchSession,
		"-n",
		"orchestrator",
		"-c",
		cwd,
		"-P",
		"-F",
		"#{window_id}\t#{pane_id}",
		"bash",
		scriptFile,
		// Chain remain-on-exit INTO the same tmux invocation: a pane command that
		// exits immediately (e.g. a crashed orchestrator) would otherwise destroy the
		// only window — and with it the whole server — before a separate set-option
		// client call could apply the option (race, amplified under load).
		";",
		"set-option",
		"-w",
		"-t",
		orchSession,
		"remain-on-exit",
		"on",
	]);
	if (res.status !== 0) {
		throw new Error(
			`tmux new-session failed for orchestrator ${orchSession}: ${(res.stderr || res.error?.message || "unknown error").trim()}`,
		);
	}
	const [windowId, paneId] = (res.stdout || "").trim().split("\t");
	tagTmuxSession(config, orchSession, {
		"@wf_role": "orchestrator",
		"@wf_run_id": state.runId,
		"@wf_run_dir": runDir,
		"@wf_cwd": cwd,
		"@wf_model": model,
	});

	// Give run.sh a moment to write orch.pid; fall back to the live pane PID.
	// paneStatus is scoped to orchSession so a recycled @N window id can never
	// report (or adopt) a PID belonging to another session's pane.
	let pid;
	for (let i = 0; i < 20 && pid === undefined; i++) {
		pid = (await readPidFile(join(orchDir, "orch.pid"))) ?? panePid(config, windowId, orchSession);
		if (pid === undefined) await new Promise((r) => setTimeout(r, 100));
	}

	state.orchestrator = {
		pid: pid ?? -1,
		tmuxSession: orchSession,
		tmuxWindowId: windowId,
		tmuxPaneId: paneId,
		sessionDir,
		sessionId,
		model,
		launchMode: "detached",
		startedAt: nowIso(),
		resumedCount: state.orchestrator?.resumedCount ?? 0,
	};
	await recordHistory(runDir, state, "orchestrator_spawned", `detached pi orchestrator in ${orchSession} (${model})`);
	await saveState(runDir, state);
	return {
		ok: true,
		orchestratorSession: orchSession,
		tmuxWindowId: windowId,
		tmuxPaneId: paneId,
		pid: pid ?? -1,
		model,
		attachCommand: formatAttachCommand(orchSession, config),
	};
}

/** Live orchestrator status for a run: pane alive OR recorded PID alive. */
export function orchestratorStatus(config, state) {
	const orch = state?.orchestrator;
	if (!orch) return { alive: false, reason: "no orchestrator metadata" };
	let paneAlive = false;
	let paneDead = null;
	if (orch.tmuxWindowId && isValidWindow(orch.tmuxWindowId)) {
		// Scope to the recorded orchestrator session: a recycled @N window id owned
		// by an unrelated personal session must never count as "alive".
		const status = paneStatus(config, orch.tmuxWindowId, orch.tmuxSession);
		if (status) {
			paneAlive = !status.paneDead;
			paneDead = status.paneDead;
		}
	}
	const pidAlive = isProcessAlive(orch.pid);
	// When tmux has a verdict on the recorded pane (paneDead !== null) it is
	// DECISIVE: OS pids get reused by unrelated processes under load, so a
	// recycled pid must never report a verifiably dead orchestrator pane as
	// alive. The pid check remains the signal when no pane verdict exists.
	return {
		alive: paneDead === null ? pidAlive : paneAlive,
		paneAlive,
		paneDead,
		pidAlive,
		pid: orch.pid,
		tmuxSession: orch.tmuxSession,
	};
}

/**
 * Resume (or restart) a dead orchestrator for a run.
 * mode "resume" reopens the exact prior pi conversation; "fresh" starts a clean
 * one anchored on persisted run artifacts.
 */
export async function resumeOrchestrator({
	config,
	runDir,
	mode = "resume",
	recoverStep = false,
	forceKillStep = false,
	forceRestart = false,
	modelOverride,
} = {}) {
	if (!runDir || !existsSync(join(runDir, "state.json"))) {
		return { ok: false, error: `No workflow run found at ${runDir ?? "?"}` };
	}
	const state = await loadState(runDir);
	if (state.phase === "done" || state.phase === "aborted") {
		return { ok: false, error: `Cannot resume run ${state.runId}: phase is "${state.phase}" (terminal).` };
	}
	if (mode !== "resume" && mode !== "fresh") {
		return { ok: false, error: `Invalid resume mode "${mode}" (use "resume" or "fresh").` };
	}

	const status = orchestratorStatus(config, state);
	if (status.alive && !forceRestart) {
		return {
			ok: false,
			error: `Orchestrator is already running in ${state.orchestrator?.tmuxSession ?? "its tmux session"}. Use forceRestart to restart it anyway.`,
		};
	}
	if (status.alive && forceRestart) {
		// Terminate the orchestrator process group first (children can survive a
		// tmux kill-session SIGHUP), then tear the session down.
		killProcessGroup(join(orchestratorDir(runDir), "orch.pid"));
		if (state.orchestrator?.tmuxSession && isValidSession(state.orchestrator.tmuxSession)) {
			killSession(config, state.orchestrator.tmuxSession);
		}
		if (isProcessAlive(state.orchestrator?.pid)) {
			try {
				process.kill(state.orchestrator.pid, "SIGTERM");
			} catch {
				/* ignore */
			}
		}
		await new Promise((r) => setTimeout(r, 300));
	}

	if (recoverStep === true && ["planning", "implementing", "auditing"].includes(state.phase)) {
		const recovered = await recoverRunOnDisk({ config, runDir, forceKillStep });
		if (!recovered.ok) return { ok: false, error: `Step recovery failed: ${recovered.error}` };
		// Reload so the resume prompt reflects the recovered phase/activeStep and
		// the final saveState() below does not clobber the recovery transition.
		Object.assign(state, await loadState(runDir));
	}

	const orchDir = orchestratorDir(runDir);
	await mkdir(orchDir, { recursive: true });
	const sessionDir = join(orchDir, "pi-sessions");
	const resumedCount = (state.orchestrator?.resumedCount ?? 0) + 1;
	const sessionId = mode === "resume" ? `orch-${state.runId}` : `orch-${state.runId}-r${resumedCount}`;
	const model = orchestratorModel(config, modelOverride);
	const piBin = resolvePiBin(config);

	const resumePromptLines = [
		`You are the orchestrator of workflow run **${state.runId}**, ${mode === "resume" ? "resuming your previous conversation" : "starting a fresh conversation"} after ${status.alive ? "a forced restart" : "the previous orchestrator exited or became unreachable"}.`,
		"",
		`Current persisted phase: **${state.phase}**`,
		state.activeStep
			? `There is an active subagent step: ${state.activeStep.roleName} (${state.activeStep.stepId}) in window ${state.activeStep.tmuxWindow ?? state.activeStep.tmuxWindowId ?? "?"}.`
			: "No active subagent step is recorded.",
		"",
		`FIRST call \`workflow_status\` with run_id "${state.runId}" to reload the persisted state, then continue driving the workflow from that phase:`,
		"- awaiting_plan_approval -> present the plan and wait for my approval/feedback",
		"- approved / changes_requested -> workflow_implement, then workflow_audit",
		"- implemented -> workflow_audit",
		"- planning / implementing / auditing -> a step was interrupted; use workflow_recover if needed, then continue",
		'- done -> the auditor already APPROVED: commit inside the run\'s worktree with a clear "why" message (no Choregos-Run trailer), push the branch, and open a DRAFT pull request against the default branch. Do this automatically without asking me; never mark the PR ready or merge it (that is my job), and keep the worktree on disk.',
		"",
		"Never bypass loop limits or approve the plan on my behalf.",
	];
	const resumePromptFile = join(orchDir, "resume-prompt.md");
	await writeFile(resumePromptFile, resumePromptLines.join("\n"), "utf8");

	const resumeScriptFile = join(orchDir, "run-resume.sh");
	const orchSession =
		state.orchestrator?.tmuxSession && isValidSession(state.orchestrator.tmuxSession)
			? state.orchestrator.tmuxSession
			: orchestratorSessionName(config, state.runId);
	await writeFile(
		resumeScriptFile,
		buildOrchestratorScript({
			runDir,
			runId: state.runId,
			orchSession,
			promptFile: resumePromptFile,
			piBin,
			model,
			sessionId,
			sessionDir,
			extraArgs: piExtraArgs(config),
		}),
		"utf8",
	);
	await import("node:fs/promises").then(({ chmod }) => chmod(resumeScriptFile, 0o755));

	const cwd = state.cwd || process.cwd();
	let windowId;
	let paneId;
	// Delete any stale orch.pid BEFORE spawning so the pid read below can never
	// pick up the previous (dead) orchestrator's PID.
	await rm(join(orchDir, "orch.pid"), { force: true }).catch(() => {});
	const existingPane =
		state.orchestrator?.tmuxWindowId && isValidWindow(state.orchestrator.tmuxWindowId)
			? paneStatus(config, state.orchestrator.tmuxWindowId, state.orchestrator.tmuxSession)
			: undefined;
	const sessionExists = isValidSession(orchSession) && hasSession(config, orchSession);

	if (sessionExists) {
		// The orch session still exists. NEVER call `new-session` on an existing
		// session: respawn a dead pane in place, or (when no dead pane is recorded)
		// add a new window to the existing session.
		const targetPane = existingPane?.paneDead ? existingPane.paneId : findDeadPaneInSession(config, orchSession);
		if (targetPane) {
			const respawn = tmuxRun(config, ["respawn-pane", "-k", "-t", targetPane, "-c", cwd, "bash", resumeScriptFile]);
			if (respawn.status !== 0) {
				return { ok: false, error: `tmux respawn-pane failed: ${(respawn.stderr || "").trim()}` };
			}
			const loc = locatePane(config, targetPane);
			windowId = loc?.windowId;
			paneId = targetPane;
		} else {
			const created = tmuxRun(config, [
				"new-window",
				"-d",
				"-t",
				`=${orchSession}`,
				"-n",
				"orchestrator-resumed",
				"-c",
				cwd,
				"-P",
				"-F",
				"#{window_id}\t#{pane_id}",
				"bash",
				resumeScriptFile,
				// Chain remain-on-exit into the same invocation (see spawnDetachedOrchestrator).
				";",
				"set-option",
				"-w",
				"-t",
				orchSession,
				"remain-on-exit",
				"on",
			]);
			if (created.status !== 0) {
				return {
					ok: false,
					error: `tmux new-window failed for resumed orchestrator ${orchSession}: ${(created.stderr || "").trim()}`,
				};
			}
			[windowId, paneId] = (created.stdout || "").trim().split("\t");
		}
	} else {
		const created = tmuxRun(config, [
			"new-session",
			"-d",
			"-s",
			orchSession,
			"-n",
			"orchestrator",
			"-c",
			cwd,
			"-P",
			"-F",
			"#{window_id}\t#{pane_id}",
			"bash",
			resumeScriptFile,
			// Chain remain-on-exit into the same invocation (see spawnDetachedOrchestrator).
			";",
			"set-option",
			"-w",
			"-t",
			orchSession,
			"remain-on-exit",
			"on",
		]);
		if (created.status !== 0) {
			return {
				ok: false,
				error: `tmux new-session failed for resumed orchestrator ${orchSession}: ${(created.stderr || "").trim()}`,
			};
		}
		[windowId, paneId] = (created.stdout || "").trim().split("\t");
	}
	tagTmuxSession(config, orchSession, {
		"@wf_role": "orchestrator",
		"@wf_run_id": state.runId,
		"@wf_run_dir": runDir,
		"@wf_cwd": cwd,
		"@wf_model": model,
	});

	let pid;
	for (let i = 0; i < 20 && pid === undefined; i++) {
		pid = (await readPidFile(join(orchDir, "orch.pid"))) ?? panePid(config, windowId, orchSession);
		if (pid === undefined) await new Promise((r) => setTimeout(r, 100));
	}

	state.orchestrator = {
		...(state.orchestrator ?? {}),
		pid: pid ?? -1,
		tmuxSession: orchSession,
		tmuxWindowId: windowId,
		tmuxPaneId: paneId,
		sessionDir,
		sessionId,
		model,
		launchMode: "detached",
		startedAt: state.orchestrator?.startedAt ?? nowIso(),
		resumedCount,
		lastResumedAt: nowIso(),
	};
	await recordHistory(
		runDir,
		state,
		"orchestrator_resumed",
		`mode=${mode}, session-id=${sessionId}, resumedCount=${resumedCount}`,
	);
	await saveState(runDir, state);
	return {
		ok: true,
		runId: state.runId,
		orchestratorSession: orchSession,
		tmuxWindowId: windowId,
		tmuxPaneId: paneId,
		pid: pid ?? -1,
		resumedCount,
		sessionId,
		mode,
		attachCommand: formatAttachCommand(orchSession, config),
	};
}

/** Rollback map for recovering a stranded active phase. */
export function recoveryPhaseFor(state) {
	switch (state.phase) {
		case "planning":
			return state.planRevision === 0 ? "blocked" : "awaiting_plan_approval";
		case "implementing":
			return state.auditCycles > 0 ? "changes_requested" : "approved";
		case "auditing":
			return "implemented";
		default:
			return undefined;
	}
}

/**
 * Recover a run stranded in an active phase (planning/implementing/auditing)
 * after a crash. Refuses while the active step is still alive unless
 * forceKillStep terminates it first.
 */
export async function recoverRunOnDisk({ config, runDir, forceKillStep = false } = {}) {
	if (!runDir || !existsSync(join(runDir, "state.json"))) {
		return { ok: false, error: `No workflow run found at ${runDir ?? "?"}` };
	}
	const state = await loadState(runDir);
	const target = recoveryPhaseFor(state);
	if (!target) {
		return {
			ok: false,
			error: `Cannot recover run ${state.runId}: phase "${state.phase}" is not an active phase (planning/implementing/auditing).`,
		};
	}
	const active = state.activeStep;
	if (active && !forceKillStep) {
		let alive = false;
		if (active.tmuxWindowId && isValidWindow(active.tmuxWindowId)) {
			// Scope the pane lookup to the run's subagent tmux session: a recycled
			// @N window id owned by another (personal) session must never make the
			// step look alive.
			const expectedSession = active.tmuxSession ?? state.tmuxSession;
			const status = paneStatus(config, active.tmuxWindowId, expectedSession);
			alive = Boolean(status && !status.paneDead);
		}
		if (!alive) {
			const pidFile = join(active.stepDir, "step.pid");
			if (existsSync(pidFile)) {
				const pid = Number.parseInt((await readFile(pidFile, "utf8").catch(() => "")).trim(), 10);
				alive = isProcessAlive(pid);
			}
		}
		if (alive) {
			return {
				ok: false,
				error: `Active step "${active.stepId}" (${active.roleName}) is still running. Use forceKillStep=true to terminate it and recover.`,
			};
		}
	}
	if (active && forceKillStep) {
		killProcessGroup(join(active.stepDir, "step.pid"));
		// NEVER kill a bare @N window id: tmux recycles window ids across sessions,
		// so an unscoped kill-window could destroy an unrelated personal session's
		// window. Kill only after verifying the window belongs to this run's tmux
		// session, and always target it as <session>:<window>.
		const stepSession = active.tmuxSession ?? state.tmuxSession;
		if (
			active.tmuxWindowId &&
			stepSession &&
			isValidSession(stepSession) &&
			windowBelongsToSession(config, stepSession, active.tmuxWindowId)
		) {
			killWindow(config, `${stepSession}:${active.tmuxWindowId}`);
		}
	}
	const previousPhase = state.phase;
	state.phase = target;
	state.activeStep = null;
	await recordHistory(
		runDir,
		state,
		"phase_recovered",
		`${previousPhase} -> ${target}${forceKillStep && active ? ` (killed step ${active.stepId})` : ""}`,
	);
	await saveState(runDir, state);
	return { ok: true, runDir, state, recoveredFrom: previousPhase, phase: target };
}

/**
 * Abort a run on disk. Default scope kills the subagent tmux session
 * (cg-<runId>) but keeps the orchestrator (orch-<runId>) so the user can
 * inspect/continue; killOrchestrator=true terminates both.
 */
export async function abortRunOnDisk({
	config,
	runDir,
	killTmux = true,
	killOrchestrator = false,
	removeWorktree: removeWorktreeFlag,
} = {}) {
	if (!runDir || !existsSync(join(runDir, "state.json"))) {
		return { ok: false, error: `No workflow run found at ${runDir ?? "?"}` };
	}
	const state = await loadState(runDir);
	// Allow worktree removal on already-aborted runs when explicitly requested.
	const allowCleanup = state.phase === "aborted" && removeWorktreeFlag === true;
	if (state.phase === "aborted" && !allowCleanup) {
		return { ok: true, runDir, state, alreadyAborted: true };
	}
	const activeStep = state.activeStep;
	// Re-aborting (only meaningful for the opt-in `removeWorktree` cleanup path) must
	// NEVER record a second `aborted` history entry.
	if (!allowCleanup) {
		state.phase = "aborted";
		state.blockedReason = state.blockedReason ?? "aborted by user";
		state.activeStep = null;
		await recordHistory(
			runDir,
			state,
			"aborted",
			`by user (killTmux=${killTmux}, killOrchestrator=${killOrchestrator})`,
		);
	}
	state.activeStep = null;
	await saveState(runDir, state);

	const killed = { tmux: false, orchestrator: false };
	// Terminate the active step's process group BEFORE tearing down tmux (children
	// can survive SIGHUP from kill-session/kill-window).
	if (killTmux && activeStep?.stepDir) {
		killProcessGroup(join(activeStep.stepDir, "step.pid"));
	}
	if (killTmux && state.tmuxSession && isValidSession(state.tmuxSession)) {
		killed.tmux = killSession(config, state.tmuxSession);
	}
	if (killOrchestrator) {
		const orchSession = state.orchestrator?.tmuxSession;
		if (orchSession && isValidSession(orchSession)) {
			killed.orchestrator = killSession(config, orchSession);
		} else if (isProcessAlive(state.orchestrator?.pid)) {
			try {
				process.kill(state.orchestrator.pid, "SIGTERM");
				killed.orchestrator = true;
			} catch {
				/* ignore */
			}
		}
	}

	// --- Worktree cleanup (opt-in; the git branch ref is always preserved) ---
	// true -> force, false -> never, omitted -> config.workspace.cleanupOnAbort.
	const policy =
		removeWorktreeFlag === true
			? "force"
			: removeWorktreeFlag === false
				? "never"
				: (config?.workspace?.cleanupOnAbort ?? "never");
	let worktree;
	try {
		const removed = removeRunWorktree({ config, state, force: removeWorktreeFlag === true, policy });
		if (removed.ok) {
			// Only log/skip when there IS a worktree; no_worktree means nothing to clean.
			if (removed.reason !== "no_worktree") {
				worktree = {
					removed: Boolean(removed.removed),
					skipped: Boolean(removed.skipped),
					...(removed.reason ? { reason: removed.reason } : {}),
				};
				await recordHistory(
					runDir,
					state,
					removed.removed ? "worktree_removed" : "worktree_kept",
					removed.removed
						? `${removed.worktreePath} (branch ${state.workspace?.branch ?? "?"} kept)`
						: `${removed.reason ?? "policy"}: ${state.workspace?.worktreePath ?? "?"}`,
				);
				// Persist state after recording worktree_kept so events.jsonl stays consistent.
				await saveState(runDir, state);
			}
		} else {
			worktree = { removed: false, error: removed.error };
			await recordHistory(runDir, state, "worktree_kept", `removal failed: ${removed.error}`);
			// Keep state.json consistent with events.jsonl after a removal failure.
			await saveState(runDir, state);
		}
	} catch (error) {
		worktree = { removed: false, error: error instanceof Error ? error.message : String(error) };
	}
	return { ok: true, runDir, state, killed, ...(worktree ? { worktree } : {}) };
}

export { orchestratorModel, orchestratorSessionName, resolvePiBin };
