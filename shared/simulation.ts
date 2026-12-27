/**
 * Simulation orchestrator: the single authoritative state, the event bus, the clock, and every
 * operator command. Engines never talk to each other directly; they publish and consume typed
 * events on `bus`, and may only write the slice of state they own (see OWNERSHIP in context.ts).
 *
 * Tick order (each stage drains the bus before the next stage runs, so cross-engine reactions
 * complete deterministically):
 *   clock -> hazard -> water -> spice -> fleet -> security -> dashboard
 */
import { sha256Hex } from './crypto';
import type { Signer } from './crypto';
import { makeContext, SCHEMA_VERSION, simTimestamp } from './context';
import type { SimContext } from './context';
import { dashboardTick, raiseAlert, registerDashboardEngine } from './engines/dashboardEngine';
import {
  dispatchManual,
  editTerrain,
  fleetTick,
  planRoute,
  recalculateAll,
  registerFleetEngine,
  resetTerrain,
  setFleetPrefs,
  unitCommand,
} from './engines/fleetEngine';
import { hazardTick, registerHazardEngine, setManualLock, setThumper } from './engines/hazardEngine';
import {
  injectSiphon,
  injectTamper,
  adoptVerifiedSnapshot,
  primeVerifiedSnapshot,
  registerSecurityEngine,
  restoreLedger,
  runAudit,
  securityTick,
} from './engines/securityEngine';
import { applyRebalance, registerSpiceEngine, setAutopilot, setFleetRecall, spiceTick } from './engines/spiceEngine';
import { registerWaterEngine, setWaterOverride, setWaterPolicy, waterTick } from './engines/waterEngine';
import { emptyBusStats, EventBus } from './events';
import type { SimEvent } from './events';
import { HazardMirror } from './hazardMirror';
import { BASE_TICK_MS, createInitialSimulationState } from './initialState';
import { computeEnvironment, IDENTITY_PERTURBATION, PERTURBATION_LIMITS, positionFor } from './environment';
import type { DatasetManifest, EnvDataset, EnvironmentMode, Perturbation } from './environment';
import { canonicalLayersJson, computeGeo, DEFAULT_RELIEF_WEIGHT, RELIEF_WEIGHT_LIMITS } from './terrainRelief';
import type { TerrainDataset, TerrainManifest, TerrainMode } from './terrainRelief';
import { optimizeSpiceExtraction } from './spiceOptimizer';
import type {
  GridPoint,
  OptimizationInput,
  OptimizationResult,
  PathAlgorithm,
  PathfindingResult,
  Role,
  ScenarioConfig,
  ScenarioPreset,
  SimulationState,
  SpiceTransaction,
  TerrainType,
  WaterMode,
  WaterPolicy,
} from './types';

export const SPEEDS = [1, 2, 4] as const;
export type Speed = (typeof SPEEDS)[number];

export interface SimulationOptions {
  signer: Signer;
  /** Throw on handler errors, invalid payloads and event loops (tests). */
  strict?: boolean;
  /** Restore from a previously persisted state instead of seeding a new one. */
  restore?: SimulationState;
  /** Persisted, authenticated last-verified ledger chain; adopted only if the restored chain is not intact and this chain re-audits clean. */
  verifiedLedger?: SpiceTransaction[] | null;
  baseTickMs?: number;
  /** Validated real/fixture datasets available to REPLAY and HYBRID modes (see server/datasets.ts). */
  datasets?: EnvDataset[];
  /** Validated real-terrain relief datasets (see server/terrainDatasets.ts). */
  terrainDatasets?: TerrainDataset[];
  /**
   * What to do when the reference world cannot take a UNIT-targeted command (dispatch/hold/recall of one unit) that the main
   * world accepted: 'record' (default) skips it on the reference, publishes REFERENCE_COMMAND_SKIPPED and counts it;
   * 'disable' switches relief off with reason reference-desync. Every other command must be accepted by both, or relief is disabled.
   */
  referencePolicy?: 'record' | 'disable';
}

/** How an operator command is replayed on the relief-blind reference world. */
interface MirrorSpec {
  command: string;
  target?: string;
  /** Evaluated on the main world after the command ran: a command the main world refused is never mirrored. */
  accepted: () => boolean;
  run: (ref: Simulation) => unknown;
  /** Did the reference accept it in the same way the main world did? */
  ok: (result: unknown) => boolean;
  /** Unit-targeted commands may legitimately be unavailable on the reference (its units are elsewhere). */
  unitTargeted?: boolean;
}

