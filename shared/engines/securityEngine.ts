/**
 * ENGINE 4: Security & ledger integrity.
 *
 * Owns: transactions (the full signed hash chain), ledgerTotal, audit, ledgerAnchor.
 * Publishes: SECURITY_RECORDED, SECURITY_ANOMALY_FLAGGED, SECURITY_TAMPER_DETECTED,
 *            SECURITY_INTEGRITY_RESTORED.
 * Consumes:  every critical operational event from the other four engines and seals it into the
 *            ledger as a signed OPERATION record (spice deliveries are scored TRADE records).
 *
 * Integrity model (what this does and does not give you):
 *  - SHA-256 hash chain: tamper-EVIDENT. Editing, reordering or deleting a block is detected.
 *  - HMAC-SHA256 block signature with a server-held key: only a key holder can mint a block that
 *    verifies. It is a shared-secret MAC, so it gives authenticity to the key holders, not
 *    non-repudiation.
 *  - Out-of-band head anchor: detects truncation or wholesale chain replacement.
 */
import { unitLabel } from '../events';
import type { EventBus, EventPayloads, EventType, SimEvent } from '../events';
import type { SimContext } from '../context';
import {
  appendRecord,
  auditAndScoreLedger,
  auditAppended,
  restoreFromVerifiedSnapshot,
  tamperTransactionPayload,
} from '../securityLedger';
import type { RecordFields } from '../securityLedger';
import { ZONE_SIETCH } from '../initialState';
import type { EngineId, SpiceTransaction } from '../types';
import type { VolumeStats } from '../securityLedger';

const verified = new WeakMap<object, SpiceTransaction[]>();
/** Volume statistics from the last full audit, used to score appended blocks incrementally. */
const statsCache = new WeakMap<object, VolumeStats>();
export const FULL_AUDIT_EVERY = 40;

type OpInput = {
  source: EngineId | 'operator';
  category: string;
  detail: string;
  quantity?: number;
  refSeq: number;
};

function nextId(ctx: SimContext) {
  return `TX-${8841 + ctx.state.transactions.length}`;
}

function seal(ctx: SimContext, fields: Omit<RecordFields, 'id' | 'timestamp' | 'cycle'>): SpiceTransaction {
  const s = ctx.state;
  const { chain, tx } = appendRecord(
    s.transactions,
    { ...fields, id: nextId(ctx), timestamp: ctx.timestamp(), cycle: s.cycle },
    ctx.signer,
  );
  ctx.commit('security', 'transactions', chain);
  ctx.commit('security', 'ledgerTotal', chain.length);
  ctx.commit('security', 'ledgerAnchor', { index: tx.index, hash: tx.blockHash });
  ctx.emit('SECURITY_RECORDED', 'security', { txId: tx.id, category: fields.category, refSeq: fields.refSeq });
  return tx;
}

export function recordOperation(ctx: SimContext, op: OpInput) {
  return seal(ctx, {
    sourceSietch: `ENGINE-${op.source.toUpperCase()}`,
    destinationGuild: 'AUDIT-LOG',
    commodity: 'OPERATION_LOG',
    kind: 'OPERATION',
    category: op.category,
    detail: op.detail,
    refSeq: op.refSeq,
    quantityKg: Math.round((op.quantity ?? 0) * 100) / 100,
    unitPriceSolaris: 0,
  });
}

export function recordTrade(
  ctx: SimContext,
  p: { source: string; dest: string; kg: number; price: number; category: string; detail: string; refSeq: number },
) {
  return seal(ctx, {
    sourceSietch: p.source,
    destinationGuild: p.dest,
    commodity: 'MELANGE_RAW',
    kind: 'TRADE',
    category: p.category,
    detail: p.detail,
    refSeq: p.refSeq,
    quantityKg: p.kg,
    unitPriceSolaris: p.price,
  });
}

function publishAuditResults(
  ctx: SimContext,
  prev: SimContext['state']['audit'],
  prevStatus: Map<number, string>,
  transactions: SpiceTransaction[],
  audit: SimContext['state']['audit'],
  fromIndex: number,
) {
  for (let i = fromIndex; i < transactions.length; i++) {
    const t = transactions[i];
    if (t.status === 'FLAGGED' && prevStatus.get(t.index) !== 'FLAGGED') {
      ctx.emit('SECURITY_ANOMALY_FLAGGED', 'security', { txId: t.id, score: t.anomalyScore, reasons: t.anomalyReasons });
    }
  }
  if (!audit.chainIntact && (prev.chainIntact || prev.brokenAtIndex !== audit.brokenAtIndex)) {
    ctx.emit('SECURITY_TAMPER_DETECTED', 'security', {
      brokenAtIndex: audit.brokenAtIndex,
      signatureFailures: audit.signatureFailures,
      anchorOk: audit.anchorOk,
    });
  }
  if (audit.chainIntact) {
    if (!prev.chainIntact) ctx.emit('SECURITY_INTEGRITY_RESTORED', 'security', { verifiedBlocks: audit.totalTransactions });
    verified.set(ctx, transactions);
  }
}

