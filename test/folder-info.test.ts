import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  FolderInfoStore,
  FLUSH_DEBOUNCE_MS,
  MAX_ENTRIES,
  parseInfoEntry,
} from "../app/lib/folder-info.server";
import {
  action as infoAction,
  loader as infoLoader,
} from "../app/routes/api.folder-info";
import {
  action as mcpAction,
  loader as mcpLoader,
} from "../app/routes/api.mcp";

/**
 * The folder-info surface (docs/folder-info.md) — three layers,
 * one file: the store (pure data layer), the HTTP API
 * (POST /api/folder-info — the machine write path), and the MCP
 * endpoint (/mcp — the agent write path). All against real
 * tmpdirs and real Request objects; no bridge needed, the
 * surface is deliberately decoupled from the ACP agent world.
 */

// The store persists under VOIR_DATA_DIR: isolate the writes
// from the repo's dev-data (must be set before first store
// access; the singleton reads the env lazily per call).
process.env.VOIR_DATA_DIR = await mkdtemp(join(tmpdir(), "voir-folder-info-"));

const TOKEN = "test-info-token";
process.env.VOIR_INFO_TOKEN = TOKEN;

// A real, existing folder — the routes require it (existence is
// the honest check for "a worktree this host can see").
const FOLDER = await mkdtemp(join(tmpdir(), "voir-board-"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function tmpFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "voir-info-store-"));
  return join(dir, "folder-info.json");
}

// -----------------------------------------------------------------------
// Store
// -----------------------------------------------------------------------

test("store: upsert by key, freshest first, trailing slash is the same folder", async () => {
  const store = new FolderInfoStore(await tmpFile());
  assert.deepEqual(store.getInfo("/w/feat-42"), []);

  const a = store.setEntry("/w/feat-42", {
    key: "test-env",
    kind: "link",
    label: "Test env",
    value: "http://localhost:5173",
  });
  assert.ok(a.at > 0, "at is stamped");
  await sleep(5);
  store.setEntry("/w/feat-42", {
    key: "unit-tests",
    kind: "state",
    label: "Unit tests",
    value: "green",
  });

  let board = store.getInfo("/w/feat-42");
  assert.equal(board.length, 2);
  assert.ok(board[0].at >= board[1].at, "freshest first");
  assert.equal(board[0].key, "unit-tests");

  // Upsert: same key replaces, never duplicates.
  const b = store.setEntry("/w/feat-42", {
    key: "test-env",
    kind: "link",
    label: "Test env (staging)",
    value: "http://staging:5173",
    by: "pi",
  });
  assert.ok(b.at >= a.at, "upsert bumps at");
  board = store.getInfo("/w/feat-42");
  assert.equal(board.length, 2);
  assert.equal(
    board.find((e) => e.key === "test-env")?.value,
    "http://staging:5173",
  );
  assert.equal(board.find((e) => e.key === "test-env")?.by, "pi");

  // Path normalization: a trailing slash is the same folder.
  assert.equal(store.getInfo("/w/feat-42/").length, 2);
  await store.flush();
});

test("store: clearEntry removes one key or the whole board", async () => {
  const store = new FolderInfoStore(await tmpFile());
  store.setEntry("/w", { key: "a", kind: "note", label: "A", value: "1" });
  store.setEntry("/w", { key: "b", kind: "note", label: "B", value: "2" });
  assert.equal(store.clearEntry("/w", "missing"), 0);
  assert.equal(store.clearEntry("/w", "a"), 1);
  assert.equal(store.getInfo("/w").length, 1);
  assert.equal(store.clearEntry("/w"), 1);
  assert.deepEqual(store.getInfo("/w"), []);
  // Clearing an unknown folder is a no-op, not an error.
  assert.equal(store.clearEntry("/nope"), 0);
  await store.flush();
});

test("store: the board caps at MAX_ENTRIES, evicting the stalest other entry", async () => {
  const store = new FolderInfoStore(await tmpFile());
  for (let i = 0; i < MAX_ENTRIES; i++) {
    store.setEntry("/w", {
      key: `e-${i}`,
      kind: "note",
      label: `E${i}`,
      value: String(i),
    });
    await sleep(2); // distinct `at`s so "stalest" is deterministic
  }
  assert.equal(store.getInfo("/w").length, MAX_ENTRIES);

  // A new key beyond the cap evicts the stalest (e-0)…
  store.setEntry("/w", {
    key: "overflow",
    kind: "note",
    label: "Overflow",
    value: "x",
  });
  const board = store.getInfo("/w");
  assert.equal(board.length, MAX_ENTRIES);
  assert.ok(!board.some((e) => e.key === "e-0"), "stalest evicted");
  assert.ok(board.some((e) => e.key === "overflow"));

  // …but an upsert into the full board never evicts itself.
  await sleep(2);
  store.setEntry("/w", {
    key: "e-1",
    kind: "note",
    label: "E1 updated",
    value: "updated",
  });
  const after = store.getInfo("/w");
  assert.equal(after.length, MAX_ENTRIES);
  assert.equal(
    after.find((e) => e.key === "e-1")?.value,
    "updated",
    "upsert survives its own cap check",
  );
  // e-2 is now the stalest entry from before the upsert; still
  // present because the upsert to e-1 evicts nothing.
  assert.ok(after.some((e) => e.key === "e-2"));
  await store.flush();
});

