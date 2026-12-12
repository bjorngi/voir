# Agent-side latency — pi-acp `session/list` (2026-12-12)

Diary of the "the app feels sluggish" investigation, continued into the
second tier (process spawn cost). Evidence lives in Grafana (App APM,
Tempo trace `ef1ea7de55c7c85027c3e73af0b10705`, faro web-vitals
`ttfb=30365ms, rating=poor`) and the voir journal (`session/list failed:
ACP request timed out after 30000ms` ×25 in the week before the fix).

## What was slow

The phone UI was innocent (INP 48ms, CLS 0, FCP ~250ms whenever the
server answered fast). Every sluggish interaction traced to a wait on
the ACP leg:

- **pi-acp's `session/list` scanned the whole session store per call**
  — 880 files / 612MB at the time — head + 256KB tail per file, plus
  (for every session whose tail had no title, 845/880) **two whole-file
  passes** (`scanSessionInfoNameFromFile` chunk-parse + the
  `readFileSync` in `pickFallbackTitleFromHead`). ~8s per call,
  synchronous, so the agent's whole process stalled — prompts,
  `session/new` and the SSE update stream all queued behind a scan.
- **Pagination multiplied it**: pi-acp pages at 50 entries and re-runs
  the scan for every cursor page. `~/code/infra` (366 sessions) cost
  **70.8s per complete list** (measured, stock binary) against voir's
  30s RPC budget — so the list never finished, the folder degraded,
  and the 10s nav wait was paid on every open. New-chat taps queued
  behind scans: 24.8s (302) and 30.2s (500) measured in the journal.
- **voir's list-cache TTL had a comment/code mismatch**: the comment
  said "30s default (was 10s)" but `listCacheTtlMs()` still returned
  10_000 — 3× more background re-scan churn than designed.

## VOIR PATCH 2 (installed pi-acp dist)

Applied in place to `~/.npm-global/lib/node_modules/pi-acp/dist/index.js`,
same convention as VOIR PATCH 1 (model input modalities, see
docs/images-and-share.md). Backups:

- `index.js.voir-orig` — pristine npm dist (pre patch 1)
- `index.js.voir-p1` — patch 1 only (pre patch 2)

Contents (search the file for `VOIR PATCH 2`):

1. **cwd-scoped walk** — pi stores sessions under
   `<sessionsDir>/<safePath>/` where `safePath` is pi's own encoding
   (core/session-manager.js): `--${cwd.replace(/^[/\\]/,"").
   replace(/[/\\:]/g,"-")}--`. A list touches only its own folder's
   directory; falls back to the full walk when the scoped dir is
   missing (custom sessionDir / layout change).
2. **head-ladder title** — untitled-in-tail sessions read a bounded
   head window (64KB, then 1MB for stragglers) instead of two
   whole-file passes. Same semantics: `session_info` name first, else
   first user message. Measured on this store: 840/845 covered by 64KB;
   the one real straggler (`session_info` at 0.3MB in a 14.7MB session)
   by the 1MB pass; zero title regressions (budget folder even gained
   a title — stock missed it at 2000 lines).
3. **3s TTL cache keyed by cwd** — the cursor pages of one list burst
   share a single scan.
4. `findPiSessionFile(sessionId, cwd)` scoped the same way for
   `session/load` (first-open of an old session after a bridge
   restart).

**Re-apply after `npm install -g pi-acp`** (an update overwrites the
dist and silently drops both patches — patch 1's marker comment says
the same). Long-term: upstream this (svkozak/pi-acp) or vendor a
patched build.

## VOIR PATCH 3 — warm pi pool + memoized version checks (same dist)

After PATCH 2 the dominant costs were process boot, measured on the
devbox (`pi --version` alone boots half the app: 473ms):

- `session/new`/`session/load` each spawned a fresh `pi --mode rpc`
  child (~1.2–1.4s: extensions + eager MCP-adapter connects).
- `session/new` additionally ran **three synchronous child spawns**:
  `buildUpdateNotice()` (spawnSync `pi --version` **plus a
  synchronous `npm view` registry round-trip**, ~813ms) and
  `buildStartupInfo()`'s `spawnSync pi --version` — ~1.76s total per
  new chat, measured by bisecting timings inside the handler.

Patch contents (search the dist for `VOIR PATCH 3`):

1. **Warm proc pool** (SessionManager.acquireProc/refillWarm): a
   `pi --mode rpc` proc boots in the background at agent construction
   and after every acquire. `session/new` reuses its fresh boot
   session (verified: the boot session is in-memory only — no file
   until first write, so unused warm procs leave nothing in the
   store); `session/load` switches it onto the target file via
   `switch_session` (~240ms measured, verified identical to a
   `--session` boot: same sessionId/sessionFile/messages). Warm
   procs are single-cwd, capped at 30min (MCP connections go stale),
   and disposed with the agent. `PI_ACP_WARM_PROC=0` restores stock.
   Cost: ~214MB resident per active agent (one spare pi proc).
2. **Memoized version/update notice** (voirPrefetchPiVersion): the
   pi version and the npm registry check are prefetched once in the
   background at construction; the sync builders read the memo
   (a session/new within ~1s of agent boot just skips the version
   line/notice until the next one). `PI_ACP_SKIP_UPDATE_CHECK=1`
   skips the npm check entirely.

Measured (patched binary, end-to-end through the ACP JSON-RPC):

| op | before | after |
|---|---|---|
| session/new (warm) | 1,763–1,850ms | **13–15ms** |
| session/load, 425-msg session (warm) | ~1,500ms | **220–370ms** |
| session/new → prompt → persisted to disk | — | verified (stopReason end_turn, session file written) |

Two acquires within ~1.3s of each other can outrun the background
refill — the second pays one cold boot (same as stock). Real usage
(one open per navigation) never hits it.

## Measured, stock vs patched (devbox, 2026-12-12)

| folder | stock | patched | sessions | titles |
|---|---|---|---|---|
| ~/code/infra | 70,842ms (8 pages) | **805ms** | 366 | 366 = 366 |
| ~/code/home-ass | 17,443ms (2 pages) | **268ms** | 94 | 94 = 94 |
| ~/code/voir | 8,856ms | **139ms** | 42 | 42 = 42 |
| ~/code/photos | 8,924ms | **62ms** | 13 | 13 = 13 |
| ~/code/budget | 8,820ms | **39ms** | 8 | 8 ≥ 7 |

## Voir-side changes

- `listCacheTtlMs()` default `10_000` → `30_000` (app/lib/sessions.server.ts)
  — making the code match the comment that already documented 30s.
  `VOIR_LIST_CACHE_TTL_MS` still overrides (tests use 50ms).
- `listFiles` (app/lib/files.server.ts) converted to
  stale-while-revalidate with shared in-flight walks — the @-mention
  picker / Files tab served a ~1s cold tree walk per 30s TTL expiry;
  stale entries answer instantly and refresh in the background
  (same shape as the session-list cache).

## Verifying after a fleet restart

```sh
journalctl --user -u voir | rg "timed out after 30000ms"   # should go quiet
```

On the App APM dashboard: `voir.sessions.list` / `voir.sessions.list.rpc`
`voir.ms` drops from thousands to tens; `GET /f/:path` p99 falls under
a second. The fleet picks the patch up when agents restart
(voir-supervisor restart); running processes keep the old code until
then.
