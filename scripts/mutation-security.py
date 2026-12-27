#!/usr/bin/env python3
"""Mutation check for the SECURITY and LEDGER hardening: inject one defect at a time, run the security-related tests, and require at
least one failure. Sources are restored byte-for-byte after every mutant (hash-checked). The unmutated suite must be green and its
test count must not change. Run detached: nohup python3 scripts/mutation-security.py > /tmp/mut-security.log 2>&1 &"""
import hashlib, json, os, shutil, subprocess, sys
PE, MO, AP, CF, LG, SE, RT, UI = "server/persistence.ts", "server/securityMonitor.ts", "server/app.ts", "server/config.ts", "shared/engine/securityLedger.ts", "shared/engine/engines/securityEngine.ts", "server/runtime.ts", "src/modules/Security.tsx"
MUTANTS = [
 ('P1  a forged state signature is accepted', [(PE, "if (stateSha !== env.stateSha256 || !eq(env.mac,", "if (stateSha !== env.stateSha256 || false && !eq(env.mac,")]),
 ('P2  the state hash is not compared to the content', [(PE, "if (stateSha !== env.stateSha256 || !eq(", "if (!eq(")]),
 ('P3  the rollback comparison is removed', [(PE, "if ((env.seq as number) < counter.seq) {", "if (false) {")]),
 ('P4  a rollback of exactly one step is allowed', [(PE, "if ((env.seq as number) < counter.seq) {", "if ((env.seq as number) < counter.seq - 1) {")]),
 ('P5  an unsigned legacy file is trusted', [(PE, "if (env.mac === undefined && env.stateSha256 === undefined) {", "if (false) {")]),
 ('P6  a damaged counter is ignored', [(PE, "if (!counter.ok) return fail(", "if (false) return fail(")]),
 ('P7  the counter MAC is not verified', [(PE, "|| !eq(c.mac, this.counterMac(c.seq))) return { seq: 0, ok: false };", ") return { seq: 0, ok: false };")]),
 ('P8  the sequence number is not advanced on save', [(PE, "this.seq = seq;\n    if (verifiedLedger", "if (verifiedLedger")]),
 ('P9  the sequence is not part of the signed message', [(PE, "return this.mac(`state|${version}|${savedAt}|${seq}|${stateSha}`);", "return this.mac(`state|${version}|${savedAt}|${stateSha}`);")]),
 ('P10 a refused file is deleted instead of kept for forensics', [(PE, "fs.renameSync(this.file, dest);", "fs.rmSync(this.file, { force: true });")]),
 ('P11 the state file is world-readable', [(PE, "fs.writeFileSync(tmp, text, { mode: 0o600 });", "fs.writeFileSync(tmp, text, { mode: 0o644 });")]),
 ('P12 the verified snapshot MAC is not checked', [(PE, "if (!eq(v.mac, this.verifiedMac(v.savedAt, v.seq, v.headHash, sha(JSON.stringify(v.blocks))))) return null;", "")]),
 ('P13 the verified snapshot head is not checked against its blocks', [(PE, "if (v.blocks[v.blocks.length - 1].blockHash !== v.headHash) return null;", "")]),
 ('P14 an admin reset leaves the counter behind', [(PE, "for (const f of [this.file, this.counterFile, this.verifiedFile]) fs.rmSync(f, { force: true });", "for (const f of [this.file, this.verifiedFile]) fs.rmSync(f, { force: true });")]),
 ('P15 a refused state raises no alert', [(RT, "if (loaded && ['unsigned-rejected', 'signature-invalid', 'rollback-detected'].includes(loaded.status)) {", "if (false) {")]),
 ('P16 the persisted snapshot is adopted without an audit', [(SE, "if (!r.audit.chainIntact || r.audit.signatureFailures > 0) return false;", "")]),
 ('P17 the persisted snapshot is adopted even when the chain is intact', [(SE, "if (verified.has(ctx) || snap.length === 0) return false;", "if (snap.length === 0) return false;")]),
 ('P18 a refused file resets the rollback counter', [(PE, "if (known.ok) this.seq = Math.max(this.seq, known.seq);", "")]),
 ('P19 the claimed seq of a refused file is not used', [(PE, "if (typeof claimed === 'number' && Number.isSafeInteger(claimed) && claimed > this.seq) this.seq = claimed;", "")]),
 ('M1  the ring buffer is unbounded', [(MO, "if (this.ring.length > RING_SIZE) this.ring.shift();", "")]),
 ('M2  the ring holds 51 entries', [(MO, "export const RING_SIZE = 50;", "export const RING_SIZE = 51;")]),
 ('M3  the route table is unbounded', [(MO, "if (m.has(key) || m.size < MAX_KEYS)", "if (true)")]),
 ('M4  the auth-failure threshold is 1', [(MO, "export const SUSPICIOUS_AUTH_FAILURES = 5;", "export const SUSPICIOUS_AUTH_FAILURES = 1;")]),
 ('M5  the auth-failure window never expires', [(MO, "const cutoff = this.now() - WINDOW_MS;", "const cutoff = 0;")]),
 ('M6  rate limiting raises no warning', [(MO, "if (rate > 0) warnings.push(", "if (false) warnings.push(")]),
 ('M7  the raw client address is recorded', [(MO, "return createHash('sha256').update(`${this.salt}|${address ?? 'unknown'}`).digest('hex').slice(0, 10);", "return address ?? 'unknown';")]),
 ('M8  429 responses are not monitored', [(MO, "export const MONITORED_STATUSES = new Set([400, 401, 403, 409, 413, 429]);", "export const MONITORED_STATUSES = new Set([400, 401, 403, 409, 413]);")]),
 ('M9  401 responses are not monitored', [(MO, "export const MONITORED_STATUSES = new Set([400, 401, 403, 409, 413, 429]);", "export const MONITORED_STATUSES = new Set([400, 403, 409, 413, 429]);")]),
 ('A1  reset is open to operators again', [(AP, "app.post('/api/sim/reset', admin,", "app.post('/api/sim/reset', operator,")]),
 ('A2  the rejections endpoint is open to viewers', [(AP, "app.get('/api/security/rejections', operator,", "app.get('/api/security/rejections', viewer,")]),
 ('A3  the monitor is not wired to responses', [(AP, "monitor.record({\n        status: res.statusCode,", "void ({\n        status: res.statusCode,")]),
 ('A4  the monitor records the presented token flag wrongly', [(AP, "tokenPresented: Boolean(req.header('authorization')),", "tokenPresented: false,")]),
 ('A5  trust proxy is always enabled', [(AP, "if (config.trustProxy !== false) app.set('trust proxy', config.trustProxy);", "app.set('trust proxy', true);")]),
 ('A6  trust proxy setting is ignored', [(AP, "if (config.trustProxy !== false) app.set('trust proxy', config.trustProxy);", "")]),
 ('A7  security inject is open to operators', [(AP, "app.post('/api/security/inject', admin,", "app.post('/api/security/inject', operator,")]),
 ('C1  ARRAKIS_TRUST_PROXY=true is accepted', [(CF, "if (t.toLowerCase() === 'true') throw", "if (false) throw")]),
 ('C2  the hop count is unbounded', [(CF, "if (n >= 1 && n <= 5) return n;", "if (n >= 1) return n;")]),
 ('L1  the previous-link check is removed', [(LG, "const prevLinkBroken = tx.prevHash !== expectedPrev;", "const prevLinkBroken = false;")]),
 ('L2  the payload digest check is removed', [(LG, "const hashMismatch = tx.blockHash !== expectedHash;", "const hashMismatch = false;")]),
 ('L3  the signature check is removed', [(LG, "const sigMismatch = !signer.verify(tx.blockHash, tx.sourceSietch, tx.signature);", "const sigMismatch = false;")]),
 ('L4  the head anchor is not enforced in a full audit', [(LG, "const anchorOk = anchorCheck(transactions, anchor);\n  if (!anchorOk && brokenAtIndex === null) brokenAtIndex = Math.min(anchor!.index, transactions.length - 1);\n  return {\n    transactions: scored,", "const anchorOk = true;\n  return {\n    transactions: scored,")]),
 ('U1  the rejections panel is shown to viewers', [(UI, "const canSee = useCan('operator');", "const canSee = true;")]),
]
OUT = '/tmp/mut-security-report.json'
TESTS = ["tests/security-api.test.ts", "tests/security-persistence.test.ts", "tests/security-ledger.test.ts", "tests/api.test.ts", "tests/engines.test.ts", "tests/integration.test.ts", "tests/frontend.test.tsx"]
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
def run_tests():
    if os.path.exists(OUT): os.remove(OUT)
    r = subprocess.run(["npx", "vitest", "run", *TESTS, "--reporter=json", f"--outputFile={OUT}"], capture_output=True, text=True, timeout=1200)
    if not os.path.exists(OUT): print(f"!! vitest wrote no report (exit {r.returncode})\n{r.stderr[-500:]}"); sys.exit(2)
    return json.load(open(OUT))
