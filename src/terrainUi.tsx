import { useEffect, useState } from 'react';
import type { GeoState, TerrainManifest } from '@engine/terrainRelief';
import { RELIEF_WEIGHT_LIMITS } from '@engine/terrainRelief';
import { getJson } from './api/client';
import { act, useApp } from './store';
import { ProvChip } from './environmentUi';
import { Badge, Btn, Panel, Slider } from './ui/kit';

const safeHttps = (u: string) => (u.startsWith('https://') ? u : undefined);

/** Real vs synthetic: always stated, never colour-only. */
export function TerrainBadge({ m }: { m: Pick<TerrainManifest, 'kind' | 'sourceKind'> }) {
  return m.kind === 'fixture'
    ? <Badge tone="warn" title="Invented relief for testing, not an elevation model of any place">SYNTHETIC FIXTURE · NOT REAL TERRAIN</Badge>
    : <Badge tone="ok" title="Derived from a real satellite surface model">REAL TERRAIN · {m.sourceKind.toUpperCase()}</Badge>;
}

function Attribution({ m }: { m: TerrainManifest }) {
  const href = safeHttps(m.sourceUrl);
  return (
    <p className="env-attrib">
      {m.kind === 'fixture' ? 'Synthetic data generated for testing.' : m.attribution}
      {href && <> · <a href={href} target="_blank" rel="noopener noreferrer">source</a></>}
      {' · '}licence: {m.license} · retrieved {m.retrievedAt.slice(0, 10)} · layers sha256 <code>{m.layersSha256.slice(0, 12)}…</code>
    </p>
  );
}

function Basis({ geo }: { geo: GeoState }) {
  const m = geo.dataset;
  return (
    <>
      <p className="env-attrib">{geo.note}</p>
      <p className="env-attrib">
        Resolution: the source is {m.sourceResolutionM} m, the tactical grid is {m.window.cols} × {m.window.rows} cells of {m.window.cellKm} km. Each cell keeps its mean height,
        the 90th-percentile local slope (roughness that survives averaging) and its height range. Individual dune faces are not resolved. Heights are {m.units} above the {m.verticalDatum} geoid
        ({m.crs}; datum {m.verticalDatumSource === 'embedded' ? 'read from the tile metadata' : m.verticalDatumSource === 'fixture' ? 'not applicable to a fixture' : 'taken from the product documentation'}).
        Derived from a surface model, so dunes and vegetation are included, and dunes move.
      </p>
    </>
  );
}

