# ARRAKIS PULSE — Final Validation Report

Everything below was executed in this validation pass against the final build; nothing is carried over from earlier runs
unless stated. Environment: Node 22.23, Linux, 2 CPU cores, headless Chromium (Playwright build 1243) with software rendering.
Server for browser runs: production mode, throw-away secrets, real operator and admin keys, no mocks.

## 1. Results

| # | Layer | Command | Result |
|---|---|---|---|
| 1 | Types | `npx tsc --noEmit` | clean |
| 2 | Unit/integration | `npx vitest run` | **169 / 169** (7 files; includes the live-environment suite) |
| 3 | Engines | `npm run verify:engines` | **32 / 32** |
| 4 | Bundle secrets | `npm run check:secrets` | OK (no signing material, no crypto module in client) |
| 5 | Dependencies | `npm audit --omit=dev` | 0 vulnerabilities |
| 6 | Browser: controls | `e2e/controls.mjs` | **22 / 22** |
| 7 | Browser: map + security | `e2e/map-security.mjs` | **9 / 9** |
| 8 | Browser: operator workflows | `e2e/workflows.mjs` | **60 / 60** |
| 9 | Browser: cinematic | `e2e/cinematic.mjs` | **30 / 30** |
| 10 | Contrast | `e2e/contrast.mjs` × 9 (3 scenes × day/night/module) | 0 samples below WCAG AA; minimum 4.83:1 |
| 11 | Performance | `e2e/perf.mjs` × 9 (3 scenes × Full/Lite/Off, paused sim) | all pass; median frame 16.7 ms everywhere |
| 12 | Screenshots | `e2e:shots` | 12 files in `docs/screenshots/` (six distinct views opened and inspected by eye; some on earlier builds of the same views, only Sandworm Watch and Desert dusk on the final build) |

Cinematic suite details: intro checklist built from live server state; Enter dismisses; intro not repeated in-session or on
reload; exactly one scene layer visible per selection; Auto follows module; hotkeys; **scene transitions: no white-ish frame
(max white share 0.0001), no bright frame (max mean luminance 32), veil dip visible, transition classes clean up**; Full runs
animated canvases and Lite/Off remove them; Off applies the flat backdrop; effect level persists across reloads; scenery layers
cover the viewport at the extremes of parallax and drift; no console errors or warnings.

Performance (CPU of the single renderer, 16.7 ms = 60 Hz): Desert 11.3 / 1.6 / 1.8 %, Mountain 14.5 / 1.7 / 1.5 %,
Galaxy 13.2 / 5.8 / 4.9 % for Full / Lite / Off.

## 2. Workflow verification (real browser, authenticated)

Driven through the UI by clicks and drags; every assertion reads live server state and/or the rendered DOM.

1. **All five engine dashboards + Grand Command (operator):** each renders live data, no read-only banner, operator role stays
   active across navigation, and no control is locked by role. On Ledger Security only the three admin red-team controls are locked,
   each with an "admin" tooltip.
2. **Sandworm threat response:** Start at 4× → *Stage incursion* → real `HAZARD_LOCK` engaged; locked zone is `HAZARD_LOCK` in the
   Spice engine; worm alert raised and counted unacknowledged-critical; Sandworm table shows the lock badge; lock sealed in the
   ledger; Deploy thumper, Recall crawlers (sealed as operator action), Redeploy, Silence thumper, Stand down; manual zone lock; chain intact afterwards (+46 sealed records).
3. **Water emergency and allocation:** Emergency override → throttle 0.32, live yield 781 → 250 kg/h, water attributed as limiter
   (580 kg/h), "Water emergency" alert, sealed allocation record, shown on the Spice and Grand Command pages; Auto releases it; the Spice
   optimiser's *Crawlers in service* slider and *Apply allocation* reach the server and are sealed as an operator action.
4. **Route disruption:** with a unit en route, painting a worm-zone cell on its path (real map drag) → terrain changes on the
   server, fleet replans automatically (0 → 1), route changes, terrain edit and route decision sealed, replans visible in the UI,
   *Recalculate all routes* recorded.
5. **Tamper and recovery:** an operator key is refused (HTTP 403); with the admin key *Tamper* → chain no longer intact, integrity
   62 %, fleet dispatch frozen, Spice settlement held, alert raised, Security and Grand Command pages reflect it; *Restore* → chain
   intact, dispatch resumed, settlement released, integrity 97 %, full verification passes.

## 3. Defects found in this pass and fixed

Only genuine defects were changed; engine logic, authentication and the visual design are untouched.

