import { useState } from 'react';
import type { SimulationState } from '@engine/types';
import { GRID_COLS, GRID_ROWS } from '@engine/pathfinder';
import { act } from '../store';
import { Legend, LineChart, Spark } from '../ui/charts';
import { EventFeed } from '../ui/EventFeed';
import { Badge, Btn, Meter, Panel, Ring, Slider, Stat } from '../ui/kit';
import { n0, n1 } from '../ui/format';
import { HazardEnvPanel, ProvChip } from '../environmentUi';
import { SeismicWaterfall } from '../ui/heroes';

const BAND_TONE = { CLEAR: 'ok', WATCH: 'info', DANGER: 'warn', CRITICAL: 'bad' } as const;

function HazardMap({ s, placing, onPlace }: { s: SimulationState; placing: boolean; onPlace: (x: number, y: number) => void }) {
  const cw = 100 / GRID_COLS, ch = 100 / GRID_ROWS;
  return (
    <svg
      className={`hazmap ${placing ? 'placing' : ''}`}
      viewBox="0 0 100 100"
      role="img"
      aria-label="Hazard map of the desert with zones, sandworms and seismic sensors"
      onClick={(e) => {
        if (!placing) return;
        const r = e.currentTarget.getBoundingClientRect();
        onPlace(Math.round(((e.clientX - r.left) / r.width) * 1000) / 10, Math.round(((e.clientY - r.top) / r.height) * 1000) / 10);
      }}
    >
      <defs>
        <linearGradient id="hz-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#1b1522" stopOpacity=".92" /><stop offset="1" stopColor="#2a1a16" stopOpacity=".92" /></linearGradient>
        <radialGradient id="hz-worm"><stop offset="0" stopColor="#ff4a2a" stopOpacity=".7" /><stop offset="1" stopColor="#ff4a2a" stopOpacity="0" /></radialGradient>
      </defs>
      <rect width="100" height="100" fill="url(#hz-bg)" />
      {[20, 40, 60, 80].map((v) => <g key={v}><line x1={v} x2={v} y1="0" y2="100" className="gl" /><line y1={v} y2={v} x1="0" x2="100" className="gl" /></g>)}
      {s.cellRisk.map((v, i) => v >= 3 ? <rect key={i} x={(i % GRID_COLS) * cw} y={Math.floor(i / GRID_COLS) * ch} width={cw} height={ch} fill="#ff3d2e" opacity={Math.min(0.7, v / 30)} /> : null)}
      {s.stormCells.map((c, i) => <rect key={i} x={c.x * cw} y={c.y * ch} width={cw} height={ch} fill="#e6c88a" opacity=".3" />)}
      {s.zones.map((z) => {
        const ex = s.hazard.zoneExposure.find((e) => e.zoneId === z.id);
        const locked = z.status === 'HAZARD_LOCK';
        return (
          <g key={z.id}>
            <circle cx={z.x} cy={z.y} r="10" className="ring-lock" />
            <circle cx={z.x} cy={z.y} r="18" className="ring-danger" />
            <circle cx={z.x} cy={z.y} r="26" className="ring-watch" />
            {locked && <circle cx={z.x} cy={z.y} r="10" fill="#ff3d2e" opacity=".18" />}
            <path d={`M${z.x},${z.y - 2.6} l2.4,2.6 l-2.4,2.6 l-2.4,-2.6z`} fill={locked ? '#ff3d2e' : '#ffd37a'} />
            <text x={z.x} y={z.y + 6.2} className="map-l" textAnchor="middle">{z.name.split(' ')[0]}{ex && ex.band !== 'CLEAR' ? ` · ${ex.band}` : ''}</text>
          </g>
        );
      })}
      {s.sandworm.sensors.map((se) => (
        <g key={se.id}><title>{`${se.label}: ${se.rmsVibration} RMS, ${se.dominantHz} Hz`}</title>
          <path d={`M${se.x},${se.y - 1.6} l1.5,2.8 h-3z`} fill={se.rmsVibration > 55 ? '#ffb04a' : '#7fa7ff'} />
          <circle cx={se.x} cy={se.y} r={2 + se.rmsVibration / 14} fill="none" stroke="#7fa7ff" strokeOpacity=".35" /></g>
      ))}
      {s.sandworm.thumperActive && s.sandworm.thumperLocation && (
        <g><circle cx={s.sandworm.thumperLocation.x} cy={s.sandworm.thumperLocation.y} r="7" fill="none" stroke="#9fe3b4" strokeDasharray="1.5 1.5" className="thump" />
          <rect x={s.sandworm.thumperLocation.x - 1.2} y={s.sandworm.thumperLocation.y - 1.2} width="2.4" height="2.4" fill="#9fe3b4" /></g>
      )}
      {s.fleet.units.map((u) => <circle key={u.id} cx={((u.pos.x + 0.5) / GRID_COLS) * 100} cy={((u.pos.y + 0.5) / GRID_ROWS) * 100} r="1.2" fill={u.kind === 'TANKER' ? '#4cc3e8' : '#6fd3a1'} />)}
      {s.sandworm.worms.map((w) => {
        const a = ((w.headingDeg - 90) * Math.PI) / 180;
        return (
          <g key={w.id}>
            <circle cx={w.x} cy={w.y} r={5 + w.agitation / 9} fill="url(#hz-worm)" className="worm-pulse" />
            <circle cx={w.x} cy={w.y} r="2.2" fill="#ff5a36" stroke="#fff" strokeWidth=".4" />
            <line x1={w.x} y1={w.y} x2={w.x + Math.cos(a) * 6} y2={w.y + Math.sin(a) * 6} stroke="#fff" strokeWidth=".5" />
            <text x={w.x + 3} y={w.y - 3} className="map-l">{w.id.replace('worm-', '')}</text>
          </g>
        );
      })}
    </svg>
  );
}

