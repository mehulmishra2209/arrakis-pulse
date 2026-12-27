# Security and Ledger engine: hardening phase

Scope: the Security engine (hash-chained, HMAC-signed ledger), the API server's authentication and hardening, and persistence of state.
Everything here concerns the **fictional, SIMULATED** spice economy. Nothing in this phase changes the simulation: the SIMULATED golden hashes
(`stateSha256 7f35bdf3…adf3c`, `eventsSha256 876a246d…6481`) are unchanged.

## What changed (summary)

| # | Change | Where | Evidence |
|---|---|---|---|
| P1 | Rejected-request monitor + `GET /api/security/rejections` (operator, admin) + "Rejected requests" panel | `server/securityMonitor.ts`, `server/app.ts`, `src/modules/Security.tsx` | `tests/security-api.test.ts`, `check:security` |
| P2 | HMAC-signed state file, rollback counter, authenticated verified-ledger snapshot, legacy migration | `server/persistence.ts`, `server/runtime.ts`, `scripts/state-sign.ts` | `tests/security-persistence.test.ts`, `check:security` |
| P3 | Duplicate / reordered / deleted-block tests; replay tests; invalid-input test for **every** mutating route; rate-limit and proxy tests | `tests/security-ledger.test.ts`, `tests/security-api.test.ts` | vitest |
| P4 | `npm run check:security`, `npm run mutation:security` | `scripts/security-runtime-check.mjs`, `scripts/mutation-security.py` | see report |
| Opt 1 | `POST /api/sim/reset` is **admin only** (was operator) | `server/app.ts`, `src/Shell.tsx` | tests, runtime check |
| Opt 2 | `ARRAKIS_TRUST_PROXY` (off by default) | `server/config.ts`, `server/app.ts` | tests, runtime check |
| Opt 3 | Persisted, authenticated verified snapshot with validated recovery | `server/persistence.ts`, `securityEngine.ts` | tests |

## API contract change (the only one)

`POST /api/sim/reset` now requires the **admin** token. An operator receives `403 FORBIDDEN` and nothing changes. Reason: a reset discards
the ledger chain, the event log and the saved state files. Callers that used the operator token (scripts, e2e helpers, the Shell "Reset"
button) were updated; the button is shown to admins only. All other routes keep their roles.

## P1: rejected-request monitor

* In server memory only. **Not** in `SimulationState`, **not** in the ledger, lost on restart (stated in the panel).
* Counts 400, 401, 403, 409, 413 and 429 responses under `/api`, by status, code and route (route table capped at 100 keys plus an "(other)" bucket).
* A ring buffer holds the last **50** rejections, newest first. Each entry: time, status, code, method, route pattern, role (if known), whether
  a token was presented (boolean), and a per-process salted 10-character hash of the client address.
* Never recorded: tokens, secrets, request bodies, query strings, raw IP addresses, headers.
* Warnings: CRITICAL `repeated-auth-failures` when one client gets 5 or more 401/403 within 5 minutes; WARNING `rate-limited` when any 429 occurred in that window.
* Access: operator and admin. Anonymous and wrong-token callers get 401.
* Limits: per-process (a multi-instance deployment would need to aggregate), and an attacker who can rotate source addresses is not grouped.

## P2: signed state and rollback

Files in `ARRAKIS_DATA_DIR` (all mode 0600, written atomically via temp file + rename):

| File | Contents |
|---|---|
| `state.json` | `{schemaVersion, savedAt, seq, stateSha256, mac, state}`; `mac` = HMAC-SHA256 over `version, savedAt, seq, stateSha256` |
| `state.counter` | `{seq, mac}`: the highest sequence number ever written |
| `ledger.verified.json` | the last chain that passed a full audit, with its own MAC (written at most every 10 s) |

The key is `HMAC(ARRAKIS_LEDGER_SECRET, "arrakis-state-envelope-v1")`, a derived key separate from the ledger block-signing use of the secret.

On start-up a saved state is accepted only if the signature verifies **and** its `seq` is not below the counter. Otherwise it is **refused**: the server
starts from the baseline, raises a CRITICAL alert (`state-file-signature-invalid`, `state-file-rollback-detected` or `state-file-unsigned-rejected`), logs a warning and
keeps the refused file as `state.json.rejected-<time>` (newest three kept) for forensics. A refused file is never loaded.

### Rollback protection: what is and is not demonstrated

| Attack | Result | Demonstrated by |
|---|---|---|
| Edit any field of `state.json` | refused (`signature-invalid`) | tests + runtime check |
| Edit and recompute the hash, without the secret | refused | test |
| Strip the signature to force the legacy path | refused | test |
| Replace `state.json` with an **older, validly signed** copy, `state.counter` untouched | **refused (`rollback-detected`)** | test + runtime check |
| Forge or damage `state.counter` | refused | test |
| Corrupt `state.json` so it is refused, let the server save a fresh baseline, then restore the old valid copy | **refused**: the counter keeps rising after a refusal (claimed `seq` of a refused file only raises the floor) | test |
| Raise the `seq` of an old file to pass the counter check | refused (`seq` is inside the signed message) | test |
| Restore **both** `state.json` and `state.counter` to an older moment (e.g. a whole-directory backup restore) | **NOT detected** | test `LIMIT: …` pins this |
| Attacker holds the ledger secret | not protected | by design |

