import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionManager } from "../app/lib/sessions.server";
import type { ChatMessage } from "../app/lib/chat-types";
import {
  stripVoirMarker,
  voirMarker,
  voirMarkerId,
} from "../app/lib/sessions.server";

// Isolate the status store / digests from dev-data (the other
// session-persisting test files do the same).
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-idem-"));

/**
 * The idempotency lane (docs/offline.md — the make-or-break
 * property): a send's client message id becomes the transcript
 * message's id, the `[voir: <id>]` marker rides the prompt so the
 * identity survives replays, and a retried accept dedupes — against
 * the live transcript AND against the replayed one (a voir restart
 * between send and retry rebuilds from pi's transcript; the replay
 * bridge restores the id from the marker there).
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function startBridge(folder: string): Promise<{
  child: ChildProcess;
  agentUrl: string;
}> {
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "bin/acp-spawn.mjs"),
      "--agent",
      `node ${join(ROOT, "bin/mock-acp.mjs")}`,
      "--name",
      "idem",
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
  });
  return { child, agentUrl };
}

test("a client id makes the transcript message idempotent", async () => {
  const folder = await mkdtemp(join(tmpdir(), "voir-idem-"));
  const bridge = await startBridge(folder);
  const { child, agentUrl } = bridge;
  try {
    await sessionManager.registerFolder({
      path: folder,
      agentUrl,
      agentName: "idem",
    });
    const session = await sessionManager.createSession(folder);
    const CLIENT = "idem-aaaa-bbbb-cccc-0001";

    // 1. First accept: the user message is born with the client id.
    const ack = await sessionManager.sendMessage(
      folder,
      session.id,
      [{ type: "text", text: "redeploy the torin secret" }],
      { clientId: CLIENT },
    );
    assert.deepEqual(ack, { id: CLIENT, duplicate: false });

    const userTexts = session.messages.filter(
      (m): m is ChatMessage & { kind: "text" } => m.id === CLIENT,
    );
    assert.equal(userTexts.length, 1, "exactly one transcript message");
    assert.equal(userTexts[0].text, "redeploy the torin secret");
    // The marker must not leak into the display text — it rode the
    // prompt blocks, and the projection strips it.
    assert.equal(
      userTexts[0].text.includes("[voir:"),
      false,
      "no marker in display",
    );

    // 2. Retried accept (lost ack): deduped by id, nothing pushed.
    const retry = await sessionManager.sendMessage(
      folder,
      session.id,
      [{ type: "text", text: "redeploy the torin secret" }],
      { clientId: CLIENT },
    );
    assert.deepEqual(retry, { id: CLIENT, duplicate: true });
    assert.equal(
      session.messages.filter((m) => m.id === CLIENT).length,
      1,
      "still exactly one transcript message",
    );

    // 3. The replay bridge: a voir restart rebuilds the transcript
    // from pi's truth — which carries the marker — and restores the
    // id there. The mock joins prompt text blocks with spaces, the
    // inline-marker shape real pi can produce too.
    const replayed = await sessionManager.loadSession(folder, session.id);
    const restored = replayed.messages.find(
      (m): m is ChatMessage & { kind: "text" } =>
        m.role === "user" && m.kind === "text",
    );
    assert.ok(restored, "replay produced a user message");
    assert.equal(restored.id, CLIENT, "replay restored the client id");
    assert.equal(
      restored.text?.includes("[voir:"),
      false,
      "no marker in replayed display either",
    );
    assert.equal(restored.text, "redeploy the torin secret");

    // 4. …and the retry AFTER the restart dedupes against the
    // replayed transcript — the exact storm-window case.
    const afterReplay = await sessionManager.sendMessage(
      folder,
      session.id,
      [{ type: "text", text: "redeploy the torin secret" }],
      { clientId: CLIENT },
    );
    assert.deepEqual(afterReplay, { id: CLIENT, duplicate: true });
    assert.equal(
      replayed.messages.filter((m) => m.id === CLIENT).length,
      1,
    );
    // A fresh id is a fresh send.
    const fresh = await sessionManager.sendMessage(
      folder,
      session.id,
      [{ type: "text", text: "second turn" }],
      { clientId: "idem-aaaa-bbbb-cccc-0002" },
    );
    assert.deepEqual(fresh, {
      id: "idem-aaaa-bbbb-cccc-0002",
      duplicate: false,
    });
  } finally {
    // Deregister stops the heartbeat interval (not unref'd — every
    // test file that registers a bridge does this) before the kill.
    await sessionManager.unregisterFolder(folder, "idem").catch(() => {});
    child.kill("SIGKILL");
  }
  // Let the turn settle so the test exits with no pending writes.
  await sleep(1200);
});

test("marker helpers: own-line and inline shapes, and real text is never touched", () => {
  const ID = "idem-aaaa-bbbb-cccc-0001";
  // Live-send shape: the marker is its own block/line.
  assert.equal(
    stripVoirMarker(`${voirMarker(ID)}\nhello world`),
    "hello world",
  );
  assert.equal(
    stripVoirMarker(`hello world\n${voirMarker(ID)}\n`),
    "hello world\n",
  );
  // Mock-replay shape: block joined with a space.
  assert.equal(stripVoirMarker(`${voirMarker(ID)} hello world`), "hello world");
  assert.equal(voirMarkerId(`${voirMarker(ID)} hello world`), ID);
  // Real text that happens to contain the token mid-sentence also
  // strips (the display contract: the marker is reserved vocabulary),
  // and plain text is never touched.
  assert.equal(voirMarkerId("plain text"), null);
  assert.equal(stripVoirMarker("no markers here"), "no markers here");
  assert.equal(stripVoirMarker("hello [voir: idem-aaaa-bbbb-cccc-0001] world"), "hello world");
});
