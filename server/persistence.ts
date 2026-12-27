/**
 * Persistence of the simulation state, authenticated with HMAC-SHA256 (key derived from the ledger secret, with domain separation).
 *
 *   state.json            { schemaVersion, savedAt, seq, stateSha256, mac, state }   mac covers version|savedAt|seq|stateSha256
 *   state.counter         { seq, mac }                                               the highest sequence number ever written
 *   ledger.verified.json  { savedAt, seq, headHash, mac, blocks }                    the last chain that passed a full audit
 *
 * What this protects:  editing state.json (any field), re-signing without the key, replacing state.json alone with an older
 * validly signed copy (its seq is below state.counter), stripping the signature to force the legacy path.
 * What it does NOT protect: someone who can restore the WHOLE data directory (state.json AND state.counter) to an older moment, or who
 * holds the ledger secret. Detecting that needs a counter kept outside this directory; see docs/SECURITY_INTEGRATION.md.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_VERSION } from '../shared/engine/context';
import type { SimulationState, SpiceTransaction } from '../shared/engine/types';

export type PersistStatus =
  | 'none'               // nothing saved yet
  | 'verified'           // signature valid and not rolled back
  | 'unsigned-rejected'  // a pre-signature (legacy) file: refused unless migrated with `npm run state:sign`
  | 'signature-invalid'  // edited, wrong key, or damaged
  | 'rollback-detected'  // validly signed but older than the highest sequence ever written
  | 'schema-mismatch'
  | 'unreadable';

export interface LoadResult {
  state: SimulationState | null;
  status: PersistStatus;
  detail: string;
  /** Last verified ledger chain from ledger.verified.json (authenticated), if present and intact. Not yet audited here. */
  verifiedLedger: SpiceTransaction[] | null;
  seq: number;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const eq = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};
const MAX_REJECTED_KEPT = 3;

export class Persistence {
  private file: string;
  private counterFile: string;
  private verifiedFile: string;
  private key: Buffer;
  private seq = 0;
  private lastVerifiedHead = '';
  private lastVerifiedAt = 0;

  constructor(private dir: string, secret: string) {
    this.file = path.join(dir, 'state.json');
    this.counterFile = path.join(dir, 'state.counter');
    this.verifiedFile = path.join(dir, 'ledger.verified.json');
    this.key = createHmac('sha256', secret).update('arrakis-state-envelope-v1').digest();
    fs.mkdirSync(dir, { recursive: true });
  }

  private mac(msg: string): string {
    return createHmac('sha256', this.key).update(msg).digest('hex');
  }
  private stateMac(version: number, savedAt: string, seq: number, stateSha: string) {
    return this.mac(`state|${version}|${savedAt}|${seq}|${stateSha}`);
  }
  private counterMac(seq: number) { return this.mac(`counter|${seq}`); }
  private verifiedMac(savedAt: string, seq: number, head: string, blocksSha: string) {
    return this.mac(`verified|${savedAt}|${seq}|${head}|${blocksSha}`);
  }

