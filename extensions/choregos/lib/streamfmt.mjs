#!/usr/bin/env node
/**
 * Human-readable progress formatter for workflow agent steps.
 *
 * Reads raw agent stdout on stdin (pi JSONL events or a single agy JSON result),
 * tees the raw bytes to --raw, and writes concise progress lines to stdout (shown
 * in the tmux window) and --pretty (read by the orchestrator for progress updates).
 */
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
function arg(name, fallback) {
	const i = args.indexOf(name);
	return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const rawPath = arg("--raw", null);
const prettyPath = arg("--pretty", null);
const rawStream = rawPath ? fs.createWriteStream(rawPath, { flags: "a" }) : null;
const prettyStream = prettyPath ? fs.createWriteStream(prettyPath, { flags: "a" }) : null;

function truncate(text, max) {
	const s = String(text ?? "");
	if (s.length <= max) return s;
	return `${s.slice(0, max)}… (+${s.length - max} chars)`;
}

function out(line) {
	process.stdout.write(`${line}\n`);
	if (prettyStream) prettyStream.write(`${line}\n`);
}

function textOfMessage(message) {
	if (!message) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

let agyRaw = "";
let sawPiEvent = false;
let piAssistantTurns = 0;

function handlePiEvent(ev) {
	if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return false;
	sawPiEvent = true;
	switch (ev.type) {
		case "tool_execution_start": {
			const argsPreview = truncate(JSON.stringify(ev.args ?? {}), 180);
			out(`→ ${ev.toolName}${argsPreview && argsPreview !== "{}" ? ` ${argsPreview}` : ""}`);
			break;
		}
		case "tool_execution_end": {
			const dur = typeof ev.durationMs === "number" ? ` ${(ev.durationMs / 1000).toFixed(1)}s` : "";
			out(`  ↳ ${ev.isError ? "ERROR" : "ok"}${dur}`);
			break;
		}
		case "message_end": {
			const msg = ev.message;
			if (msg && msg.role === "assistant") {
				piAssistantTurns += 1;
				const text = textOfMessage(msg).trim();
				if (text) out(`[assistant #${piAssistantTurns}] ${truncate(text, 900)}`);
				if (msg.stopReason === "error") out(`[error] ${truncate(msg.errorMessage || "assistant error", 400)}`);
			}
			break;
		}
		case "agent_settled": {
			out(`[settled] aborted=${Boolean(ev.aborted)}`);
			break;
		}
		case "auto_compaction_start":
		case "compaction_start": {
			out("[compact] context compaction started");
			break;
		}
		default:
			break;
	}
	return true;
}

function handleAgy(obj) {
	if (!obj || typeof obj !== "object" || !("conversation_id" in obj || "status" in obj)) return false;
	// agy --output-format json: one JSON object, no "type" field.
	sawPiEvent = true;
	const status = obj.status ?? "?";
	out(`[agy] status=${status} duration=${obj.duration_seconds ?? "?"}s turns=${obj.num_turns ?? "?"}`);
	if (Array.isArray(obj.denied_actions) && obj.denied_actions.length > 0) {
		const names = obj.denied_actions.map((a) => a.display_name || a.action || "?").join(", ");
		out(`[agy] WARNING denied actions: ${names}`);
	}
	if (obj.structured_output !== undefined) {
		out(`[agy] structured output: ${truncate(JSON.stringify(obj.structured_output), 1200)}`);
	} else if (typeof obj.response === "string" && obj.response.trim()) {
		out(`[agy] response: ${truncate(obj.response.trim(), 1200)}`);
	}
	return true;
}

/**
 * agy --output-format stream-json: NDJSON events
 *   {"event":"init","conversation_id":...,"init":{...}}
 *   {"event":"step_update","step_update":{"state":"ACTIVE|DONE",...}}
 *   {"event":"result","result":{conversation_id,status,response,structured_output,usage,...}}
 */
function handleAgyStreamEvent(obj) {
	if (!obj || typeof obj !== "object" || typeof obj.event !== "string") return false;
	sawPiEvent = true;
	switch (obj.event) {
		case "init": {
			const init = obj.init ?? {};
			out(
				`[agy] init model=${init.model ?? "?"} cwd=${init.cwd ?? "?"} permission_mode=${init.permission_mode ?? "?"}`,
			);
			break;
		}
		case "step_update": {
			const su = obj.step_update ?? {};
			const state = su.state === "DONE" ? "done" : "active";
			const label = su.tool_name || su.step_type || "step";
			const dur = typeof su.duration_seconds === "number" ? ` ${su.duration_seconds.toFixed(1)}s` : "";
			let detail = "";
			if (su.tool_info?.name) detail = ` ${truncate(JSON.stringify(su.tool_info.parameters ?? {}), 160)}`;
			else if (typeof su.text_delta === "string" && su.text_delta.trim())
				detail = ` ${truncate(su.text_delta.trim(), 200)}`;
			out(`[agy] ${state} ${label}${dur}${detail}`);
			break;
		}
		case "result": {
			const r = obj.result ?? {};
			out(`[agy] status=${r.status ?? "?"} duration=${r.duration_seconds ?? "?"}s turns=${r.num_turns ?? "?"}`);
			if (r.error) out(`[agy] error: ${truncate(String(r.error), 400)}`);
			if (r.structured_output !== undefined) {
				out(`[agy] structured output: ${truncate(JSON.stringify(r.structured_output), 1200)}`);
			}
			if (typeof r.response === "string" && r.response.trim()) {
				out(`[agy] response: ${truncate(r.response.trim(), 1200)}`);
			}
			break;
		}
		default:
			out(`[agy] ${obj.event}`);
			break;
	}
	return true;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (rawStream) rawStream.write(`${line}\n`);
	agyRaw += `${line}\n`;
	const trimmed = line.trim();
	if (!trimmed) return;
	let parsed;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		out(`[raw] ${truncate(trimmed, 300)}`);
		return;
	}
	if (handlePiEvent(parsed)) {
		agyRaw = "";
		return;
	}
	if (handleAgyStreamEvent(parsed)) {
		agyRaw = "";
		return;
	}
	if (handleAgy(parsed)) {
		agyRaw = "";
	}
});

rl.on("close", () => {
	if (!sawPiEvent && agyRaw.trim()) {
		// Maybe pretty-printed multi-line JSON (agy). Try parsing the whole buffer.
		try {
			const obj = JSON.parse(agyRaw.trim());
			if (!handleAgy(obj)) out(`[raw] ${truncate(agyRaw.trim(), 600)}`);
		} catch {
			out(`[raw] ${truncate(agyRaw.trim(), 600)}`);
		}
	}
	out("[stream] end");
	if (rawStream) rawStream.end();
	if (prettyStream) prettyStream.end();
});
