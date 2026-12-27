import { describe, expect, it } from 'vitest';
import { auditAndScoreLedger, restoreFromVerifiedSnapshot } from '../shared/engine/securityLedger';
import type { SpiceTransaction } from '../shared/engine/types';
import { makeSim, signer } from './helpers';

/** A real chain produced by the simulation (not just the seed blocks), long enough for structural attacks. */
const fresh = (): SpiceTransaction[] => {
  const sim = makeSim();
  for (let i = 0; i < 80; i++) sim.tick();
  return sim.state.transactions.map((t) => ({ ...t }));
};
const audit = (txs: SpiceTransaction[], anchor: null | { index: number; hash: string } = null) =>
  auditAndScoreLedger(txs, signer, '2026-01-01T00:00:00.000Z', anchor);

describe('ledger structural attacks', () => {
  it('baseline chain is intact and long enough to attack', () => {
    const t = fresh();
    expect(t.length).toBeGreaterThan(20);
    expect(audit(t).audit.chainIntact).toBe(true);
  });

  it('a duplicated block is detected', () => {
    const t = fresh();
    const dup = [...t.slice(0, 10), t[9], ...t.slice(10)];
    const r = audit(dup);
    expect(r.audit.chainIntact).toBe(false);
  });

  it('a duplicated block appended at the end is detected', () => {
    const t = fresh();
    const r = audit([...t, t[t.length - 1]]);
    expect(r.audit.chainIntact).toBe(false);
  });

  it('two reordered blocks are detected', () => {
    const t = fresh();
    const sw = t.slice();
    [sw[7], sw[8]] = [sw[8], sw[7]];
    expect(audit(sw).audit.chainIntact).toBe(false);
  });

  it('a deleted middle block is detected', () => {
    const t = fresh();
    const r = audit([...t.slice(0, 12), ...t.slice(13)]);
    expect(r.audit.chainIntact).toBe(false);
  });

  it('a deleted first block and an inserted forged block are detected', () => {
    const t = fresh();
    expect(audit(t.slice(1)).audit.chainIntact).toBe(false);
    const forged = { ...t[5], id: 'forged-1' };
    expect(audit([...t.slice(0, 5), forged, ...t.slice(5)]).audit.chainIntact).toBe(false);
  });

  it('a re-indexed deletion (renumbering the chain to hide the gap) is still detected', () => {
    const t = fresh();
    const cut = [...t.slice(0, 12), ...t.slice(13)].map((b, i) => ({ ...b, index: i }));
    expect(audit(cut).audit.chainIntact).toBe(false);
  });

  it('deleting the tail is caught only with an anchor (documented: the anchor lives in the persisted state)', () => {
    const t = fresh();
    const anchor = { index: t.length - 1, hash: t[t.length - 1].blockHash };
    const tail = t.slice(0, -3);
    expect(audit(tail).audit.chainIntact).toBe(true); // a shorter valid prefix is self-consistent
    expect(audit(tail, anchor).audit.chainIntact).toBe(false);
  });

  it('restore does not resurrect deleted or reordered blocks from a snapshot', () => {
    const good = fresh();
    const bad = [...good.slice(0, 12), ...good.slice(13)];
    const repaired = audit(restoreFromVerifiedSnapshot(bad, good));
    expect(repaired.audit.chainIntact).toBe(false);
  });
});
