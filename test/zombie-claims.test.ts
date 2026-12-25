import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionManager } from "../app/lib/sessions.server";
import type { ChatMessage } from "../app/lib/chat-types";
import { postRpc, sleep, spawnBridge, until } from "./helpers/bridge";

// The status store persists under VOIR_DATA_DIR (docs/
// session-status.md): createSession auto-activates, which
// writes — isolate the tests' writes from the repo's dev-data.
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-zombie-"));
// Shrink the resync retry spacing (see resyncRetryMs) so the
// flaky-list test heals in milliseconds instead of 30s.
process.env.VOIR_RESYNC_RETRY_MS = "50";

/**
 * Stale busy claims across a leg outage — the wrongly-reported
 * "active/working" state seen in production (Dec 17 devbox
 * suspend): sessions that were mid-turn when the agent leg went
 * unreachable kept reporting "working" for hours afterwards.
 *
 * Two claim shapes, both owned by signals that die with the
 * outage:
 *
 *   - runPrompt's inFlightPrompts: `session/prompt` never times
 *     out, and a POST held across an unreachable window can
 *     never deliver its response afterwards (half-open socket,
 *     or a bridge process that is simply gone). The finally
 *     never runs, the counter never drains → "working" forever.
 *   - inferredBusy: released by `_meta.piAcp.running: false`,
 *     which was lost in the outage → "working" forever.
 *
 * The fix under test: resyncFolder (the funnel every healing
 * event runs through) abandons these claims on entry, and a
 * late-settling zombie RPC must stay silent about it (epoch
 * guard) so it can't eat a newer turn's claim.
 *
 * The resync trigger here is clearAgentCaches — the same
 * dropAgentCaches → resyncFolder path an SSE reconnect and a
 * heartbeat recovery take, minus the timing games.
 */

type BridgeT = Awaited<ReturnType<typeof spawnBridge>>;

async function setup(
  fixture: string,
  name: string,
  opts: { extraArgs?: string[]; env?: Record<string, string> } = {},
) {
  const folder = await mkdtemp(join(tmpdir(), `voir-zombie-${name}-`));
  const bridge: BridgeT = await spawnBridge(folder, fixture, name, {
    extraArgs: opts.extraArgs,
    env: opts.env,
  });
  await sessionManager.registerFolder({
    path: folder,
    agentUrl: bridge.agentUrl,
    agentName: name,
  });
  const session = await sessionManager.createSession(folder, `zombie ${name}`);
  assert.ok(session, "session created");
  const busyEvents: boolean[] = [];
  const unsub = sessionManager.subscribe(session.id, (msg: ChatMessage) => {
    if (msg.role === "system" && msg.kind === "busy") {
      busyEvents.push((msg as unknown as { busy?: boolean }).busy ?? false);
    }
  });
  return { folder, bridge, session, busyEvents, unsub };
}

async function teardown(t: {
  folder: string;
  bridge: BridgeT;
  unsub: () => void;
  name: string;
}) {
  t.unsub();
  // Drop the folder before the bridge dies: findSession routes
  // updates by sessionId across ALL registered folders, so a
  // killed-but-registered folder would keep matching later
  // tests' injects.
  await sessionManager
    .unregisterFolder(t.folder, t.name)
    .catch(() => undefined);
  t.bridge.child.kill("SIGTERM");
}

test("resync abandons in-flight prompt claims; a late-settling zombie stays silent", async () => {
  const t = await setup("hanging-agent.mjs", "hang");
  try {
    // A turn whose prompt RPC will never settle on its own
    // (the fixture holds it). busy:true, inFlight 1.
    sessionManager.sendMessage(t.folder, t.session.id, [
      { type: "text", text: "turn one" },
    ]);
    assert(
      await until(() => t.session.busy && (t.session.inFlightPrompts ?? 0) === 1),
      "hanging turn never claimed busy",
    );
    const epochBefore = t.session.claimEpoch ?? 0;

    // The healing event: resync abandons the claim (the leg was
    // unreachable; the held POST can never answer now).
    assert.ok(sessionManager.clearAgentCaches(t.folder), "cache clear resolved");
    assert(
      await until(() => !t.session.busy && (t.session.inFlightPrompts ?? 0) === 0),
      "resync did not abandon the zombie claim",
    );
    assert.ok(
      (t.session.claimEpoch ?? 0) > epochBefore,
      "abandon must bump the claim epoch",
    );
    assert.equal(t.busyEvents.at(-1), false, "busy:false must be broadcast");

    // A newer turn on the healed leg — a fresh claim.
    sessionManager.sendMessage(t.folder, t.session.id, [
      { type: "text", text: "turn two" },
    ]);
    assert(
      await until(() => t.session.busy && (t.session.inFlightPrompts ?? 0) === 1),
      "post-heal turn never claimed busy",
    );

    // The wedged socket finally gives up: the fixture releases
    // BOTH pending prompts (the zombie AND the live one). The
    // zombie's settle must be silent; the live claim drains
    // normally. Without the epoch guard the zombie's finally
    // would double-decrement, push a stale "Turn ended" line
    // and broadcast busy:false below zero.
    const res = await postRpc(t.bridge.agentUrl, {
      jsonrpc: "2.0",
      method: "test/release",
    });
    assert.equal(res.status, 204, "release accepted");

    assert(
      await until(() => !t.session.busy && (t.session.inFlightPrompts ?? 0) === 0),
      "live claim never drained after release",
    );
    const turnEnds = t.session.messages.filter(
      (m) => m.role === "system" && m.kind === "info" && m.text?.startsWith("Turn ended:"),
    );
    assert.equal(
      turnEnds.length,
      1,
      `exactly one "Turn ended" line expected (the zombie's late settle must stay silent), got ${turnEnds.length}`,
    );
    assert.equal(
      t.session.messages.filter((m) => m.role === "system" && m.kind === "error").length,
      0,
      "no error lines expected",
    );
    assert.deepEqual(
      t.busyEvents,
      [true, false, true, false],
      "busy broadcasts: claim, abandon, re-claim, drain",
    );
  } finally {
    await teardown({ ...t, name: "hang" });
  }
});