export class Simulation {
  readonly bus: EventBus<SimContext>;
  readonly ctx: SimContext;
  readonly signer: Signer;
  private baseTickMs: number;
  private datasets = new Map<string, EnvDataset>();
  private terrainDatasets = new Map<string, TerrainDataset>();
  private strict: boolean;
  private referencePolicy: 'record' | 'disable';
  /** The relief-blind reference world; exists only while real relief is active. */
  private ref?: Simulation;
  private mirror?: HazardMirror;
  /** Last reason a reference world was abandoned (diagnostics). */
  referenceFault: string | null = null;
  /** Called after any state change; the server uses it to push snapshots and persist. */
  onChange: () => void = () => undefined;

  constructor(opts: SimulationOptions) {
    this.signer = opts.signer;
    this.strict = opts.strict ?? false;
    this.referencePolicy = opts.referencePolicy ?? 'record';
    this.baseTickMs = opts.baseTickMs ?? BASE_TICK_MS;
    const state = opts.restore ?? createInitialSimulationState(opts.signer);
    this.bus = new EventBus<SimContext>();
    this.bus.strict = opts.strict ?? false;
    this.bus.onError = (err, ev, engine) =>
      console.error(`[bus] ${engine} failed handling ${ev.type}#${ev.seq}:`, err);
    this.ctx = makeContext(state, opts.signer, this.bus);
    for (const d of opts.datasets ?? []) this.datasets.set(d.manifest.id, d);
    for (const d of opts.terrainDatasets ?? []) this.terrainDatasets.set(d.manifest.id, d);

    registerSpiceEngine(this.bus);
    registerHazardEngine(this.bus);
    registerWaterEngine(this.bus);
    registerFleetEngine(this.bus);
    registerSecurityEngine(this.bus);
    registerDashboardEngine(this.bus);

    if (opts.restore) {
      const lastSeq = state.events.reduce((m, e) => Math.max(m, e.seq), 0);
      this.bus.restore(state.events, state.bus, lastSeq);
      this.bus.tick = state.clock.tick;
    }
    state.clock.baseIntervalMs = this.baseTickMs;
    state.clock.tickIntervalMs = Math.round(this.baseTickMs / state.speedMultiplier);
    this.reconcileRestoredEnvironment();
    this.reconcileRestoredTerrain();
    // Verify whatever ledger we booted with (a tampered file on disk must not load silently).
    runAudit(this.ctx);
    primeVerifiedSnapshot(this.ctx);
    if (opts.verifiedLedger && !this.state.audit.chainIntact) adoptVerifiedSnapshot(this.ctx, opts.verifiedLedger);
    this.bus.drain(this.ctx);
    if (!opts.restore) this.refreshDerived();
    this.sync();
  }

  get state(): SimulationState {
    return this.ctx.state;
  }

  // -------------------------------------------------------------------------
  // Clock
  // -------------------------------------------------------------------------

  /** Stage order is fixed: the reference world is always stepped one stage ahead of the main world's mirror point. */
  private static readonly STAGES: ReadonlyArray<(c: SimContext) => void> = [hazardTick, waterTick, spiceTick, fleetTick, securityTick];

  /** Clock and environment for a new tick. Returns the CLOCK_TICK event (the anchor of relayed hazard chains). */
  private beginTick(): SimEvent | null {
    const { ctx, bus } = this;
    const s = ctx.state;
    ctx.commit('orchestrator', 'clock', { ...s.clock, tick: s.clock.tick + 1 });
    ctx.commit('orchestrator', 'cycle', s.cycle + 1);
    ctx.commit('orchestrator', 'sol', s.sol + (s.cycle % 96 === 0 ? 1 : 0));
    ctx.commit('orchestrator', 'timestamp', simTimestamp(s.cycle));
    bus.tick = s.clock.tick;
    const clockEv = bus.publish('CLOCK_TICK', 'orchestrator', { tick: s.clock.tick });
    if (s.environment) this.advanceEnvironment();
    return clockEv as SimEvent | null;
  }

  private runStage(i: number): void {
    Simulation.STAGES[i](this.ctx);
    this.bus.drain(this.ctx);
  }

  private endTick(): void {
    dashboardTick(this.ctx);
    this.sync();
    this.onChange();
  }

  tick(): void {
    const clockEv = this.beginTick();
    // SIMULATED (no reference world): exactly the original sequence, with no extra branch executed.
    if (!this.ref) {
      for (let i = 0; i < Simulation.STAGES.length; i++) this.runStage(i);
      this.endTick();
      return;
    }
    this.mirroredTick(clockEv);
  }

