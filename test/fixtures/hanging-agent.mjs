// Test fixture: an agent whose session/prompt never settles on
// its own — the "wedged leg" shape. A prompt POST is held open
// (no response) until the test POSTs a `test/release` RPC, which
// resolves every pending prompt with { stopReason: "end_turn" }.
//
// Used to exercise Voir's stale-claim abandonment: when the
// agent leg was unreachable across an outage, held prompt RPCs
// can never deliver their response, so Voir must not keep the
// session "busy" waiting for a settle that will never come.
//
//   session/new   → fresh session id (one per call)
//   session/prompt→ held forever, until test/release
//   test/release  → (notification) resolve all pending prompts
//   session/list   → fails the first LIST_FAIL_N times, then
//                    answers — a flaky leg that heals, so the
//                    bounded resync retry can be exercised.
//   session/load   → responds + replays recorded history, the
//                    way pi-acp replays its persisted sessions.
//
// Each prompt records the user turn in history (notified only on
// replay, never live — Voir adds the user message client-side)
// and emits one live agent chunk, so a hanging turn still has
// transcript evidence.
import readline from "node:readline";
import { randomUUID } from "node:crypto";

const LIST_FAIL_N = Number(process.env.HANGING_LIST_FAIL_N ?? 2);

const sessions = new Map(); // id → { cwd, createdAt, history: [] }
const pendingPrompts = []; // { id }
let listCalls = 0;

const rl = readline.createInterface({ input: process.stdin });
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const respond = (id, result) => write({ jsonrpc: "2.0", id, result });
const respondError = (id, code, message) =>
  write({ jsonrpc: "2.0", id, error: { code, message } });
const notify = (method, params) =>
  write({ jsonrpc: "2.0", method, params });

function replayHistory(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  for (const update of s.history) {
    notify("session/update", { sessionId, update });
  }
}

rl.on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = m;
  if (method === "ping") return;

  if (id === undefined) {
    if (method === "test/release") {
      const released = pendingPrompts.splice(0);
      for (const p of released) respond(p.id, { stopReason: "end_turn" });
    }
    return;
  }
  if (method === "initialize") {
    respond(id, {
      protocolVersion: 1,
      agentInfo: { name: "hanging-agent", version: "0.0.0" },
      agentCapabilities: {},
    });
    return;
  }
  if (method === "session/new") {
    const sessionId = randomUUID();
    sessions.set(sessionId, { cwd: params?.cwd, createdAt: Date.now(), history: [] });
    respond(id, { sessionId });
    return;
  }
  if (method === "session/prompt") {
    const { sessionId } = params ?? {};
    const s = sessions.get(sessionId);
    if (s) {
      const userText = (params.prompt ?? [])
        .map((c) => (c?.type === "text" ? c.text : ""))
        .filter(Boolean)
        .join(" ");
      // Recorded for replay only (like mock-acp: Voir adds the
      // live user message itself).
      s.history.push({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: userText },
      });
      // One live chunk so the turn has streaming evidence —
      // then silence. The RPC itself is never answered until
      // test/release.
      s.history.push({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `working on: ${userText}` },
      });
      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `working on: ${userText}` },
        },
      });
    }
    pendingPrompts.push({ id });
    return;
  }
  if (method === "session/load") {
    const { sessionId } = params ?? {};
    const s = sessions.get(sessionId);
    if (!s) {
      respondError(id, -32000, `unknown session ${sessionId}`);
      return;
    }
    respond(id, { sessionId });
    replayHistory(sessionId);
    // The end-of-replay signal (a non-chunk event, like mock-acp).
    notify("session/update", {
      sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands: [] },
    });
    return;
  }
  if (method === "session/list") {
    listCalls += 1;
    if (listCalls <= LIST_FAIL_N) {
      // A flaky leg: the bridge is up, but the agent wedges the
      // first few list calls (the Dec 17 outage left resyncs
      // failing exactly like this).
      respondError(id, -32000, `list attempt ${listCalls} wedged`);
      return;
    }
    respond(id, {
      sessions: Array.from(sessions.entries()).map(([sessionId, s]) => ({
        sessionId,
        title: `hanging ${sessionId.slice(0, 8)}`,
        updatedAt: new Date(s.createdAt).toISOString(),
        cwd: s.cwd,
      })),
    });
    return;
  }
  respondError(id, -32601, `not implemented: ${method}`);
});
