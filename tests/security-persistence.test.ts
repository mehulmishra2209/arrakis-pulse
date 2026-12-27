import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config';
import { SimulationRuntime } from '../server/runtime';
import { createHmac, createHash } from 'node:crypto';
import { Persistence } from '../server/persistence';
import { adoptVerifiedSnapshot } from '../shared/engine/engines/securityEngine';
import { makeSim, signer } from './helpers';
import { Simulation } from '../shared/engine/simulation';
import { createInitialSimulationState } from '../shared/engine/initialState';
import { createHmacSigner } from '../shared/engine/crypto';

const SECRET = 'persist-ledger-secret-0123456789';
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-'));
  const config = loadConfig({
    ARRAKIS_LEDGER_SECRET: SECRET, ARRAKIS_OPERATOR_TOKEN: 'operator-token-123456', ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567',
    ARRAKIS_PERSIST: 'true', ARRAKIS_AUTOSTART: 'false', ARRAKIS_DATA_DIR: path.join(root, 'data'),
  } as NodeJS.ProcessEnv, root);
  return { config, file: path.join(config.dataDir, 'state.json'), counter: path.join(config.dataDir, 'state.counter') };
}
function run(config: ReturnType<typeof mk>['config'], ticks: number) {
  const rt = new SimulationRuntime(config);
  for (let i = 0; i < ticks; i++) rt.sim.tick();
  rt.stop();
  return rt;
}

describe('signed state envelope', () => {
  it('verifies a clean save and reloads it', () => {
    const { config } = mk();
    run(config, 10);
    const b = new SimulationRuntime(config);
    expect(b.persistenceStatus.status).toBe('verified');
    expect(b.sim.state.clock.tick).toBe(10);
    b.stop();
  });

  it('rejects any edit, including a re-computed hash without the key, and keeps the file for forensics', () => {
    const { config, file } = mk();
    run(config, 10);
    const env = JSON.parse(fs.readFileSync(file, 'utf8'));
    env.state.clock.tick = 99;
    fs.writeFileSync(file, JSON.stringify(env));
    expect(new Persistence(config.dataDir, SECRET).load().status).toBe('signature-invalid');
    expect(fs.readdirSync(config.dataDir).some((f) => f.startsWith('state.json.rejected-'))).toBe(true);
  });

  it('rejects a forged mac and a stripped signature (no downgrade to the legacy path)', () => {
    const { config, file } = mk();
    run(config, 5);
    const env = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...env, mac: '0'.repeat(64) }));
    expect(new Persistence(config.dataDir, SECRET).load().status).toBe('signature-invalid');
    run(config, 5);
    const env2 = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete env2.mac;
    fs.writeFileSync(file, JSON.stringify(env2));
    expect(new Persistence(config.dataDir, SECRET).load().status).not.toBe('verified');
  });

  it('detects a validly signed OLDER state.json replaced next to a newer counter (rollback)', () => {
    const { config, file } = mk();
    run(config, 5);
    const old = fs.readFileSync(file, 'utf8');
    run(config, 5); // advances seq and counter
    fs.writeFileSync(file, old);
    const rt = new SimulationRuntime(config);
    expect(rt.persistenceStatus.status).toBe('rollback-detected');
    expect(rt.sim.state.clock.tick).toBe(0);
    expect(rt.sim.state.alerts.some((a) => a.key === 'state-file-rollback-detected')).toBe(true);
    rt.stop();
  });

  it('LIMIT: restoring BOTH state.json and state.counter to an older moment is NOT detected', () => {
    const { config, file, counter } = mk();
    run(config, 5);
    const oldState = fs.readFileSync(file, 'utf8'), oldCounter = fs.readFileSync(counter, 'utf8');
    run(config, 5);
    fs.writeFileSync(file, oldState);
    fs.writeFileSync(counter, oldCounter);
    const rt = new SimulationRuntime(config);
    expect(rt.persistenceStatus.status).toBe('verified'); // documented limitation: needs an external counter
    rt.stop();
  });

  it('refuses a damaged or forged counter', () => {
    const { config, counter } = mk();
    run(config, 5);
    fs.writeFileSync(counter, JSON.stringify({ seq: 0, mac: '1'.repeat(64) }));
    expect(new Persistence(config.dataDir, SECRET).load().status).toBe('signature-invalid');
  });

  it('refuses an unsigned legacy file until migrated, and migration signs it once', () => {
    const { config, file } = mk();
    run(config, 7);
    const env = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: env.schemaVersion, savedAt: env.savedAt, state: env.state }));
    fs.rmSync(path.join(config.dataDir, 'state.counter'));
    const p = new Persistence(config.dataDir, SECRET);
    expect(p.load().status).toBe('unsigned-rejected');
    // load() quarantined it; put it back as an operator would, then migrate
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: env.schemaVersion, savedAt: env.savedAt, state: env.state }));
    const r = new Persistence(config.dataDir, SECRET).signLegacy();
    expect(r.migrated).toBe(true);
    expect(fs.existsSync(`${file}.pre-signing.bak`)).toBe(true);
    const rt = new SimulationRuntime(config);
    expect(rt.persistenceStatus.status).toBe('verified');
    expect(rt.sim.state.clock.tick).toBe(7);
    rt.stop();
  });
});