  /**
   * Tick with a reference world. Per stage i: reference stage i, then main stage i (its Hazard engine is dormant), then the
   * reference's hazard slices and events are mirrored in and drained. Any failure disables relief explicitly.
   */
  private mirroredTick(clockEv: SimEvent | null): void {
    let hazardDone = false;
    const attempt = (fn: () => void): boolean => {
      try { fn(); return true; } catch (e) { this.dropRelief('reference-desync', e); return false; }
    };
    attempt(() => this.ref!.beginTick());
    for (let i = 0; i < Simulation.STAGES.length; i++) {
      if (this.ref) attempt(() => this.ref!.runStage(i));
      this.runStage(i); // Hazard is dormant here while the reference exists; live if relief was just dropped
      if (i === 0 && !this.ref) hazardDone = true;
      if (this.ref) {
        const ok = attempt(() => {
          this.mirror!.pull(clockEv);
          if (this.ref!.state.clock.tick !== this.state.clock.tick) throw new Error(`reference tick ${this.ref!.state.clock.tick} != main tick ${this.state.clock.tick}`);
          this.mirror!.verify();
        });
        if (ok && i === 0) hazardDone = true;
        this.bus.drain(this.ctx);
      }
      // Relief was dropped before this tick's hazard step was mirrored: run it live now rather than skip a tick of hazard.
      if (!this.ref && !hazardDone) { hazardTick(this.ctx); this.bus.drain(this.ctx); hazardDone = true; }
    }
    if (this.ref) attempt(() => this.ref!.endTick());
    this.endTick();
  }

  /** Recompute derived views (forecast, metrics) after a command without advancing time. */
  private refreshDerived() {
    dashboardTick(this.ctx);
  }

  private sync() {
    const { ctx, bus } = this;
    ctx.commit('orchestrator', 'events', bus.records.slice(-120).map((r) => ({ ...r, consumedBy: [...r.consumedBy] })));
    ctx.commit('orchestrator', 'bus', JSON.parse(JSON.stringify(bus.stats)));
  }

  private apply(role: Role, action: string, detail: string, fn: () => void, mirror?: MirrorSpec) {
    const opEv = this.bus.publish('OPERATOR_ACTION', 'orchestrator', { role, action, detail }) as SimEvent | null;
    fn();
    // Replay on the reference world (same accepted command, same order) BEFORE the drain, so a command that disables relief
    // is followed by live hazard handling of the events it queued.
    if (mirror && this.ref) this.mirrorCommand(mirror, opEv, role);
    this.bus.drain(this.ctx);
    this.refreshDerived();
    this.sync();
    this.onChange();
  }

  setRunning(running: boolean, role: Role = 'operator') {
    this.apply(role, running ? 'resume simulation' : 'pause simulation', `speed ${this.state.speedMultiplier}x`, () => {
      this.ctx.commit('orchestrator', 'running', running);
      this.bus.publish('SIM_CONTROL_CHANGED', 'orchestrator', { running, speed: this.state.speedMultiplier });
    });
  }

  setSpeed(speed: Speed, role: Role = 'operator') {
    if (!SPEEDS.includes(speed)) throw new Error(`speed must be one of ${SPEEDS.join(', ')}`);
    this.apply(role, 'set speed', `${speed}x`, () => {
      this.ctx.commit('orchestrator', 'speedMultiplier', speed);
      this.ctx.commit('orchestrator', 'clock', {
        ...this.state.clock,
        tickIntervalMs: Math.round(this.baseTickMs / speed),
      });
      this.bus.publish('SIM_CONTROL_CHANGED', 'orchestrator', { running: this.state.running, speed });
    });
  }

  stepOnce(role: Role = 'operator') {
    this.bus.publish('OPERATOR_ACTION', 'orchestrator', { role, action: 'single step', detail: 'manual tick' });
    this.tick();
  }

  /** Restores the seeded baseline. The simulation is left paused so the presenter starts it deliberately. */
  reset(role: Role = 'operator') {
    this.discardReference(); // a fresh state has no relief, so no reference world either
    const fresh = createInitialSimulationState(this.signer);
    fresh.clock.baseIntervalMs = this.baseTickMs;
    fresh.clock.tickIntervalMs = this.baseTickMs;
    this.ctx.state = fresh;
    this.bus.restore([], emptyBusStats(), 0);
    this.bus.tick = 0;
    primeVerifiedSnapshot(this.ctx);
    this.bus.publish('SIM_RESET', 'orchestrator', { reason: `reset by ${role}` });
    this.bus.drain(this.ctx);
    this.refreshDerived();
    this.sync();
    this.onChange();
  }

  // -------------------------------------------------------------------------
  // Hybrid real + simulated environment (orchestrator-owned; SIMULATED = no `environment` key at all)
  // -------------------------------------------------------------------------

  listDatasets(): DatasetManifest[] {
    return [...this.datasets.values()].map((d) => d.manifest);
  }

