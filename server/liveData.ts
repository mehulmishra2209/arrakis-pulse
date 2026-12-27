import type { ScenarioPreset } from '../shared/engine/types';
import type { Simulation } from '../shared/engine/simulation';

/**
 * Optional "live environment" feed. Real weather for a real desert drives the *environmental* scenarios
 * (Coriolis storm, drought). Worms, spice, trades and the fleet stay simulated: there is no real-world source for them.
 *
 * Safety rules: OFF by default; fixed host and operator-selectable site ids only (no user-supplied URLs);
 * every failure falls back to the simulator; the feed never overrides a scenario an operator chose.
 */

export interface LiveSite { id: string; name: string; lat: number; lon: number }
export const LIVE_SITES: LiveSite[] = [
  { id: 'rub-al-khali', name: "Rub' al Khali, Arabia", lat: 21.0, lon: 51.0 },
  { id: 'sahara', name: 'Central Sahara, Algeria', lat: 26.0, lon: 3.0 },
  { id: 'gobi', name: 'Gobi Desert, Mongolia', lat: 43.5, lon: 104.0 },
  { id: 'mojave', name: 'Mojave Desert, USA', lat: 35.0, lon: -116.0 },
];

export interface LiveReading { windKph: number; gustKph: number; tempC: number; humidityPct: number; observedAt: string }

export interface LiveThresholds { stormGustKph: number; droughtTempC: number; droughtHumidityPct: number }
export const DEFAULT_THRESHOLDS: LiveThresholds = { stormGustKph: 45, droughtTempC: 42, droughtHumidityPct: 15 };

export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Strictly validates an Open-Meteo "current" response. Throws on anything unexpected. */
export function parseOpenMeteo(body: unknown): LiveReading {
  const c = (body as { current?: Record<string, unknown> } | null)?.current;
  if (!c || typeof c !== 'object') throw new Error('Malformed weather response');
  const { temperature_2m: t, relative_humidity_2m: h, wind_speed_10m: w, wind_gusts_10m: g, time } = c;
  if (!finite(t) || !finite(h) || !finite(w) || !finite(g)) throw new Error('Weather response missing numeric fields');
  if (t < -90 || t > 70 || h < 0 || h > 100 || w < 0 || w > 400 || g < 0 || g > 500) throw new Error('Weather values out of range');
  return { windKph: w, gustKph: g, tempC: t, humidityPct: h, observedAt: typeof time === 'string' ? time.slice(0, 32) : new Date().toISOString() };
}

export interface LiveDecision { scenario: Extract<ScenarioPreset, 'nominal' | 'coriolis_storm' | 'drought'>; stormIntensity?: number; vaporatorEfficiency?: number; reason: string }

/** Pure mapping from a real reading to a scenario. Storm wins over drought. */
export function decide(r: LiveReading, th: LiveThresholds = DEFAULT_THRESHOLDS): LiveDecision {
  if (r.gustKph >= th.stormGustKph) {
    const intensity = Math.min(0.6, Math.max(0.05, 0.15 + (r.gustKph - th.stormGustKph) / 100));
    return { scenario: 'coriolis_storm', stormIntensity: Math.round(intensity * 100) / 100, reason: `gusts ${r.gustKph.toFixed(0)} km/h ≥ ${th.stormGustKph}` };
  }
  if (r.tempC >= th.droughtTempC && r.humidityPct <= th.droughtHumidityPct) {
    const eff = Math.min(1, Math.max(0.1, 0.6 - (r.tempC - th.droughtTempC) * 0.05));
    return { scenario: 'drought', vaporatorEfficiency: Math.round(eff * 100) / 100, reason: `${r.tempC.toFixed(0)} °C and ${r.humidityPct.toFixed(0)} % humidity` };
  }
  return { scenario: 'nominal', reason: 'conditions below storm and drought thresholds' };
}

export type FeedState = 'OFF' | 'LIVE' | 'FALLBACK';
export interface FeedStatus {
  enabled: boolean;
  state: FeedState;
  site: LiveSite;
  sites: { id: string; name: string }[];
  reading: LiveReading | null;
  lastOkAt: string | null;
  lastError: string | null;
  note: string;
  thresholds: LiveThresholds;
}