describe('persisted verified ledger snapshot', () => {
  it('is authenticated; a tampered snapshot file is ignored', () => {
    const { config } = mk();
    run(config, 40);
    const vf = path.join(config.dataDir, 'ledger.verified.json');
    expect(fs.existsSync(vf)).toBe(true);
    const v = JSON.parse(fs.readFileSync(vf, 'utf8'));
    v.blocks[1].quantityKg += 1;
    fs.writeFileSync(vf, JSON.stringify(v));
    expect(new Persistence(config.dataDir, SECRET).load().verifiedLedger).toBeNull();
  });
});

describe('restart after a detected tamper', () => {
  it('the persisted authenticated snapshot lets an admin restore after a restart (in-memory snapshot was lost)', () => {
    const { config } = mk();
    const a = new SimulationRuntime(config);
    for (let i = 0; i < 40; i++) a.sim.tick();
    a.flush(); // forces a verified-snapshot write on a clean chain
    expect(a.sim.injectSecurity('tamper', 'admin')).toBe(true);
    a.sim.tick();
    expect(a.sim.state.audit.chainIntact).toBe(false);
    a.stop(); // persists the tampered (but validly signed, honestly flagged) state
    const b = new SimulationRuntime(config);
    expect(b.persistenceStatus.status).toBe('verified');
    expect(b.sim.state.audit.chainIntact).toBe(false);
    expect(b.sim.injectSecurity('restore', 'admin')).toBe(true);
    expect(b.sim.state.audit.chainIntact).toBe(true);
    b.stop();
  });

  it('without a persisted snapshot the same restore cannot repair after a restart', () => {
    const { config } = mk();
    const a = new SimulationRuntime(config);
    for (let i = 0; i < 40; i++) a.sim.tick();
    a.flush();
    a.sim.injectSecurity('tamper', 'admin');
    a.sim.tick();
    a.stop();
    fs.rmSync(path.join(config.dataDir, 'ledger.verified.json'), { force: true });
    const b = new SimulationRuntime(config);
    b.sim.injectSecurity('restore', 'admin');
    expect(b.sim.state.audit.chainIntact).toBe(false);
    b.stop();
  });
});