export function Sandworm({ s }: { s: SimulationState }) {
  const [placing, setPlacing] = useState(false);
  const [target, setTarget] = useState(s.scenarioConfig.incursionZoneId);
  const sw = s.sandworm;
  const tone = sw.threatLevel === 'CRITICAL' ? 'bad' : sw.threatLevel === 'HIGH' ? 'warn' : 'ok';
  const totalVib = s.harvesters.reduce((a, h) => a + (h.state === 'IDLE' ? 0 : h.vibrationDb), 0);
  const moving = s.fleet.units.filter((u) => u.state === 'ENROUTE' || u.state === 'RETURNING').length;
  return (
    <div className="grid-worm">
      <Panel title="Hazard map" kicker="Terrain & threat visualisation" accent="worm" className="map-panel"
        actions={<Btn small role="operator" active={placing} onClick={() => setPlacing((p) => !p)}>{placing ? 'Click map to place thumper…' : 'Place thumper'}</Btn>}>
        <HazardMap s={s} placing={placing} onPlace={(x, y) => { setPlacing(false); void act('POST', '/api/sandworm/thumper', { active: true, location: { x, y } }, 'Thumper deployed'); }} />
        <ul className="planet-legend">
          <li><i className="lg-worm" />Shai-Hulud</li><li><i className="lg-heat" />Hazard field</li><li><i className="lg-sensor" />Seismic array</li><li><i className="lg-zone" />Zone (rings: lock 10 / danger 18 / watch 26)</li>
        </ul>
      </Panel>

      <Panel title="Threat assessment" kicker="Live threat monitoring" accent="worm">
        <div className="threat-top">
          <Ring value={sw.threatIndex} label={sw.threatLevel} tone={tone} size={132} />
          <div className="threat-nums">
            <Stat label="Breach probability" value={n0(sw.breachProbabilityPct)} unit="%" tone={tone} />
            <Stat label="Sector" value={sw.triangulatedSector} sub={`bearing ${n0(sw.triangulatedBearingDeg)}°`} />
            <Stat label="ETA to breach" value={sw.estimatedEtaSec == null ? '—' : n0(sw.estimatedEtaSec)} unit={sw.estimatedEtaSec == null ? '' : ' s'} />
            <Stat label="Harmonic resonance" value={sw.harmonicResonanceFactor.toFixed(2)} unit="×" />
          </div>
        </div>
        <LineChart ariaLabel="Breach risk forecast" height={120} yMin={0} yMax={100}
          series={[{ name: 'Risk', color: '#ff6b3d', values: sw.forecastTimeline.map((t) => t.riskPct), fill: true }, { name: 'Baseline', color: '#8fa0c4', values: sw.forecastTimeline.map((t) => t.baselinePct), dashed: true }]}
          x={sw.forecastTimeline.map((t) => `+${t.offsetMin}m`)} />
        <Legend items={[{ name: 'Forecast breach risk %', color: '#ff6b3d' }, { name: 'Baseline (no action)', color: '#8fa0c4', dashed: true }]} />
      </Panel>

      <Panel title="Response" kicker="Hazard mitigation" accent="worm">
        <div className="btn-col">
          <div className="btn-row">
            <Btn role="operator" variant={sw.thumperActive ? 'primary' : 'ghost'} active={sw.thumperActive} onClick={() => act('POST', '/api/sandworm/thumper', { active: !sw.thumperActive }, sw.thumperActive ? 'Thumper silenced' : 'Thumper deployed')}>
              {sw.thumperActive ? 'Silence thumper' : 'Deploy thumper (default site)'}
            </Btn>
            <Btn role="operator" onClick={() => act('POST', '/api/sandworm/recall', { recall: true }, 'Crawlers recalled')}>Recall crawlers</Btn>
            <Btn role="operator" onClick={() => act('POST', '/api/sandworm/recall', { recall: false }, 'Crawlers redeployed')}>Redeploy</Btn>
          </div>
          <div className="incursion">
            <label className="field"><span>Staged incursion target</span>
              <select value={target} onChange={(e) => setTarget(e.target.value)}>{s.zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}</select></label>
            <Btn role="operator" variant="danger" onClick={() => act('POST', '/api/sim/scenario', { scenario: 'worm_incursion', config: { incursionZoneId: target } }, 'Worm incursion staged')}>Stage incursion</Btn>
            <Btn role="operator" onClick={() => act('POST', '/api/sim/scenario', { scenario: 'nominal' }, 'Back to nominal')}>Stand down</Btn>
          </div>
          <Slider label="Worm aggression" value={s.scenarioConfig.wormAggression} min={0.6} max={2} step={0.05} role="operator" format={(v) => `${v.toFixed(2)}×`}
            onChange={(v) => act('PATCH', '/api/sim/scenario-config', { wormAggression: v })} />
        </div>
      </Panel>

      <SeismicWaterfall s={s} />

      <Panel title="Zone exposure & hazard locks" kicker="Operational safety" accent="worm" className="wide">
        <table className="tbl">
          <thead><tr><th>Zone</th><th>Band</th><th>Nearest worm</th><th>Efficiency factor</th><th>Crawlers</th><th>Lock</th><th /></tr></thead>
          <tbody>
            {s.zones.map((z) => {
              const ex = s.hazard.zoneExposure.find((e) => e.zoneId === z.id);
              const lock = s.hazard.locks.find((l) => l.zoneId === z.id);
              return (
                <tr key={z.id} className={lock ? 'row-bad' : ''}>
                  <td>{z.name}</td>
                  <td><Badge tone={ex ? BAND_TONE[ex.band] : 'dim'}>{ex?.band ?? '—'}</Badge></td>
                  <td>{ex ? `${ex.nearestWormId?.replace('worm-', '')} · ${n1(ex.distance)} u` : '—'}</td>
                  <td>{ex ? `${Math.round(ex.efficiencyFactor * 100)}%` : '—'}</td>
                  <td>{s.harvesters.filter((h) => h.zoneId === z.id && h.state === 'HARVESTING').length}/{z.currentHarvesters} working</td>
                  <td>{lock ? <Badge tone="bad">{lock.manual ? 'OPERATOR' : 'AUTO'} · since T+{lock.sinceTick}</Badge> : <span className="dim">—</span>}</td>
                  <td><Btn small role="operator" variant={lock ? 'primary' : 'quiet'} onClick={() => act('POST', `/api/zones/${z.id}/lock`, { locked: !lock })}>{lock ? 'Release' : 'Lock'}</Btn></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>

      {s.environment && <HazardEnvPanel env={s.environment} atmosphere={s.hazard.atmosphere} />}

      <Panel title="Sandworms" kicker="Tracked entities" accent="worm" actions={<ProvChip p="SIMULATED" />}>
        <ul className="worm-list">
          {sw.worms.map((w) => (
            <li key={w.id}>
              <div><strong>{w.designation}</strong><span>({n1(w.x)}, {n1(w.y)}) · {n0(w.speedKmh)} km/h · {n0(w.depthM)} m deep</span></div>
              <Meter value={w.agitation} tone={w.agitation > 65 ? 'bad' : w.agitation > 45 ? 'warn' : 'accent'} label="Agitation" right={n0(w.agitation)} height={6} />
              <span className="dim">{w.targetZoneId ? `homing on ${s.zones.find((z) => z.id === w.targetZoneId)?.name}` : 'patrolling'}</span>
            </li>
          ))}
        </ul>
      </Panel>

      <Panel title="Seismic array" kicker="Sensors" accent="worm">
        <ul className="sensors">
          {sw.sensors.map((se) => (
            <li key={se.id}><span>{se.label}</span><Spark values={se.history} color={se.rmsVibration > 55 ? '#ffb04a' : '#7fa7ff'} /><b>{n1(se.rmsVibration)}</b></li>
          ))}
        </ul>
      </Panel>

      <Panel title="Inputs from other engines" kicker="Cross-engine" accent="worm">
        <ul className="xin">
          <li><Badge tone="warn">SPICE</Badge><span>Crawler vibration sums to <b>{n0(totalVib)}</b> dB across {s.harvesters.filter((h) => h.state !== 'IDLE').length} active units; recalls and locks directly cool the signature.</span></li>
          <li><Badge tone="ok">ROUTES</Badge><span>{moving} hauler(s) moving are audible to the array. Hazard field is published to routing every time a worm crosses a grid cell.</span></li>
          <li><Badge tone="info">STORM</Badge><span>{s.scenario === 'coriolis_storm' ? `Coriolis storm active: sensor interference and ${s.stormCells.length} storm cells on the map.` : 'No storm interference.'}</span></li>
        </ul>
      </Panel>

      <Panel title="Hazard events" kicker="Event feed" accent="worm" className="feed-panel wide">
        <EventFeed events={s.events} limit={30} filter={(e) => e.type.startsWith('HAZARD_') || e.type === 'FLEET_MISSION_ABORTED' || e.type === 'SPICE_ZONE_STATUS_CHANGED'} empty="No hazard events. Stage an incursion to see the chain." />
      </Panel>
    </div>
  );
}
