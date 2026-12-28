/**
 * Orchestrator-side dashboard aggregation.
 *
 * Owns: alerts, events, bus, metrics, telemetryHistory (plus the clock fields).
 * Consumes: every alert-worthy event from the five engines and turns it into a deduplicated,
 * acknowledgeable alert; derives system-health metrics from live engine state.
 */
import type { EventBus, EventType, SimEvent } from '../events';
import type { SimContext } from '../context';
import { clamp, round1 } from '../context';
import type { EngineHealth, ModuleId, SimulationState, TacticalAlert } from '../types';

const MAX_ALERTS = 40;

export function raiseAlert(
  ctx: SimContext,
  a: { key: string; severity: TacticalAlert['severity']; module: ModuleId; title: string; detail: string; eventSeq: number | null },
) {
  const s = ctx.state;
  const existing = s.alerts.find((x) => x.key === a.key && !x.acknowledged);
  const base = {
    ...a,
    timestamp: ctx.timestamp(),
    tick: s.clock.tick,
    acknowledged: false,
  };
  let alerts: TacticalAlert[];
  if (existing) {
    alerts = s.alerts.map((x) => (x === existing ? { ...existing, ...base, id: existing.id } : x));
  } else {
    const id = `alt-${a.eventSeq ?? 0}-${s.alerts.length}-${s.clock.tick}`;
    alerts = [{ ...base, id }, ...s.alerts].slice(0, MAX_ALERTS);
  }
  ctx.commit('orchestrator', 'alerts', alerts);
}

