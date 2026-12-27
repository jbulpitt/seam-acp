#!/usr/bin/env node
// A minimal ACP agent for restart tests. "long job" never finishes; any
// prompt containing "continue" finishes with "resumed ok". Its pid goes to
// $FAKE_AGENT_PIDS so a test can kill it like a host shutdown would.
import fs from "node:fs";
if (process.env.FAKE_AGENT_PIDS) fs.appendFileSync(process.env.FAKE_AGENT_PIDS, `${process.pid}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let buffer = "";
let clientReply;
let formReplyPending = false;
let currentModeId = "agent";
let fast = "off";
const fastOption = () => process.env.FAKE_AGENT_FAST ? [{
  id: "fast", name: "Fast", type: "select", currentValue: fast,
  options: ["off", "on"].map(value => ({ value, name: value })),
}] : [];
// As `claude-agent-acp` does, a loaded session is back in its last prompt's mode.
const modeFile = () => `${process.env.FAKE_AGENT_REQUESTS}.mode`;
const modes = () => process.env.FAKE_AGENT_CLAUDE_MODES ? { modes: { currentModeId,
  availableModes: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].map(id => ({ id, name: id })) } }
  : process.env.FAKE_AGENT_REQUIRE_MODE || process.env.FAKE_AGENT_STRICT_MODES ? { modes: { currentModeId, availableModes: [
  { id: "agent", name: "Auto review" }, { id: "agent-full-access", name: "Full access" },
] } } : {};
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method && process.env.FAKE_AGENT_REQUESTS) {
      fs.appendFileSync(process.env.FAKE_AGENT_REQUESTS, `${JSON.stringify({ pid: process.pid, method: message.method, params: message.params })}\n`);
    }
    if (message.id === "fixture-client-reply" && "result" in message && clientReply) {
      clientReply(); clientReply = undefined; continue;
    }
    if (message.id === "fixture-form-reply" && "result" in message) {
      fs.appendFileSync(process.env.FAKE_AGENT_REQUESTS, `${JSON.stringify({ pid: process.pid, method: "elicitation/response", params: message.result })}\n`);
      if (clientReply) { clientReply(); clientReply = undefined; }
      formReplyPending = false;
      continue;
    }
    if (message.method === "session/cancel" && formReplyPending) {
      send({ method: "$/cancel_request", params: { requestId: "fixture-form-reply" } });
      continue;
    }
    const update = (text) => send({ method: "session/update", params: { sessionId: message.params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    if (message.method === "initialize") {
      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (message.method === "session/new") {
      // One-shot sign-in refusal at session start, for staging a switch that cannot happen yet.
      if (process.env.FAKE_AGENT_NEW_AUTH_FAILURE && fs.existsSync(process.env.FAKE_AGENT_NEW_AUTH_FAILURE)) {
        fs.unlinkSync(process.env.FAKE_AGENT_NEW_AUTH_FAILURE);
        send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
        continue;
      }
      currentModeId = process.env.FAKE_AGENT_CLAUDE_MODES ? "default" : "agent";
      // A UUID, as Claude's classifier reads no other id.
      const sessionId = process.env.FAKE_AGENT_FORGETS_UNPROMPTED
        ? `00000000-0000-4000-8000-${String(process.pid).padStart(12, "0")}`
        : process.env.FAKE_AGENT_NEW_SESSION_ID ?? "s1";
      const reply = () => send({ id: message.id, result: { sessionId, ...modes(), ...(process.env.FAKE_AGENT_FAST ? { configOptions: fastOption() } : {}) } });
      if (process.env.FAKE_AGENT_NEW_GATE && !fs.existsSync(process.env.FAKE_AGENT_NEW_GATE)) {
        const timer = setInterval(() => {
          if (fs.existsSync(process.env.FAKE_AGENT_NEW_GATE)) { clearInterval(timer); reply(); }
        }, 20);
      } else reply();
    } else if (message.method === "session/load") {
      if (process.env.FAKE_AGENT_WRITER_LOCK) {
        let writer;
        try { writer = JSON.parse(fs.readFileSync(process.env.FAKE_AGENT_WRITER_LOCK, "utf8")); } catch {}
        let alive = false;
        if (writer && writer.pid !== process.pid) {
          try { process.kill(writer.pid, 0); alive = true; } catch {}
        }
        if (alive && writer.session === message.params.sessionId) {
          send({ id: message.id, error: { code: -32603, message: "Internal error", data: {
            details: `thread ${message.params.sessionId} already has an active writer`,
          } } });
          continue;
        }
        fs.writeFileSync(process.env.FAKE_AGENT_WRITER_LOCK, JSON.stringify({ pid: process.pid, session: message.params.sessionId }));
      }
      // claude-agent-acp's "not found", sent for a missing conversation and for an early Claude exit;
      // or codex-acp 2.17.0's for a missing conversation.
      if (process.env.FAKE_AGENT_NOT_FOUND === message.params.sessionId) {
        const id = message.params.sessionId;
        // Copilot names the session in the message; "another" names one it was not asked for.
        const named = process.env.FAKE_AGENT_NOT_FOUND_COPILOT === "another"
          ? "99999999-2222-4333-8444-555555555555" : id;
        send({ id: message.id, error: process.env.FAKE_AGENT_NOT_FOUND_COPILOT
          ? { code: -32002, message: `Resource not found: Session ${named} not found`,
            data: { uri: `Session ${named} not found` } }
          : process.env.FAKE_AGENT_NOT_FOUND_CODEX
          ? { code: -32002, message: `Session not found: ${id}`, data: { sessionId: id } }
          : process.env.FAKE_AGENT_NOT_FOUND_OLD
          ? { code: -32002, message: `Resource not found: ${id}`, data: { uri: id } }
          : { code: -32002, message: "Resource not found", data: { sessionId: id } } });
        continue;
      }
      // As Claude, Codex and Copilot do, keep no conversation for a session that never had a prompt.
      const unprompted = () => message.params.sessionId.startsWith("00000000-0000-4000-8000-")
        && !fs.readFileSync(process.env.FAKE_AGENT_REQUESTS, "utf8").trim().split("\n").map((row) => JSON.parse(row))
          .some((row) => row.method === "session/prompt" && row.params.sessionId === message.params.sessionId);
      const forgotten = process.env.FAKE_AGENT_FORGETS_UNPROMPTED && unprompted();
      if (forgotten && process.env.FAKE_AGENT_FORGETS_UNPROMPTED === "claude") {
        const id = message.params.sessionId;
        send({ id: message.id, error: { code: -32002, message: `Resource not found: ${id}`, data: { uri: id } } });
        continue;
      }
      if (forgotten && process.env.FAKE_AGENT_FORGETS_UNPROMPTED === "copilot") {
        const gone = `Session ${message.params.sessionId} not found`;
        send({ id: message.id, error: { code: -32002, message: `Resource not found: ${gone}`, data: { uri: gone } } });
        continue;
      }
      if (process.env.FAKE_AGENT_MISSING_SESSION === message.params.sessionId || forgotten) {
        const details = `no rollout found for session ${message.params.sessionId}`;
        process.stderr.write(`${details}\n`);
        setTimeout(() => send({ id: message.id,
          error: { code: -32603, message: "Internal error", data: { details } } }), 20);
        continue;
      }
      if (process.env.FAKE_AGENT_SESSION_CWD && message.params.cwd !== process.env.FAKE_AGENT_SESSION_CWD) {
        // AGY's refusal of a conversation from another folder, as its adapter shapes it.
        const details = `AGY session ${message.params.sessionId} belongs to cwd ${process.env.FAKE_AGENT_SESSION_CWD}`;
        send({ id: message.id, error: { code: -32602, message: "Invalid params",
          data: { errorKind: "invalid_request", agentId: "codex", sourceKind: "session_cwd", details } } });
        continue;
      }
      if (process.env.FAKE_AGENT_LOAD_FAILURE && fs.existsSync(process.env.FAKE_AGENT_LOAD_FAILURE)) {
        process.stderr.write("native thread/resume failed: fixture load outage\n");
        setTimeout(() => send({ id: message.id,
          error: { code: -32603, message: "Internal error", data: { trace: "fixture-resume" } } }), 20);
        continue;
      }
      currentModeId = !process.env.FAKE_AGENT_CLAUDE_MODES ? "agent"
        : fs.existsSync(modeFile()) ? fs.readFileSync(modeFile(), "utf8") : "default";
      // A file, so a test can write the history after the first agent has gone.
      const history = process.env.FAKE_AGENT_HISTORY;
      if (history && fs.existsSync(history)) for (const entry of JSON.parse(fs.readFileSync(history, "utf8"))) {
        send({ method: "session/update", params: { sessionId: message.params.sessionId, update: entry } });
      } else update("replayed history");
      const reply = () => send({ id: message.id, result: { ...modes(), ...(process.env.FAKE_AGENT_FAST ? { configOptions: fastOption() } : {}) } });
      if (process.env.FAKE_AGENT_LOAD_GATE && !fs.existsSync(process.env.FAKE_AGENT_LOAD_GATE)) {
        const timer = setInterval(() => {
          if (fs.existsSync(process.env.FAKE_AGENT_LOAD_GATE)) { clearInterval(timer); reply(); }
        }, 20);
      } else reply();
    } else if (message.method === "session/status") {
      send(process.env.FAKE_AGENT_STATUS === "saved" ? { id: message.id, result: { status: "saved" } }
        : process.env.FAKE_AGENT_STATUS === "unsupported" ? { id: message.id,
          error: { code: -32601, message: '"Method not found": session/status', data: { method: "session/status" } } }
        : { id: message.id, error: { code: -32002, message: "Resource not found",
          data: { sessionId: message.params.sessionId } } });
    } else if (message.method === "session/set_mode") {
      const mode = message.params.modeId;
      const refusal = `${modeFile()}.reject`;
      if (process.env.FAKE_AGENT_STRICT_MODES && fs.existsSync(refusal) && fs.readFileSync(refusal, "utf8") === mode) {
        send({ id: message.id, error: { code: -32602, message: `fixture refused ${mode}` } });
      } else if ((process.env.FAKE_AGENT_CLAUDE_MODES || process.env.FAKE_AGENT_STRICT_MODES)
        && !modes().modes.availableModes.some(row => row.id === mode)) {
        send({ id: message.id, error: { code: -32602, message: `fixture does not offer ${mode}` } });
      } else {
        currentModeId = mode;
        send({ id: message.id, result: {} });
      }
    } else if (message.method === "session/set_config_option") {
      // A file, so a test can turn this on for a relaunched agent: it names the option to reject,
      // and optionally the error code.
      const file = process.env.FAKE_AGENT_REJECT_CONFIG;
      const [configId, code = "-32602"] = file && fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(" ") : [];
      const rejected = configId === message.params.configId;
      if (!rejected && process.env.FAKE_AGENT_FAST && message.params.configId === "fast") fast = message.params.value;
      if (rejected) fs.writeFileSync(`${file}.hit`, "rejected");
      send(rejected ? { id: message.id, error: { code: Number(code), message: "fixture rejected option" } }
        : { id: message.id, result: { configOptions: fastOption() } });
    } else if (message.method === "session/prompt") {
      const text = message.params.prompt.map((part) => part.text ?? "").join("");
      if (process.env.FAKE_AGENT_CLAUDE_MODES) {
        // As when the user approves a plan.
        if (text.includes("LEAVE-PLAN")) {
          currentModeId = "default";
          send({ method: "session/update", params: { sessionId: message.params.sessionId,
            update: { sessionUpdate: "current_mode_update", currentModeId } } });
        }
        fs.writeFileSync(modeFile(), currentModeId);
      }
      // A scripted turn: these reply chunks, then end_turn. A chunk without `messageId` is the CLI's own line.
      if (process.env.FAKE_AGENT_PROMPT_CHUNKS) {
        for (const { text, messageId } of JSON.parse(process.env.FAKE_AGENT_PROMPT_CHUNKS)) {
          send({ method: "session/update", params: { sessionId: message.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}) } } });
        }
        send({ id: message.id, result: { stopReason: "end_turn" } });
        continue;
      }
      if (process.env.FAKE_AGENT_FLAKY) {
        // One retryable failure. The continuation waits for the retry gate, then answers or fails for good.
        const { cliLine, fail, gate } = JSON.parse(process.env.FAKE_AGENT_FLAKY);
        const say = (chunk, messageId) => send({ method: "session/update", params: { sessionId: message.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk }, ...(messageId ? { messageId } : {}) } } });
        const refuse = (category, title, actions) => send({ id: message.id, error: { code: -32603, message: title,
          data: { sessionFailure: { id: "fixture:flaky", category, severity: "error", title, actions } } } });
        const end = () => send({ id: message.id, result: { stopReason: "end_turn" } });
        if (!text.includes("continue")) {
          // Copilot reports the same failure as a line of its own in the reply.
          if (cliLine) { say("Error: Failed to get response from the AI model; retried 5 times Last error: 500 flaky"); end(); }
          else refuse("service", "the provider is unavailable", ["retry"]);
          continue;
        }
        if (cliLine) say(cliLine);
        const timer = setInterval(() => {
          if (!fs.existsSync(gate)) return;
          clearInterval(timer);
          if (fail) refuse("request", fail, []);
          else { say("resumed ok", "reply"); end(); }
        }, 20);
        continue;
      }
      if (process.env.FAKE_AGENT_CONNECTION_FAILURE && fs.existsSync(process.env.FAKE_AGENT_CONNECTION_FAILURE)) {
        fs.unlinkSync(process.env.FAKE_AGENT_CONNECTION_FAILURE);
        const cause = 'Error running remote compact task: unexpected status 503 Service Unavailable: {"detail":"Unable to verify Daybreak Blue access. Please try again."}';
        send({ id: message.id, error: { code: -32603, message: cause, data: { sessionFailure: {
          id: "fixture-503", category: "connection", severity: "error", title: cause,
          actions: ["retry", "new_session"],
        } } } });
        continue;
      }
      if (process.env.FAKE_AGENT_AUTH_FAILURE && fs.existsSync(process.env.FAKE_AGENT_AUTH_FAILURE)) {
        fs.unlinkSync(process.env.FAKE_AGENT_AUTH_FAILURE);
        if (process.env.FAKE_AGENT_AUTH_OUTPUT_FIRST) update("partial work before the auth failure");
        if (process.env.FAKE_AGENT_AUTH_TOOL_FIRST) send({ method: "session/update", params: {
          sessionId: message.params.sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "fixture-auth-tool", title: "Fixture tool" } } });
        send({ id: message.id, error: process.env.FAKE_AGENT_AUTH_ERROR ? JSON.parse(process.env.FAKE_AGENT_AUTH_ERROR)
          : { code: -32000, message: "Authentication required" } });
        continue;
      }
      if (text.includes("continue") && !process.env.FAKE_AGENT_FINAL_TEXT) {
        if (process.env.FAKE_AGENT_REQUIRE_MODE && currentModeId !== process.env.FAKE_AGENT_REQUIRE_MODE) {
          send({ id: message.id, error: { code: -32000, message: "Codex mode lost on resume" } });
          continue;
        }
        const finish = () => {
          update("resumed ok");
          send({ id: message.id, result: { stopReason: "end_turn" } });
        };
        if (text.includes("form question")) {
          formReplyPending = true;
          clientReply = finish;
          send({ id: "fixture-form-reply", method: "elicitation/create", params: {
            mode: "form", sessionId: message.params.sessionId, message: "Continue this work?",
            requestedSchema: { type: "object", properties: { proceed: { type: "boolean" } }, required: ["proceed"] },
          } });
        } else if (text.includes("client reply")) {
          clientReply = finish;
          send({ id: "fixture-client-reply", method: "session/request_permission", params: {
            sessionId: message.params.sessionId, toolCall: { toolCallId: "fixture-call", title: "Fixture" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          } });
        } else finish();
      } else {
        if (process.env.FAKE_AGENT_RETRY) {
          // A provider retry as codex-acp reports it: silent until the retry gate opens.
          const { warning, later, fail, signIn, afterEnd, gate } = JSON.parse(process.env.FAKE_AGENT_RETRY);
          const failure = (fields) => ({ id: "fixture:error", revision: 1, category: "service", severity: "warning",
            actions: [], ...fields });
          const warn = (fields) => send({ method: "session/update", params: { sessionId: message.params.sessionId,
            update: { sessionUpdate: "session_info_update", _meta: { jetbrains: { air: { version: 1, sessionFailure: failure(fields) } } } } } });
          // `afterEnd` ends the turn first, then sends the retry warning and, well after it, the later one.
          if (afterEnd) { update("done"); send({ id: message.id, result: { stopReason: "end_turn" } }); }
          else warn(warning);
          const retry = setInterval(() => {
            if (!fs.existsSync(gate)) return;
            clearInterval(retry);
            if (afterEnd) { warn(warning); setTimeout(() => warn(later), 3000); return; }
            if (later) warn(later);
            if (fail) send({ id: message.id, error: { code: -32603, message: fail, data: { sessionFailure:
              failure({ severity: "error", title: fail,
                ...(signIn ? { category: "access", actions: ["login"] } : { category: "request" }) }) } } });
            else update("working again");
          }, 20);
        } else update("working on it");
        if (process.env.FAKE_AGENT_PROMPT_GATE) {
          const timer = setInterval(() => {
            if (!fs.existsSync(process.env.FAKE_AGENT_PROMPT_GATE)) return;
            clearInterval(timer);
            update(process.env.FAKE_AGENT_FINAL_TEXT ?? "ORIGINAL_FINISHED");
            send({ id: message.id, result: { stopReason: "end_turn" } });
          }, 20);
        }
      }
    }
  }
});
// If a test kills the adapter parent, no one can release its fixture gates.
process.stdin.once("end", () => process.exit(0));
