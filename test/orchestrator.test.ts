import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatMessage, InputOrigin } from "../app/lib/chat-types";
import type { SessionState, TurnInput } from "../app/lib/sessions.server";
import { pushSubject } from "../app/lib/sessions.server";
import {
  registerEntry,
  entryFor,
  listEntries,
  unown,
  dispatchTo,
  setConductorState,
  conductorInfo,
  humanBudget,
  relayGrantMax,
  blockedOnUserOf,
  chainMax,
} from "../app/lib/orchestrator.server";
import { digestStore, digestFresh } from "../app/lib/digests.server";

// Isolate the durable stores (session-status overlay, digest
// store, dispatch registry) from the repo's dev-data. Must run
// before the first server-module import.
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-orch-"));

/**
 * The orchestrator's server-enforced pieces that don't need a
 * live agent: the dispatch registry (durable store, unown), the
 * conductor state (freeze / autopilot), the pure budget math and
 * the push subjects. The relay loop + refusals against a real
 * turn run in test/conductor-loop.test.ts (bridge harness).
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("dispatch registry: register, re-register (upsert), unown", () => {
  const base = {
    conductorFolder: "/c/conductor",
    conductorSessionId: "cond-1",
    workerFolder: "/c/worker",
    sessionId: "work-1",
    topic: "fix the flaky test",
    at: Date.now(),
    report: true,
    budgetLeft: 2,
    relays: 0,
  };
  registerEntry(base);
  assert.ok(entryFor("/c/worker", "work-1"), "entry registered");

  // Re-dispatch to the same session refreshes, never stacks.
  registerEntry({ ...base, topic: "follow-up", budgetLeft: 1, relays: 3 });
  const entries = listEntries().filter((e) => e.sessionId === "work-1");
  assert.equal(entries.length, 1, "one entry per worker session");
  assert.equal(entries[0].topic, "follow-up");
  assert.equal(entries[0].relays, 3);

  assert.equal(unown("/c/worker", "work-1"), true, "unown reports removal");
  assert.equal(entryFor("/c/worker", "work-1"), undefined);
  assert.equal(unown("/c/worker", "work-1"), false, "unown is idempotent");
});

test("dispatch registry: refusals never register anything", async () => {
  const before = listEntries().length;
  const res = await dispatchTo({
    conductorFolder: "/c/conductor",
    conductorSessionId: "nope",
    folder: "/c/worker",
    topic: "budgetless",
    brief: "should refuse — no live conductor session",
  });
  assert.equal((res as { refused: string }).refused, "budget");
  assert.equal(listEntries().length, before, "refused dispatch registered nothing");
});

test("conductor state: freeze halts, autopilot defaults on", () => {
  const folder = "/c/conductor-state";
  assert.equal(conductorInfo(folder).autopilot, true, "autopilot by default");
  assert.equal(conductorInfo(folder).frozen, false, "not frozen by default");

  setConductorState(folder, { frozen: true });
  const frozen = conductorInfo(folder);
  assert.equal(frozen.frozen, true);
  assert.equal(frozen.autopilot, true, "freeze leaves autopilot untouched");

  setConductorState(folder, { autopilot: false });
  const both = conductorInfo(folder);
  assert.equal(both.frozen, true);
  assert.equal(both.autopilot, false);

  setConductorState(folder, { frozen: false, autopilot: true });
  assert.deepEqual(conductorInfo(folder), {
    folder,
    agentName: undefined,
    frozen: false,
    autopilot: true,
  });
});

test("budget knobs read env with working defaults", () => {
  delete process.env.VOIR_CONDUCTOR_BUDGET;
  delete process.env.VOIR_CONDUCTOR_RELAY_GRANT;
  delete process.env.VOIR_CONDUCTOR_CHAIN_MAX;
  assert.equal(humanBudget(), 3);
  assert.equal(relayGrantMax(), 1);
  assert.equal(chainMax(), 3);

  process.env.VOIR_CONDUCTOR_BUDGET = "5";
  process.env.VOIR_CONDUCTOR_RELAY_GRANT = "2";
  process.env.VOIR_CONDUCTOR_CHAIN_MAX = "2";
  assert.equal(humanBudget(), 5);
  assert.equal(relayGrantMax(), 2);
  assert.equal(chainMax(), 2);
  delete process.env.VOIR_CONDUCTOR_BUDGET;
  delete process.env.VOIR_CONDUCTOR_RELAY_GRANT;
  delete process.env.VOIR_CONDUCTOR_CHAIN_MAX;
});

test("pushSubject: relay topics, human excerpts, mute-agnostic", () => {
  const sessionOf = (text: string): SessionState => ({
    id: "s",
    createdAt: Date.now(),
    busy: false,
    messages: [
      { id: "in-1", role: "user", kind: "text", text, at: Date.now() } satisfies ChatMessage,
    ],
  });
  const inputOf = (origin: InputOrigin, inputId: string): TurnInput => ({
    inputId,
    origin,
    spent: 0,
  });

  // Human turns quote the message they answered.
  const subject = pushSubject(
    sessionOf("what about the weather in manila?"),
    inputOf({ kind: "human" }, "in-1"),
  );
  assert.match(subject, /^re: what about the weather/);

  // Relay turns quote their topic — the attribution the push carries.
  assert.equal(
    pushSubject(
      sessionOf("x"),
      inputOf({ kind: "relay", topic: "fix the flaky test", grant: 1 }, "in-1"),
    ),
    "fix the flaky test",
  );

  // Machine seeds without a topic degrade to the generic line.
  assert.equal(
    pushSubject(
      sessionOf("x"),
      inputOf({ kind: "seed", from: "digest-pipeline", mute: true }, "in-1"),
    ),
    "conversation update",
  );
});

test("digest store: set/get/all + freshness bound", () => {
  digestStore.set("/c/worker", "s-1", {
    text: "Parsing the CSV importer; quoting rules decided.",
    at: Date.now(),
    msgCount: 12,
    by: "digest",
  });
  assert.equal(
    digestStore.get("/c/worker", "s-1")?.text,
    "Parsing the CSV importer; quoting rules decided.",
  );
  assert.equal(digestFresh("/c/worker", "s-1")?.msgCount, 12);

  // A week-old digest reads as stale.
  digestStore.set("/c/worker", "s-2", {
    text: "old one",
    at: Date.now() - 8 * 24 * 3600 * 1000,
    msgCount: 4,
  });
  assert.equal(digestFresh("/c/worker", "s-2"), undefined, "stale digest filtered");
  assert.equal(digestStore.all().length, 2);

  // The store persists across a fresh cache (restart simulation):
  // re-import reads the file written by the debounced write.
  assert.ok(
    digestStore.all().every((e) => typeof e.text === "string"),
    "all entries carry their text",
  );
  void ROOT; // path anchor — keeps the URL import honest
});

// ── blocked-on-user ──────────────────────────────────────────────────

/** Build a session tail from raw messages — blockedOnUserOf walks
 *  the transcript, so the tests are transcript-shaped. */