describe('persistence details (each pinned by a mutation)', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'spd-'));
  const st = () => createInitialSimulationState(createHmacSigner(SECRET));

  it('the sequence advances on EVERY save inside one process, so an older copy from the same run is a rollback', () => {
    const dir = tmp();
    const p = new Persistence(dir, SECRET);
    const s = st();
    p.save(s);
    const first = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
    p.save(s); p.save(s);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).seq).toBe(3);
    fs.writeFileSync(path.join(dir, 'state.json'), first);
    expect(new Persistence(dir, SECRET).load().status).toBe('rollback-detected');
  });

  it('seq is covered by the signature: raising the seq of an old file to defeat the rollback check is refused', () => {
    const dir = tmp();
    const p = new Persistence(dir, SECRET);
    p.save(st());
    const old = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    p.save(st()); p.save(st());
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...old, seq: 9999 }));
    expect(new Persistence(dir, SECRET).load().status).toBe('signature-invalid');
  });

  it('clear() removes the counter too, and a save after a clear starts again at seq 1 and loads', () => {
    const dir = tmp();
    const p = new Persistence(dir, SECRET);
    p.save(st()); p.save(st());
    p.clear();
    expect(fs.existsSync(path.join(dir, 'state.counter'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(false);
    p.save(st());
    expect(new Persistence(dir, SECRET).load().status).toBe('verified');
  });

  it('a refused file does not reset the rollback counter: a later save continues above it, so an old valid copy is still refused', () => {
    const dir = tmp();
    const p = new Persistence(dir, SECRET);
    p.save(st());
    const old = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
    p.save(st()); p.save(st()); p.save(st());
    // attacker corrupts the state file so that the next start refuses it; the server then saves a fresh baseline
    fs.writeFileSync(path.join(dir, 'state.json'), '{"schemaVersion":3,"junk":true}');
    const p2 = new Persistence(dir, SECRET);
    expect(p2.load().status).toBe('unsigned-rejected');
    p2.save(st());
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).seq).toBe(5); // counter was 4; the refused file claimed no seq
    // the old, validly signed copy (seq 1) is put back: refused
    fs.writeFileSync(path.join(dir, 'state.json'), old);
    expect(new Persistence(dir, SECRET).load().status).toBe('rollback-detected');
  });

  it('even with a DAMAGED counter, the claimed seq of the refused file keeps later saves above it', () => {
    const dir = tmp();
    const p = new Persistence(dir, SECRET);
    for (let i = 0; i < 4; i++) p.save(st());
    fs.writeFileSync(path.join(dir, 'state.counter'), 'garbage');
    const p2 = new Persistence(dir, SECRET);
    expect(p2.load().status).toBe('signature-invalid');
    p2.save(st());
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).seq).toBeGreaterThan(4);
  });

  const key = createHmac('sha256', SECRET).update('arrakis-state-envelope-v1').digest();
  const mac = (m: string) => createHmac('sha256', key).update(m).digest('hex');
  const sha = (x: string) => createHash('sha256').update(x).digest('hex');

  it('a verified snapshot whose declared head does not match its last block is ignored even with a valid MAC', () => {
    const dir = tmp();
    const sim = makeSim();
    for (let i = 0; i < 30; i++) sim.tick();
    const blocks = sim.state.transactions;
    const savedAt = new Date().toISOString();
    const wrongHead = blocks[blocks.length - 2].blockHash;
    const write = (head: string) => fs.writeFileSync(path.join(dir, 'ledger.verified.json'), JSON.stringify({ savedAt, seq: 1, headHash: head, mac: mac(`verified|${savedAt}|1|${head}|${sha(JSON.stringify(blocks))}`), blocks }));
    new Persistence(dir, SECRET).save(st());
    write(blocks[blocks.length - 1].blockHash);
    expect(new Persistence(dir, SECRET).load().verifiedLedger).not.toBeNull(); // control: the same construction with the right head is accepted
    write(wrongHead);
    expect(new Persistence(dir, SECRET).load().verifiedLedger).toBeNull();
  });

  it('adoptVerifiedSnapshot: refuses a chain that does not audit clean, accepts a clean one, never replaces an existing snapshot', () => {
    const a = makeSim();
    for (let i = 0; i < 30; i++) a.tick();
    const good = a.state.transactions.map((t) => ({ ...t }));
    const bad = good.map((t, i) => (i === 3 ? { ...t, quantityKg: t.quantityKg + 50 } : t));
    expect(adoptVerifiedSnapshot(a.ctx, good)).toBe(false); // a verified snapshot already exists: it is never replaced
    a.injectSecurity('tamper', 'admin');
    a.tick();
    expect(a.state.audit.chainIntact).toBe(false);
    const mk = () => new Simulation({ signer, strict: true, restore: JSON.parse(JSON.stringify(a.state)) });
    const r1 = mk();
    expect(adoptVerifiedSnapshot(r1.ctx, bad)).toBe(false); // does not audit clean
    expect(adoptVerifiedSnapshot(r1.ctx, [])).toBe(false);
    const r2 = mk();
    expect(adoptVerifiedSnapshot(r2.ctx, good)).toBe(true);
    expect(r2.injectSecurity('restore', 'admin')).toBe(true);
    expect(r2.state.audit.chainIntact).toBe(true);
  });
});