  /** A restored state may reference a dataset that is missing or whose content hash changed: never replay unverifiable data. */
  private reconcileRestoredEnvironment() {
    const env = this.state.environment;
    if (!env) return;
    const ds = this.datasets.get(env.dataset.id);
    if (ds && ds.manifest.sha256 === env.dataset.sha256) return;
    this.ctx.commit('orchestrator', 'environment', undefined);
    delete this.state.environment;
    this.bus.publish('ENVIRONMENT_UPDATED', 'orchestrator', {
      mode: 'SIMULATED', datasetId: env.dataset.id, dataKind: 'none', datasetTime: '', reason: 'dataset-unavailable',
    });
  }

  private advanceEnvironment() {
    const env = this.state.environment;
    const ds = env ? this.datasets.get(env.dataset.id) : undefined;
    if (!env || !ds) return;
    const tick = this.state.clock.tick;
    const next = computeEnvironment(ds, { mode: env.mode, startIndex: env.startIndex, tick0: env.tick0, perturbation: env.perturbation }, tick);
    this.ctx.commit('orchestrator', 'environment', next);
    const hour = (t: number) => Math.floor(positionFor(env.startIndex, env.tick0, t) + 1e-9);
    if (hour(tick) !== hour(tick - 1)) {
      this.bus.publish('ENVIRONMENT_UPDATED', 'orchestrator', {
        mode: next.mode, datasetId: next.dataset.id, dataKind: next.dataset.kind, datasetTime: next.datasetTime, reason: 'hourly',
      });
    }
  }