export function registerDashboardEngine(bus: EventBus<SimContext>) {
  const on = <T extends EventType>(type: T, fn: (ev: SimEvent<T>, ctx: SimContext) => void) =>
    bus.subscribe(type, 'orchestrator', fn);

  on('HAZARD_THREAT_LEVEL_CHANGED', (ev, ctx) => {
    const p = ev.payload;
    if (p.level === 'HIGH' || p.level === 'CRITICAL') {
      raiseAlert(ctx, { key: 'threat-level', severity: p.level === 'CRITICAL' ? 'CRITICAL' : 'WARNING', module: 'sandworm', title: `Threat level ${p.level} in ${p.sector}`, detail: `Index ${p.index}/100, breach probability ${p.breachProbabilityPct}%.`, eventSeq: ev.seq });
    } else if (p.prev === 'HIGH' || p.prev === 'CRITICAL') {
      raiseAlert(ctx, { key: 'threat-level', severity: 'INFO', module: 'sandworm', title: `Threat eased to ${p.level}`, detail: `Index ${p.index}/100.`, eventSeq: ev.seq });
    }
  });
  on('HAZARD_WORM_APPROACH', (ev, ctx) =>
    raiseAlert(ctx, { key: `approach-${ev.payload.zoneId}`, severity: 'WARNING', module: 'sandworm', title: `Worm approaching ${ev.payload.zoneName}`, detail: `${ev.payload.wormId} is ${ev.payload.distance} units out${ev.payload.etaTicks != null ? `, lock threshold in ~${ev.payload.etaTicks} ticks` : ''}.`, eventSeq: ev.seq }));
  on('HAZARD_LOCK_ENGAGED', (ev, ctx) =>
    raiseAlert(ctx, { key: `lock-${ev.payload.zoneId}`, severity: 'CRITICAL', module: 'sandworm', title: `HAZARD_LOCK: ${ev.payload.zoneName}`, detail: `${ev.payload.reason}. Crawlers recalled; haulers diverted.`, eventSeq: ev.seq }));
  on('HAZARD_LOCK_RELEASED', (ev, ctx) =>
    raiseAlert(ctx, { key: `lock-${ev.payload.zoneId}`, severity: 'INFO', module: 'sandworm', title: `Lock released: ${ev.payload.zoneName}`, detail: ev.payload.reason, eventSeq: ev.seq }));

  on('WATER_EMERGENCY', (ev, ctx) =>
    raiseAlert(ctx, { key: 'water-mode', severity: 'CRITICAL', module: 'water', title: 'Water emergency', detail: `Reserve ${ev.payload.reservePct}%, ${ev.payload.daysRemaining} days at current draw. Cooling throttled; tankers prioritised.`, eventSeq: ev.seq }));
  on('WATER_ALLOCATION_CHANGED', (ev, ctx) => {
    const p = ev.payload;
    if (p.mode === 'CONSERVE') raiseAlert(ctx, { key: 'water-mode', severity: 'WARNING', module: 'water', title: 'Water conservation mode', detail: `Cooling granted ${p.grantedLph}/${p.demandLph} L/h (${Math.round(p.throttle * 100)}%). ${p.reason}`, eventSeq: ev.seq });
  });
  on('WATER_RECOVERED', (ev, ctx) =>
    raiseAlert(ctx, { key: 'water-mode', severity: 'INFO', module: 'water', title: 'Water emergency cleared', detail: `Reserve recovered to ${ev.payload.reservePct}%.`, eventSeq: ev.seq }));

  on('SPICE_THROUGHPUT_CHANGED', (ev, ctx) => {
    if (ev.payload.efficiency < 0.6) {
      raiseAlert(ctx, { key: 'spice-throughput', severity: 'WARNING', module: 'spice', title: `Production at ${Math.round(ev.payload.efficiency * 100)}% of potential`, detail: `Primary limiter: ${ev.payload.limiter}. ${ev.payload.reason}`, eventSeq: ev.seq });
    }
  });

  on('FLEET_UNIT_HELD', (ev, ctx) =>
    raiseAlert(ctx, { key: `held-${ev.payload.unitId}`, severity: 'WARNING', module: 'pathfinding', title: `${ev.payload.callsign} holding`, detail: ev.payload.reason, eventSeq: ev.seq }));
  on('FLEET_UNIT_RESUMED', (ev, ctx) => {
    // Close the loop on the matching "holding" alert so it does not linger after the unit moves again.
    if (ctx.state.alerts.some((a) => a.key === `held-${ev.payload.unitId}` && !a.acknowledged)) {
      raiseAlert(ctx, { key: `held-${ev.payload.unitId}`, severity: 'INFO', module: 'pathfinding', title: `${ev.payload.callsign} resumed`, detail: 'A safe route is available again.', eventSeq: ev.seq });
    }
  });
  on('FLEET_MISSION_ABORTED', (ev, ctx) =>
    raiseAlert(ctx, { key: `abort-${ev.payload.unitId}`, severity: ev.payload.cargoLost ? 'CRITICAL' : 'WARNING', module: 'pathfinding', title: `${ev.payload.callsign} mission aborted`, detail: ev.payload.reason, eventSeq: ev.seq }));
  on('FLEET_UNIT_DAMAGED', (ev, ctx) =>
    raiseAlert(ctx, { key: `dmg-${ev.payload.unitId}`, severity: 'WARNING', module: 'pathfinding', title: `${ev.payload.callsign} damaged (${ev.payload.integrityPct}%)`, detail: ev.payload.reason, eventSeq: ev.seq }));

  on('SECURITY_TAMPER_DETECTED', (ev, ctx) =>
    raiseAlert(ctx, { key: 'ledger-tamper', severity: 'CRITICAL', module: 'security', title: `Ledger tamper detected${ev.payload.brokenAtIndex != null ? ` at block #${ev.payload.brokenAtIndex}` : ''}`, detail: `${ev.payload.signatureFailures} signature failure(s); anchor ${ev.payload.anchorOk ? 'intact' : 'MISMATCH'}. Spice hauling frozen and new revenue held in escrow.`, eventSeq: ev.seq }));
  on('SECURITY_INTEGRITY_RESTORED', (ev, ctx) =>
    raiseAlert(ctx, { key: 'ledger-tamper', severity: 'INFO', module: 'security', title: 'Ledger integrity restored', detail: `${ev.payload.verifiedBlocks} blocks verified. Hauling resumed and escrowed revenue released.`, eventSeq: ev.seq }));
  on('SECURITY_ANOMALY_FLAGGED', (ev, ctx) =>
    raiseAlert(ctx, { key: `anomaly-${ev.payload.txId}`, severity: 'WARNING', module: 'security', title: `Anomalous transaction ${ev.payload.txId}`, detail: ev.payload.reasons.slice(0, 2).join('; '), eventSeq: ev.seq }));

  on('SCENARIO_CHANGED', (ev, ctx) =>
    raiseAlert(ctx, { key: 'scenario', severity: ev.payload.scenario === 'nominal' ? 'INFO' : 'WARNING', module: 'overview', title: `Scenario: ${ev.payload.scenario.replace('_', ' ')}`, detail: `Switched from ${ev.payload.prev.replace('_', ' ')}.`, eventSeq: ev.seq }));
}

function engineHealth(s: SimulationState): EngineHealth[] {
  const spiceEff = s.economy.productionEfficiency;
  const heldUnits = s.fleet.units.filter((u) => u.state === 'HELD' || u.state === 'REPAIR').length;
  return [
    {
      engine: 'spice',
      status: spiceEff < 0.5 ? 'CRITICAL' : spiceEff < 0.85 ? 'DEGRADED' : 'NOMINAL',
      note: `Output ${Math.round(spiceEff * 100)}% of potential`,
    },
    {
      engine: 'sandworm',
      status: s.sandworm.threatLevel === 'CRITICAL' ? 'CRITICAL' : s.sandworm.threatLevel === 'HIGH' ? 'DEGRADED' : 'NOMINAL',
      note: `Threat ${s.sandworm.threatLevel} (${s.sandworm.threatIndex})`,
    },
    {
      engine: 'water',
      status: s.water.allocation.mode === 'EMERGENCY' ? 'CRITICAL' : s.water.allocation.mode === 'CONSERVE' ? 'DEGRADED' : 'NOMINAL',
      note: `${s.water.allocation.mode}, reserve ${s.water.reservePct}%`,
    },
    {
      engine: 'security',
      status: !s.audit.chainIntact ? 'CRITICAL' : s.audit.flaggedCount > 3 ? 'DEGRADED' : 'NOMINAL',
      note: s.audit.chainIntact ? `Chain intact, ${s.audit.totalTransactions} blocks` : `Broken at #${s.audit.brokenAtIndex}`,
    },
    {
      engine: 'pathfinding',
      status: s.fleet.suspendedBySecurity ? 'CRITICAL' : heldUnits > 0 ? 'DEGRADED' : 'NOMINAL',
      note: s.fleet.suspendedBySecurity ? 'Dispatch frozen by security' : `${s.fleet.units.filter((u) => u.mission).length} missions, ${heldUnits} held`,
    },
  ];
}

export function dashboardTick(ctx: SimContext) {
  const s = ctx.state;
  const health = engineHealth(s);
  const operational = s.fleet.units.filter((u) => u.state !== 'REPAIR').length / Math.max(1, s.fleet.units.length);
  const integrity = s.audit.integrityScorePct;
  const systemHealthPct = round1(
    clamp(
      s.economy.productionEfficiency * 100 * 0.25 +
        s.water.allocation.availabilityFactor * 100 * 0.2 +
        (100 - s.sandworm.threatIndex) * 0.2 +
        integrity * 0.2 +
        operational * 100 * 0.15,
      0,
      100,
    ),
  );
  ctx.commit('orchestrator', 'metrics', {
    systemHealthPct,
    activeMissions: s.fleet.units.filter((u) => u.mission).length,
    unacknowledgedCritical: s.alerts.filter((a) => a.severity === 'CRITICAL' && !a.acknowledged).length,
    engineHealth: health,
  });
  ctx.commit('orchestrator', 'telemetryHistory', [
    ...s.telemetryHistory.slice(-59),
    {
      cycle: s.cycle,
      spiceYield: s.spiceYieldKgHr,
      spiceReserveKg: s.spiceReserveKg,
      netWaterLph: s.water.netBalanceLph,
      wormThreat: s.sandworm.threatIndex,
      waterPct: s.water.reservePct,
      anomalyIndex: Math.min(100, s.audit.flaggedCount * 16 + s.audit.tamperedCount * 35),
      fleetActive: s.fleet.units.filter((u) => u.mission).length,
      efficiency: Math.round(s.economy.productionEfficiency * 100),
    },
  ]);
}
