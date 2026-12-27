# Arrakis Pulse — design notes

**Identity.** Night-violet void, bronze/amber instrumentation, engraved Cinzel headings, Barlow Semi
Condensed for data (tabular numerals), JetBrains Mono for hashes only. Fonts are self-hosted.

**Engine accents** (used for panel rules, focus, charts, active nav): spice `#f0a63c`, sandworm
`#ff6b3d`, water `#4cc3e8`, security `#a690ff`, routes `#6fd3a1`, command bronze `#e8a64a`.
Status colours are reserved: ok `#6fd3a1`, warn `#ffb04a`, bad `#ff5a3c`.

**Environments** (`src/environments`, procedural, seeded, no image assets):

| Environment | Used for | Notes |
|---|---|---|
| Galaxy (nebula, far galaxy, parallax star canvas) | Grand Command, Ledger Security | star canvas ~30 fps, paused when inactive/hidden |
| Desert (sun, four drifting dune layers, haze) | Spice Economy, Water Control | CSS-transform drift only |
| Mountain (five ridge layers, fog bands, moon) | Sandworm Watch, Route Command | terrain/hazard intelligence |

Navigation cross-fades environments (1 s) and plays a warp sweep; a Coriolis storm adds a dust canvas
and tint; unacknowledged critical alerts pulse a red vignette. `prefers-reduced-motion` disables motion.

**Panels** are translucent with chamfered corners and a bronze hairline; one accent per engine.
**Controls** never fake state: role-gated controls are disabled with an explanatory tooltip.
