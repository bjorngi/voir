import test from "node:test";
import assert from "node:assert/strict";
import {
  flushCore,
  outboxMessages,
  type OutboxEntry,
} from "../app/lib/offline/outbox";
import { evictPlan, bytesOf } from "../app/lib/offline/pane-cache";
import type { ChatMessage } from "../app/lib/chat-types";

/**
 * The outbox core, pure (docs/offline.md): the flush matrix and the
 * optimistic projection are the correctness contracts; IndexedDB is
 * an implementation detail behind them (the browser side is covered
 * by the e2e walkthrough's offline steps).
 */

function entry(over: Partial<OutboxEntry> & { id: string }): OutboxEntry {
  return {
    folder: "/w/torin",
    sessionId: "s-1",
    at: 1_000,
    payload: { text: `msg-${over.id}`, resources: [], images: [] },
    state: "queued",
    attempts: 0,
    ...over,
  };
}

function res(status: number, body?: unknown): Response {
  return new Response(JSON.stringify(body ?? { ok: true, id: "x" }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("flush: FIFO by stage order, acks remove, network stops the loop", async () => {
  const entries = [
    entry({ id: "b-2", at: 2_000 }),
    entry({ id: "a-1", at: 1_000 }),
    entry({ id: "c-3", at: 3_000 }),
  ];
  const posted: string[] = [];
  const { verdicts, stopOn } = await flushCore(entries, async (e) => {
    posted.push(e.id);
    // a acks, b acks, c is network-down → the loop stops.
    if (e.id === "c-3") return { networkError: true };
    return { res: res(200, { ok: true, id: e.id }) };
  });
  assert.equal(stopOn, "c-3");
  assert.equal(posted.join(","), "a-1,b-2,c-3", "stage order, one in flight");
  assert.deepEqual(
    verdicts.map((v) => v.kind),
    ["acked", "acked", "networkDown"],
  );
});

test("flush: a server refusal fails the entry but keeps the loop going", async () => {
  const entries = [
    entry({ id: "f-1", at: 1_000 }),
    entry({ id: "g-2", at: 2_000 }),
  ];
  const { verdicts } = await flushCore(entries, async (e) => {
    if (e.id === "f-1") return { res: res(400, { error: "Unknown session" }) };
    return { res: res(200) };
  });
  assert.deepEqual(
    verdicts,
    [
      { kind: "failed", id: "f-1", error: "Unknown session" },
      { kind: "acked", id: "g-2" },
    ],
    "a failed entry never parks the queue behind it",
  );
});

test("flush: failures and sends already in a failed state never re-post", async () => {
  const entries = [
    entry({ id: "x-1", state: "failed" }),
    entry({ id: "y-2" }),
  ];
  const posted: string[] = [];
  await flushCore(entries, async (e) => {
    posted.push(e.id);
    return { res: res(200) };
  });
  assert.deepEqual(posted, ["y-2"]);
});

test("the optimistic projection: transcript outranks the outbox by id", () => {
  const transcript: ChatMessage[] = [
    { id: "z-1", role: "user", kind: "text", text: "delivered already", at: 1 },
  ];
  const entries = [
    entry({ id: "z-1", sessionId: "s-1", payload: { text: "delivered already", resources: [], images: [] } }),
    entry({ id: "q-2", sessionId: "s-1", payload: { text: "staged", resources: [], images: [] } }),
    entry({ id: "o-3", sessionId: "s-other", payload: { text: "other session", resources: [], images: [] } }),
  ];
  const rendered = outboxMessages(entries, transcript, "s-1");
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].id, "q-2");
  assert.equal((rendered[0] as { pending?: boolean }).pending, true);
  assert.equal(rendered[0].role, "user");
});

test("pane cache eviction: LRU, conductor pinned, count + byte budgets", () => {
  const big = "x".repeat(1000);
  const mk = (key: string, visitedAt: number, size = 100, conductor = false): PaneEntryShape => ({
    key,
    folder: "/w",
    sessionId: key,
    capturedAt: visitedAt,
    visitedAt,
    schema: 1,
    title: undefined,
    messages: big.repeat(Math.ceil(size / big.length)).slice(0, size) as never as ChatMessage[],
    isConductorHome: conductor,
  });
  type PaneEntryShape = Parameters<typeof evictPlan>[0][number];
  const panes = [
    mk("p1", 1),
    mk("p2", 2),
    mk("p3", 3),
    mk("p4", 4),
    mk("conductor", 5, 100, true),
    mk("p5", 6),
    mk("p6", 7),
  ];
  // Count cap 2 (survivors incl. the pinned conductor): the five
  // oldest non-pinned panes evict in LRU order; the newest (p6) and
  // the conductor survive.
  const plan = evictPlan(panes, { countCap: 2, budget: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(plan, ["p1", "p2", "p3", "p4", "p5"]);
  // Byte budget: under pressure the LRU goes first and anything
  // still over-budget goes too — panes are expendable, the outbox
  // is not (and nothing here can ever touch the outbox store).
  const two = [mk("small", 1, 10), mk("huge", 2, 400_000)];
  const byBytes = evictPlan(two, { countCap: 8, budget: 300_000 });
  assert.deepEqual(
    byBytes,
    ["small", "huge"],
    "LRU first; the remaining overage evicts too",
  );
  assert.equal(bytesOf(two[0]) > 0, true);
});