  private quarantine(): string | null {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dest = `${this.file}.rejected-${stamp}`;
      fs.renameSync(this.file, dest);
      const kept = fs.readdirSync(this.dir).filter((f) => f.startsWith('state.json.rejected-')).sort();
      for (const old of kept.slice(0, Math.max(0, kept.length - MAX_REJECTED_KEPT))) fs.rmSync(path.join(this.dir, old), { force: true });
      return path.basename(dest);
    } catch { return null; }
  }

  private readCounter(): { seq: number; ok: boolean } {
    try {
      const c = JSON.parse(fs.readFileSync(this.counterFile, 'utf8')) as { seq: number; mac: string };
      if (!Number.isInteger(c.seq) || c.seq < 0 || typeof c.mac !== 'string' || !eq(c.mac, this.counterMac(c.seq))) return { seq: 0, ok: false };
      return { seq: c.seq, ok: true };
    } catch (err) {
      return { seq: 0, ok: (err as NodeJS.ErrnoException).code === 'ENOENT' }; // absent is acceptable (first run, migration); damaged is not
    }
  }

  /** Raises (never lowers) the sequence floor from the claimed `seq` of a file that is about to be refused. */
  private raiseSeqFrom(file: string) {
    try {
      const claimed = (JSON.parse(fs.readFileSync(file, 'utf8')) as { seq?: unknown }).seq;
      if (typeof claimed === 'number' && Number.isSafeInteger(claimed) && claimed > this.seq) this.seq = claimed;
    } catch { /* unreadable: nothing to learn */ }
  }

  /** Returns the saved state only if it is authentic and current. Anything else is quarantined (kept for forensics), never loaded. */
  load(): LoadResult {
    // Whatever happens to the state file, later saves must continue ABOVE every sequence number seen so far. Otherwise a refused file would
    // reset the counter and a validly signed old copy could then be restored. A claimed seq in a refused file can only raise this value.
    const known = this.readCounter();
    if (known.ok) this.seq = Math.max(this.seq, known.seq);
    const fail = (status: PersistStatus, detail: string, quarantine = true): LoadResult => {
      this.raiseSeqFrom(this.file);
      const q = quarantine ? this.quarantine() : null;
      return { state: null, status, detail: q ? `${detail} (file kept as ${q})` : detail, verifiedLedger: null, seq: this.seq };
    };
    let raw: string;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: null, status: 'none', detail: 'no saved state', verifiedLedger: null, seq: 0 };
      return fail('unreadable', `could not read the saved state: ${(err as Error).message}`, false);
    }
    let env: { schemaVersion?: number; savedAt?: string; seq?: number; stateSha256?: string; mac?: string; state?: SimulationState };
    try { env = JSON.parse(raw); } catch { return fail('signature-invalid', 'saved state is not valid JSON'); }
    if (env.schemaVersion !== SCHEMA_VERSION) {
      console.warn(`[persist] ignoring saved state (schema ${env.schemaVersion}, expected ${SCHEMA_VERSION})`);
      return { state: null, status: 'schema-mismatch', detail: `schema ${env.schemaVersion} != ${SCHEMA_VERSION}`, verifiedLedger: null, seq: 0 };
    }
    if (env.mac === undefined && env.stateSha256 === undefined) {
      return fail('unsigned-rejected', 'saved state has no signature (written before signed persistence). Run `npm run state:sign` once to migrate it, or discard it');
    }
    const s = env.state;
    if (!s || typeof env.savedAt !== 'string' || !Number.isInteger(env.seq) || typeof env.stateSha256 !== 'string' || typeof env.mac !== 'string') {
      return fail('signature-invalid', 'saved state envelope is malformed');
    }
    const stateSha = sha(JSON.stringify(s));
    if (stateSha !== env.stateSha256 || !eq(env.mac, this.stateMac(env.schemaVersion, env.savedAt, env.seq as number, env.stateSha256))) {
      return fail('signature-invalid', 'saved state failed signature verification (edited, damaged, or signed with a different secret)');
    }
    if (!Array.isArray(s.zones) || !Array.isArray(s.transactions) || !s.fleet || !s.water) return fail('signature-invalid', 'saved state failed the shape check');
    const counter = this.readCounter();
    if (!counter.ok) return fail('signature-invalid', 'rollback counter is damaged or was not signed with this secret');
    if ((env.seq as number) < counter.seq) {
      return fail('rollback-detected', `saved state is validly signed but older (seq ${env.seq}) than the newest ever written (seq ${counter.seq}): an earlier copy replaced the file`);
    }
    this.seq = Math.max(env.seq as number, counter.seq);
    return { state: s, status: 'verified', detail: `signature valid, seq ${env.seq}`, verifiedLedger: this.readVerified(), seq: this.seq };
  }

  private readVerified(): SpiceTransaction[] | null {
    try {
      const v = JSON.parse(fs.readFileSync(this.verifiedFile, 'utf8')) as { savedAt: string; seq: number; headHash: string; mac: string; blocks: SpiceTransaction[] };
      if (!Array.isArray(v.blocks) || v.blocks.length === 0 || typeof v.mac !== 'string') return null;
      if (!eq(v.mac, this.verifiedMac(v.savedAt, v.seq, v.headHash, sha(JSON.stringify(v.blocks))))) return null;
      if (v.blocks[v.blocks.length - 1].blockHash !== v.headHash) return null;
      return v.blocks;
    } catch { return null; }
  }

  private writeAtomic(file: string, text: string) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /**
   * Atomic signed write. Order: state first, counter second, so a crash between them leaves state.seq = counter + 1 (accepted), never
   * a counter ahead of the state. `verifiedLedger` is the last chain that passed a full audit; it is stored at most every 10 s.
   */
  save(state: SimulationState, verifiedLedger?: SpiceTransaction[] | null): void {
    const seq = this.seq + 1;
    const savedAt = new Date().toISOString();
    const stateJson = JSON.stringify(state);
    const stateSha256 = sha(stateJson);
    const mac = this.stateMac(SCHEMA_VERSION, savedAt, seq, stateSha256);
    this.writeAtomic(this.file, `{"schemaVersion":${SCHEMA_VERSION},"savedAt":${JSON.stringify(savedAt)},"seq":${seq},"stateSha256":"${stateSha256}","mac":"${mac}","state":${stateJson}}`);
    this.writeAtomic(this.counterFile, JSON.stringify({ seq, mac: this.counterMac(seq) }));
    this.seq = seq;
    if (verifiedLedger && verifiedLedger.length > 0) {
      const head = verifiedLedger[verifiedLedger.length - 1].blockHash;
      const now = Date.now();
      if (head !== this.lastVerifiedHead && now - this.lastVerifiedAt >= 10_000) {
        const blocksJson = JSON.stringify(verifiedLedger);
        const vmac = this.verifiedMac(savedAt, seq, head, sha(blocksJson));
        this.writeAtomic(this.verifiedFile, `{"savedAt":${JSON.stringify(savedAt)},"seq":${seq},"headHash":"${head}","mac":"${vmac}","blocks":${blocksJson}}`);
        this.lastVerifiedHead = head;
        this.lastVerifiedAt = now;
      }
    }
  }

  /** Removes the saved state, the counter and the verified snapshot (used by an admin reset). Quarantined files are kept. */
  clear(): void {
    for (const f of [this.file, this.counterFile, this.verifiedFile]) fs.rmSync(f, { force: true });
    this.seq = 0;
    this.lastVerifiedHead = '';
    this.lastVerifiedAt = 0;
  }

  /** Signs an existing unsigned (pre-signature) state file in place after the caller has checked it. Used by `npm run state:sign`. */
  signLegacy(): { migrated: boolean; reason: string } {
    let raw: string;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return { migrated: false, reason: 'no state file' }; }
    const env = JSON.parse(raw) as { schemaVersion?: number; state?: SimulationState; mac?: string };
    if (env.mac !== undefined) return { migrated: false, reason: 'already signed' };
    if (env.schemaVersion !== SCHEMA_VERSION || !env.state) return { migrated: false, reason: 'unsupported schema' };
    fs.copyFileSync(this.file, `${this.file}.pre-signing.bak`);
    this.seq = Math.max(this.readCounter().seq, 0);
    this.save(env.state);
    return { migrated: true, reason: 'signed' };
  }
}
