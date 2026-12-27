import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionManager } from "../app/lib/sessions.server";
import type { ChatMessage, InputOrigin } from "../app/lib/chat-types";

// Isolate the durable stores + status overlay from dev-data.
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-condloop-"));

const {
  dispatchTo,
  entryFor,
  setConductorState,
  humanBudget,
  chainMax,
} = await import("../app/lib/orchestrator.server");

/**
 * The conductor loop end to end against real mock agents
 * (bin/mock-acp.mjs behind bin/acp-spawn.mjs bridges — the
 * multi-agent.test.ts harness):
 *
 *   1. a conductor agent registers with role: "conductor"
 *   2. a human turn opens on the conductor chat (the live input
 *      that grants the dispatch budget)
 *   3. dispatchTo seeds a worker chat — the registry entry, the
 *      worker's transcript, the mute (relay carries the result)
 *   4. the worker settles (the mock auto-replies to the seeded
 *      prompt) → the relay seed lands in the conductor chat with
 *      the topic and grant
 *   5. the guards: budget exhaustion, freeze, chain cap
 *
 * This is the never-waiting loop: nothing here blocks on an
 * agent turn from the caller's side.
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
  name: string,
): Promise<{ child: ChildProcess; agentUrl: string }> {
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "bin/acp-spawn.mjs"),
      "--agent",
      `node ${join(ROOT, "bin/mock-acp.mjs")}`,
      "--name",
      name,
      "--ui",
      "http://127.0.0.1:1",
      "--no-register",
    ],
    { cwd: folder, stdio: ["ignore", "pipe", "pipe"] },
  );
  const agentUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`bridge ${name} never came up`)),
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
      reject(new Error(`bridge ${name} exited before listening`)),
    );
  });
  return { child, agentUrl };
}

test("the conductor loop: dispatch → worker settle → relay, with guards", async () => {
  const conductorFolder = await mkdtemp(join(tmpdir(), "voir-cond-c-"));
  const workerFolder = await mkdtemp(join(tmpdir(), "voir-cond-w-"));
  const a = await startBridge(conductorFolder, "conductor");
  const w = await startBridge(workerFolder, "worker");
  try {
    // 1. The conductor registers with its role; the worker like any
    //    classic agent.
    await sessionManager.registerFolder({
      path: conductorFolder,
      agentUrl: a.agentUrl,
      agentName: "conductor",
      role: "conductor",
    });
    await sessionManager.registerFolder({
      path: workerFolder,
      agentUrl: w.agentUrl,
      agentName: "worker",
    });
    const conductorState = sessionManager.getFolder(conductorFolder, "conductor");
    assert.ok(conductorState, "conductor agent registered");
    assert.equal(conductorState!.role, "conductor");

    // 2. A human turn opens the conductor chat — pre-binding the
    //    input that dispatchTo charges against.
    const condChat = await sessionManager.createSession(
      conductorFolder,
      "orchestrate",
      "conductor",
    );
    sessionManager.sendMessage(conductorFolder, condChat.id, [
      { type: "text", text: "please look into the csv importer" },
    ]);
    assert.ok(
      await until(() => condChat.messages.some((m) => m.role === "agent")),
      "conductor turn never produced output",
    );

    // 3. Dispatch to the worker.
    const res = await dispatchTo({
      conductorFolder,
      conductorSessionId: condChat.id,
      folder: workerFolder,
      topic: "csv importer",
      brief: "Figure out why quoted fields break parsing.",
    });
    assert.equal((res as { ok?: boolean }).ok, true, JSON.stringify(res));
    const ok = res as Exclude<typeof res, { refused: string }>;
    assert.equal(ok.folder, workerFolder);
    assert.equal(ok.budgetLeft, 2, "human budget 3, one spent");

    const entry = entryFor(workerFolder, ok.sessionId);
    assert.ok(entry, "worker registered in the dispatch registry");
    assert.equal(entry!.conductorSessionId, condChat.id);
    assert.equal(entry!.report, true, "relay armed by default");

    // The worker's transcript: the seeded brief with provenance.
    const workerSession = sessionManager.lookupSession(
      workerFolder,
      ok.sessionId,
    )?.session;
    assert.ok(workerSession, "worker session held");
    const seededInput = workerSession!.messages.find(
      (m): m is ChatMessage & { kind: "text" } =>
        m.role === "user" && m.kind === "text",
    );
    assert.ok(seededInput, "brief landed as the worker's first turn");
    assert.match(
      seededInput.text!,
      /\[from: conductor · csv importer\]/,
      "provenance marker rides the brief",
    );
    // Attribution: the worker's agent messages answer the brief.
    const agentReply = await until(() => {
      const reply = workerSession!.messages.find(
        (m) => m.role === "agent" && m.kind === "text" && m.text,
      ) as (ChatMessage & { kind: "text"; replyTo?: string }) | undefined;
      return !!reply;
    });
    assert.ok(agentReply, "worker never replied");
    const stamped = workerSession!.messages.find(
      (m) => m.role === "agent" && "replyTo" in m && m.replyTo,
    );
    assert.equal(
      stamped && "replyTo" in stamped ? stamped.replyTo : undefined,
      seededInput!.id,
      "agent output is paired back to the brief",
    );

    // 4. The worker settles → the relay seed lands in the conductor
    //    chat with the topic and grant.
    assert.ok(
      await until(
        () =>
          condChat.messages.some(
            (m) =>
              m.role === "user" &&
              m.kind === "text" &&
              /\[from: worker csv importer\]/.test(m.text ?? ""),
          ),
        30_000,
      ),
      "relay seed never landed in the conductor chat",
    );
    const relayInput = condChat.messages.find(
      (m): m is ChatMessage & { kind: "text" } =>
        m.role === "user" &&
        m.kind === "text" &&
        /\[from: worker csv importer\]/.test(m.text ?? ""),
    );
    assert.ok(relayInput, "relay seed landed");
    assert.match(relayInput.text!, /state: waiting/);
    assert.match(relayInput!.text!, /voir:s:/, "relay quotes the session chip");
    // The relay carries its grant on the conductor session: an
    // idle chat pre-binds the seed as the live input, a busy one
    // queues it — either way the TurnInput is there with origin
    // relay.
    const bound =
      condChat.liveInput?.inputId === relayInput.id
        ? condChat.liveInput
        : condChat.pendingInputs?.find((i) => i.inputId === relayInput.id);
    assert.ok(bound, "relay input queued on the conductor session");
    assert.equal(bound!.origin.kind, "relay");
    if (bound!.origin.kind === "relay") {
      assert.equal(bound!.origin.grant, 1, "relay grant is min(left, max)");
    }

    // 5. Guards — server-enforced, never prompt-based. Inject the
    //    bound input directly for determinism: the pairing itself
    //    was proven above; here the budget/freeze/chain/confirm
    //    decisions are the subject.
    const condSession = sessionManager.lookupSession(
      conductorFolder,
      condChat.id,
    )!.session;
    const boundInput = (
      origin: Extract<InputOrigin, { kind: "human" } | { kind: "relay" }>,
      spent: number,
    ) => {
      condSession.liveInput = {
        inputId: "guard-input",
        origin,
        spent,
      };
      condSession.turnStampOpen = true;
      return condSession.liveInput;
    };

    // Budget: the human grant is exhausted → structured refusal.
    boundInput({ kind: "human" }, humanBudget());
    const refused = await dispatchTo({
      conductorFolder,
      conductorSessionId: condChat.id,
      folder: workerFolder,
      topic: "one too many",
      brief: "must refuse",
    });
    assert.equal((refused as { refused?: string }).refused, "budget");

    // Freeze halts everything, even with budget left.
    boundInput({ kind: "human" }, 0);
    setConductorState(conductorFolder, { frozen: true });
    const frozenRes = await dispatchTo({
      conductorFolder,
      conductorSessionId: condChat.id,
      folder: workerFolder,
      topic: "while frozen",
      brief: "must refuse",
    });
    assert.equal((frozenRes as { refused?: string }).refused, "frozen");
    setConductorState(conductorFolder, { frozen: false });

    // Autopilot off: the same call proposes instead of acting;
    // the confirmed re-call dispatches.
    setConductorState(conductorFolder, { autopilot: false });
    const proposal = await dispatchTo({
      conductorFolder,
      conductorSessionId: condChat.id,
      folder: workerFolder,
      topic: "proposed",
      brief: "must propose",
    });
    assert.equal((proposal as { refused?: string }).refused, "confirm");
    const confirmRes = await dispatchTo({
      conductorFolder,
      conductorSessionId: condChat.id,
      folder: workerFolder,
      topic: "proposed",
      brief: "approved by the user",
      confirm: true,
    });
    assert.equal((confirmRes as { ok?: boolean }).ok, true, "confirm dispatches");
    setConductorState(conductorFolder, { autopilot: true });

    // Chain brake: a relay turn may not relay forever.
    boundInput({ kind: "relay", topic: "chain test", grant: 1 }, 0);
    condSession.chainSinceHuman = chainMax();
    const chained = await dispatchTo({
      conductorFolder,
      conductorSessionId: condChat.id,
      folder: workerFolder,
      topic: "chain too deep",
      brief: "must refuse",
    });
    assert.equal((chained as { refused?: string }).refused, "chain");
    condSession.chainSinceHuman = 0;
  } finally {
    await sessionManager.unregisterFolder(conductorFolder, "conductor").catch(() => {});
    await sessionManager.unregisterFolder(workerFolder, "worker").catch(() => {});
    a.child.kill("SIGTERM");
    w.child.kill("SIGTERM");
  }
});