test("store: persistence across instances via atomic flush", async () => {
  const file = await tmpFile();
  const a = new FolderInfoStore(file);
  a.setEntry("/w/feat-42", {
    key: "test-env",
    kind: "link",
    label: "Test env",
    value: "http://localhost:5173",
  });
  await a.flush();

  // Atomic: no tmp file left behind by the rename.
  assert.deepEqual(await readdir(dirname(file)), ["folder-info.json"]);

  // A fresh instance (simulated restart) reads it back — the
  // board survives restarts by design.
  const b = new FolderInfoStore(file);
  assert.equal(b.getInfo("/w/feat-42")[0]?.value, "http://localhost:5173");
});

test("store: corrupt file degrades to empty, wrong version starts empty", async () => {
  const { writeFile } = await import("node:fs/promises");
  const file = await tmpFile();
  await writeFile(file, "{ not json", "utf8");
  const store = new FolderInfoStore(file);
  assert.deepEqual(store.getInfo("/w"), []);
  store.setEntry("/w", { key: "a", kind: "note", label: "A", value: "1" });
  await store.flush();
  const b = new FolderInfoStore(file);
  assert.equal(b.getInfo("/w").length, 1);

  await writeFile(
    file,
    JSON.stringify({ version: 99, folders: { "/w": { entries: {} } } }),
    "utf8",
  );
  const c = new FolderInfoStore(file);
  assert.deepEqual(c.getInfo("/w"), []);
});

test("store: sanitize drops malformed entries", async () => {
  const { writeFile } = await import("node:fs/promises");
  const file = await tmpFile();
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      folders: {
        "/w": {
          entries: {
            good: { key: "good", kind: "state", label: "G", value: "1", at: 1 },
            // key mismatch with the record's own key field
            liar: { key: "other", kind: "state", label: "L", value: "2", at: 2 },
            // kind we never write
            weird: { key: "weird", kind: "mood", label: "W", value: "3", at: 3 },
            // missing at
            timeless: { key: "timeless", kind: "note", label: "T", value: "4" },
          },
        },
      },
    }),
    "utf8",
  );
  const store = new FolderInfoStore(file);
  const board = store.getInfo("/w");
  assert.equal(board.length, 1);
  assert.equal(board[0].key, "good");
});

// -----------------------------------------------------------------------
// parseInfoEntry — the shared write validation
// -----------------------------------------------------------------------

test("parseInfoEntry: defaults, trimming and caps", () => {
  const ok = parseInfoEntry({
    key: "test-env",
    label: "  Test env ",
    value: " http://localhost:5173 ",
  });
  assert.ok(ok.ok);
  assert.equal(ok.entry.kind, "note", "kind defaults to note");
  assert.equal(ok.entry.label, "Test env");
  assert.equal(ok.entry.value, "http://localhost:5173");
  assert.equal(ok.entry.url, undefined);
  assert.equal(ok.entry.by, undefined);

  const link = parseInfoEntry({
    key: "test-env",
    kind: "link",
    label: "Test env",
    value: "preview",
    url: "https://preview.example.com",
    by: "  pi · auth  ",
  });
  assert.ok(link.ok);
  assert.equal(link.entry.url, "https://preview.example.com");
  assert.equal(link.entry.by, "pi · auth");
});

test("parseInfoEntry: rejects junk — key, label, value, url", () => {
  assert.ok(!parseInfoEntry({ key: "", label: "L", value: "V" }).ok, "empty key");
  assert.ok(!parseInfoEntry({ key: "bad key!", label: "L", value: "V" }).ok, "key slug");
  assert.ok(!parseInfoEntry({ key: "k", label: "", value: "V" }).ok, "empty label");
  assert.ok(!parseInfoEntry({ key: "k", label: "L", value: "" }).ok, "empty value");
  assert.ok(
    !parseInfoEntry({ key: "k", label: "L", value: "V", url: "ftp://x" }).ok,
    "non-http url",
  );
  assert.ok(
    !parseInfoEntry({ key: "k", label: "L", value: "V", url: "not a url" }).ok,
    "garbage url",
  );
  assert.ok(!parseInfoEntry("nope").ok, "not an object");
  assert.ok(!parseInfoEntry(null).ok, "null");
});