export function GeoProvenanceTable({ geo }: { geo: GeoState }) {
  return (
    <div className="tbl-scroll">
      <table className="tbl mini prov-stack">
        <caption className="sr-only">Provenance of terrain outputs</caption>
        <thead><tr><th scope="col">Terrain output</th><th scope="col">Provenance</th><th scope="col">Basis</th></tr></thead>
        <tbody>
          {geo.provenance.map((p) => (
            <tr key={p.path}><th scope="row"><code>{p.path}</code></th><td><ProvChip p={p.provenance} /></td><td className="env-basis">{p.basis}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Pathfinding page: what real terrain feeds the router, and what stays simulated. */
export function TerrainPanel({ geo }: { geo: GeoState }) {
  const st = geo.stats;
  return (
    <Panel title="Real terrain inputs" kicker="Data vs simulation" accent="path" className="wide">
      <p>
        <TerrainBadge m={geo.dataset} /> <b>REAL_RELIEF</b> · relief weight <b>{geo.reliefWeight.toFixed(1)}</b>{geo.reliefWeight === 0 && ' (relief has no effect on routing)'}
        {' · '}elevation {st.minElevM}–{st.maxElevM} m · mean local slope {st.meanSlopeP90Deg}° · max relief {st.maxReliefM} m
      </p>
      <p className="env-attrib">
        Relief only raises the <i>movement and water</i> cost of a step (never lowers it). Worm risk, hold thresholds and the fictional terrain classes are never
        derived from it, and the “Shortest” policy ignores it. Routes, ascent and fleet decisions are always <ProvChip p="SIMULATED" />. While relief is on, worm tracking, hazard and the sensor readings are computed in a relief-blind reference world: the sensors hear that world’s vehicles and harvesters, not the relief-routed ones, so relief cannot change worm risk.
      </p>
      <GeoProvenanceTable geo={geo} />
      <Basis geo={geo} />
      <Attribution m={geo.dataset} />
      <p className="env-attrib">Change the terrain source in the <b>Environment</b> dialog (top bar).</p>
    </Panel>
  );
}

interface TerrainInfo { mode: string; datasets: TerrainManifest[]; rejected: Array<{ file: string; error: string }> }

/** Stored-terrain controls inside the Environment dialog (independent of the weather mode). */
export function TerrainSection() {
  const { state, role } = useApp();
  const geo = state?.geo;
  const canSwitch = role === 'operator' || role === 'admin';
  const [info, setInfo] = useState<TerrainInfo | null>(null);
  const [datasetId, setDatasetId] = useState('');
  const [weight, setWeight] = useState(1);

  useEffect(() => {
    let alive = true;
    getJson<TerrainInfo>('/api/terrain-source')
      .then((i) => {
        if (!alive) return;
        // Never trust the response shape: an older server or a proxy error page must not take the dialog down.
        if (!i || !Array.isArray(i.datasets) || !Array.isArray(i.rejected)) { setInfo(null); return; }
        setInfo(i);
        setDatasetId((d) => d || i.datasets[0]?.id || '');
      })
      .catch(() => { if (alive) setInfo(null); });
    return () => { alive = false; };
  }, [geo?.dataset.id, geo?.mode]);

  useEffect(() => {
    if (!geo) return;
    setDatasetId(geo.dataset.id);
    setWeight(geo.reliefWeight);
  }, [geo?.dataset.id, geo?.reliefWeight]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!info) return null;
  const ds = info.datasets.find((d) => d.id === datasetId);
  return (
    <section className="env-section" aria-label="Real terrain">
      <h3>Real terrain <span className="env-sub">(relief for the route planner)</span></h3>
      <p className="live-lede">
        A stored satellite elevation model can make <b>steep or rough ground cost more</b> to cross. The map, zones, sandworms and terrain classes stay fictional,
        and relief never changes worm risk. Elevation, slope and relief are marked <b>derived</b>. Route costs and fleet decisions are <b>simulated</b>.
      </p>
      {info.datasets.length === 0 ? (
        <p className="live-note">No terrain datasets are loaded. Run <code>npm run terrain:fetch</code> on a machine with internet access, then restart the server (see docs/PATHFINDING_INTEGRATION.md).</p>
      ) : (
        <div className="env-controls">
          <label>Terrain dataset
            <select value={datasetId} onChange={(e) => setDatasetId(e.target.value)} disabled={!canSwitch} aria-label="Terrain dataset">
              {info.datasets.map((d) => <option key={d.id} value={d.id}>{d.kind === 'fixture' ? '[FIXTURE] ' : ''}{d.title}</option>)}
            </select>
          </label>
          <Slider label="Relief weight" role="operator" min={RELIEF_WEIGHT_LIMITS[0]} max={RELIEF_WEIGHT_LIMITS[1]} step={0.1} value={weight} onChange={setWeight} format={(v) => v.toFixed(1)} />
          <div className="env-actions">
            <Btn variant="primary" role="operator" disabled={!ds} onClick={() => void act('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: ds!.id, reliefWeight: weight }, `Terrain: REAL_RELIEF from ${ds!.id}`)}>{geo ? 'Apply changes' : 'Use real relief'}</Btn>
            {geo && <Btn variant="danger" role="operator" onClick={() => void act('POST', '/api/terrain-source', { mode: 'SIMULATED' }, 'Terrain: SIMULATED')}>Back to simulated terrain</Btn>}
          </div>
        </div>
      )}
      {info.rejected.length > 0 && (
        <details className="env-rejected"><summary>{info.rejected.length} terrain file(s) rejected at start-up</summary>
          <ul>{info.rejected.map((r) => <li key={r.file}><code>{r.file}</code>: {r.error}</li>)}</ul>
        </details>
      )}
      {geo && (
        <div className="env-active">
          <p><TerrainBadge m={geo.dataset} /> <b>REAL_RELIEF</b> · weight <b>{geo.reliefWeight.toFixed(1)}</b></p>
          <GeoProvenanceTable geo={geo} />
          <Basis geo={geo} />
          <Attribution m={geo.dataset} />
        </div>
      )}
    </section>
  );
}
