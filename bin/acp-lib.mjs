// acp-lib — the reusable core of the acp-spawn launcher.
//
// Everything here is process plumbing shared by the one-shot
// launcher (bin/acp-spawn.mjs) and the resident supervisor
// (bin/voir-supervisor.mjs):
//
//   launchAgent()      spawn an agent child + expose it as an
//                      ACP JSON-RPC 2.0 HTTP endpoint (the bridge)
//   createRegistrar()  register the bridge with a Voir instance,
//                      keep re-registering (so a Voir restart
//                      self-heals), unregister on shutdown
//
// The bridge shape (see docs/sandbox.md):
//   POST <url>  one JSON-RPC message per request body
//               200 + JSON-RPC response (requests, held open for
//                   as long as the agent works — a session/prompt
//                   turn runs minutes — and settled 502 immediately
//                   if the agent child dies meanwhile)
//               204 (notifications)
//               204/503 for the local `ping` health probe
//   GET  <url>  text/event-stream, one JSON-RPC message per
//               `data:` line (flushed immediately, so a
//               reconnecting client's fetch resolves right away)
//
// Nothing in this file knows about presets, state files or
// supervision policy — those live in the callers.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Load the voir repo's .env (dotenv-style, shell env wins) — the
 * same file bin/server.ts loads. Called explicitly by the
 * launchers (acp-spawn, the supervisor), never as an import side
 * effect, so tests importing this module stay hermetic. Resolved
 * from this file's own location — the launchers are voir's own
 * bin/ scripts — and silently no-ops when the repo .env is absent
 * (npm-installed copies).
 *
 * DELIBERATELY A WHITELIST, not "everything": acp-spawn falls back
 * to env for its own flags (AGENT, NAME, UI, PORT, BIND, URL), so
 * loading the server's whole .env would hijack launchers with the
 * server's PORT (=9000) and friends. Only the values agents need
 * in their spawn env belong here — today:
 *   VOIR_INFO_TOKEN           folder-info write token (docs/folder-info.md)
 *   VOIR_ORCHESTRATOR_TOKEN   orchestration MCP token (docs/conductor.md
 *                             — the conductor's dispatch tools and the
 *                             digest agent's set_digests auth; same
 *                             fail-closed class as the info token)
 */
const REPO_ENV_KEYS = ["VOIR_INFO_TOKEN", "VOIR_ORCHESTRATOR_TOKEN"];

export function loadRepoEnv() {
  const path = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");
  if (!existsSync(path)) return;
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (!m || !REPO_ENV_KEYS.includes(m[1])) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(m[1] in process.env)) process.env[m[1]] = value;
  }
}

/**
 * A short generated agent name: `agent-<6 hex>`. Unique enough
 * for the handful of agents one machine runs; the point is that
 * unnamed spawns get distinct identities (Voir keys agents by
 * path + name), so two ad-hoc agents in one worktree coexist
 * without anyone having to invent names.
 */
export function randomName(prefix = "agent") {
  return `${prefix}-${randomBytes(3).toString("hex")}`;
}

// -----------------------------------------------------------------------
// Ports and URLs
// -----------------------------------------------------------------------

/** Pick a free TCP port on loopback. */
export function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/**
 * The URL the UI will call the bridge under. Depends on whether
 * the launcher and the UI share a network namespace:
 *   - on-host: bind=127.0.0.1, no --url → http://127.0.0.1:<port>/
 *   - container: bind=0.0.0.0 + url=http://<svc>:<port>/ (the UI
 *     reaches the agent under a compose service name)
 * Throws on an unsupported protocol or malformed URL.
 */
export function resolveAgentUrl({ bind, port, url }) {
  if (url) {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error(`unsupported protocol: ${u.protocol}`);
    }
    const full = u.toString();
    return full.endsWith("/") ? full : full + "/";
  }
  return `http://${bind}:${port}/`;
}

// -----------------------------------------------------------------------
// Agent + bridge
// -----------------------------------------------------------------------

/**
 * Spawn an agent child speaking ACP JSON-RPC over stdio and
 * expose it as the HTTP bridge described in the header.
 *
 * `spec` is a command + args split on whitespace:
 *   "pi-acp"  |  "fence exec --private . -- pi-acp"
 * A single token is just the command; paths with spaces inside
 * one argument aren't supported — wrap them in a script.
 *
 * `onChildExit(code, signal)` fires when the child dies on its
 * own (not via stop()). The launcher treats that as fatal; the
 * supervisor treats it as "restart me".
 *
 * Returns { child, server, port, agentUrl, stop() }. stop() is
 * idempotent and does NOT wait for the child to acknowledge.
 */
