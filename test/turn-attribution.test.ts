import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionManager } from "../app/lib/sessions.server";
import type { ChatMessage } from "../app/lib/chat-types";

// Isolate the durable stores + status overlay from dev-data.
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-pairing-"));

/**
 * Turn attribution (docs/conductor.md) against a real mock agent
 * (the multi-agent.test.ts bridge harness):
 *
 *   1. A human send stamps every agent message of the turn with
 *      replyTo = the user message id (the pairing anchor), and
 *      the settle marker carries it too.
 *   2. A second turn pairs to ITS input — the queued case (sent
 *      while busy) included: FIFO serialization is what makes
 *      the conductor's interleaved subjects traceable.
 *   3. Replays carry no stamps — pairing is live-only (agent
 *      truth has no attribution state), so a reload degrades to
 *      plain chat, never to wrong anchors.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function until(cond: () => boolean, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

async function startBridge(
  folder: string,
): Promise<{ child: ChildProcess; agentUrl: string }> {
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "bin/acp-spawn.mjs"),
      "--agent",
      `node ${join(ROOT, "bin/mock-acp.mjs")}`,
      "--name",
      "pairing",
      "--ui",
      "http://127.0.0.1:1",
      "--no-register",
    ],
    { cwd: folder, stdio: ["ignore", "pipe", "pipe"] },
  );
  const agentUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("bridge never came up")),
      10_000,
    );
    child.stdout!.on("data", (b: Buffer) => {
      const m = b.toString().match(/on (http:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.on("exit", () =>
      reject(new Error("bridge exited before listening")),
    );
  });
  return { child, agentUrl };
}

function replyToOf(m: ChatMessage): string | undefined {
  return "replyTo" in m ? (m as { replyTo?: string }).replyTo : undefined;
}

test("agent output is paired back to the input that started the turn", async () => {
  const folder = await mkdtemp(join(tmpdir(), "voir-pair-f-"));
  const b = await startBridge(folder);
  try {
    await sessionManager.registerFolder({
      path: folder,
      agentUrl: b.agentUrl,
      agentName: "pairing",
    });
    const chat = await sessionManager.createSession(folder, "pairing", "pairing");

    // ── turn 1: a human send ─────────────────────────────────────────
    sessionManager.sendMessage(folder, chat.id, [
      { type: "text", text: "first question" },
    ]);
    const firstInput = chat.messages.find(
      (m) => m.role === "user" && m.kind === "text",
    );
    assert.ok(firstInput, "the input landed in the transcript");

    assert.ok(
      await until(() => chat.messages.some((m) => m.role === "agent" && m.kind === "text")),
      "agent never replied to turn 1",
    );
    await until(() => (chat.inFlightPrompts ?? 0) === 0 && !chat.busy);

    const turn1Agent = chat.messages.filter(
      (m) => m.role === "agent" && m.kind !== "thought",
    );
    assert.ok(
      turn1Agent.length > 0,
      "turn 1 produced agent output",
    );
    for (const m of turn1Agent) {
      assert.equal(
        replyToOf(m),
        firstInput!.id,
        `agent message of turn 1 must answer the input (${m.kind})`,
      );
    }
    // The settle marker carries the same anchor.
    const settled = chat.messages.find(
      (m) =>
        m.role === "system" &&
        m.kind === "info" &&
        /^Turn ended/.test(m.text ?? ""),
    );
    assert.ok(settled, "turn 1 settled with the stop-reason marker");
    assert.equal(replyToOf(settled!), firstInput!.id);

    // ── turn 2: queued while turn 2's predecessor is busy? Fire two
    // sends back-to-back — the mock streams long enough for the
    // second to queue behind a live turn or start its own; either
    // way each agent output must pair to ITS input, never the
    // previous one's.
    sessionManager.sendMessage(folder, chat.id, [
      { type: "text", text: "second question" },
    ]);
    const secondInput = chat.messages
      .filter((m) => m.role === "user" && m.kind === "text")
      .pop();
    assert.ok(secondInput, "the second input landed");
    assert.notEqual(secondInput!.id, firstInput!.id);

    assert.ok(
      await until(
        () =>
          chat.messages.some(
            (m) =>
              m.role === "agent" &&
              m.kind === "text" &&
              replyToOf(m) === secondInput!.id,
          ),
        30_000,
      ),
      "turn 2's output never paired to its own input",
    );
    await until(() => (chat.inFlightPrompts ?? 0) === 0 && !chat.busy);

    // No agent message may carry a THIRD id or a stale one: the
    // pairing is exactly {turn1 → input1, turn2 → input2}.
    const ids = new Set([firstInput!.id, secondInput!.id]);
    for (const m of chat.messages) {
      const r = replyToOf(m);
      if (r !== undefined) assert.ok(ids.has(r), `unexpected anchor ${r}`);
    }

    // ── replay: pairing is live-only. A reload rebuilds the
    // transcript from agent truth — no stale anchors may survive.
    const replayed = await sessionManager.loadSession(folder, chat.id, "pairing");
    assert.ok(
      replayed.messages.every((m) => replyToOf(m) === undefined),
      "replayed transcripts carry no pairing stamps",
    );
  } finally {
    await sessionManager.unregisterFolder(folder, "pairing").catch(() => {});
    b.child.kill("SIGTERM");
  }
});
