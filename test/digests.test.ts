import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sessionManager } from "../app/lib/sessions.server";
import type { SessionState } from "../app/lib/sessions.server";
import type { ChatMessage, InputOrigin } from "../app/lib/chat-types";

// Isolate the durable stores from dev-data.
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-digest-"));

const {
  buildDigestMaterial,
  renderDigestMaterial,
  digestStore,
  markDigestDirty,
  runBatch,
  dirtyDigestCount,
} = await import("../app/lib/digests.server");

/**
 * The digest lane (docs/conductor.md — digest pipeline):
 *
 *   - the material builder projects a transcript into the digest
 *     agent's prompt (title, size, first user turn, latest exchange)
 *   - the dirty queue + batcher: a window closes → one seed into
 *     the digest agent's folder, watermark-bounded (a session only
 *     re-digests after ~10 new messages)
 *   - no digest agent registered → the lane is inert
 *
 * The batcher's seeding target is exercised with a monkey-patched
 * seedConversation (the live path runs in conductor-loop.test.ts);
 * the material builder is the agent-visible contract, so it gets
 * the exact assertions.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const msg = (id: string, role: "user" | "agent", text: string): ChatMessage => ({
  id,
  role,
  kind: "text",
  text,
  at: Date.now(),
});

test("buildDigestMaterial projects the transcript the agent reads", () => {
  const session: SessionState = {
    id: "s-1",
    title: "Fix flaky E2E tests",
    createdAt: Date.now(),
    busy: false,
    messages: [
      msg("m1", "user", "The login suite fails every third run"),
      msg("m2", "agent", "Sounds like a race on the fixture seed."),
      msg("m3", "user", "Yes — pin the seed and retry?"),
      msg("m4", "agent", "Pinned in the fixture; suite green 20/20."),
    ],
  };
  const m = buildDigestMaterial("/c/work", session);
  assert.equal(m.folder, "/c/work");
  assert.equal(m.sessionId, "s-1");
  assert.equal(m.title, "Fix flaky E2E tests");
  assert.equal(m.msgCount, 4);
  assert.equal(m.firstUser, "The login suite fails every third run");
  assert.equal(m.lastUser, "Yes — pin the seed and retry?");
  assert.equal(m.lastAgent, "Pinned in the fixture; suite green 20/20.");

  const rendered = renderDigestMaterial(m);
  assert.match(rendered, /session s-1/);
  assert.match(rendered, /folder: \/c\/work/);
  assert.match(rendered, /first user turn: The login suite fails/);
  assert.match(rendered, /latest agent reply: Pinned in the fixture/);

  // Empty transcript: honest, not a crash.
  const empty = buildDigestMaterial("/c/work", {
    id: "s-2",
    messages: [],
  });
  assert.equal(empty.firstUser, null);
  assert.match(renderDigestMaterial(empty), /messages: 0/);
});

test("the batcher seeds one conversation and respects the watermark", async () => {
  // Seed a held session + a digest-role agent so digestFolder()
  // resolves and the material is in-memory. A real bridge makes
  // the whole lane honest — the same harness as multi-agent.
  const workFolder = await mkdtemp(join(tmpdir(), "voir-dig-w-"));
  const digFolder = await mkdtemp(join(tmpdir(), "voir-dig-d-"));
  const bridge = spawn(
    process.execPath,
    [
      join(ROOT, "bin/acp-spawn.mjs"),
      "--agent",
      `node ${join(ROOT, "bin/mock-acp.mjs")}`,
      "--name",
      "digester",
      "--ui",
      "http://127.0.0.1:1",
      "--no-register",
    ],
    { cwd: digFolder, stdio: ["ignore", "pipe", "pipe"] },
  );
  const agentUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("bridge never came up")), 10_000);
    bridge.stdout!.on("data", (b: Buffer) => {
      const m = b.toString().match(/on (http:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    bridge.on("exit", () => reject(new Error("bridge exited early")));
  });
  try {
    await sessionManager.registerFolder({
      path: workFolder,
      agentUrl,
      agentName: "worker",
    });
    await sessionManager.registerFolder({
      path: digFolder,
      agentUrl,
      agentName: "digester",
      role: "digest",
    });

    // The worker session holds a real transcript.
    const chat = await sessionManager.createSession(workFolder, "csv importer", "worker");
    chat.messages.push(msg("w1", "user", "quoted fields break parsing"));
    chat.messages.push(msg("w2", "agent", "State machine skips the escaped quote."));

    // Capture the seed the batcher would fire (the mock agent can't
    // call set_digests, so we stub the seeding and assert the call).
    const seeded: Array<{ folder: string; prompt: string; origin: InputOrigin }> = [];
    const realSeed = sessionManager.seedConversation.bind(sessionManager);
    (sessionManager as unknown as { seedConversation: unknown }).seedConversation =
      async (opts: { folder: string; prompt: string; origin: InputOrigin }) => {
        seeded.push(opts);
        return {} as SessionState;
      };

    try {
      markDigestDirty(workFolder, chat.id);
      assert.ok(dirtyDigestCount() > 0, "session marked dirty");
      const { seeded: n } = await runBatch();
      assert.equal(n, 1, "one session in the batch");
      assert.equal(seeded.length, 1, "one seed conversation");
      const s = seeded[0];
      assert.equal(s.folder, digFolder, "seeded into the digest agent's folder");
      assert.equal(s.origin.kind, "seed");
      if (s.origin.kind === "seed") {
        assert.equal(s.origin.mute, true, "digest lane is muted — never a push");
        assert.equal(s.origin.from, "digest-pipeline");
      }
      assert.match(s.prompt, /quoted fields break parsing/, "material in the prompt");
      assert.match(s.prompt, /set_digests/, "prompt asks for the write-back tool");

      // Watermark: the store's msgCount bounds re-digesting. Set the
      // watermark to the current size, mark dirty again, and the
      // batch skips it (not enough new messages).
      digestStore.set(workFolder, chat.id, {
        text: "CSV importer: escaped-quote handling in flight.",
        at: Date.now(),
        msgCount: chat.messages.length,
        by: "digest",
      });
      markDigestDirty(workFolder, chat.id);
      const skip = await runBatch();
      assert.equal(skip.seeded, 0, "no re-digest without ~10 new messages");

      // Enough new messages → back in the batch.
      for (let i = 0; i < 12; i++) {
        chat.messages.push(msg(`x${i}`, i % 2 ? "user" : "agent", `note ${i}`));
      }
      markDigestDirty(workFolder, chat.id);
      const again = await runBatch();
      assert.equal(again.seeded, 1, "re-digest once the watermark grew");
    } finally {
      (sessionManager as unknown as { seedConversation: unknown }).seedConversation =
        realSeed;
    }
  } finally {
    await sessionManager.unregisterFolder(digFolder, "digester").catch(() => {});
    await sessionManager.unregisterFolder(workFolder, "worker").catch(() => {});
    bridge.kill("SIGTERM");
  }
});

test("no digest agent registered → the lane is inert", async () => {
  // (the previous test unregistered its digest agent)
  markDigestDirty("/nowhere", "ghost-session");
  const { seeded } = await runBatch();
  assert.equal(seeded, 0, "nothing seeded without a digest agent");
});