// -----------------------------------------------------------------------
// HTTP API — the machine write path + the Info tab's poll
// -----------------------------------------------------------------------

function apiGet(folder: string): Promise<Response> {
  return (infoLoader({
    request: new Request(`http://voir.test/api/folder-info?folder=${encodeURIComponent(folder)}`),
  } as Parameters<typeof infoLoader>[0])) as Promise<Response>;
}

function apiPost(body: unknown, token: string | null = TOKEN): Promise<Response> {
  return (infoAction({
    request: new Request("http://voir.test/api/folder-info", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { "x-voir-token": token } : {}),
      },
      body: JSON.stringify(body),
    }),
  } as Parameters<typeof infoAction>[0])) as Promise<Response>;
}

test("api: GET returns the board; unknown folder 400s", async () => {
  const res = await apiGet(FOLDER);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { folder: string; entries: unknown[] };
  assert.equal(data.folder, FOLDER);
  assert.deepEqual(data.entries, []);

  const bad = await apiGet("relative/path");
  assert.equal(bad.status, 400);
  const gone = await apiGet("/no/such/dir");
  assert.equal(gone.status, 400);
});

test("api: POST upserts with token auth; clear removes", async () => {
  assert.equal((await apiPost({ folder: FOLDER, key: "t", label: "L", value: "V" }, null)).status, 401);
  assert.equal((await apiPost({ folder: FOLDER, key: "t", label: "L", value: "V" }, "wrong")).status, 401);

  const res = await apiPost({
    folder: FOLDER,
    key: "test-env",
    kind: "link",
    label: "Test env",
    value: "http://localhost:5173",
    by: "cron",
  });
  assert.equal(res.status, 200);
  const data = (await res.json()) as { ok: boolean; count: number };
  assert.ok(data.ok);
  assert.equal(data.count, 1);

  const read = (await (await apiGet(FOLDER)).json()) as {
    entries: { key: string; value: string }[];
  };
  assert.equal(read.entries[0].value, "http://localhost:5173");

  const cleared = await apiPost({ folder: FOLDER, clear: "test-env" });
  assert.equal(cleared.status, 200);
  assert.equal(((await cleared.json()) as { removed: number }).removed, 1);

  const all = await apiPost({ folder: FOLDER, key: "x", label: "X", value: "1" });
  assert.equal(all.status, 200);
  const wipe = await apiPost({ folder: FOLDER, clear: true });
  assert.equal(((await wipe.json()) as { removed: number }).removed, 1);

  assert.equal((await apiPost({ folder: FOLDER, clear: 42 })).status, 400);
  assert.equal((await apiPost({ key: "k", label: "L", value: "V" })).status, 400, "no folder");
});

test("api: 503 when the token is unset", async () => {
  const saved = process.env.VOIR_INFO_TOKEN;
  process.env.VOIR_INFO_TOKEN = "";
  try {
    const res = await apiPost({ folder: FOLDER, key: "t", label: "L", value: "V" });
    assert.equal(res.status, 503);
  } finally {
    process.env.VOIR_INFO_TOKEN = saved;
  }
});

// -----------------------------------------------------------------------
// /mcp — the agent write path (streamable HTTP, stateless)
// -----------------------------------------------------------------------

let rpcId = 0;

function mcpPost(
  body: unknown,
  opts: { token?: string | null; folder?: string } = {},
): Promise<Response> {
  const url = `http://voir.test/mcp?folder=${encodeURIComponent(opts.folder ?? FOLDER)}`;
  const token = opts.token === undefined ? TOKEN : opts.token;
  return (mcpAction({
    request: new Request(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { "x-voir-token": token } : {}),
      },
      body: JSON.stringify(body),
    }),
  } as Parameters<typeof mcpAction>[0])) as Promise<Response>;
}

function rpc(method: string, params: unknown, opts?: { token?: string | null }) {
  return mcpPost({ jsonrpc: "2.0", id: ++rpcId, method, params }, opts);
}

async function rpcJson(res: Response): Promise<Record<string, unknown>> {
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  return (await res.json()) as Record<string, unknown>;
}