| # | Defect | How it was found | Fix | Regression guard |
|---|---|---|---|---|
| 1 | **Mountain clouds drifted away from the viewport.** `.env-layer > svg { width:100% }` out-ranked `.cloud-layer { width:200% }`, so the double-width drift layer was single-width and left a growing empty strip at the right edge | Screenshot review (hard vertical edge), then DOM measurement (1600 px instead of 3200 px) | selector specificity fix in `styles.css` | cinematic: cloud layers ≥ 1.9× viewport |
| 2 | **Desert dune layers exposed a 12–14 px strip** at the right edge during drift/parallax (layers were exactly viewport-wide but move ±14 px, plus ±16 px parallax) | Desert dusk screenshot | layers oversized by 24 / 20 px per side | cinematic: coverage at animation extremes (**verified to fail on the old CSS**) |
| 3 | **Invalid SVG path data logged as console errors** on the Spice page: `LineChart` emitted `Z` and `L-462,168…` for empty series/band | the new workflow suite's console assertion; DOM scan located the element | `LineChart` skips empty series/band | 2 unit tests (**verified to fail without the fix**) |
| 4 | **Marginal text contrast**: 5 samples at 4.48–4.50:1 (labels, DANGER badge) | contrast suite | `--ink-3` `#8f8372 → #9a8e7d`, `--bad` `#ff5a3c → #ff6549` (barely visible) | contrast suite, minimum now 4.83:1 |

Fixed in the preceding authentication task (still passing): focus stolen from the key field on every keystroke; wrong key silently
treated as viewer; stale key left the app on the loading screen; `.env` never loaded; wrong sign-in URL printed.

## 4. Test-infrastructure corrections (not product defects)

- `controls.mjs` and `map-security.mjs` pre-date the cinematic intro, which covers the first click; they now open with `?intro=0`.
- Cinematic "Lite removes canvases" counted the static baked nebula and inactive hidden-layer canvases; it now counts animated canvases in the visible layer. The "persists across reloads" check had reloaded a URL carrying `?fx=full` (an explicit URL setting overrides storage by design); it now reloads without it.
- `stepToHour` ignored HTTP 429 from the server's rate limiter (240 mutating requests/min, working as designed) and timed out with a misleading message in long chains. It now backs off and reports other failures; test servers raise the limit (`ARRAKIS_RATE_LIMIT`), and the limiter keeps its own unit test.
- Two checks I first wrote for the workflow suite could not fail (`|| true`, `>= 0`); they were removed/tightened before the final run.
- Headless mode is selectable via `CHROME_HEADLESS` for non-`chrome-headless-shell` binaries.

## 5. Observations (not changed)

- The Mountain scene at 12:00 has a deep navy sky with a pale sun. The sun is at full opacity and moons at 0 (measured), so this is the intended cold palette, but a viewer may read it as night.
- Drought is a slow-burn scenario: reserve reaches 0 around tick 120 and the water throttle floor holds yield near 106 kg/h (see `ENGINE_AUDIT.md`).
- The viewer-lockout check for red-team controls in `controls.mjs` uses `every()` and would pass vacuously if those buttons were absent; the authenticated workflow suite asserts their presence and role lock explicitly.

## 6. Not tested / limits

- Browsers other than headless Chromium; GPU rendering; real touch input; viewports other than 960×540, 1600×900 and 1600×1000 in this pass.
- Performance with the simulation **running** (`perf:running`) was not re-run; the matrix above is with the simulation paused.
- No long soak test, load test, or visual-regression diffing; screenshots were checked by eye, not by pixel diff.
- One machine; each suite was run to completion once on the final build (the cinematic and contrast chain also passed once on the previous build). Flakiness over many runs is not characterised, and one intermittent failure seen mid-pass (item 4 of §4, the rate limiter) shows such issues can hide in long chains.
- The earlier cinematic-phase claim of zero horizontal overflow at four viewport sizes was not re-run in this pass.


## Addendum: Live environment mode (added after the verification above)

Re-run on the build that includes it: `npm run verify` (types, 169/169 tests, build, secret scan) OK; `npm run verify:engines` 32/32;
`npm run e2e` (controls 22, map-security 9, workflows 60, live-environment 15, all passed); cinematic + contrast jobs passed with 0 samples below WCAG AA; `npm audit --omit=dev` 0 vulnerabilities.
Three deliberate mutations of the live-feed logic (operator override, storm trigger, outage release) each made tests fail, then were reverted.
**Not verified:** the connection to the real weather service (blocked in the build environment). `npm run live:check` does that on your machine.
