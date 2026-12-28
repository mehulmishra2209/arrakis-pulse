import { useEffect, useSyncExternalStore } from 'react';
import { api, getJson } from './api/client';
import { toast, useApp } from './store';
import { Badge, Btn } from './ui/kit';
import { Modal } from './Shell';
import { EnvironmentSection } from './environmentUi';
import { TerrainSection } from './terrainUi';

export interface LiveStatus {
  enabled: boolean;
  state: 'OFF' | 'LIVE' | 'FALLBACK';
  site: { id: string; name: string };
  sites: Array<{ id: string; name: string }>;
  reading: { windKph: number; gustKph: number; tempC: number; humidityPct: number; observedAt: string } | null;
  lastOkAt: string | null;
  lastError: string | null;
  note: string;
  thresholds: { stormGustKph: number; droughtTempC: number; droughtHumidityPct: number };
}

// Tiny shared store so the badge and the dialog always agree.
let status: LiveStatus | null = null;
const listeners = new Set<() => void>();
const publish = (s: LiveStatus | null) => { status = s; listeners.forEach((l) => l()); };
export async function refreshLive() {
  try { publish((await getJson<{ live: LiveStatus }>('/api/live')).live); } catch { /* older server or offline: badge stays hidden/stale */ }
}
const useLive = () => useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => status);

/** Polls cheaply (the server refreshes weather every 5 minutes). */
export function useLivePolling() {
  const { connection } = useApp();
  useEffect(() => {
    if (connection !== 'live') return;
    void refreshLive();
    const t = setInterval(() => void refreshLive(), 20_000);
    return () => clearInterval(t);
  }, [connection]);
}

const TONE = { OFF: 'dim', LIVE: 'ok', FALLBACK: 'warn' } as const;

/** Short terrain-source label, or null while terrain is SIMULATED (then nothing extra is shown). */
function terrainLabel(geo: NonNullable<ReturnType<typeof useApp>['state']>['geo']): string | null {
  if (!geo) return null;
  return geo.dataset.kind === 'fixture' ? 'FIXTURE' : 'SATELLITE';
}
const TERRAIN_TITLE = 'Terrain source: stored relief changes route costs. Worm risk and terrain classes stay simulated.';

export function LiveBadge({ onClick }: { onClick: () => void }) {
  useLivePolling();
  const s = useLive();
  const state = useApp().state;
  const env = state?.environment;
  const geo = state?.geo;
  const tLabel = terrainLabel(geo);
  // One tap target: the terrain state is a second line inside the Environment button, so the (sticky) top bar stays compact on phones.
  const terrainLine = tLabel ? <small className="live-sub" title={TERRAIN_TITLE}>Terrain: {tLabel}</small> : null;
  if (!s) {
    // Live-status endpoint unavailable: still show the terrain source if one is active.
    return geo ? (
      <button className={`live-btn ${geo.dataset.kind === 'fixture' ? 'st-fallback' : 'st-live'}`} onClick={onClick} title={TERRAIN_TITLE}>
        <span className="kicker">Terrain</span>
        <strong>RELIEF · {tLabel}</strong>
      </button>
    ) : null;
  }
  const r = s.reading;
  if (env) {
    const label = `${env.mode} · ${env.dataset.kind === 'fixture' ? 'FIXTURE' : env.dataset.sourceKind.toUpperCase()}`;
    return (
      <button className={`live-btn ${env.dataset.kind === 'fixture' ? 'st-fallback' : 'st-live'}`} onClick={onClick} title="Environment data source: a stored dataset is driving the Water engine">
        <span className="kicker">Environment</span>
        <strong>{label}</strong>
        {terrainLine}
      </button>
    );
  }
  const label = s.state === 'LIVE' && r ? `LIVE · ${Math.round(r.tempC)}°C · ${Math.round(r.windKph)} km/h` : s.state === 'FALLBACK' ? 'FALLBACK · SIM' : 'SIMULATED';
  return (
    <button className={`live-btn st-${s.state.toLowerCase()}`} onClick={onClick} title="Environment data source: real weather or simulator">
      <span className="kicker">Environment</span>
      <strong>{label}</strong>
      {terrainLine}
    </button>
  );
}

export function LiveDialog({ onClose }: { onClose: () => void }) {
  const s = useLive();
  const { role } = useApp();
  const canSwitch = role === 'operator' || role === 'admin';
  if (!s) return null;
  const set = async (enabled: boolean, site?: string) => {
    try {
      const env = await api<unknown>('POST', '/api/live', { enabled, ...(site ? { site } : {}) }) as unknown as { live: LiveStatus };
      publish(env.live);
      toast('ok', enabled ? 'Live environment on' : 'Live environment off');
    } catch (e) { toast('error', e instanceof Error ? e.message : 'Could not change the live environment'); }
  };
  const r = s.reading;
  return (
    <Modal title="Environment data source" onClose={onClose} wide>
      <p className="live-lede">
        Real weather for a real desert can drive the <b>storm</b> and <b>drought</b> scenarios. Worms, spice, trades and the fleet always stay simulated.
        If the weather service cannot be reached, the simulator takes over automatically.
      </p>
      <dl className="live-grid">
        <div><dt>Status</dt><dd><Badge tone={TONE[s.state]}>{s.state === 'OFF' ? 'SIMULATED' : s.state}</Badge></dd></div>
        <div><dt>Site</dt><dd>
          <select value={s.site.id} disabled={!canSwitch} onChange={(e) => void set(true, e.target.value)} aria-label="Weather site">
            {s.sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </dd></div>
        <div><dt>Wind / gusts</dt><dd>{r ? `${r.windKph.toFixed(0)} / ${r.gustKph.toFixed(0)} km/h` : '–'}</dd></div>
        <div><dt>Temperature</dt><dd>{r ? `${r.tempC.toFixed(1)} °C` : '–'}</dd></div>
        <div><dt>Humidity</dt><dd>{r ? `${r.humidityPct.toFixed(0)} %` : '–'}</dd></div>
        <div><dt>Observed</dt><dd>{r ? r.observedAt.replace('T', ' ') : '–'}</dd></div>
      </dl>
      <p className="live-note">{s.note}</p>
      <p className="live-rules">Storm when gusts ≥ {s.thresholds.stormGustKph} km/h. Drought when ≥ {s.thresholds.droughtTempC} °C and ≤ {s.thresholds.droughtHumidityPct} % humidity. A scenario an operator chose is never overridden.</p>
      <EnvironmentSection />
      <TerrainSection />
      <footer className="modal-foot">
        <Btn variant="quiet" onClick={onClose}>Close</Btn>
        {s.enabled
          ? <Btn variant="danger" role="operator" onClick={() => void set(false)}>Switch to simulator</Btn>
          : <Btn variant="primary" role="operator" onClick={() => void set(true)}>Use live weather</Btn>}
      </footer>
    </Modal>
  );
}