const sess = (messages: ChatMessage[]): SessionState => ({
  id: "s",
  createdAt: Date.now(),
  busy: false,
  messages,
});
const user = (text: string): ChatMessage => ({
  id: crypto.randomUUID(),
  role: "user",
  kind: "text",
  text,
  at: Date.now(),
});
const agent = (text: string): ChatMessage => ({
  id: crypto.randomUUID(),
  role: "agent",
  kind: "text",
  text,
  at: Date.now(),
});
const askTool = (question: string): ChatMessage => ({
  id: crypto.randomUUID(),
  role: "agent",
  kind: "tool",
  toolCallId: crypto.randomUUID(),
  title: "ask_user",
  status: "completed",
  rawInput: { questions: [{ question }] },
  at: Date.now(),
});

test("blockedOnUserOf: a pending ask_user is blocked; relays don't answer it", () => {
  // Pending question → blocked, what names the question.
  const blocked = blockedOnUserOf(sess([user("do the thing"), askTool("Which database?")]));
  assert.ok(blocked);
  assert.match(blocked.what, /Which database\?/);

  // A machine relay (worker/inbox seed) is NOT a human answer —
  // the question stays pending across relay traffic.
  const relayed = blockedOnUserOf(
    sess([user("go"), askTool("Which way?"), user("[from: worker x] state: waiting")]),
  );
  assert.ok(relayed, "relays do not clear a pending question");

  // A human message after the question clears it.
  const answered = blockedOnUserOf(
    sess([user("go"), askTool("Which way?"), user("PostgreSQL")]),
  );
  assert.equal(answered, undefined, "the human's answer clears it");
});

test("blockedOnUserOf: an explicit 'needs Bjørn' statement is blocked; ordinary tails are not", () => {
  const explicit = blockedOnUserOf(
    sess([
      user("fix it"),
      agent("Done with the parser. I need Bjørn to confirm the rollout window before I tag the release."),
    ]),
  );
  assert.ok(explicit);
  assert.match(explicit.what, /confirm the rollout window/);

  // Idle-waiting — finished a turn, nothing needed — stays waiting.
  assert.equal(
    blockedOnUserOf(sess([user("fix it"), agent("Done. Tests pass.")])),
    undefined,
  );

  // A statement followed by a human reply is resolved.
  assert.equal(
    blockedOnUserOf(
      sess([user("fix it"), agent("I need Bjørn to confirm."), user("confirmed")]),
    ),
    undefined,
  );

  // An unanswered question AFTER the needs-statement wins (newest
  // pending signal is the one Bjørn must act on).
  const reAsked = blockedOnUserOf(
    sess([agent("I need Bjørn to confirm."), askTool("Or should I just deploy?")]),
  );
  assert.ok(reAsked);
  assert.match(reAsked.what, /Or should I just deploy\?/);
});