/** Full verification pass over the whole chain. Publishes events for new flags or tampering. */
export function runAudit(ctx: SimContext): void {
  const s = ctx.state;
  const prev = s.audit;
  const prevStatus = new Map(s.transactions.map((t) => [t.index, t.status]));
  const { transactions, audit, stats } = auditAndScoreLedger(s.transactions, ctx.signer, ctx.timestamp(), s.ledgerAnchor);
  statsCache.set(ctx, stats);
  ctx.commit('security', 'transactions', transactions);
  ctx.commit('security', 'audit', audit);
  publishAuditResults(ctx, prev, prevStatus, transactions, audit, 0);
}

/** Cheap pass: verify and score only the blocks appended since the last audit. */
function runAuditAppended(ctx: SimContext): void {
  const s = ctx.state;
  const stats = statsCache.get(ctx);
  if (!stats) return runAudit(ctx);
  const prev = s.audit;
  const from = prev.totalTransactions;
  const { transactions, audit } = auditAppended(s.transactions, prev, stats, ctx.signer, ctx.timestamp(), s.ledgerAnchor);
  ctx.commit('security', 'transactions', transactions);
  ctx.commit('security', 'audit', audit);
  publishAuditResults(ctx, prev, new Map(), transactions, audit, from);
}

export function securityTick(ctx: SimContext) {
  const s = ctx.state;
  // siphon_attack scenario: a rogue manifest enters the stream every sixth cycle.
  if (s.scenario === 'siphon_attack' && s.clock.tick > 0 && s.clock.tick % 6 === 0) {
    recordTrade(ctx, {
      source: 'SIETCH-UMBU',
      dest: 'OFFWORLD-BLACK-DROP',
      kg: 1140,
      price: 395,
      category: 'SCENARIO_SIPHON',
      detail: 'Injected by siphon_attack scenario',
      refSeq: ctx.currentSeq(),
    });
  }
  const st = ctx.state;
  // Periodic full re-verification (also refreshes the volume baseline); otherwise only new blocks.
  if (s.clock.tick % FULL_AUDIT_EVERY === 0 || !st.audit.chainIntact || st.transactions.length < st.audit.totalTransactions) runAudit(ctx);
  else if (st.transactions.length !== st.audit.totalTransactions) runAuditAppended(ctx);
}

/** The last chain that passed a full audit (what `restoreLedger` repairs from), for persistence. */
export function verifiedSnapshotOf(ctx: SimContext): SpiceTransaction[] | null {
  return verified.get(ctx) ?? null;
}

/**
 * Adopt a persisted verified chain after restart. It is accepted only if it passes a full audit with this server's signer and
 * (when an anchor exists) is consistent with it; otherwise it is ignored. Repair still only touches blocks whose stored hash matches it.
 */
export function adoptVerifiedSnapshot(ctx: SimContext, snap: SpiceTransaction[]): boolean {
  if (verified.has(ctx) || snap.length === 0) return false;
  const r = auditAndScoreLedger(snap, ctx.signer, ctx.timestamp(), null);
  if (!r.audit.chainIntact || r.audit.signatureFailures > 0) return false;
  verified.set(ctx, snap);
  return true;
}

/** Establish the in-memory verified snapshot for a freshly loaded state. */
export function primeVerifiedSnapshot(ctx: SimContext) {
  if (ctx.state.audit.chainIntact) verified.set(ctx, ctx.state.transactions);
}

// ---------------------------------------------------------------------------
// Red-team / recovery commands (admin only at the API layer)
// ---------------------------------------------------------------------------

export function injectTamper(ctx: SimContext): number | null {
  const s = ctx.state;
  if (s.transactions.length < 3) return null;
  const idx = Math.min(3, s.transactions.length - 2);
  const altered = tamperTransactionPayload(s.transactions, idx, s.transactions[idx].quantityKg + 450);
  ctx.commit('security', 'transactions', altered);
  runAudit(ctx);
  return idx;
}

export function injectSiphon(ctx: SimContext) {
  recordTrade(ctx, {
    source: 'SIETCH-TABR',
    dest: 'ROGUE-SMUGGLER-SKIFF',
    kg: 1380,
    price: 340,
    category: 'INJECTED_SIPHON',
    detail: 'Red-team siphon manifest',
    refSeq: ctx.currentSeq(),
  });
  runAudit(ctx);
}