test("mcp: auth + folder binding on every request", async () => {
  assert.equal((await rpc("ping", {}, { token: null })).status, 401);
  assert.equal((await rpc("ping", {}, { token: "wrong" })).status, 401);
  assert.equal((await rpc("ping", {}, { token: "" })).status, 401);

  // No folder in the URL → 400 even with a valid token.
  const noFolder = await mcpPost({ jsonrpc: "2.0", id: 1, method: "ping" }, {
    folder: "",
  });
  assert.equal(noFolder.status, 400);

  const relative = await (mcpAction({
    request: new Request("http://voir.test/mcp?folder=relative/path", {
      method: "POST",
      headers: { "x-voir-token": TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    }),
  } as Parameters<typeof mcpAction>[0])) as Response;
  assert.equal(relative.status, 400);

  const saved = process.env.VOIR_INFO_TOKEN;
  process.env.VOIR_INFO_TOKEN = "";
  try {
    const off = await rpc("ping", {});
    assert.equal(off.status, 503);
  } finally {
    process.env.VOIR_INFO_TOKEN = saved;
  }
});

test("mcp: initialize echoes the protocol version, advertises tools", async () => {
  const res = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pi", version: "1" },
  });
  const body = await rpcJson(res);
  const result = body.result as {
    protocolVersion: string;
    capabilities: { tools?: unknown };
    serverInfo: { name: string };
  };
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.ok(result.capabilities.tools, "tools capability advertised");
  assert.equal(result.serverInfo.name, "voir");

  // Notifications (no id) are accepted with 202 and no body.
  const note = await mcpPost({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(note.status, 202);
  assert.equal(await note.text(), "");
});

test("mcp: tools/list serves the three board tools", async () => {
  const res = await rpc("tools/list", {});
  const body = await rpcJson(res);
  const tools = (body.result as { tools: { name: string }[] }).tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    ["set_info", "clear_info", "get_info"],
  );
  const set = tools[0] as unknown as { inputSchema: { required?: string[] } };
  assert.deepEqual(set.inputSchema.required, ["key", "label", "value"]);
});

test("mcp: tools/call set_info writes the board and echoes it", async () => {
  const res = await rpc("tools/call", {
    name: "set_info",
    arguments: {
      key: "test-env",
      kind: "link",
      label: "Test env",
      value: "http://localhost:5173",
      by: "pi · walkthrough",
    },
  });
  const body = await rpcJson(res);
  const result = body.result as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  assert.ok(!result.isError);
  assert.match(result.content[0].text, /Pinned \[link\] "Test env"/);

  // The write landed in the same store the Info tab reads.
  const board = await apiGet(FOLDER);
  const data = (await board.json()) as {
    entries: { key: string; value: string; by?: string }[];
  };
  assert.equal(data.entries[0].key, "test-env");
  assert.equal(data.entries[0].by, "pi · walkthrough");

  // get_info reads it back; clear_info removes it.
  const get = await rpcJson(await rpc("tools/call", { name: "get_info", arguments: {} }));
  assert.match(
    ((get.result as { content: { text: string }[] }).content[0].text),
    /Test env: http:\/\/localhost:5173/,
  );
  const clr = await rpcJson(
    await rpc("tools/call", { name: "clear_info", arguments: { key: "test-env" } }),
  );
  assert.match(
    ((clr.result as { content: { text: string }[] }).content[0].text),
    /Cleared 1 entry/,
  );
  const empty = await rpcJson(await rpc("tools/call", { name: "get_info", arguments: {} }));
  assert.match(
    ((empty.result as { content: { text: string }[] }).content[0].text),
    /empty/,
  );
});

test("mcp: argument problems are isError results, unknown tools are protocol errors", async () => {
  const bad = await rpcJson(
    await rpc("tools/call", {
      name: "set_info",
      arguments: { key: "bad key!", label: "L", value: "V" },
    }),
  );
  assert.ok((bad.result as { isError?: boolean }).isError, "bad key → recoverable error");

  const unknown = await rpcJson(await rpc("tools/call", { name: "nope", arguments: {} }));
  assert.equal(
    (unknown.error as { code: number }).code,
    -32602,
    "unknown tool → invalid params",
  );

  const method = await rpcJson(await rpc("session/whatever", {}));
  assert.equal((method.error as { code: number }).code, -32601);
  assert.equal((await rpcJson(await rpc("ping", {}))).result !== undefined, true);
});

test("mcp: batches answer requests and swallow notifications", async () => {
  const res = await mcpPost([
    { jsonrpc: "2.0", id: 100, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ]);
  assert.equal(res.status, 200);
  const replies = (await res.json()) as { id: number; result?: unknown }[];
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 100);

  const allNotes = await mcpPost([
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ]);
  assert.equal(allNotes.status, 202);

  const garbage = await mcpPost("this is not json-rpc");
  assert.equal(garbage.status, 400);
});

test("mcp: GET and DELETE are 405 — stateless, no SSE stream", async () => {
  const get = (await mcpLoader()) as Response;
  assert.equal(get.status, 405);

  const del = (await mcpAction({
    request: new Request(`http://voir.test/mcp?folder=${encodeURIComponent(FOLDER)}`, {
      method: "DELETE",
      headers: { "x-voir-token": TOKEN },
    }),
  } as Parameters<typeof mcpAction>[0])) as Response;
  assert.equal(del.status, 405);
});