export async function launchAgent({
  spec,
  cwd,
  bind = "127.0.0.1",
  port = null,
  url = null,
  sseLifetime = null,
  label = null,
  env = {},
  onChildExit = null,
}) {
  const folder = cwd;
  const agentSpec = String(spec).trim().split(/\s+/).filter(Boolean);
  if (agentSpec.length === 0) throw new Error("empty agent spec");
  const [agentCmd, ...agentArgs] = agentSpec;
  const tag = label ?? agentSpec[0];

  let stopped = false;
  const child = spawn(agentCmd, agentArgs, {
    cwd: folder,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      ACP_FOLDER: folder,
      // Voir detection for env-gated agent extensions (pi's
      // voir-rich nudge — docs/rich-content.md). Only sessions
      // launched for voir carry it; terminal/print runs don't.
      VOIR: "1",
      ...env,
    },
  });
  child.stderr.on("data", (b) => process.stderr.write(`[${tag}] ${b}`));
  // A write to an already-dead child must not crash the bridge
  // with an unhandled EPIPE: the exit handler below settles any
  // pending requests, and the failed write simply lands nowhere.
  child.stdin.on("error", () => {});
  child.on("error", (err) => {
    if (stopped) return;
    process.stderr.write(
      `[${tag}] failed to start: ${err.message}\n` +
        `[${tag}] hint: is the agent on PATH? try \`command -v ${agentCmd}\`\n`,
    );
  });
  child.on("exit", (code, signal) => {
    // Dead agents owe no more responses: settle whatever the
    // bridge is still holding so clients fail fast and honestly.
    failPending(`agent exited (code ${code ?? "?"}) with requests pending`);
    if (stopped) return; // our own stop(); no event
    onChildExit?.(code, signal);
  });

  // JSON-RPC framing on stdout → request responses + SSE push
  const pending = new Map();
  const sseClients = new Set();

  // Sentinels for held requests resolved outside the stdout path:
  // the awaiting POST handler must not write to a response that
  // has already been served (502) or abandoned (client left).
  const SETTLED_ELSEWHERE = Symbol("settled-elsewhere");
  const CLIENT_GONE = Symbol("client-gone");

  // Settle every pending request at once — the agent child died
  // (or the bridge is stopping) and can never answer them. Each
  // POST gets an honest 502 instead of hanging. This is the
  // liveness story for long-held ACP requests: there is no timeout
  // race on the request path (a session/prompt turn runs minutes),
  // but a dead agent settles everything it owes immediately.
  const failPending = (message) => {
    const entries = Array.from(pending.values());
    pending.clear();
    for (const { resolve, res } of entries) {
      try {
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message },
          }),
        );
      } catch {}
      resolve(SETTLED_ELSEWHERE);
    }
  };
  let stdoutBuf = "";
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString();
    let i;
    while ((i = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, i).trim();
      stdoutBuf = stdoutBuf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      } else if (msg.method) {
        for (const sse of sseClients) {
          try {
            sse.write(`data: ${line}\n\n`);
          } catch {}
        }
      }
    }
  });

  const actualPort = port ?? (await findFreePort());
  const agentUrl = resolveAgentUrl({ bind, port: actualPort, url });

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        // Transport-level health probe. `ping` is not an ACP
        // method — it's the heartbeat the UI sends every 10s.
        // Answer it here instead of forwarding it into the
        // agent: forwarded as a JSON-RPC notification it was
        // fire-and-forget (204 came back regardless of the
        // child's state), and agents that don't implement the
        // method (pi-acp) logged -32601 spam on every
        // heartbeat. Liveness here = bridge up AND child alive.
        if (body.method === "ping" && body.id === undefined) {
          const alive = child.exitCode === null && !stopped;
          res.statusCode = alive ? 204 : 503;
          res.end();
          return;
        }
        if (body.id !== undefined) {
          const id = body.id;
          // Hold the response open until the agent replies. An ACP
          // request runs for as long as the work does — a
          // `session/prompt` turn easily takes minutes, `session/load`
          // can replay a large history — so there is no timeout race
          // here. Liveness is child-driven instead: when the agent
          // exits (or the bridge stops) every held request is settled
          // 502 immediately (failPending above). A client that gives
          // up early just drops out of `pending`; a late agent reply
          // for it is discarded by the framing loop.
          const reply = await new Promise((resolve) => {
            pending.set(id, { resolve, res });
            res.on("close", () => {
              const e = pending.get(id);
              if (e && e.res === res) {
                pending.delete(id);
                resolve(CLIENT_GONE);
              }
            });
            child.stdin.write(JSON.stringify(body) + "\n");
          });
          pending.delete(id);
          if (reply === SETTLED_ELSEWHERE || reply === CLIENT_GONE) return;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(reply));
        } else {
          child.stdin.write(JSON.stringify(body) + "\n");
          res.statusCode = 204;
          res.end();
        }
      } else if (req.method === "GET") {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.writeHead(200);
        // Flush the response head immediately: Node buffers
        // headers until the first write/end otherwise, so an SSE
        // client's fetch (and thus its reconnect detection)
        // wouldn't resolve until the agent happens to push its
        // first notification. For a client that just reconnected
        // after a drop, that can be a full keep-alive interval
        // of dead time.
        res.flushHeaders();
        sseClients.add(res);
        const ka = setInterval(() => {
          try {
            res.write(": ka\n\n");
          } catch {}
        }, 15_000);
        // Test aid: forcibly end the stream after a lifetime,
        // simulating a proxy timeout / network drop.
        let lifetime = null;
        if (sseLifetime && sseLifetime > 0) {
          lifetime = setTimeout(() => {
            try {
              res.end();
            } catch {}
          }, sseLifetime);
        }
        req.on("close", () => {
          clearInterval(ka);
          if (lifetime) clearTimeout(lifetime);
          sseClients.delete(res);
        });
      } else {
        res.statusCode = 405;
        res.end();
      }
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(actualPort, bind, resolve);
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    failPending("bridge stopped with requests pending");
    server.close();
    server.closeAllConnections?.();
    child.kill("SIGTERM");
  };

  return { child, server, port: actualPort, agentUrl, stop };
}