So rollback protection is **partial**: it defeats replacing the state file alone. Detecting a whole-directory rollback needs a counter stored outside the
data directory (another host, a database, a hardware token). This phase does not provide one and does not claim to.

### Persisted verified snapshot

Before this phase the "last verified chain" used by the admin **restore** action lived only in memory, so a restart after a detected tamper made
restore impossible. It is now written to `ledger.verified.json` (authenticated). After a restart it is adopted only if the loaded chain is not intact **and** the snapshot
itself re-audits clean with the server's signer. Restore still repairs only blocks whose stored hash matches the snapshot; deleted, reordered or
inserted blocks are not resurrected (test). Blocks added after the snapshot cannot be repaired, because they are not in it.

### Migrating an existing (unsigned) state file

An unsigned file written by an earlier version is **not trusted automatically** (that would let an attacker downgrade by deleting the signature). On first start
with a legacy file the server refuses it (alert + quarantined copy). To keep it:

1. Inspect it (`data/state.json`).
2. Put it back as `data/state.json` and run `ARRAKIS_LEDGER_SECRET=… npm run state:sign`. A backup `state.json.pre-signing.bak` is kept.
3. Start the server. Signing declares the contents trusted; review first.

Or discard it: the server simply starts from baseline.

## Reset behaviour and recovery

An admin reset: clears the simulation to the initial state, empties the ledger chain and event log, and deletes `state.json`, `state.counter` and
`ledger.verified.json` (quarantined `*.rejected-*` files are kept). It is **not undoable** and is **not** itself recorded in the ledger (the ledger is wiped).
Recovery means restoring a backup of the data directory, which carries the whole-directory rollback limit above. A reset by a role other than admin is refused (403).

## Replay protection: not provided

Requests carry a bearer token and no nonce, timestamp or signature. An identical captured request can be sent again and is accepted (tests
`replayed identical commands` and `check:security` demonstrate this). Idempotent or state-dependent commands are rejected only because of simulation
state (e.g. `step` while running gives 409), not because they are replays. Mitigations are operational: use TLS, keep tokens secret, rotate them, keep
the per-IP rate limit on. Real replay protection would need per-request nonces or signed, time-limited requests and is out of scope.

## Trusted proxy (`ARRAKIS_TRUST_PROXY`)

Default off: the rate limit and the monitor key on the socket address and `X-Forwarded-For` is ignored (test: spoofed headers cannot evade the limit).
When the server sits behind a reverse proxy, set a **hop count** (`1`-`5`) or an explicit list of proxy IPs/CIDRs (or `loopback`, `linklocal`, `uniquelocal`). `true`
is refused at start-up because it would trust any client-supplied header. Without this setting behind a proxy, all clients share the proxy's address
and one noisy client exhausts everyone's limit; with it set wrongly, clients can spoof their address.

## TLS and deployment requirements

* The server speaks plain HTTP. Bearer tokens are sent on every request: **terminate TLS in front of it** (reverse proxy or platform load balancer) and do not expose port 8787 directly.
* Set `NODE_ENV=production`, explicit `ARRAKIS_LEDGER_SECRET` (16+ chars), `ARRAKIS_OPERATOR_TOKEN` and `ARRAKIS_ADMIN_TOKEN` (12+ chars, different). Never commit them.
  In development the server generates a secret set into `data/` (mode 0600) and reuses it.
* Keep `ARRAKIS_DATA_DIR` on a private volume writable only by the service user; back it up as a whole (see the rollback limit).
* Changing `ARRAKIS_LEDGER_SECRET` makes every existing state file fail verification (they are refused, not loaded). Plan the change like a reset.
* Restrict `ARRAKIS_CORS_ORIGINS` to the real front-end origin.

## Remaining security limitations (not fixed here)

1. **No replay protection** (above).
2. **Whole-directory rollback is undetectable** without an external counter (above).
3. **Identity is the role only.** Tokens are shared per role; the audit trail says "operator" or "admin", not who. No per-user accounts, no revocation list besides changing the token and restarting.
4. **HMAC is not non-repudiation.** The ledger secret signs and verifies; anyone with it can forge a valid chain. An asymmetric signature (or an external timestamping service) would be needed for that.
5. **The ledger head anchor is stored inside the state it protects.** It is now covered by the state signature, but an attacker with the secret can re-sign everything.
6. **Rejected-request data is volatile and per-process.**
7. **No account lockout.** Token guessing is slowed by the rate limit and surfaced by the monitor, not blocked.
8. **Read endpoints are public by default** (`ARRAKIS_PUBLIC_READ=true`) so the demo can run without a key; they expose the fictional state only.
9. **Plain HTTP and no HSTS** from the app itself; both belong to the TLS terminator.
10. Everything above protects a **simulation**; none of it makes this software suitable for real financial or safety-critical records.

## How to verify

```
npx vitest run tests/security-api.test.ts tests/security-persistence.test.ts tests/security-ledger.test.ts tests/api.test.ts
npm run check:security          # starts the real server several times; 24 checks
npm run mutation:security       # one injected defect at a time; run detached (long)
npm run golden                  # SIMULATED hashes must be unchanged
```
