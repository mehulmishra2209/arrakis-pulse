# Cinematic opening and operator identification: report

Branch `feat/cinematic-opening-operator` (from `feat/real-data-validation`). No engine, server, security or golden-hash change.

## What was already there (kept)
A live-state boot checklist, Esc to skip, effect levels incl. reduced motion, per-module scenes, replay-intro in the dock, all six pages.

## What was added
- **Staged opening** (`src/Intro.tsx`): awakening, an enormous ARRAKIS PULSE title reveal (`clamp(44px, 14vw, 220px)`, sand-metal gradient and glow), the mission and its five pillars, "Identify yourself, operator.", "Welcome, NAME." with "Arrakis intelligence system initialising…", then the existing live boot checklist.
- **Operator identity** (`src/operator.ts`, `OperatorDialog`, top-bar chip): validation, persistence, change and clear. Display name only; it grants no access.
- **Controls:** Skip scenes, Skip scenes (Esc), Not you? Change identity. No guest path: Esc cannot leave onboarding without a valid name. Reduced motion: no timed scenes and no scene animations.

## Tests (executed)
| | Before | After |
|---|---|---|
| `npm test` | 589 passed, 26 files | **606 passed, 28 files** (new: `operator.test.ts` 8, `opening.test.tsx` 9) |
| Browser e2e, all suites | passed | passed (114/114 page audit) |
| `e2e:cinematic` | passed | passed |
| New `e2e:opening` | n/a | passed: title size and fit, validation, welcome, persistence, returning operator, change identity, Esc, reduced motion, 390 px phone |
| `verify:engines`, `audit:runtime` | 32/32, 109/109 | 32/32, 109/109 |
| `check:hybrid/hazard/terrain/spice/security/integration` | 18/22/26/29/24/22 | 18/22/26/29/24/22 |
| `npm run verify` (typecheck, tests, build, bundle secret scan) | passed | passed |
| Golden `stateSha256` / `eventsSha256` | `7f35bdf3…adf3c` / `876a246d…6481` | identical |

**Existing tests that were edited (disclosed):** the two "opening sequence" cases in `tests/cinematic.test.tsx` and the intro block of `e2e/cinematic.mjs` now step through the new scenes and identification before reaching the boot checklist, because the sequence now has those stages. Every assertion they had is kept. The unit test's `beforeEach` also resets the stored operator for isolation. No test was removed, skipped or weakened.

**A real defect the new tests found:** the first name validator rejected names with combining marks (for example Devanagari). Fixed by allowing `\p{M}`.

**A regression I introduced and removed:** a fade on the scene dock lowered its text contrast below WCAG AA; the existing contrast checks caught it and the change was reverted.

Not run: the mutation suites (no engine or server source changed).

## Known limitations
- **Sound:** not implemented (the brief asked for optional, muted-by-default sound). It would need audio assets that cannot be verified here.
- The operator name is not authentication and is not sent to the server.
- The scene dock still sits over the lower edge of pages (content can scroll above it; it collapses below 1181 px).
- The app runs on **simulated data**. No real ERA5 or Copernicus file has been fetched or verified.
- Checked in headless Chromium only, not on real phones.
- No replay protection and no in-app TLS (unchanged).

Screenshots: `docs/screenshots/opening-*.png`.


## Mandatory operator onboarding (update)

- **Rule:** a valid operator name is required before the command centre. Allowed: Unicode letters (and combining marks), spaces, hyphens, apostrophes; 2-24 characters; must start with a letter. Digits and other characters are refused inline. This is an onboarding requirement, not authentication or security.
- **Persistence:** `localStorage` key `arrakis.operator` plus a per-tab session flag; the session flag only counts if a valid name is stored. The application itself does not depend on either: server state is authoritative.
- **Recovery:** missing, empty, oversized, markup-bearing or hand-edited stored names are discarded and removed, the person returns to the name screen with a notice, and nothing is rendered as markup. Blocked storage still allows onboarding for the current page. Another tab clearing the name returns this tab to onboarding.
- **Failure paths:** if the cinematic Intro throws, `OnboardingBoundary` shows a plain, animation-free name form. With reduced motion or CSS animation disabled onboarding works end to end.
- **Bypass:** `?intro=0` is honoured only on the Vite dev server or when the server runs with `ARRAKIS_ONBOARDING_BYPASS=true` (adds a meta marker; default off; loud startup warning; "Test mode" chip). Production ignores it.
- **Tests:** unit 630/630 in 30 files (operator 12, opening 19, onboarding-bypass 4, onboarding-guard 6, plus all earlier); `e2e:opening` 41 checks passed on this build.
- **Existing tests edited (disclosed):** `tests/opening.test.tsx` and `tests/operator.test.ts` assertions that encoded the old "continue without a name / clear identity / `Op_7` valid" behaviour were replaced to match the new requirement; e2e runners now set `ARRAKIS_ONBOARDING_BYPASS=true` for their test servers. No engine, golden-hash or security test was changed.