// -----------------------------------------------------------------------
// Registration
// -----------------------------------------------------------------------

const REREGISTER_INTERVAL_MS = 30_000;

/**
 * Owns one bridge's relationship with the UI:
 *
 *   await register()    initial registration, retried with a 10s
 *                       backoff until it lands (the UI may be
 *                       restarting). Resolves once registered.
 *   keepRegistered()    re-POST every 30s so a UI restart
 *                       self-heals (the UI keeps all state in
 *                       memory; the registration is the only
 *                       thing that went missing). A failed
 *                       re-POST is retried on the same cadence —
 *                       only stop() halts the loop.
 *   async unregister()   best-effort DELETE on shutdown.
 *   stop()              stop the keep-alive loop (unregister is
 *                       still safe afterwards).
 *
 * State transitions are logged; routine re-registrations are not.
 */
export function createRegistrar({
  ui,
  folder,
  agentUrl,
  agentName,
  reregisterMs = REREGISTER_INTERVAL_MS,
  describe = null,
}) {
  let registered = false;
  let stopping = false;
  let timer = null;

  const post = async () => {
    // Extra registration payload (supervisor awareness: which
    // preset runs here, the catalog's preset names, loopback API
    // coordinates). Built per POST, not once at creation — the
    // caller's state can change mid-run (SIGHUP config reload,
    // a preset switched in place) and the next re-registration
    // must carry the truth as it is NOW.
    const extra =
      typeof describe === "function" ? describe() : undefined;
    const res = await fetch(`${ui}/api/folders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: folder,
        agentUrl,
        agentName,
        ...(extra && typeof extra === "object" ? extra : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${res.status} ${text}`);
    }
    return res.json();
  };

  const register = async () => {
    for (;;) {
      try {
        const body = await post();
        registered = true;
        const browse = `${ui.replace(/\/$/, "")}${body.browse}`;
        console.log(`registered → browse: ${browse}`);
        return body;
      } catch (err) {
        if (stopping) return null;
        console.error(
          `failed to register with ${ui} (${err.message}) — retrying in 10s`,
        );
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
  };

  const keepRegistered = () => {
    if (timer) return;
    timer = setInterval(() => {
      // The POST runs whether or not the last one failed: a
      // lost registration must keep being retried until it
      // lands. (`registered` gates only the transition logs.)
      if (stopping) return;
      post()
        .then(() => {
          if (!registered) {
            registered = true;
            console.log(`re-registered with ${ui}`);
          }
        })
        .catch((err) => {
          if (registered) {
            registered = false;
            console.error(
              `lost registration with ${ui} (${err.message}) — will retry`,
            );
          }
        });
    }, reregisterMs);
  };

  const unregister = async () => {
    try {
      const url = `${ui}/api/folders?path=${encodeURIComponent(folder)}` +
        (agentName ? `&name=${encodeURIComponent(agentName)}` : "");
      await fetch(url, { method: "DELETE" });
    } catch {}
  };

  const stop = () => {
    stopping = true;
    if (timer) clearInterval(timer);
    timer = null;
  };

  return { register, keepRegistered, unregister, stop };
}