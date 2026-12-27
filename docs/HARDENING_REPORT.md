# Hardening report (pre-hybrid)

Working copy: extracted from `arrakis-pulse-BASELINE-verified.zip` (SHA-256 `ae2cd2ca…fd4a70`) into a clean
directory and put under Git (`c8989eb` = untouched baseline). Four issues found by the earlier hardening run
were investigated. None was dismissed without a demonstrated explanation. Evidence is in `docs/evidence/hardening/`.

| # | Issue | Verdict | Evidence |
|---|---|---|---|
| 1 | Stalled SSE viewers make server memory grow | **Real defect, fixed** | `sse-stall-BEFORE.log` / `sse-stall-AFTER.log` |
| 2 | Phone (390 px) dashboards overflow horizontally | **Real defect, fixed** | `e2e/mobile.mjs`, 18 checks |
| 3 | "Tapping Start did not start the simulation" on a phone | **Test defect, not a product defect**; related UX gap fixed | below |
| 4 | Oversized `Authorization` header gave status 0 | **Not a defect (explained)** | `header-limit.log` |

## 1. Stalled SSE viewers (fixed)
Cause: `send()` called `res.write()` and ignored backpressure, so for a viewer that stopped reading, every ~95 KB snapshot
was buffered in server memory. Reproduced with `scripts/sse-stall-check.mjs` (5 raw TCP viewers that stop reading, 4x speed, 40 s):

* before: RSS 100 MB -> 376 MB (**+276 MB**), growing linearly (~+37 MB per 5 s)
* after: RSS 114 MB -> 147 MB (**+33 MB**, then only about +2 MB per 5 s, in line with normal growth of a running simulation), 5/5 stalled viewers disconnected by the server,
  healthy viewer received the same number of frames (339 before, 340 after)

Fix (`server/sseClient.ts`, used by `/api/stream`): each viewer has a backlog cap (`ARRAKIS_SSE_MAX_BACKLOG_BYTES`, default 512 KiB).
Over the cap, frames are skipped for that viewer only. This is lossless because every frame is a full snapshot and the next one carries current state.
A viewer over the cap for `ARRAKIS_SSE_STALL_MS` (default 30 s) is disconnected; this is also checked on a 5 s timer so it works while the simulation is paused.
Seven unit tests cover pass-through, skipping, recovery, timed disconnect, stall-clock reset, paused-simulation detection and heartbeats.
Residual: a viewer is allowed up to the cap per connection, so worst case is `maxStreams x cap` (64 x 512 KiB = 32 MiB) rather than unbounded.

## 2. Phone overflow (fixed)
Diagnosis by hiding candidate elements and measuring `scrollWidth` in touch-emulated Chromium. The page was 462 px wide on a 390 px
screen, so Chrome zoomed the whole UI out. Three independent causes:
1. `.top-right` (Live, Scenario, alerts, access) was a non-wrapping flex row: hiding it alone took the width 462 -> 390.
2. Security: the ledger filter (`.seg`, 393 px) inside a 300 px header.
3. Pathfinding: `.units` grid with a fixed `minmax(300px, 1fr)` column.
Fix is CSS only (`src/styles.css`, phone block at <= 600 px, plus `minmax(min(300px,100%),1fr)`). The fixed scene dock covered the bottom ~125 px of a phone, so phone padding was raised so the last panel can scroll clear of it.
`e2e/mobile.mjs` checks 360, 390 and 412 px on all six dashboards (no overflow, no zoom-out, Start target size, last panel above the dock).
Residual: this is Chromium emulation, not a physical phone; Safari/Firefox were not tested (not installed here). The phone layout is usable, not a dedicated mobile design.

## 3. "Start did not start" (test defect + UX gap)
A real touch tap (`touchscreen.tap`) on the Start button **does** start the simulation with an operator key (`running=true`, ticks advancing) at all three widths.
The earlier script located the button with `/^\s*start/i`, but the button text is `▶ Start`, so nothing matched and no tap was sent.
Without a key the button is disabled on purpose, but its reason was only a `title` tooltip, which touch users never see. A visible note
("Read-only: the simulation controls need an operator key...") now appears for viewer-only sessions (`.ro-hint`), covered by a test.

## 4. Oversized Authorization header (not a defect)
Node rejects request headers over ~16 KB with `431 Request Header Fields Too Large` and `Connection: close`. Raw-socket results:
1000/8000/16000 bytes -> 401; 17000 and 100000 bytes -> **431** (for 100 KB the client then sees `ECONNRESET`, because it is still
writing into a socket the server already closed). The earlier "status 0" was that client-side reset. The server stayed healthy and a valid token still worked afterwards.
`npm run check:headers` asserts this. No server change.

## Regression after these changes (clean copy)
`tsc` clean; vitest **176/176** (169 baseline + 7); `verify:engines` **32/32**; `check:secrets` OK; `npm audit --omit=dev` 0;
browser suites **124/124** (106 baseline + 18 phone); cinematic **30** with WCAG AA minimum contrast 4.83:1; `audit:runtime` **109/109**.
Not re-run: `e2e:perf` (CSS/SSE changes only; the frame-time numbers in `docs/FINAL_VERIFICATION.md` are from the baseline).
