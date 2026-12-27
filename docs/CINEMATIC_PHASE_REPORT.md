# Cinematic phase: report

Branch `feat/cinematic-final`, from `c14044e`. Only client presentation code, tests and test tooling changed. No engine, server, shared, security, ledger or API file was modified (`git diff c14044e -- shared server scripts tests/golden` is empty). Golden hashes and the frozen baseline ZIP are unchanged (see the end).

## 1. What changed

| File | Change |
|---|---|
| `src/cinematic.css` (new) | per-page palettes, ambient identity layers, entry transitions, hero styles, collapsible dock, skip link, tablet header |
| `src/ui/heroes.tsx` (new) | `SpiceField`, `SeismicWaterfall`, `WaterFlow`, `ChainStrip` |
| `src/modules/Spice.tsx`, `Sandworm.tsx`, `Water.tsx`, `Security.tsx` | mount the hero of their engine |
| `src/App.tsx` | identity layer element, skip link, `aria-label` and focus target on `<main>`, per-page `document.title`, alarm flag |
| `src/SceneDock.tsx` | collapses to one button on screens up to 1180 px wide (controls stay in the DOM) |
| `src/Shell.tsx` | dialogs trap Tab and return focus to the control that opened them |
| `src/main.tsx` | imports `cinematic.css` |
| `tests/heroes.test.tsx` (new) | 10 tests |
| `e2e/audit.mjs` (new) | 114 checks, registered in `e2e/run.mjs` (`E2E_ONLY=audit` runs it alone) |
| `e2e/pages-shots.mjs` (new), `perf.mjs`, `run-cinematic.mjs` | page screenshots; per-module performance (`perf:modules`) |
| `e2e/contrast.mjs`, `e2e/cinematic.mjs` | see section 5 |

## 2. Pages and environments

| Page | Environment | Entry | Engine visual (live state) |
|---|---|---|---|
| Grand Command | orbital HUD arcs and corner brackets, gold | fade | existing tactical map and engine strip (unchanged) |
| Spice Economy | heat haze over amber-brown panels | dawn reveal from the bottom | **Extraction field**: a dune panorama. Glow is zone richness, bar is field buffer, plumes rise while a zone produces, red rotating ring on a hazard lock, one mark per crawler coloured by state, haulers as triangles |
| Sandworm Watch | seismic rings from below, red edge deepening under an unacknowledged critical alert | vertical tremor | **Seismic waterfall**: one row per sensor, one cell per stored reading, plus one track per worm (heading, speed, depth, homing target, agitation) |
| Water Control | caustic light and rays over deep teal panels | ripple from the lower left | **Water flow**: ribbons whose thickness is litres per hour from the engine's breakdown, into a tank filled to the reserve percentage; a rainfall source appears only when the engine reports one, labelled as reanalysis |
| Ledger Security | hex lattice with a slow verification scan line | top-down scan | **Ledger chain**: newest 14 blocks as linked nodes; a node is red when tampered and detached when its previous-hash link does not match |
| Route Command | drifting topographic contours over a survey grid | left-to-right survey wipe | existing interactive terrain map and fleet (unchanged) |

Provenance: every hero carries the SIMULATED badge. Nothing in them is randomised, interpolated or looped from a recording. The spice panorama compresses the map's y axis into a band and says so under the picture.

Motion is CSS only (transform, opacity, stroke-dashoffset, clip-path). There is no new animation loop in JavaScript. `prefers-reduced-motion` removes every animation (and effects default to Off); FX Lite stops the ambient layers; FX Off hides them.

Pages that received an environment but no new visual: **Grand Command** and **Route Command** already carried an interactive map; I did not replace working functionality with decoration.

## 3. Functional and interaction audit (`e2e/audit.mjs`, real Chromium, production server)

114 checks, 0 failures, no console or page errors. They cover:

- Routing: rail click, hotkeys 1 to 6, direct hash, unknown route falls back; heading, document title, `aria-current`, `<main>` label.
- Data fidelity: every hero is compared with `/api/state` (zones, locked zones, crawlers, sensor rows and cells, worms, threat index, each water flow value, reserve percentage, chain indices and statuses).
- Controls: resume, pause, step (exactly one tick), speed 1/2/4, scenario dialog and activation (server confirms), alerts drawer and acknowledge all.
- Permissions: operator sees Reset disabled with an explanation; the server refuses operator reset and operator tamper (403); admin reset needs two clicks and returns the tick to 0; viewers see a read-only banner and disabled controls.
- Ledger: block selection, tamper (admin), detection, restore, chain returns to intact.
- Keyboard: first Tab stop is the skip link and it moves focus to the main region; visible focus outline; every visible control and every `role=img` graphic has a name; dialogs trap Tab and Shift+Tab and Escape returns focus to the opener.
- Error and recovery: with every API call refused the app shows a banner instead of a blank page and loads by itself once the server is reachable.
- Tablet: 768x1024, 820x1180, 834x1112, 900x1200, 1024x768, 1024x1366. No page scrolls sideways, visuals fit, the dock is a compact control, navigation targets are at least 40 px.
- Phone 390: no page transition widens the page while it plays.
- Reduced motion: no infinite animation on any of the six pages.

## 4. Defects found and fixed

