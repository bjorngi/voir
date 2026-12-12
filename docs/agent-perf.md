# Agent-side latency — pi-acp `session/list` (2026-12-12)

Diary of the "the app feels sluggish" investigation. Evidence lives in
Grafana (App APM, Tempo trace `ef1ea7de55c7c85027c3e73af0b10705`,
faro web-vitals `ttfb=30365ms, rating=poor`) and the voir journal
(`session/list failed: ACP request timed out after 30000ms` ×25 in the
week before the fix).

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

## Measured, stock vs patched (devbox, 2026-12-12)

| folder | stock | patched | sessions | titles |
|---|---|---|---|---|
| ~/code/infra | 70,842ms (8 pages) | **805ms** | 366 | 366 = 366 |
| ~/code/home-ass | 17,443ms (2 pages) | **268ms** | 94 | 94 = 94 |
| ~/code/voir | 8,856ms | **139ms** | 42 | 42 = 42 |
| ~/code/photos | 8,924ms | **62ms** | 13 | 13 = 13 |
| ~/code/budget | 8,820ms | **39ms** | 8 | 8 ≥ 7 |

## Voir-side change

`listCacheTtlMs()` default `10_000` → `30_000` (app/lib/sessions.server.ts)
— making the code match the comment that already documented 30s.
`VOIR_LIST_CACHE_TTL_MS` still overrides (tests use 50ms).

## Verifying after a fleet restart

```sh
journalctl --user -u voir | rg "timed out after 30000ms"   # should go quiet
```

On the App APM dashboard: `voir.sessions.list` / `voir.sessions.list.rpc`
`voir.ms` drops from thousands to tens; `GET /f/:path` p99 falls under
a second. The fleet picks the patch up when agents restart
(voir-supervisor restart); running processes keep the old code until
then.
