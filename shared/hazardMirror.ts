/**
 * Hazard mirror: while real-terrain relief is active, the Hazard engine of the main world is dormant and its two owned
 * slices (`sandworm`, `hazard`) plus its events come from a relief-blind REFERENCE world (a second Simulation that never
 * sees relief). Everything the main world's Hazard engine could read from the relief-influenced fleet or harvesters is
 * therefore replaced by the reference world's, so relief cannot reach worm tracking, cellRisk or hazard locks.
 *
 * The mirror is deliberately dumb: it copies slices and relays events, exactly once and in order. It never computes hazard.
 */
import type { SimContext } from './context';
import type { EventBus, SimEvent } from './events';
import type { SimulationState } from './types';

export interface MirrorPeer { state: SimulationState; bus: EventBus<SimContext> }
export interface MirrorHost { ctx: SimContext; bus: EventBus<SimContext> }

export class HazardMirror {
  private pending: SimEvent[] = [];
  private relayed = new Map<number, SimEvent>();
  private count = 0;
  /** Hazard events the reference had already published (inherited history) when the mirror attached; only newer ones are relayed. */
  private readonly baseline: number;
  private lastSandworm: unknown;
  private lastHazard: unknown;
  /** Set if a handler in the reference world threw (it must never be ignored). */
  fault: unknown = null;

  constructor(private host: MirrorHost, private ref: MirrorPeer) {
    // Capture every hazard-sourced event the moment the reference publishes it: payloads are not kept in the bus log.
    ref.bus.onPublish = (ev) => { if (ev.source === 'sandworm') this.pending.push(ev); };
    ref.bus.onError = (err) => { this.fault = err; };
    this.baseline = ref.bus.stats.perEngine.sandworm.published;
    this.lastSandworm = ref.state.sandworm; // the reference starts as a clone, so the slices already match
    this.lastHazard = ref.state.hazard;
  }

  /** Number of hazard events relayed so far (compared with what the reference published). */
  get relayedCount(): number { return this.count; }

  /**
   * Copies changed hazard slices and relays new hazard events into the main world. Slices first, so that the
   * consumers of the relayed events see the state those events describe. `anchor` is the event the relayed chain hangs from
   * when its reference-world parent was not itself a hazard event (the tick's CLOCK_TICK or the command's OPERATOR_ACTION).
   */
  pull(anchor: SimEvent | null): number {
    if (this.fault) throw new Error(`reference world handler failed: ${String((this.fault as Error)?.message ?? this.fault)}`);
    const r = this.ref.state;
    if (r.sandworm !== this.lastSandworm) { this.host.ctx.commit('sandworm', 'sandworm', structuredClone(r.sandworm)); this.lastSandworm = r.sandworm; }
    if (r.hazard !== this.lastHazard) { this.host.ctx.commit('sandworm', 'hazard', structuredClone(r.hazard)); this.lastHazard = r.hazard; }
    const batch = this.pending;
    this.pending = [];
    for (const ev of batch) {
      const parent = (ev.causedBy != null ? this.relayed.get(ev.causedBy) : undefined) ?? anchor;
      const out = this.host.bus.publish(ev.type, 'sandworm', structuredClone(ev.payload), { parent });
      if (!out) throw new Error(`relay of ${ev.type} was rejected by the main bus`);
      this.relayed.set(ev.seq, out);
      this.count++;
    }
    if (this.relayed.size > 1000) for (const k of [...this.relayed.keys()].slice(0, 500)) this.relayed.delete(k);
    return batch.length;
  }

  /** Exactly-once check: nothing published by the reference's hazard engine is missing or left over. */
  verify(): void {
    const published = this.ref.bus.stats.perEngine.sandworm.published - this.baseline;
    if (this.pending.length !== 0 || this.count !== published) {
      throw new Error(`hazard event relay out of step: reference published ${published}, relayed ${this.count}, pending ${this.pending.length}`);
    }
  }

  detach(): void {
    this.ref.bus.onPublish = undefined;
    this.pending = [];
  }
}