/** Repairs blocks whose stored hash still matches the last verified snapshot, then re-audits. */
export function restoreLedger(ctx: SimContext): boolean {
  const snap = verified.get(ctx);
  if (!snap) return false;
  ctx.commit('security', 'transactions', restoreFromVerifiedSnapshot(ctx.state.transactions, snap));
  runAudit(ctx);
  return ctx.state.audit.chainIntact;
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

export function registerSecurityEngine(bus: EventBus<SimContext>) {
  const on = <T extends EventType>(
    type: T,
    fn: (ev: SimEvent<T>, ctx: SimContext) => void,
  ) => bus.subscribe(type, 'security', fn);

  on('SPICE_DELIVERY_SETTLED', (ev, ctx) => {
    const p = ev.payload;
    recordTrade(ctx, {
      source: ZONE_SIETCH[p.zoneId] ?? 'SIETCH-TABR',
      dest: 'ARRAKEEN-VAULT',
      kg: p.kg,
      price: p.priceSolaris,
      category: 'SPICE_DELIVERY',
      detail: `${unitLabel(p.unitId)} from ${p.zoneName}; revenue ${p.revenue} Sol`,
      refSeq: ev.seq,
    });
  });

  const op = <T extends EventType>(
    type: T,
    source: EngineId,
    build: (p: EventPayloads[T], ev: SimEvent<T>) => Omit<OpInput, 'source' | 'refSeq'> | null,
  ) =>
    on(type, (ev, ctx) => {
      const r = build(ev.payload, ev);
      if (r) recordOperation(ctx, { ...r, source, refSeq: ev.seq });
    });

  op('WATER_ALLOCATION_CHANGED', 'water', (p) => ({
    category: 'WATER_ALLOCATION',
    quantity: p.grantedLph,
    detail: `${p.prev}->${p.mode}; cooling ${p.grantedLph}/${p.demandLph} L/h of ${p.budgetLph} budget; ${p.reason}`,
  }));
  op('WATER_EMERGENCY', 'water', (p) => ({ category: 'WATER_EMERGENCY', quantity: p.reservePct, detail: `Reserve ${p.reservePct}%, ${p.daysRemaining} days remaining` }));
  op('WATER_RECOVERED', 'water', (p) => ({ category: 'WATER_RECOVERED', quantity: p.reservePct, detail: `Reserve recovered to ${p.reservePct}%` }));
  op('WATER_RESUPPLIED', 'water', (p) => ({ category: 'WATER_RESUPPLY', quantity: p.liters, detail: `${unitLabel(p.unitId)} delivered ${Math.round(p.liters)} L; reserve ${p.reservePct}%` }));

  op('HAZARD_THREAT_LEVEL_CHANGED', 'sandworm', (p) =>
    ['HIGH', 'CRITICAL'].includes(p.level) || ['HIGH', 'CRITICAL'].includes(p.prev)
      ? { category: 'HAZARD_EVENT', quantity: p.index, detail: `Threat ${p.prev}->${p.level} (index ${p.index}, ${p.sector}, breach ${p.breachProbabilityPct}%)` }
      : null);
  op('HAZARD_WORM_APPROACH', 'sandworm', (p) => ({ category: 'HAZARD_EVENT', quantity: p.distance, detail: `${p.wormId} approaching ${p.zoneName} at ${p.distance} units` }));
  op('HAZARD_LOCK_ENGAGED', 'sandworm', (p) => ({ category: 'HAZARD_LOCK', quantity: p.distance, detail: `${p.zoneName} locked: ${p.reason}` }));
  op('HAZARD_LOCK_RELEASED', 'sandworm', (p) => ({ category: 'HAZARD_LOCK', detail: `${p.zoneName} released: ${p.reason}` }));

  op('SPICE_REBALANCED', 'spice', (p) => ({ category: 'RESOURCE_ALLOCATION', quantity: p.harvestersDeployed, detail: `${p.reason}: ${p.harvestersDeployed} crawlers, ${p.yieldGainPct}% yield, ${p.waterNeedLph} L/h cooling, risk ${p.riskScore}` }));

  op('FLEET_DISPATCHED', 'pathfinding', (p) => ({ category: 'ROUTE_DECISION', quantity: p.distanceKm, detail: `${unitLabel(p.unitId)} -> ${p.targetName} (${p.kind}); route risk ${p.routeRisk}, ${p.distanceKm} km, priority ${p.priority}` }));
  op('FLEET_ROUTE_UPDATED', 'pathfinding', (p) =>
    Math.abs(p.oldRisk - p.newRisk) >= 8
      ? { category: 'ROUTE_DECISION', quantity: p.newRisk, detail: `${p.callsign} rerouted to ${p.targetName}: risk ${p.oldRisk}->${p.newRisk}, ${p.oldKm}->${p.newKm} km (${p.reason})` }
      : null);
  op('FLEET_UNIT_HELD', 'pathfinding', (p) => ({ category: 'ROUTE_DECISION', detail: `${p.callsign} held: ${p.reason}` }));
  op('FLEET_MISSION_ABORTED', 'pathfinding', (p) => ({ category: 'ROUTE_DECISION', detail: `${p.callsign} mission ${p.missionId} aborted: ${p.reason}${p.cargoLost ? ' (cargo lost)' : ''}` }));
  op('TERRAIN_MODIFIED', 'pathfinding', (p) => ({ category: 'TERRAIN_EDIT', quantity: p.cells, detail: `${p.cells} cells edited by ${p.by}` }));

  op('SCENARIO_CHANGED', 'orchestrator', (p) => ({ category: 'SCENARIO', detail: `${p.prev}->${p.scenario}` }));
  op('OPERATOR_ACTION', 'orchestrator', (p) => ({ category: 'OPERATOR_ACTION', detail: `[${p.role}] ${p.action}: ${p.detail}` }));
}