test("resync abandons inferred busy whose idle signal was lost in the outage", async () => {
  const t = await setup("manual-agent.mjs", "stale-inferred");
  try {
    const inject = async (update: Record<string, unknown>) => {
      const res = await postRpc(t.bridge.agentUrl, {
        jsonrpc: "2.0",
        method: "test/inject",
        params: { sessionId: t.session.id, update },
      });
      assert.equal(res.status, 204);
    };
    // The interrupted-turn shape: user turn in the transcript,
    // live agent chunk with no owning prompt → inferred busy.
    await inject({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "the prompt that started the turn" },
    });
    await inject({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "still working…" },
    });
    assert(
      await until(() => t.session.busy && t.session.inferredBusy === true),
      "live chunk did not claim inferred busy",
    );

    // The leg was unreachable across the outage; the
    // `running: false` release signal never arrived (and never
    // will — the agent died mid-turn). The resync must release
    // the claim instead of keeping "working" forever. (The
    // manual fixture fails session/list, proving the release
    // happens even when the resync's list leg keeps failing.)
    assert.ok(sessionManager.clearAgentCaches(t.folder), "cache clear resolved");
    assert(
      await until(() => !t.session.busy && !t.session.inferredBusy),
      "resync did not release the stale inferred-busy claim",
    );
    await sleep(200);
    assert.equal(t.session.busy, false, "claim must stay released");
    assert.equal(t.busyEvents.at(-1), false, "busy:false broadcast");
  } finally {
    await teardown({ ...t, name: "stale-inferred" });
  }
});

test("a flaky session/list no longer strands the resync: bounded retries heal it", async () => {
  const t = await setup("hanging-agent.mjs", "flaky-list", {
    // Only THIS fixture wedges its list calls: the first test's
    // resync must not meet a flaky leg it isn't testing.
    env: { HANGING_LIST_FAIL_N: "2" },
  });
  try {
    // A wedged turn, so the resync has a claim to abandon AND a
    // transcript to reconcile.
    sessionManager.sendMessage(t.folder, t.session.id, [
      { type: "text", text: "reconcile me" },
    ]);
    assert(
      await until(() => t.session.busy && (t.session.inFlightPrompts ?? 0) === 1),
      "turn never claimed busy",
    );
    const resyncs: ChatMessage[] = [];
    const unsub2 = sessionManager.subscribe(t.session.id, (msg: ChatMessage) => {
      if (msg.role === "system" && msg.kind === "control") {
        const c = (msg as { control?: { type?: string } }).control;
        if (c?.type === "resync") resyncs.push(msg);
      }
    });

    // The fixture wedges the first two session/list calls. The
    // claim must be abandoned immediately anyway (abandon runs
    // before the list), and the bounded retries must get the
    // list through and replay the session from agent truth.
    assert.ok(sessionManager.clearAgentCaches(t.folder), "cache clear resolved");
    assert(
      await until(() => !t.session.busy && (t.session.inFlightPrompts ?? 0) === 0),
      "claim not abandoned before the flaky list",
    );
    assert(
      await until(
        () =>
          resyncs.length >= 1 &&
          t.session.messages.some((m) => m.kind === "text" && m.text === "reconcile me"),
      ),
      "flaky-list resync never replayed the session",
    );

    unsub2();
  } finally {
    await teardown({ ...t, name: "flaky-list" });
  }
});
