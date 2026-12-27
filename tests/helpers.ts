import { createHmacSigner } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import type { EventRecord } from '../shared/engine/types';

export const SECRET = 'test-secret-0123456789abcdef';
export const signer = createHmacSigner(SECRET);

/** Strict mode: any ownership violation, bad payload, event loop or handler error throws. */
export function makeSim(): Simulation {
  return new Simulation({ signer, strict: true });
}

/** Ticks while accumulating every event record ever published (the in-state feed is windowed). */
export class Trace {
  log: EventRecord[] = [];
  private seen = new Set<number>();
  constructor(public sim: Simulation) {
    this.collect();
  }
  collect() {
    for (const r of this.sim.bus.records) {
      if (!this.seen.has(r.seq)) {
        this.seen.add(r.seq);
        this.log.push({ ...r, consumedBy: [...r.consumedBy] });
      } else {
        const existing = this.log.find((x) => x.seq === r.seq)!;
        existing.consumedBy = [...r.consumedBy];
      }
    }
  }
  tick(n = 1) {
    for (let i = 0; i < n; i++) {
      this.sim.tick();
      this.collect();
    }
  }
  /** Ticks until `pred` is true (max `limit`); returns whether it became true. */
  until(pred: () => boolean, limit = 200): boolean {
    for (let i = 0; i < limit; i++) {
      if (pred()) return true;
      this.tick();
    }
    return pred();
  }
  of(type: string) {
    this.collect();
    return this.log.filter((e) => e.type === type);
  }
  first(type: string) {
    return this.of(type)[0];
  }
  /** Walks causedBy links up to the root. */
  ancestors(seq: number): EventRecord[] {
    this.collect();
    const bySeq = new Map(this.log.map((e) => [e.seq, e]));
    const out: EventRecord[] = [];
    let cur = bySeq.get(seq);
    while (cur && cur.causedBy != null) {
      cur = bySeq.get(cur.causedBy);
      if (cur) out.push(cur);
    }
    return out;
  }
  descendants(seq: number): EventRecord[] {
    this.collect();
    const out: EventRecord[] = [];
    const frontier = [seq];
    while (frontier.length) {
      const id = frontier.pop()!;
      for (const e of this.log) if (e.causedBy === id) (out.push(e), frontier.push(e.seq));
    }
    return out;
  }
}