j = run_tests(); BASE = j['numTotalTests']
if j['numFailedTests'] != 0: print('!! the unmutated suite is not green'); sys.exit(2)
print(f"unmutated suite: {BASE} tests, all passing", flush=True)
only = set(sys.argv[1:]); results = []
for name, edits in MUTANTS:
    if only and name.split()[0] not in only: continue
    files = sorted({p for p, _, _ in edits}); srcs = {p: open(p).read() for p in files}
    for p, a, b in edits:
        if srcs[p].count(a) != 1: print(f"!! {name}: pattern not found exactly once in {p} ({srcs[p].count(a)})"); sys.exit(2)
    before = {p: sha(p) for p in files}
    for p in files: shutil.copy(p, f"/tmp/mutsec-{os.path.basename(p)}.bak")
    try:
        for p, a, b in edits: srcs[p] = srcs[p].replace(a, b)
        for p in files: open(p, 'w').write(srcs[p])
        j = run_tests()
        if j.get('numTotalTests', 0) != BASE: print(f"!! {name}: {j.get('numTotalTests')} tests ran, expected {BASE}"); sys.exit(2)
        failed = [t['fullName'] for f in j.get('testResults', []) for t in f['assertionResults'] if t['status'] == 'failed']
    finally:
        for p in files: shutil.copy(f"/tmp/mutsec-{os.path.basename(p)}.bak", p)
    for p in files: assert sha(p) == before[p], f"restore failed for {p}"
    results.append((name, len(failed)))
    print(f"{'CAUGHT  ' if failed else 'SURVIVED'} {name}: {len(failed)} failing test(s)" + (f"  e.g. {failed[0][-100:]}" if failed else ""), flush=True)
surv = [n for n, c in results if c == 0]
print(f"\n{len(results)-len(surv)}/{len(results)} mutants caught; survivors: {surv or 'none'}")
sys.exit(1 if surv else 0)
