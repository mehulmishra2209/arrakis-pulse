# Demo script (about 3 minutes)

Before you start: `npm run dev`, open the operator link printed in the terminal at http://localhost:5173
(`npm run keys` prints it again), and keep your recorded demo video ready as a backup. For step 6 you need the **admin** link.

**Opening (first 20 seconds):** let the title reveal play, click *Skip scenes* when you want to move on, type your name at "Identify yourself, operator.", then **Enter command centre**. Your name then shows in the top bar. After that, use the table below. Remember to paste the operator key (Access) first, or the controls stay read-only.

| Time | Do | Say | Scores on |
|---|---|---|---|
| 0:00 | Grand Command, press **Start**, then **4×** | "Five engines, one planet. Every number you see comes from the server's single simulation state, not from the browser." | Presentation |
| 0:25 | Sandworm → **Stage incursion** | "The Sandworm engine predicts the threat and locks the zone before the worm arrives." | Problem-solving |
| 0:50 | Back to Overview: alerts, spice output, haulers | "One lock reaches Spice, Water, the fleet and the ledger through a typed event bus. Output is throttled, haulers are diverted, every step is sealed." | Innovation |
| 1:15 | Route Command | "Pathfinding is risk-weighted A* over the live worm-risk field, so it replans on its own." | Technical |
| 1:40 | Water, then Spice | "Water pressure throttles spice extraction. The 12-cycle forecast shows where yield is going." | Problem-solving |
| 2:00 | Security → **Tamper with a stored block** (admin) | "We edit a stored block the way an intruder would. Detection is immediate: integrity drops, fleet dispatch freezes, revenue goes to escrow." | Innovation, Technical |
| 2:30 | **Restore from verified snapshot** | "The chain verifies again and operations resume." | Presentation |
| 2:45 | Close | "Today the data is simulated and state is in memory. The path to scale is on our last slide: a database, per-user accounts, TLS and real telemetry." | Honesty, understanding |

## Optional: live weather (only after `npm run live:check` passes on your machine)
Click the **Environment** badge, then **Use live weather**. Say: "The weather here is real. If it crosses a storm threshold, the simulation reacts; if the feed drops, the simulator takes over automatically. Worms and spice stay simulated." Calm weather will not change the scenario, so show the live readings, not an effect.

## If something goes wrong
- App will not load: play the backup video and narrate the same table.
- A control looks disabled: you are in viewer mode. Click **Access** and paste the operator key.
- Tamper is greyed out: it needs the **admin** key, not the operator key.
- Slow machine: choose **Lite** in the FX control.

## Likely questions
- *Is the data real?* No. It is a simulator. Telemetry would replace it behind the same engine inputs.
- *Why can't the browser fake a result?* The server owns state and signs the ledger. The signing key never reaches the client (a build step scans the bundle for it).
- *How do you know the engines really interact?* `npm run verify:engines` runs 32 checks; 19 of 20 engine pairs show a measured influence (the missing one, Security to Water, is a design decision).