export class LiveFeed {
  private enabled = false;
  private site: LiveSite = LIVE_SITES[0];
  private reading: LiveReading | null = null;
  private lastOkAt: string | null = null;
  private lastError: string | null = null;
  private failures = 0;
  private note = 'Live environment is off. The simulator drives all conditions.';
  /** Scenario this feed last applied; if the simulation is elsewhere, an operator took over. */
  private owned: ScenarioPreset | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private sim: Simulation,
    private fetchImpl: FetchLike = (url, init) => fetch(url, init) as ReturnType<FetchLike>,
    private intervalMs = 5 * 60_000,
    private thresholds: LiveThresholds = DEFAULT_THRESHOLDS,
    /** Operator-set (env) override of the weather endpoint, used for offline demos and tests. Never taken from a request. */
    private baseUrl = 'https://api.open-meteo.com/v1/forecast',
  ) {}

  status(): FeedStatus {
    return {
      enabled: this.enabled,
      state: !this.enabled ? 'OFF' : this.failures > 0 || !this.reading ? 'FALLBACK' : 'LIVE',
      site: this.site,
      sites: LIVE_SITES.map(({ id, name }) => ({ id, name })),
      reading: this.reading,
      lastOkAt: this.lastOkAt,
      lastError: this.lastError,
      note: this.note,
      thresholds: this.thresholds,
    };
  }

  async setEnabled(enabled: boolean, siteId?: string): Promise<FeedStatus> {
    if (siteId) {
      const s = LIVE_SITES.find((x) => x.id === siteId);
      if (!s) throw new Error('Unknown site');
      if (s.id !== this.site.id) { this.site = s; this.reading = null; }
    }
    if (enabled === this.enabled && !siteId) return this.status();
    this.enabled = enabled;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (!enabled) {
      this.releaseScenario('Live environment switched off; simulator in control.');
      this.note = 'Live environment is off. The simulator drives all conditions.';
      this.failures = 0; this.lastError = null;
      return this.status();
    }
    this.note = 'Fetching live conditions…';
    await this.poll();
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref();
    return this.status();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** One poll. Never throws. */
  async poll(): Promise<void> {
    if (!this.enabled) return;
    const site = this.site;
    try {
      const url = `${this.baseUrl}?latitude=${site.lat}&longitude=${site.lon}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_gusts_10m&wind_speed_unit=kmh`;
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`Weather service returned HTTP ${res.status}`);
      const reading = parseOpenMeteo(await res.json());
      if (site.id !== this.site.id || !this.enabled) return; // site changed or feed switched off while in flight
      this.reading = reading; this.failures = 0; this.lastError = null; this.lastOkAt = new Date().toISOString();
      this.apply(decide(reading, this.thresholds));
    } catch (e) {
      this.failures++;
      this.lastError = e instanceof Error ? e.message : 'Unknown error';
      this.releaseScenario('Live data unavailable; the simulator has taken over.');
      this.note = `Live data unavailable (${this.lastError}). Simulator in control.`;
    }
  }

  private apply(d: LiveDecision) {
    const cur = this.sim.state.scenario;
    const operatorHasControl = cur !== 'nominal' && cur !== this.owned;
    if (operatorHasControl) { this.owned = null; this.note = `Live conditions shown only: scenario "${cur}" was set by an operator.`; return; }
    if (d.scenario !== cur) {
      this.sim.setScenario(d.scenario, { stormIntensity: d.stormIntensity, vaporatorEfficiency: d.vaporatorEfficiency }, 'operator');
    } else if (d.scenario === 'coriolis_storm' && d.stormIntensity !== undefined) {
      this.sim.updateScenarioConfig({ stormIntensity: d.stormIntensity }, 'operator');
    }
    this.owned = d.scenario === 'nominal' ? null : d.scenario;
    this.note = `Live: ${d.reason}${d.scenario === 'nominal' ? '' : ` → ${d.scenario.replace('_', ' ')} scenario`}.`;
  }

  /** Hands control back to the simulator, but only if this feed is the one that changed the scenario. */
  private releaseScenario(note: string) {
    if (this.owned && this.sim.state.scenario === this.owned) this.sim.setScenario('nominal', undefined, 'operator');
    this.owned = null;
    this.note = note;
  }
}
