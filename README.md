# ARRAKIS PULSE — The Spice & Sand Protocol

**A five-engine command centre for managing scarce resources and predicting threats on a desert planet.**
Built for **Dunesday 2026**, Track 2 (resource management and prediction system).

**Team Shastra** · developed by **Mehul Mishra** · **Amrita Vishwa Vidyapeetham, Chennai** · Dunesday 2026 hosted by **Indira Gandhi Delhi Technical University for Women (IGDTUW), New Delhi**

| | |
|---|---|
| **Demo video** | https://drive.google.com/file/d/1n4wOBSWdl29mwEXtJS8Ghxrb4KWGSOwY/view?usp=drive_link |
| **Presentation** | [View the deck](docs/presentation/ARRAKIS-PULSE-DUNESDAY%202026%20Team%20Shastra-PPT-final.pptx)  |
| **Live deployment** | Not hosted. Run it locally with the steps under [Installation](#installation). |

> **Simulated data notice.** This prototype runs entirely on simulated data. Spice output, sandworms, water, fleets and the ledger
> come from a stylised simulation, not from field measurements. Every figure on screen is labelled SIMULATED, DERIVED or PREDICTED.

![Grand Command: the live prototype](docs/screenshots/galaxy-grand-command.png)

## Contents

- [Problem statement](#problem-statement)
- [Proposed solution](#proposed-solution)
- [The five core engines](#the-five-core-engines)
- [Features](#features)
- [Screenshots](#screenshots)
- [Technology stack](#technology-stack)
- [Architecture overview](#architecture-overview)
- [Installation](#installation)
- [Running locally](#running-locally)
- [Testing](#testing)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [Limitations](#limitations)
- [Credits](#credits)

## Problem statement

On a desert world, water, spice, routes and safety depend on each other. A sandworm sighting locks a field,
forces routes to replan, shifts water use and spice output, and has to be recorded in a ledger people can trust.
Separate tools see one problem at a time and react late. Operators need **one shared picture** that
predicts threats, optimises scarce resources and proves what happened.

## Proposed solution

ARRAKIS PULSE runs five engines inside **one authoritative simulation**. The server owns a single state and streams it
live to every screen. The engines never call each other directly: they publish and consume typed events, so one hazard
ripples through water, spice, routes and the ledger in the same tick. Every figure on screen is labelled
as SIMULATED, DERIVED or PREDICTED so a forecast is never mistaken for a measurement.

## The five core engines

| # | Engine | What it does | Core method |
|---|---|---|---|
| 1 | **Spice** | Extraction optimisation, crawler states, loss attribution, PREDICTED yield forecast | Per-zone yield model, constrained crawler allocation, 12-cycle forecast with confidence band |
| 2 | **Pathfinding** | Safe routes for haulers that replan when the map changes | Risk-weighted A\* over terrain and a live worm-risk field |
| 3 | **Sandworm** | Threat prediction: seismic picture, breach probability, automatic field locks | Seismic model with lock thresholds and a lure (thumper) control |
| 4 | **Security** | Tamper-evident ledger of every transaction and operator action | SHA-256 hash chain, HMAC-SHA256 signatures, head anchor |
| 5 | **Water** | Resource management: reserves, allocation modes, cooling throttle, tanker dispatch | Allocation modes with scarcity constraints that feed spice and routes |

## Features

- **One live shared state.** The server owns a single simulation and streams it to every screen with Server-Sent Events.
- **Five cooperating engines.** Spice, Pathfinding, Sandworm, Security and Water communicate only through a typed event bus (44 event types).
- **Grand Command overview.** Reserves, threat index, active missions, ledger integrity and the status of every engine on one screen.
- **Predicted spice yield.** A 12-cycle forecast with a confidence band, plus a crawler allocation optimiser.
- **Risk-weighted routing.** A\* over terrain and a live worm-risk field that replans when hazards change, with Dijkstra and shortest-path planners as alternatives.
- **Sandworm threat prediction.** Seismic picture, breach probability, automatic field locks and a thumper control.
- **Water management.** Reserves, allocation modes, cooling throttle and tanker dispatch that constrain spice and routes.
- **Tamper-evident ledger.** SHA-256 hash chain with HMAC-signed blocks, whole-chain verification, and flagged and tampered filters.
- **Honest labelling.** Every figure is marked SIMULATED, DERIVED or PREDICTED.
- **Role-based control.** Read-only viewer, operator and admin roles through bearer tokens.
- **Cinematic opening and operator onboarding.** A valid operator name is required before the command centre opens.
- **Deterministic runs.** A golden-hash check reproduces the same simulated state every time.

## Screenshots

| | |
|---|---|
| ![Spice](docs/screenshots/after/desktop-spice.jpg) **Spice economy** | ![Pathfinding](docs/screenshots/after/desktop-pathfinding.jpg) **Route command** |
| ![Sandworm](docs/screenshots/after/desktop-sandworm.jpg) **Sandworm watch** | ![Security](docs/screenshots/after/desktop-security.jpg) **Ledger security** |
| ![Water](docs/screenshots/after/desktop-water.jpg) **Water intelligence** | ![Opening](docs/screenshots/opening-title.png) **Cinematic opening and operator onboarding** |

More images are in [docs/screenshots](docs/screenshots).

## Technology stack

| Layer | Technology |
|---|---|
| Front end | React 18, TypeScript (strict), Vite 7 |
| Back end | Node.js 22, Express 4, zod 4 (validation), Server-Sent Events |
| Shared engine | Pure TypeScript modules in `shared/engine/` (no I/O) |
| Security | SHA-256 hash chain, HMAC-SHA256 signed state and ledger, role-based bearer tokens |
| Testing | Vitest (unit, integration, jsdom UI tests), Puppeteer (real-browser end-to-end) |
| Built with | Claude Code and Visual Studio Code |

## Architecture overview

```
shared/engine/    pure TypeScript: event bus, state, simulation, the five engines and their models
server/           Express: auth, validation, SSE stream, persistence, static serving
src/              React HUD: renders server snapshots only (no local simulation)
tests/  e2e/  scripts/
```

- **One authoritative state.** The browser only displays snapshots pushed by the server.
- **Typed event bus.** 44 event types, FIFO order, loop and depth guards. An engine may write only its own slice of state.
- **Deterministic tick pipeline:** `clock → hazard → water → spice → fleet → security → dashboard`.
- **Operator onboarding.** A valid operator name is required before the command centre opens. This is an onboarding step, not authentication.

Full details: [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md).

## Installation

Requirements: **Node.js 20 or newer** (developed and tested on Node 22) and npm.

```bash
git clone https://github.com/<your-username>/arrakis-pulse.git
cd arrakis-pulse
npm install
```

## Running locally

**Development (recommended for a first look).** No configuration is needed.

```bash
npm run dev
```

Open <http://localhost:5173>. The terminal prints operator and admin sign-in links; `npm run keys` prints them again.
Without a key the app is a read-only live view. Open the operator link to control the simulation.
Keys are generated automatically in `data/` and are never committed.

**Production-style single process.**

```bash
cp .env.example .env     # set ARRAKIS_OPERATOR_TOKEN, ARRAKIS_ADMIN_TOKEN, ARRAKIS_LEDGER_SECRET
npm run build
npm start                # http://localhost:4100
```

A 3-minute talk track for demonstrating the app is in [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md).

## Testing

```bash
npm run verify           # typecheck + unit tests + production build + bundle secret scan
npm test                 # unit and integration tests only
npm run golden           # reproduces the simulated golden state fingerprint
npm run verify:engines   # executed checks on the five engines and the event bus
npm run e2e              # real-browser suites (needs Chrome: set CHROME_PATH)
```

Results recorded for the final build: 630 unit and integration tests passing in 30 files, 114 of 114 browser page-audit checks,
32 of 32 engine-integration checks, and unchanged golden hashes. Every command is listed in
[docs/TECHNICAL_REFERENCE.md](docs/TECHNICAL_REFERENCE.md#commands).

## Repository layout

| Path | Contents |
|---|---|
| `shared/` | Engine implementations, event bus, simulation core |
| `server/` | API, authentication, SSE stream, persistence |
| `src/` | React front end |
| `tests/` | Unit, integration and UI tests |
| `e2e/` | Real-browser end-to-end suites |
| `scripts/` | Verification, audit and tooling scripts |
| `docs/` | Documentation, reports, screenshots and the presentation |
| `.env.example` | Template for configuration (copy to `.env`; never commit real values) |

## Documentation

| Document | Purpose |
|---|---|
| [docs/README.md](docs/README.md) | Index of all documents |
| [docs/ENGINE_AUDIT.md](docs/ENGINE_AUDIT.md) | Functional audit of the five engines |
| [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) | Step-by-step demo talk track |
| [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md) | Architecture and engine communication |
| [docs/presentation/](docs/presentation) | Hackathon presentation (PowerPoint) |
| [docs/TECHNICAL_REFERENCE.md](docs/TECHNICAL_REFERENCE.md) | Commands, configuration, API and security model |

## Limitations

- **The prototype runs on simulated data.** Spice output, sandworms, water, fleets and the ledger come from a stylised simulation,
  not calibrated physics and not field measurements. Forecasts are model outputs labelled PREDICTED and have not been scored for accuracy.
  Optional real-data acquisition tooling exists under `scripts/` and `docs/`, but the demo does not use it, no real datasets are included,
  and it has not been run against live providers. It is documented separately in [docs/README.md](docs/README.md#optional-data-tooling-not-used-by-the-demo).
- **Single process.** State is held in memory on one server. There is no horizontal scaling.
- **Security scope.** Roles come from static bearer tokens, with no user accounts or token rotation. There is no replay protection,
  rollback protection is partial, and TLS must be provided by the host or a reverse proxy.
  See the security model in [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md).
- **Ledger growth.** About one block per tick, stored in one JSON file, with no compaction.
- **Browser coverage.** End-to-end tests ran in headless Chromium on Linux. Safari, Firefox and real touch devices were not tested.
- The `e2e` scripts need a Chrome binary and are not part of `npm test`.

## Credits

| | |
|---|---|
| **Developer** | Mehul Mishra |
| **Team** | Team Shastra |
| **College** | Amrita Vishwa Vidyapeetham, Chennai |
| **Event** | Dunesday 2026 |
| **Hosted by** | Indira Gandhi Delhi Technical University for Women (IGDTUW), New Delhi |
| **Track** | Track 2: Arrakis Pulse, The Spice & Sand Protocol |
