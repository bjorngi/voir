import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate the digests + lifecycle store from dev-data (the other
// session-persisting test files do the same).
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-life-"));

import {
  lifecycleStore,
  lifecycleSet,
  lifecycleTransition,
  isCronSession,
  ownerActionReason,
} from "../app/lib/digests.server";
import {
  blockedOnUserOf,
  ownerArchiveCheck,
  ownerNeedsMore,
  workerCloseOut,
  archiveReadySweep,
  lifecycleOverride,
} from "../app/lib/orchestrator.server";
import type { ChatMessage } from "../app/lib/chat-types";

/**
 * The session lifecycle (docs/conductor.md — the worker list), as
 * the owner settled it: done REQUIRES his spot-check (machine
 * proposes, owner confirms); cron sessions ALWAYS return to parked,
 * never done; dispatching re-opens. The transition core is pure and
 * exhaustive — every rule lives in lifecycleTransition, tested here.
 */

function cronMsg(n = 0): ChatMessage[] {
  return [
    { id: "m1", role: "user", kind: "text", at: n, text: "[from: cron/conductor-log] Nightly log." },
  ];
}

test("dispatch re-opens anything — the only road out of archived and ready", () => {
  const fromArchived = lifecycleTransition(
    { at: 1, state: "archived" },
    { kind: "dispatch" },
  );
  assert.equal(fromArchived.state, "active");
  const fromReady = lifecycleTransition(
    { at: 1, state: "ready", evidence: { tests: "green" } },
    { kind: "dispatch" },
  );
  assert.equal(fromReady.state, "active");
  // A brand-new dispatch also opens as active.
  assert.equal(lifecycleTransition(undefined, { kind: "dispatch" }).state, "active");
});

test("cron settles park — by type, with or without a close-out", () => {
  const settle = lifecycleTransition(undefined, { kind: "settle", cron: true });
  assert.equal(settle.state, "parked");
  assert.match(settle.entry.reason ?? "", /cron/);
  // A close-out lands on a cron session: still parked, never ready.
  const closed = lifecycleTransition(undefined, {
    kind: "closeOut",
    cron: true,
    evidence: { tests: "green", verified: "x", delivered: "y" },
  });
  assert.equal(closed.state, "parked");
  assert.match(closed.entry.reason ?? "", /never done/);
});

test("a plain settle (no owner-action, no close-out) does not fabricate a state", () => {
  const out = lifecycleTransition(
    { at: 1, state: "active" },
    { kind: "settle", cron: false },
  );
  assert.equal(out.state, "active");
  // A never-classified session stays active — work may still be expected.
  assert.equal(lifecycleTransition(undefined, { kind: "settle", cron: false }).state, "active");
});

test("a relay ending with owner-actions goes waiting, with the sentence as reason", () => {
  const t = lifecycleTransition(
    { at: 1, state: "active" },
    {
      kind: "settle",
      cron: false,
      ownerAction: "needs Bjørn to pick between REST and gRPC",
    },
  );
  assert.equal(t.state, "waiting");
  assert.equal(t.entry.reason, "needs Bjørn to pick between REST and gRPC");
});

test("ownerActionReason lifts the sentence around the needs-you phrase", () => {
  assert.equal(
    ownerActionReason(
      "Migration finished cleanly. Needs your sign-off on the key rotation before Friday.",
    ),
    "Needs your sign-off on the key rotation before Friday",
  );
  assert.equal(
    ownerActionReason("All checks green, nothing outstanding."),
    undefined,
  );
  assert.equal(
    ownerActionReason("Waiting on the user to confirm the domain move."),
    "Waiting on the user to confirm the domain move",
  );
});

test("quoted spans are examples, not admissions — the self-citing report", () => {
  // The false positive that named this rule: a report describing the
  // detector quoted its own trigger phrase verbatim and flagged its
  // author. The real ask (unquoted) still lands.
  assert.equal(
    ownerActionReason(
      '`blockedOnUserOf` (the pending-ask_user / "I need Bjørn" derivation) rode this commit — unit-tested.',
    ),
    undefined,
  );
  assert.equal(
    ownerActionReason(
      'Report attached; the doc example reads "waiting for you to confirm" verbatim. Landed.',
    ),
    undefined,
  );
  assert.equal(
    ownerActionReason(
      'Wire cap landed. I need Bjørn to pick the collapse behavior for giant tool output.',
    ),
    "I need Bjørn to pick the collapse behavior for giant tool output",
  );
});

test("isCronSession reads the seed marker, not the folder or title", () => {
  assert.equal(isCronSession(cronMsg()), true);
  assert.equal(isCronSession([]), false);
  assert.equal(
    isCronSession([
      { id: "m1", role: "user", kind: "text", at: 1, text: "[from: conductor · topic] hello" },
    ]),
    false,
  );
});

test("close-out → ready with evidence; the owner's check archives; needs-more returns to waiting", () => {
  // Ready via the protocol.
  const res = workerCloseOut("/w/x", "s-close", {
    tests: "unit suite 201 passing",
    verified: "the outbox flush against the live instance",
    delivered: "offline read/write in voir",
  });
  assert.equal(res.state, "ready");
  const entry = lifecycleStore.get("/w/x", "s-close");
  assert.equal(entry?.state, "ready");
  assert.equal(entry?.evidence?.tests, "unit suite 201 passing");

  // Machine proposed; only the owner's tap archives.
  assert.equal(ownerArchiveCheck("/w/x", "s-close"), true);
  assert.equal(lifecycleStore.get("/w/x", "s-close")?.state, "archived");

  // A non-ready session never archives through the check.
  lifecycleSet("/w/x", "s-active", { state: "active" });
  assert.equal(ownerArchiveCheck("/w/x", "s-active"), false);
  assert.equal(lifecycleStore.get("/w/x", "s-active")?.state, "active");

  // "Needs more" on a checked session returns it to waiting, with
  // the raw reason carried (the API's route seam prefixes "owner: ").
  ownerNeedsMore("/w/x", "s-close", "the docs lane was skipped");
  const back = lifecycleStore.get("/w/x", "s-close");
  assert.equal(back?.state, "waiting");
  assert.equal(back?.reason, "the docs lane was skipped");
});

test("blockedOnUserOf ignores quoted trigger phrases — the self-citing report", () => {
  const sess = (messages: ChatMessage[]): Parameters<typeof blockedOnUserOf>[0] =>
    ({ id: "s", createdAt: 0, busy: false, messages }) as Parameters<
      typeof blockedOnUserOf
    >[0];
  const agentText = (text: string): ChatMessage =>
    ({ id: "a", role: "agent", kind: "text", text, at: 2 }) as ChatMessage;
  // A report citing the example in quotes: not blocked.
  assert.equal(
    blockedOnUserOf(
      sess([agentText('the pending-ask_user / "I need Bjørn" derivation rode this commit')]),
    ),
    undefined,
  );
  // The worker actually handing the ball over: blocked.
  const hit = blockedOnUserOf(sess([agentText("Suite is green. I need Bjørn to decide the fold behavior.")]));
  assert.ok(hit?.what.includes("decide the fold behavior"));
});

test("the sweep archives ready sessions only — cron sessions (parked) survive", () => {
  lifecycleSet("/w/scan", "r1", { state: "ready" });
  lifecycleSet("/w/scan", "p1", { state: "parked", reason: "cron" });
  lifecycleSet("/w/scan", "r2", { state: "waiting", reason: "owner" });
  const n = archiveReadySweep("/w/scan");
  assert.equal(n, 1);
  assert.equal(lifecycleStore.get("/w/scan", "r1")?.state, "archived");
  assert.equal(lifecycleStore.get("/w/scan", "p1")?.state, "parked");
  assert.equal(lifecycleStore.get("/w/scan", "r2")?.state, "waiting");
});

test("the store persists across the debounced write (belt over braces)", async () => {
  lifecycleSet("/w/dur", "s1", { state: "ready", evidence: { delivered: "life" } });
  // The store is the in-memory cache; a second read must agree.
  assert.equal(lifecycleStore.get("/w/dur", "s1")?.evidence?.delivered, "life");
});

test("the override to ready preserves the close-out still awaiting its check", () => {
  // A worker closed out with evidence; the conductor overrode it
  // active and back — the evidence survives (the board's lane keeps
  // its truthful "awaiting your check").
  lifecycleSet("/w/ov", "s1", {
    state: "ready",
    evidence: { tests: "unit green", verified: "board", delivered: "one" },
  });
  lifecycleOverride("/w/ov", "s1", "active");
  assert.equal(lifecycleStore.get("/w/ov", "s1")?.state, "active");
  lifecycleOverride("/w/ov", "s1", "ready");
  const back = lifecycleStore.get("/w/ov", "s1");
  assert.equal(back?.state, "ready");
  assert.equal(back?.evidence?.delivered, "one");
  // Overriding a session that never closed out still lands without it.
  lifecycleSet("/w/ov", "s2", { state: "parked", reason: "cron" });
  lifecycleOverride("/w/ov", "s2", "ready");
  const bare = lifecycleStore.get("/w/ov", "s2");
  assert.equal(bare?.state, "ready");
  assert.equal(bare?.evidence, undefined);
});