  /**
   * SIMULATED: the default, identical to the baseline. REPLAY: a stored real window drives the environment.
   * HYBRID: the same real window plus an operator what-if perturbation (the altered fields are tagged SIMULATED).
   */
  setEnvironment(
    cfg: { mode: EnvironmentMode; datasetId?: string; startTime?: string; perturbation?: Partial<Perturbation> },
    role: Role = 'operator',
  ) {
    if (cfg.mode === 'SIMULATED') {
      this.apply(role, 'set environment', 'SIMULATED', () => {
        const prev = this.state.environment;
        if (!prev) return;
        this.ctx.commit('orchestrator', 'environment', undefined);
        delete this.state.environment;
        this.bus.publish('ENVIRONMENT_UPDATED', 'orchestrator', {
          mode: 'SIMULATED', datasetId: prev.dataset.id, dataKind: 'none', datasetTime: '', reason: 'mode-change',
        });
      }, { command: 'set environment', target: 'SIMULATED', accepted: () => true, run: (r) => r.setEnvironment(cfg, role), ok: () => true });
      return;
    }
    const ds = cfg.datasetId ? this.datasets.get(cfg.datasetId) : undefined;
    if (!ds) throw new Error(`Unknown dataset "${cfg.datasetId ?? ''}"`);
    let startIndex = 0;
    if (cfg.startTime) {
      const hours = (Date.parse(cfg.startTime) - Date.parse(ds.series.time[0])) / 3_600_000;
      if (!Number.isFinite(hours) || hours < 0 || hours >= ds.series.time.length) {
        throw new Error(`startTime must lie within the dataset (${ds.manifest.start} to ${ds.manifest.end})`);
      }
      startIndex = Math.round(hours);
    }
    const clampTo = (v: number | undefined, d: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, Number.isFinite(v as number) ? (v as number) : d));
    const perturbation: Perturbation =
      cfg.mode === 'HYBRID'
        ? {
            tempOffsetC: clampTo(cfg.perturbation?.tempOffsetC, 0, PERTURBATION_LIMITS.tempOffsetC),
            humidityScale: clampTo(cfg.perturbation?.humidityScale, 1, PERTURBATION_LIMITS.humidityScale),
            precipScale: clampTo(cfg.perturbation?.precipScale, 1, PERTURBATION_LIMITS.precipScale),
            // Optional: omitted at 1 so the stored state of runs without a wind what-if is unchanged.
            ...(clampTo(cfg.perturbation?.windScale, 1, PERTURBATION_LIMITS.windScale) !== 1 ? { windScale: clampTo(cfg.perturbation?.windScale, 1, PERTURBATION_LIMITS.windScale) } : {}),
          }
        : { ...IDENTITY_PERTURBATION };
    this.apply(role, 'set environment', `${cfg.mode} ${ds.manifest.id}`, () => {
      const tick = this.state.clock.tick;
      const next = computeEnvironment(ds, { mode: cfg.mode as 'REPLAY' | 'HYBRID', startIndex, tick0: tick, perturbation }, tick);
      this.ctx.commit('orchestrator', 'environment', next);
      this.bus.publish('ENVIRONMENT_UPDATED', 'orchestrator', {
        mode: next.mode, datasetId: next.dataset.id, dataKind: next.dataset.kind, datasetTime: next.datasetTime, reason: 'mode-change',
      });
    }, { command: 'set environment', target: `${cfg.mode} ${ds.manifest.id}`, accepted: () => true, run: (r) => r.setEnvironment(cfg, role), ok: () => true });
  }

  // -------------------------------------------------------------------------
  // Real-terrain relief (orchestrator-owned; SIMULATED = no `geo` key at all). Independent of the weather mode.
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Relief-blind reference world (hazard isolation)
  // -------------------------------------------------------------------------

  /** Clone the exact current state into a second Simulation that never sees relief, and make this world's Hazard dormant. */
  private startReference() {
    const clone = structuredClone(this.state) as SimulationState;
    delete clone.geo; // defensive: the reference has no relief input of any kind
    const ref = new Simulation({
      signer: this.signer,
      strict: this.strict,
      restore: clone,
      baseTickMs: this.baseTickMs,
      datasets: [...this.datasets.values()],
      // no terrainDatasets: the reference cannot be given relief, even by mistake
    });
    ref.bus.onError = () => undefined; // faults are collected by the mirror, never logged as if they were the main world's
    this.ref = ref;
    this.mirror = new HazardMirror(this, ref);
    this.ctx.hazardMirror = true;
  }

  /** Forget the reference world without any event (relief is being switched off, or the state was reset). */
  private discardReference() {
    this.mirror?.detach();
    this.ref = undefined;
    this.mirror = undefined;
    delete this.ctx.hazardMirror;
  }

  /** Disable relief explicitly: the reference is dropped, relief leaves the state, and the reason is published. */
  private dropRelief(reason: 'reference-desync' | 'reference-unavailable', err?: unknown) {
    this.referenceFault = err === undefined ? null : String((err as Error)?.message ?? err);
    this.discardReference();
    const prev = this.state.geo;
    if (!prev) return;
    this.ctx.commit('orchestrator', 'geo', undefined);
    delete this.state.geo;
    this.bus.publish('TERRAIN_SOURCE_CHANGED', 'orchestrator', { mode: 'SIMULATED', datasetId: prev.dataset.id, dataKind: 'none', reason });
  }

  private bumpReference(kind: 'mirroredCommands' | 'skippedCommands') {
    const geo = this.state.geo;
    if (!geo) return;
    const cur = geo.reference ?? { mirroredCommands: 0, skippedCommands: 0 };
    this.ctx.commit('orchestrator', 'geo', { ...geo, reference: { ...cur, [kind]: cur[kind] + 1 } });
  }

  /** Replay one accepted operator command on the reference world and mirror its hazard effects in. */
  private mirrorCommand(spec: MirrorSpec, anchor: SimEvent | null, role: Role) {
    void role;
    if (!this.ref || !spec.accepted()) return; // a command the main world refused is not part of the shared history
    let result: unknown;
    try { result = spec.run(this.ref); } catch (e) { this.dropRelief('reference-desync', e); return; }
    if (!spec.ok(result)) {
      if (spec.unitTargeted && this.referencePolicy === 'record') {
        this.bus.publish('REFERENCE_COMMAND_SKIPPED', 'orchestrator', { command: spec.command, target: spec.target ?? '', reason: 'the relief-blind reference world could not take it (its units are in a different state)' });
        this.bumpReference('skippedCommands');
      } else {
        this.dropRelief('reference-desync', new Error(`reference world refused ${spec.command} ${spec.target ?? ''}`));
        return;
      }
    } else this.bumpReference('mirroredCommands');
    try { this.mirror!.pull(anchor); this.mirror!.verify(); } catch (e) { this.dropRelief('reference-desync', e); }
  }

  listTerrainDatasets(): TerrainManifest[] {
    return [...this.terrainDatasets.values()].map((d) => d.manifest);
  }

  /**
   * A restored state carries its relief layers inline, so it needs no dataset file to run. It must still be
   * trustworthy: the dataset must be known to this server, its hash must match, and the stored layers must
   * hash to the value they claim. Anything else drops back to SIMULATED rather than routing on unverifiable data.
   */
  private reconcileRestoredTerrain() {
    const geo = this.state.geo;
    if (!geo) return;
    const known = this.terrainDatasets.get(geo.dataset.id);
    let reason: 'dataset-unavailable' | 'integrity-failed' | 'reference-unavailable' | null = null;
    if (!known || known.manifest.layersSha256 !== geo.layersSha256) reason = 'dataset-unavailable';
    else if (sha256Hex(canonicalLayersJson(geo.layers)) !== geo.layersSha256) reason = 'integrity-failed';
    // A restored state can never come with its relief-blind reference world (it is not persisted), and relief must not run
    // on hazard values that were computed with a reference this process no longer has.
    else reason = 'reference-unavailable';
    this.ctx.commit('orchestrator', 'geo', undefined);
    delete this.state.geo;
    this.bus.publish('TERRAIN_SOURCE_CHANGED', 'orchestrator', { mode: 'SIMULATED', datasetId: geo.dataset.id, dataKind: 'none', reason });
  }

  /** SIMULATED (default, baseline-identical) or REAL_RELIEF: a stored terrain dataset scales route cost. Never touches worm risk or terrain classes. */
  setTerrainSource(cfg: { mode: TerrainMode; datasetId?: string; reliefWeight?: number }, role: Role = 'operator') {
    if (cfg.mode === 'SIMULATED') {
      this.apply(role, 'set terrain source', 'SIMULATED', () => {
        const prev = this.state.geo;
        if (!prev) return;
        this.discardReference(); // hazard resumes on its own inputs from the next hazard step; its slices are already the reference's
        this.ctx.commit('orchestrator', 'geo', undefined);
        delete this.state.geo;
        this.bus.publish('TERRAIN_SOURCE_CHANGED', 'orchestrator', { mode: 'SIMULATED', datasetId: prev.dataset.id, dataKind: 'none', reason: 'mode-change' });
      });
      return;
    }
    const ds = cfg.datasetId ? this.terrainDatasets.get(cfg.datasetId) : undefined;
    if (!ds) throw new Error(`Unknown terrain dataset "${cfg.datasetId ?? ''}"`);
    const w = Number.isFinite(cfg.reliefWeight as number) ? (cfg.reliefWeight as number) : DEFAULT_RELIEF_WEIGHT;
    const weight = Math.min(RELIEF_WEIGHT_LIMITS[1], Math.max(RELIEF_WEIGHT_LIMITS[0], w));
    // The reference world is cloned from the exact current state, so the state must be one that can be cloned faithfully.
    if (!this.ref && this.state.audit && this.state.audit.chainIntact === false) {
      throw new Error('Cannot start real relief while the ledger is failing verification: restore ledger integrity first (the relief-blind reference world is cloned from the current state)');
    }
    this.apply(role, 'set terrain source', `${cfg.mode} ${ds.manifest.id}`, () => {
      if (!this.ref) this.startReference();
      const prevRef = this.state.geo?.reference;
      this.ctx.commit('orchestrator', 'geo', { ...computeGeo(ds, weight), reference: prevRef ?? { mirroredCommands: 0, skippedCommands: 0 } });
      this.bus.publish('TERRAIN_SOURCE_CHANGED', 'orchestrator', { mode: 'REAL_RELIEF', datasetId: ds.manifest.id, dataKind: ds.manifest.kind, reason: 'mode-change' });
    });
  }

  // -------------------------------------------------------------------------
  // Scenario & configuration
  // -------------------------------------------------------------------------

  setScenario(scenario: ScenarioPreset, config?: Partial<ScenarioConfig>, role: Role = 'operator') {
    this.apply(role, 'set scenario', scenario, () => {
      const s = this.state;
      const prev = s.scenario;
      const next: ScenarioConfig = {
        stormIntensity: clampNum(config?.stormIntensity ?? s.scenarioConfig.stormIntensity, 0.05, 0.6),
        wormAggression: clampNum(config?.wormAggression ?? s.scenarioConfig.wormAggression, 0.6, 2),
        vaporatorEfficiency: clampNum(config?.vaporatorEfficiency ?? s.scenarioConfig.vaporatorEfficiency, 0.1, 1),
        incursionZoneId: s.zones.some((z) => z.id === config?.incursionZoneId) ? config!.incursionZoneId! : s.scenarioConfig.incursionZoneId,
      };
      this.ctx.commit('orchestrator', 'scenarioConfig', next);
      this.ctx.commit('orchestrator', 'scenario', scenario);
      this.bus.publish('SCENARIO_CHANGED', 'orchestrator', { scenario, prev, config: next });
    }, { command: 'set scenario', target: scenario, accepted: () => true, run: (r) => r.setScenario(scenario, config, role), ok: () => true });
  }

  updateScenarioConfig(config: Partial<ScenarioConfig>, role: Role = 'operator') {
    this.setScenario(this.state.scenario, config, role);
  }

  // -------------------------------------------------------------------------
  // Spice
  // -------------------------------------------------------------------------

  previewOptimization(input?: Partial<OptimizationInput>): OptimizationResult {
    const s = this.state;
    const eff = s.optimizationEffective;
    return optimizeSpiceExtraction({
      zones: s.zones,
      totalHarvesters: input?.totalHarvesters ?? s.optimizationConfig.totalHarvesters,
      waterBudgetLph: input?.waterBudgetLph ?? eff.waterBudgetLph,
      maxRiskCeiling: input?.maxRiskCeiling ?? eff.maxRiskCeiling,
      stormDrag: input?.stormDrag ?? eff.stormDrag,
    });
  }

  rebalanceFleet(custom?: Partial<OptimizationInput>, role: Role = 'operator') {
    this.apply(role, 'apply optimal crawler allocation', custom ? JSON.stringify(custom) : 'current constraints', () =>
      applyRebalance(this.ctx, `OPERATOR(${role})`, custom),
    { command: 'rebalance fleet', accepted: () => true, run: (r) => r.rebalanceFleet(custom, role), ok: () => true });
  }

  setAutopilot(on: boolean, role: Role = 'operator') {
    this.apply(role, 'autopilot', on ? 'on' : 'off', () => setAutopilot(this.ctx, on),
      { command: 'autopilot', target: on ? 'on' : 'off', accepted: () => true, run: (r) => r.setAutopilot(on, role), ok: () => true });
  }

  recallCrawlers(recall: boolean, role: Role = 'operator') {
    this.apply(role, recall ? 'recall crawlers' : 'redeploy crawlers', 'all zones', () => setFleetRecall(this.ctx, recall),
      { command: 'recall crawlers', target: String(recall), accepted: () => true, run: (r) => r.recallCrawlers(recall, role), ok: () => true });
  }

  // -------------------------------------------------------------------------
  // Hazard
  // -------------------------------------------------------------------------

  setThumper(active: boolean, location?: { x: number; y: number }, role: Role = 'operator') {
    this.apply(role, active ? 'deploy thumper' : 'silence thumper', location ? `${location.x},${location.y}` : '', () =>
      setThumper(this.ctx, active, location),
    { command: 'thumper', target: String(active), accepted: () => true, run: (r) => r.setThumper(active, location, role), ok: () => true });
  }

  setZoneLock(zoneId: string, locked: boolean, role: Role = 'operator'): boolean {
    if (!this.state.zones.some((z) => z.id === zoneId)) return false;
    this.apply(role, locked ? 'hazard-lock zone' : 'release zone lock', zoneId, () => {
      setManualLock(this.ctx, zoneId, locked);
    }, { command: 'zone lock', target: `${zoneId} ${locked}`, accepted: () => true, run: (r) => r.setZoneLock(zoneId, locked, role), ok: (v) => v === true });
    return true;
  }

  // -------------------------------------------------------------------------
  // Water
  // -------------------------------------------------------------------------

  setWaterPolicy(policy: WaterPolicy, role: Role = 'operator') {
    this.apply(role, 'water policy', JSON.stringify(policy), () => setWaterPolicy(this.ctx, policy),
      { command: 'water policy', accepted: () => true, run: (r) => r.setWaterPolicy(policy, role), ok: () => true });
  }

  setWaterOverride(mode: WaterMode | null, role: Role = 'operator') {
    this.apply(role, 'water allocation override', mode ?? 'automatic', () => setWaterOverride(this.ctx, mode),
      { command: 'water override', target: String(mode), accepted: () => true, run: (r) => r.setWaterOverride(mode, role), ok: () => true });
  }

  // -------------------------------------------------------------------------
  // Security
  // -------------------------------------------------------------------------

  auditLedger(role: Role = 'operator') {
    this.apply(role, 'ledger audit', `${this.state.transactions.length} blocks`, () => runAudit(this.ctx),
      { command: 'ledger audit', accepted: () => true, run: (r) => r.auditLedger(role), ok: () => true });
    return this.state.audit;
  }

  injectSecurity(kind: 'tamper' | 'siphon' | 'restore', role: Role = 'admin'): boolean {
    let ok = true;
    this.apply(role, `security ${kind}`, 'red-team control', () => {
      if (kind === 'tamper') ok = injectTamper(this.ctx) !== null;
      else if (kind === 'siphon') injectSiphon(this.ctx);
      else ok = restoreLedger(this.ctx);
    }, { command: 'security', target: kind, accepted: () => ok, run: (r) => r.injectSecurity(kind, role), ok: (v) => v === ok });
    return ok;
  }

  // -------------------------------------------------------------------------
  // Fleet & terrain
  // -------------------------------------------------------------------------

  recalculateRoutes(role: Role = 'operator') {
    this.apply(role, 'recalculate routes', 'all moving units', () => recalculateAll(this.ctx, 'Operator recalculation'),
      { command: 'recalculate routes', accepted: () => true, run: (r) => r.recalculateRoutes(role), ok: () => true });
  }

  editTerrain(cells: Array<{ x: number; y: number; terrain: TerrainType }>, role: Role = 'operator'): number {
    let n = 0;
    this.apply(role, 'edit terrain', `${cells.length} cells`, () => {
      n = editTerrain(this.ctx, cells, role);
    }, { command: 'edit terrain', target: `${cells.length} cells`, accepted: () => true, run: (r) => r.editTerrain(cells, role), ok: (v) => v === n });
    return n;
  }

  resetTerrain(role: Role = 'operator') {
    this.apply(role, 'reset terrain', 'baseline map', () => resetTerrain(this.ctx, role),
      { command: 'reset terrain', accepted: () => true, run: (r) => r.resetTerrain(role), ok: () => true });
  }

  setFleetPrefs(
    prefs: Partial<{ autoDispatch: boolean; routeAlgorithm: PathAlgorithm; wormRiskWeight: number; waterWeight: number }>,
    role: Role = 'operator',
  ) {
    this.apply(role, 'fleet preferences', JSON.stringify(prefs), () => setFleetPrefs(this.ctx, prefs),
      { command: 'fleet preferences', target: JSON.stringify(prefs), accepted: () => true, run: (r) => r.setFleetPrefs(prefs, role), ok: () => true });
  }

  commandUnit(unitId: string, cmd: 'RECALL' | 'HOLD' | 'RELEASE', role: Role = 'operator'): boolean {
    let ok = false;
    this.apply(role, `unit ${cmd.toLowerCase()}`, unitId, () => {
      ok = unitCommand(this.ctx, unitId, cmd);
    }, { command: `unit ${cmd.toLowerCase()}`, target: unitId, accepted: () => ok, run: (r) => r.commandUnit(unitId, cmd, role), ok: (v) => v === true, unitTargeted: true });
    return ok;
  }

  dispatchUnit(unitId: string, targetId: string, role: Role = 'operator'): string | null {
    let err: string | null = null;
    this.apply(role, 'manual dispatch', `${unitId} -> ${targetId}`, () => {
      err = dispatchManual(this.ctx, unitId, targetId);
    }, { command: 'manual dispatch', target: `${unitId} -> ${targetId}`, accepted: () => err === null, run: (r) => r.dispatchUnit(unitId, targetId, role), ok: (v) => v === null, unitTargeted: true });
    return err;
  }

  /** Stateless route query against the live terrain and hazard field. */
  planRoute(
    start: GridPoint,
    goal: GridPoint,
    opts?: Partial<{ algorithm: PathAlgorithm; wormRiskWeight: number; waterWeight: number }>,
  ): PathfindingResult {
    return planRoute(this.state, start, goal, opts);
  }

  // -------------------------------------------------------------------------
  // Alerts
  // -------------------------------------------------------------------------

  acknowledgeAlert(alertId: string, role: Role = 'operator'): boolean {
    const found = this.state.alerts.some((a) => a.id === alertId);
    if (!found) return false;
    this.ctx.commit('orchestrator', 'alerts', this.state.alerts.map((a) => (a.id === alertId ? { ...a, acknowledged: true } : a)));
    this.bus.publish('ALERT_ACKNOWLEDGED', 'orchestrator', { alertId, role });
    this.bus.drain(this.ctx);
    this.refreshDerived();
    this.sync();
    this.onChange();
    return true;
  }

  acknowledgeAll(role: Role = 'operator'): number {
    const open = this.state.alerts.filter((a) => !a.acknowledged);
    for (const a of open) this.acknowledgeAlert(a.id, role);
    return open.length;
  }

  raiseManualAlert(title: string, detail: string) {
    raiseAlert(this.ctx, { key: `manual-${this.state.clock.tick}-${title}`, severity: 'INFO', module: 'overview', title, detail, eventSeq: null });
  }

  // -------------------------------------------------------------------------
  // Snapshots
  // -------------------------------------------------------------------------

  /** Public view: identical to state except the ledger is windowed to the newest blocks. */
  snapshot(windowSize = 60): SimulationState {
    const s = this.state;
    return {
      ...s,
      transactions: s.transactions.slice(-windowSize),
      ledgerTotal: s.transactions.length,
      schemaVersion: SCHEMA_VERSION,
    };
  }

  ledgerPage(offset: number, limit: number) {
    const all = this.state.transactions;
    return { total: all.length, offset, transactions: all.slice(offset, offset + limit) };
  }
}

function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : lo));
}