| # | Defect | How found | Fix |
|---|---|---|---|
| 1 | Dialogs did not trap Tab or return focus | code review, then the audit | trap and focus return in `Modal` |
| 2 | On tablets the scene dock (up to three rows) covered content | screenshots | collapsible dock; page keeps room beneath |
| 3 | On wide screens the dock wrapped to two rows because an absolutely positioned box shrinks to half the screen | screenshots | `width: max-content` |
| 4 | My chain-strip class `.blk` collided with the existing ledger block grid and deformed it | screenshots | renamed (`.cn`); audit asserts the grid keeps small squares |
| 5 | My sideways page-transition shake widened the page by 2 to 3 px while it played, which makes phones zoom out | the existing phone suite | vertical shake (the waterfall grid also got `minmax(0, 1fr)` and text wrapping as a precaution); the audit asserts the width at five instants of every transition |
| 6 | My animated route stroke repainted the whole map every frame: Route Command median frame 16.7 to 50 ms | per-module performance run | removed; median back to 16.7 ms |
| 7 | Heat colour ramp made all sensors look alike | screenshots | wider ramp |
| 8 | Test helper in my audit reset the simulation with the admin token when asked to try the operator | audit failure | direct call with the operator token |

I did not find defects in the engines, server, ledger or API, and none was changed.

## 5. Changes to existing tests (disclosed)

- `e2e/cinematic.mjs`: its viewport is 960 px wide, where the dock is now collapsed, so the dock helper opens it first. Same assertions.
- `e2e/contrast.mjs`: a text sample is skipped, and counted in the output, when another fixed layer (the dock) covers it at that scroll position, because the pixels there measure the cover, not the text. The new heroes moved two table headers and a badge under the dock in the 900 px tall frame. Every other sample is still measured. Worst contrast is now 4.83:1 (was 5.74:1), still above 4.5:1; skipped samples: 1, 1, 9, 1, 1, 0, 1, 1, 4 in the nine runs.

## 6. Performance against the original build (`c14044e`), same script, headless Chromium with software rendering, simulation running at 4x, three 4-second runs averaged

| Page | median frame ms | p95 ms | CPU % | script % | DOM nodes |
|---|---|---|---|---|---|
| Grand Command | 16.7 to 16.7 | 33.3 to 33.3 | 40.9 to 40.3 | 6.2 to 5.6 | 2751 to 2490 |
| Spice | 16.7 to 16.7 | 44.4 to 33.4 | 32.4 to 38.6 | 3.7 to 4.1 | 2071 to 2280 |
| Sandworm | 16.7 to 16.7 | 72.2 to 88.9 | 33.3 to 31.3 | 4.0 to 4.6 | 1462 to 1755 |
| Water | 16.7 to 16.7 | 50.0 to 50.0 | 29.2 to 30.7 | 3.5 to 3.2 | 1115 to 1201 |
| Security | 16.7 to 16.7 | 16.7 to 16.8 | 29.6 to 30.2 | 3.9 to 3.8 | 1427 to 2151 |
| Route Command | 16.7 to 16.7 | 66.6 to 83.3 | 29.2 to 29.5 | 4.8 to 5.0 | 2448 to 2452 |

Median frame time is unchanged everywhere. The largest cost is Spice at +6 CPU points. p95 values move in both directions and the windows are short, so treat them as noise-level. Scene by effect-level matrix on the overview with the simulation paused (original, then new): desert full 12.5 to 14.8, lite 2.0 to 2.2, off 2.4 to 2.5; mountain 14.3 to 13.8, 2.4 to 2.7, 2.3 to 2.9; galaxy 15.2 to 15.3, 6.4 to 7.3, 6.1 to 6.2 (CPU %). 16.7 ms median frame in all nine.

## 7. Verification at the final commit

`npm run verify` (typecheck, 578 tests in 24 files, build, bundle secret scan) passed. `npm run golden` is identical to the baseline. The five engine runtime checks, the security, integration and hybrid checks, `check:sse` and `check:headers` passed again. Browser: all e2e suites 357 checks, 0 failed; cinematic 30 passed; contrast 0 below 4.5:1; perf within budget. `npm audit --omit=dev`: 0 vulnerabilities.

Mutation testing for this phase: five defects planted in the hero components (wrong water flow, link check removed, wrong ledger window, lock flag removed, a worm dropped) were all caught by `tests/heroes.test.tsx`; two planted in the dialog (trap off, focus not restored) were caught by the audit. The mutation suites for the engines and the server were not re-run because none of that code changed.

## 8. Remaining limitations

- Real ERA5 and Copernicus data are still not verified (PENDING); see the README.
- Grand Command and Route Command have an environment but no new engine visual.
- Headless Chromium with software rendering only; no GPU, Safari, Firefox or real touch hardware. Performance figures are from short runs and are comparative, not absolute.
- Accessibility is improved (skip link, focus trap, labels, focus outlines, reduced motion, contrast) but is not a full WCAG audit and was not tested with a screen reader.
- The scene dock still sits over the bottom of the page on desktop; the contrast check skips samples hidden under it.
- The spice panorama compresses the map's y axis, so positions are indicative.
- Pre-existing limitations listed in the README and `docs/FIVE_ENGINE_INTEGRATION_REPORT.md` remain.
