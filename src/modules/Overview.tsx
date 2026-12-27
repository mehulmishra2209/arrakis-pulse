import { useMemo, useState } from 'react';
import type { EngineId, EventRecord, ModuleId, SimulationState } from '@engine/types';
import { GRID_COLS, GRID_ROWS } from '@engine/pathfinder';
import { localHours, sunState, terminatorAngle } from '../environments/lighting';
import { AlertList } from '../Shell';
import { act } from '../store';
import { LineChart, Legend } from '../ui/charts';
import { ENGINE_COLOR, ENGINE_LABEL, EventFeed } from '../ui/EventFeed';
import { Badge, Btn, Meter, Panel, Ring, Stat, Switch } from '../ui/kit';
import { n0, n1, shortHash, title } from '../ui/format';

const ENGINE_MODULE: Record<EngineId, ModuleId> = { spice: 'spice', sandworm: 'sandworm', water: 'water', security: 'security', pathfinding: 'pathfinding', orchestrator: 'overview' };
const ENGINE_NAME: Record<string, string> = { spice: 'Spice economy', sandworm: 'Sandworm watch', water: 'Water intelligence', security: 'Ledger security', pathfinding: 'Route command' };
const ENGINES: EngineId[] = ['spice', 'sandworm', 'water', 'security', 'pathfinding'];

// ---------------------------------------------------------------------------------------------
// Situation banner: one line that says whether anything needs attention, derived from state.
// ---------------------------------------------------------------------------------------------
function SituationBanner({ s, go }: { s: SimulationState; go: (m: ModuleId) => void }) {
  const items: Array<{ tone: 'warn' | 'bad'; text: string; to: ModuleId }> = [];
  const sw = s.sandworm;
  if (sw.threatLevel === 'CRITICAL' || sw.threatLevel === 'HIGH') items.push({ tone: sw.threatLevel === 'CRITICAL' ? 'bad' : 'warn', text: `Sandworm threat ${sw.threatLevel} · index ${sw.threatIndex} · ${sw.triangulatedSector} · breach ${n0(sw.breachProbabilityPct)}%`, to: 'sandworm' });
  if (s.hazard.locks.length) items.push({ tone: 'bad', text: `${s.hazard.locks.length} zone${s.hazard.locks.length > 1 ? 's' : ''} under HAZARD_LOCK: ${s.hazard.locks.map((l) => s.zones.find((z) => z.id === l.zoneId)?.name).join(', ')}`, to: 'sandworm' });
  if (s.water.allocation.mode !== 'NORMAL') items.push({ tone: s.water.allocation.mode === 'EMERGENCY' ? 'bad' : 'warn', text: `Water ${s.water.allocation.mode} · reserve ${n1(s.water.reservePct)}% · cooling ${Math.round(s.water.allocation.throttle * 100)}% granted`, to: 'water' });
  if (!s.audit.chainIntact) items.push({ tone: 'bad', text: `Ledger FAILED verification at block #${s.audit.brokenAtIndex} · hauling frozen · ${n0(s.economy.escrowSolaris)} Sol in escrow`, to: 'security' });
  const held = s.fleet.units.filter((u) => u.state === 'HELD').length;
  if (held) items.push({ tone: 'warn', text: `${held} convoy${held > 1 ? 's' : ''} holding: no safe route`, to: 'pathfinding' });
  if (s.scenario === 'coriolis_storm') items.push({ tone: 'warn', text: `Coriolis storm active · ${s.stormCells.length} storm cells`, to: 'pathfinding' });
  const worst = items.some((i) => i.tone === 'bad') ? 'bad' : items.length ? 'warn' : 'ok';
  return (
    <div className={`situation sit-${worst}`} role="status">
      <strong>{worst === 'ok' ? 'ALL SYSTEMS NOMINAL' : worst === 'bad' ? 'ACTION REQUIRED' : 'ADVISORY'}</strong>
      {items.length === 0 ? <span>Five engines reporting; no active hazard, shortage or integrity fault.</span> : (
        <ul>{items.map((i) => <li key={i.text}><button className={`link tone-${i.tone}`} onClick={() => go(i.to)}>{i.text}</button></li>)}</ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Five engine status cards
// ---------------------------------------------------------------------------------------------
function EngineStrip({ s, go }: { s: SimulationState; go: (m: ModuleId) => void }) {
  const headline: Record<string, string> = {
    spice: `${n0(s.spiceYieldKgHr)} kg/h`,
    sandworm: `threat ${s.sandworm.threatIndex}`,
    water: `${n1(s.water.reservePct)}% reserve`,
    security: `${n1(s.audit.integrityScorePct)}% integrity`,
    pathfinding: `${s.metrics.activeMissions} mission${s.metrics.activeMissions === 1 ? '' : 's'}`,
  };
  return (
    <div className="engine-strip" role="list" aria-label="Engine status">
      {ENGINES.map((e) => {
        const h = s.metrics.engineHealth.find((x) => x.engine === e);
        const st = h?.status ?? 'NOMINAL';
        return (
          <button key={e} role="listitem" className={`eng-card st-${st.toLowerCase()}`} style={{ ['--eng' as string]: ENGINE_COLOR[e] }} onClick={() => go(ENGINE_MODULE[e])} title={`Open ${ENGINE_NAME[e]}`}>
            <span className="led" aria-hidden />
            <span className="eng-name">{ENGINE_NAME[e]}</span>
            <strong className="eng-val">{headline[e]}</strong>
            <span className="eng-note">{h?.note ?? '—'}</span>
            <span className="eng-bus">↑{s.bus.perEngine[e].published} ↓{s.bus.perEngine[e].consumed} <Badge tone={st === 'NOMINAL' ? 'ok' : st === 'DEGRADED' ? 'warn' : 'bad'}>{st}</Badge></span>
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Interactive planetary map
// ---------------------------------------------------------------------------------------------
const R = 232, C = 270;
const SIDE = (2 * R) / Math.SQRT2 - 6;
const mx = (x: number) => C - SIDE / 2 + (x / 100) * SIDE;
const my = (y: number) => C - SIDE / 2 + (y / 100) * SIDE;
const gx = (g: number) => C - SIDE / 2 + ((g + 0.5) / GRID_COLS) * SIDE;
const gy = (g: number) => C - SIDE / 2 + ((g + 0.5) / GRID_ROWS) * SIDE;

type Sel = { kind: 'zone' | 'worm' | 'unit' | 'site' | 'depot'; id: string } | null;
interface Layers { hazard: boolean; routes: boolean; storm: boolean; sensors: boolean }

function PlanetMap({ s, sel, setSel, layers }: { s: SimulationState; sel: Sel; setSel: (v: Sel) => void; layers: Layers }) {
  const dunesLines = useMemo(() => Array.from({ length: 11 }, (_, i) => {
    const y = 60 + i * 42;
    return `M${C - R},${y} C${C - 120},${y - 26 + (i % 3) * 14} ${C + 40},${y + 30 - (i % 2) * 26} ${C + R},${y - 6}`;
  }), []);
  const cw = SIDE / GRID_COLS, ch = SIDE / GRID_ROWS;
  const hours = localHours(s.timestamp);
  const term = terminatorAngle(hours);
  const is = (k: NonNullable<Sel>['kind'], id: string) => sel?.kind === k && sel.id === id;
  const pick = (k: NonNullable<Sel>['kind'], id: string) => (ev: { stopPropagation: () => void }) => { ev.stopPropagation(); setSel(is(k, id) ? null : { kind: k, id }); };
  const key = (k: NonNullable<Sel>['kind'], id: string) => (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel(is(k, id) ? null : { kind: k, id }); } };
  return (
    <div className="planet">
      <svg viewBox="0 0 540 540" role="group" aria-label="Interactive tactical map of Arrakis. Select a zone, sandworm, convoy or water site for details." onClick={() => setSel(null)}>
        <defs>
          <radialGradient id="pl-sand" cx=".38" cy=".34" r=".85"><stop offset="0" stopColor="#f6c97a" /><stop offset=".45" stopColor="#c47a2c" /><stop offset=".85" stopColor="#6a2f1c" /><stop offset="1" stopColor="#2a0f0d" /></radialGradient>
          <radialGradient id="pl-term" cx=".28" cy=".3" r=".95" gradientTransform={`rotate(${term} .5 .5)`}><stop offset=".42" stopColor="#000" stopOpacity="0" /><stop offset="1" stopColor="#05030c" stopOpacity=".88" /></radialGradient>
          <radialGradient id="pl-atmo" cx=".5" cy=".5" r=".5"><stop offset=".86" stopColor="#ffb866" stopOpacity="0" /><stop offset=".965" stopColor="#ffb866" stopOpacity=".45" /><stop offset="1" stopColor="#ff8a3c" stopOpacity="0" /></radialGradient>
          <clipPath id="pl-clip"><circle cx={C} cy={C} r={R} /></clipPath>
        </defs>
        <circle cx={C} cy={C} r={R + 18} fill="url(#pl-atmo)" />
        <g className="orbit o1"><ellipse cx={C} cy={C} rx={R + 70} ry="64" fill="none" stroke="#c9a2ff" strokeOpacity=".28" strokeDasharray="2 6" /><circle cx={C + R + 70} cy={C} r="4.5" fill="#ffd9a0" /></g>
        <g className="orbit o2"><ellipse cx={C} cy={C} rx={R + 40} ry="150" fill="none" stroke="#7fb4ff" strokeOpacity=".18" /><circle cx={C} cy={C - 150} r="3" fill="#9fc6ff" /></g>
        <g clipPath="url(#pl-clip)">
          <rect x={C - R} y={C - R} width={R * 2} height={R * 2} fill="url(#pl-sand)" />
          {dunesLines.map((d, i) => <path key={i} d={d} fill="none" stroke="#2a0f0d" strokeOpacity=".16" strokeWidth="1.2" />)}
          <rect x={C - SIDE / 2} y={C - SIDE / 2} width={SIDE} height={SIDE} fill="none" stroke="#ffd9a0" strokeOpacity=".16" strokeDasharray="3 5" />
          {layers.hazard && s.cellRisk.map((v, i) => v >= 4 ? <rect key={i} x={C - SIDE / 2 + (i % GRID_COLS) * cw} y={C - SIDE / 2 + Math.floor(i / GRID_COLS) * ch} width={cw} height={ch} fill="#ff3d2e" opacity={Math.min(0.62, v / 34)} /> : null)}
          {layers.storm && s.stormCells.map((c, i) => <rect key={i} x={C - SIDE / 2 + c.x * cw} y={C - SIDE / 2 + c.y * ch} width={cw} height={ch} fill="#f2d49a" opacity=".4" />)}
          {layers.routes && s.fleet.units.filter((u) => u.path.length > 0).map((u) => (
            <polyline key={u.id} points={[u.pos, ...u.path].map((p) => `${gx(p.x)},${gy(p.y)}`).join(' ')} fill="none" stroke={u.kind === 'TANKER' ? '#4cc3e8' : '#6fd3a1'} strokeWidth={is('unit', u.id) ? 3 : 1.8} strokeDasharray="4 3" opacity=".95" />
          ))}
          {layers.sensors && s.sandworm.sensors.map((se) => <g key={se.id}><path d={`M${mx(se.x)},${my(se.y) - 4} l3.5,7 h-7z`} fill="#9bb8ff" opacity=".8" /><circle cx={mx(se.x)} cy={my(se.y)} r={3 + se.rmsVibration / 12} fill="none" stroke="#9bb8ff" strokeOpacity=".3" /></g>)}
          <circle cx={C} cy={C} r={R} fill="url(#pl-term)" />
        </g>
        <circle cx={C} cy={C} r={R} fill="none" stroke="#ffcf8a" strokeOpacity=".5" />

        {s.water.sites.map((w) => (
          <g key={w.id} className="hit" tabIndex={0} role="button" aria-label={`Water site ${w.name}`} onClick={pick('site', w.id)} onKeyDown={key('site', w.id)}>
            <title>{`${w.name}: ${n0(w.cacheL)} L cached`}</title>
            {is('site', w.id) && <circle cx={mx(w.x)} cy={my(w.y)} r="15" fill="none" stroke="#fff" strokeWidth="1.6" />}
            <path d={`M${mx(w.x)},${my(w.y) - 8} q6,9 0,14 q-6,-5 0,-14z`} fill="#4cc3e8" stroke="#dff6ff" strokeWidth=".8" />
          </g>
        ))}
        <g className="hit" tabIndex={0} role="button" aria-label="Depot" onClick={pick('depot', s.fleet.depot.id)} onKeyDown={key('depot', s.fleet.depot.id)}>
          <title>{s.fleet.depot.name}</title>
          {is('depot', s.fleet.depot.id) && <circle cx={mx(s.fleet.depot.x)} cy={my(s.fleet.depot.y)} r="14" fill="none" stroke="#fff" strokeWidth="1.6" />}
          <rect x={mx(s.fleet.depot.x) - 6} y={my(s.fleet.depot.y) - 6} width="12" height="12" fill="#14110d" stroke="#ffe3b0" strokeWidth="1.6" />
        </g>
        {s.zones.map((z) => {
          const locked = z.status === 'HAZARD_LOCK';
          const ex = s.hazard.zoneExposure.find((e) => e.zoneId === z.id);
          return (
            <g key={z.id} className="hit" tabIndex={0} role="button" aria-label={`Zone ${z.name}`} onClick={pick('zone', z.id)} onKeyDown={key('zone', z.id)}>
              <title>{`${z.name}: ${locked ? 'HAZARD LOCK' : `${n0(z.liveYieldKgHr)} kg/h`}, buffer ${n0(z.stockKg)} kg`}</title>
              {is('zone', z.id) && <circle cx={mx(z.x)} cy={my(z.y)} r="17" fill="none" stroke="#fff" strokeWidth="1.8" />}
              {ex && ex.band !== 'CLEAR' && <circle cx={mx(z.x)} cy={my(z.y)} r="22" fill="none" stroke={ex.band === 'CRITICAL' ? '#ff3d2e' : '#ffb04a'} strokeDasharray="3 3" opacity=".85" />}
              <path d={`M${mx(z.x)},${my(z.y) - 9} l8,9 l-8,9 l-8,-9z`} fill={locked ? '#3a1612' : '#ffd37a'} stroke={locked ? '#ff3d2e' : '#7a3b12'} strokeWidth="1.6" />
              <circle cx={mx(z.x)} cy={my(z.y)} r={3 + Math.min(8, z.stockKg / 150)} fill="none" stroke="#fff3cf" strokeOpacity=".55" />
            </g>
          );
        })}
        {s.sandworm.worms.map((w) => (
          <g key={w.id} className="hit" tabIndex={0} role="button" aria-label={`Sandworm ${w.designation}`} onClick={pick('worm', w.id)} onKeyDown={key('worm', w.id)}>
            <title>{`${w.designation}, agitation ${Math.round(w.agitation)}`}</title>
            <circle className="worm-pulse" cx={mx(w.x)} cy={my(w.y)} r={9 + w.agitation / 12} fill="#ff4a2a" opacity=".22" />
            <circle cx={mx(w.x)} cy={my(w.y)} r="6" fill="#ff5a36" stroke={is('worm', w.id) ? '#fff' : '#ffd9cf'} strokeWidth={is('worm', w.id) ? 2.4 : 1.2} />
          </g>
        ))}
        {s.fleet.units.map((u) => (
          <g key={u.id} className="hit" tabIndex={0} role="button" aria-label={`Convoy ${u.callsign}`} onClick={pick('unit', u.id)} onKeyDown={key('unit', u.id)}>
            <title>{`${u.callsign}: ${u.state}`}</title>
            {is('unit', u.id) && <circle cx={gx(u.pos.x)} cy={gy(u.pos.y)} r="11" fill="none" stroke="#fff" strokeWidth="1.6" />}
            <path d={`M${gx(u.pos.x)},${gy(u.pos.y) - 6} l5,10 h-10z`} fill={u.state === 'HELD' ? '#ff6b3d' : u.kind === 'TANKER' ? '#4cc3e8' : '#6fd3a1'} stroke="#071018" strokeWidth="1" />
          </g>
        ))}
      </svg>
      <ul className="planet-legend">
        <li><i className="lg-zone" />Zone</li><li><i className="lg-worm" />Shai-Hulud</li><li><i className="lg-fleet" />Convoy</li><li><i className="lg-heat" />Hazard field</li><li><i className="lg-water" />Water site</li>
        <li className="dim">Local time {Math.floor(hours).toString().padStart(2, '0')}:{Math.round((hours % 1) * 60).toString().padStart(2, '0')}: the night limb follows simulated time</li>
      </ul>
    </div>
  );
}

function SelectionCard({ s, sel, go, clear }: { s: SimulationState; sel: Sel; go: (m: ModuleId) => void; clear: () => void }) {
  if (!sel) return <p className="empty">Select a zone, sandworm, convoy, depot or water site on the map for live details and controls.</p>;
  if (sel.kind === 'zone') {
    const z = s.zones.find((q) => q.id === sel.id); if (!z) return null;
    const ex = s.hazard.zoneExposure.find((e) => e.zoneId === z.id);
    const locked = z.status === 'HAZARD_LOCK';
    return (
      <div className="sel">
        <header><strong>{z.name}</strong><Badge tone={locked ? 'bad' : ex && ex.band !== 'CLEAR' ? 'warn' : 'ok'}>{locked ? 'HAZARD LOCK' : ex?.band ?? 'CLEAR'}</Badge></header>
        <div className="sel-nums"><Stat label="Live" value={n0(z.liveYieldKgHr)} unit=" kg/h" /><Stat label="Crawlers" value={z.currentHarvesters} unit={`/${z.maxHarvesters}`} /><Stat label="Efficiency" value={Math.round(z.efficiency * 100)} unit="%" /></div>
        <Meter value={z.stockKg} max={1200} label="Field buffer" right={`${n0(z.stockKg)} kg`} marker={280} />
        <p className="note">{z.limiters.length ? `Limited by: ${z.limiters.join(', ').toLowerCase()}.` : 'Running unconstrained.'} {ex ? `Nearest worm ${n1(ex.distance)} units away.` : ''}</p>
        <div className="btn-row"><Btn small role="operator" variant={locked ? 'primary' : 'quiet'} onClick={() => act('POST', `/api/zones/${z.id}/lock`, { locked: !locked }, locked ? `${z.name} reopened` : `${z.name} locked`)}>{locked ? 'Release lock' : 'Hazard lock'}</Btn><Btn small onClick={() => go('spice')}>Open Spice</Btn><Btn small variant="quiet" onClick={clear}>Clear</Btn></div>
      </div>
    );
  }
  if (sel.kind === 'worm') {
    const w = s.sandworm.worms.find((q) => q.id === sel.id); if (!w) return null;
    return (
      <div className="sel">
        <header><strong>{w.designation}</strong><Badge tone={w.agitation > 65 ? 'bad' : w.agitation > 45 ? 'warn' : 'ok'}>agitation {n0(w.agitation)}</Badge></header>
        <div className="sel-nums"><Stat label="Position" value={`${n0(w.x)}, ${n0(w.y)}`} /><Stat label="Speed" value={n0(w.speedKmh)} unit=" km/h" /><Stat label="Depth" value={n0(w.depthM)} unit=" m" /></div>
        <p className="note">{w.targetZoneId ? `Homing on ${s.zones.find((z) => z.id === w.targetZoneId)?.name}.` : 'Patrolling.'} Sector {s.sandworm.triangulatedSector}, bearing {n0(s.sandworm.triangulatedBearingDeg)}°.</p>
        <div className="btn-row"><Btn small role="operator" onClick={() => act('POST', '/api/sandworm/thumper', { active: true, location: { x: Math.min(95, Math.max(5, 100 - w.x)), y: Math.min(95, Math.max(5, 100 - w.y)) } }, 'Thumper deployed opposite the worm')}>Lure with thumper</Btn><Btn small onClick={() => go('sandworm')}>Open Sandworm</Btn><Btn small variant="quiet" onClick={clear}>Clear</Btn></div>
      </div>
    );
  }
  if (sel.kind === 'unit') {
    const u = s.fleet.units.find((q) => q.id === sel.id); if (!u) return null;
    return (
      <div className="sel">
        <header><strong>{u.callsign}</strong><Badge tone={u.state === 'HELD' ? 'warn' : u.state === 'REPAIR' ? 'bad' : 'info'}>{u.operatorHold ? 'OPERATOR HOLD' : u.state}</Badge></header>
        <div className="sel-nums"><Stat label="Route risk" value={n1(u.routeRisk)} /><Stat label="Distance" value={n1(u.routeDistanceKm)} unit=" km" /><Stat label="Replans" value={u.replans} /></div>
        <p className="note">{u.mission ? `${u.mission.kind === 'SPICE_HAUL' ? 'Hauling spice from' : 'Water run to'} ${u.mission.targetName} (${u.mission.phase.toLowerCase()}).` : 'Standing by at the depot.'}{u.holdReason ? ` Holding: ${u.holdReason}.` : ''}</p>
        <div className="btn-row"><Btn small role="operator" disabled={!u.mission || u.mission.phase === 'ABORTED'} onClick={() => act('POST', `/api/fleet/${u.id}/command`, { command: 'RECALL' }, `${u.callsign} recalled`)}>Recall</Btn><Btn small role="operator" onClick={() => act('POST', `/api/fleet/${u.id}/command`, { command: u.operatorHold ? 'RELEASE' : 'HOLD' })}>{u.operatorHold ? 'Release' : 'Hold'}</Btn><Btn small onClick={() => go('pathfinding')}>Open Routes</Btn><Btn small variant="quiet" onClick={clear}>Clear</Btn></div>
      </div>
    );
  }
  if (sel.kind === 'site') {
    const w = s.water.sites.find((q) => q.id === sel.id); if (!w) return null;
    return (
      <div className="sel">
        <header><strong>{w.name}</strong><Badge tone="info">water site</Badge></header>
        <Meter value={w.cacheL} max={w.cacheCapacityL} label="Cache" right={`${n0(w.cacheL)} L`} />
        <p className="note">Produces {n0(w.productionLph)} L/h. Tanker priority rises as the reserve falls (now {n1(s.water.reservePct)}%).</p>
        <div className="btn-row"><Btn small onClick={() => go('water')}>Open Water</Btn><Btn small variant="quiet" onClick={clear}>Clear</Btn></div>
      </div>
    );
  }
  return (
    <div className="sel">
      <header><strong>{s.fleet.depot.name}</strong><Badge tone="ok">depot</Badge></header>
      <div className="sel-nums"><Stat label="Reserve" value={n0(s.spiceReserveKg)} unit=" kg" /><Stat label="Delivered" value={n0(s.economy.deliveredKgTotal)} unit=" kg" /><Stat label="Escrow" value={n0(s.economy.escrowSolaris)} unit=" Sol" tone={s.economy.escrowSolaris ? 'warn' : undefined} /></div>
      <div className="btn-row"><Btn small onClick={() => go('pathfinding')}>Open Routes</Btn><Btn small variant="quiet" onClick={clear}>Clear</Btn></div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Event timeline: five engine lanes over the most recent ticks
// ---------------------------------------------------------------------------------------------
const QUIET = new Set(['CLOCK_TICK', 'SECURITY_RECORDED', 'HAZARD_FIELD_UPDATED']);
function Timeline({ s, go }: { s: SimulationState; go: (m: ModuleId) => void }) {
  const span = 48;
  const hi = s.clock.tick, lo = Math.max(0, hi - span);
  const ev = s.events.filter((e) => !QUIET.has(e.type) && e.tick >= lo && ENGINES.includes(e.source));
  const W = 900, LANE = 26, pad = { l: 92, r: 14, t: 8, b: 20 };
  const H = pad.t + LANE * ENGINES.length + pad.b;
  const x = (t: number) => pad.l + ((t - lo) / Math.max(1, hi - lo)) * (W - pad.l - pad.r);
  const sev = (e: EventRecord) => (e.severity === 'CRITICAL' ? 6 : e.severity === 'WARNING' ? 4.5 : 3);
  return (
    <svg className="timeline" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Timeline of ${ev.length} engine events over the last ${hi - lo} ticks`}>
      {ENGINES.map((e, i) => (
        <g key={e}>
          <line x1={pad.l} x2={W - pad.r} y1={pad.t + LANE * i + LANE / 2} y2={pad.t + LANE * i + LANE / 2} stroke={ENGINE_COLOR[e]} strokeOpacity=".22" />
          <text x={pad.l - 10} y={pad.t + LANE * i + LANE / 2 + 4} textAnchor="end" className="tl-l" fill={ENGINE_COLOR[e]}>{ENGINE_LABEL[e]}</text>
        </g>
      ))}
      {[0, 0.25, 0.5, 0.75, 1].map((f) => { const t = Math.round(lo + (hi - lo) * f); return <g key={f}><line x1={x(t)} x2={x(t)} y1={pad.t} y2={H - pad.b} className="gl" /><text x={x(t)} y={H - 5} textAnchor="middle" className="tl-t">T+{t}</text></g>; })}
      {ev.map((e) => {
        const lane = ENGINES.indexOf(e.source);
        const jitter = ((e.seq * 7) % 9) - 4;
        return (
          <circle key={e.seq} cx={x(e.tick)} cy={pad.t + LANE * lane + LANE / 2 + jitter} r={sev(e)} fill={ENGINE_COLOR[e.source]} fillOpacity={e.severity === 'INFO' ? 0.55 : 0.95} stroke={e.severity === 'CRITICAL' ? '#fff' : 'none'} strokeWidth="1.2" className="tl-dot" onClick={() => go(ENGINE_MODULE[e.source])}>
            <title>{`T+${e.tick} ${ENGINE_LABEL[e.source]}: ${e.summary}`}</title>
          </circle>
        );
      })}
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------
export function Overview({ s, go }: { s: SimulationState; go: (m: ModuleId) => void }) {
  const [sel, setSel] = useState<Sel>(null);
  const [layers, setLayers] = useState<Layers>({ hazard: true, routes: true, storm: true, sensors: false });
  const waterTone = s.water.allocation.mode === 'EMERGENCY' ? 'bad' : s.water.allocation.mode === 'CONSERVE' ? 'warn' : 'ok';
  const threatTone = s.sandworm.threatLevel === 'CRITICAL' ? 'bad' : s.sandworm.threatLevel === 'HIGH' ? 'warn' : 'ok';
  const heldUnits = s.fleet.units.filter((u) => u.state === 'HELD').length;
  const health = s.metrics.systemHealthPct;
  const th = s.telemetryHistory;
  const sun = sunState(localHours(s.timestamp));
  const reroutes = s.events.filter((e) => e.type === 'FLEET_ROUTE_UPDATED').slice(-3).reverse();
  const sworm = s.alerts.filter((a) => a.module === 'sandworm' && !a.acknowledged);
  return (
    <div className="overview">
      <SituationBanner s={s} go={go} />

      <div className="ov-metrics">
        <Panel accent="spice" kicker="Spice" className="mini">
          <Stat label="Depot reserve" value={n0(s.spiceReserveKg)} unit=" kg" sub={`${n0(s.spiceYieldKgHr)} kg/h live · ${n0(s.economy.revenueSolarisTotal)} Sol${s.economy.escrowSolaris ? ` (+${n0(s.economy.escrowSolaris)} escrow)` : ''}`} />
          <Meter value={s.economy.productionEfficiency * 100} tone={s.economy.productionEfficiency < 0.6 ? 'bad' : s.economy.productionEfficiency < 0.85 ? 'warn' : 'ok'} label="Efficiency" right={`${Math.round(s.economy.productionEfficiency * 100)}%`} />
        </Panel>
        <Panel accent="water" kicker="Water" className="mini">
          <Stat label="Reserve" tone={waterTone} value={n1(s.water.reservePct)} unit="%" sub={<><Badge tone={waterTone}>{s.water.allocation.mode}</Badge> {s.water.daysRemaining >= 99 ? 'net positive' : `${n1(s.water.daysRemaining)} d left`}</>} />
          <Meter value={s.water.allocation.throttle * 100} tone={waterTone} label="Cooling granted" right={`${Math.round(s.water.allocation.throttle * 100)}%`} />
        </Panel>
        <Panel accent="worm" kicker="Sandworm" className="mini">
          <Stat label="Threat index" tone={threatTone} value={s.sandworm.threatIndex} unit="/100" sub={<><Badge tone={threatTone}>{s.sandworm.threatLevel}</Badge> {s.sandworm.triangulatedSector} · {s.hazard.locks.length} lock{s.hazard.locks.length === 1 ? '' : 's'}</>} />
          <Meter value={s.sandworm.breachProbabilityPct} tone={threatTone} label="Breach probability" right={`${n0(s.sandworm.breachProbabilityPct)}%`} />
        </Panel>
        <Panel accent="path" kicker="Fleet" className="mini">
          <Stat label="Active missions" value={s.metrics.activeMissions} unit={`/${s.fleet.units.length}`} tone={heldUnits ? 'warn' : undefined} sub={`${heldUnits} held · ${s.fleet.completedMissions} done · ${s.fleet.totalReplans} replans`} />
          <Meter value={s.fleet.units.filter((u) => u.state !== 'IDLE' && u.state !== 'REPAIR').length} max={s.fleet.units.length} label="Utilisation" />
        </Panel>
        <Panel accent="sec" kicker="Security" className="mini">
          <Stat label="Ledger integrity" tone={s.audit.chainIntact ? 'ok' : 'bad'} value={n1(s.audit.integrityScorePct)} unit="%" sub={s.audit.chainIntact ? `${s.audit.totalTransactions} blocks verified` : `broken at block #${s.audit.brokenAtIndex}`} />
          <Meter value={s.audit.integrityScorePct} tone={s.audit.chainIntact ? 'ok' : 'bad'} label="Signed chain" right={`${s.audit.flaggedCount} flagged`} />
        </Panel>
        <Panel accent="core" kicker="System" className="mini ring-card">
          <Ring value={health} label="health" tone={health < 50 ? 'bad' : health < 75 ? 'warn' : 'ok'} display={Math.round(health)} size={104} />
        </Panel>
      </div>

      <EngineStrip s={s} go={go} />

      <div className="ov-main">
        <Panel title="Arrakis — interactive tactical map" kicker={`${title(s.scenario)} · ${sun.phase} · sun ${sun.degrees >= 0 ? '+' : ''}${Math.round(sun.degrees)}°`} accent="core" className="ov-planet" pad={false}
          actions={
            <div className="map-tools">
              <Switch on={layers.hazard} onChange={(v) => setLayers({ ...layers, hazard: v })} label="Hazard" />
              <Switch on={layers.routes} onChange={(v) => setLayers({ ...layers, routes: v })} label="Routes" />
              <Switch on={layers.storm} onChange={(v) => setLayers({ ...layers, storm: v })} label="Storm" />
              <Switch on={layers.sensors} onChange={(v) => setLayers({ ...layers, sensors: v })} label="Sensors" />
            </div>
          }>
          <PlanetMap s={s} sel={sel} setSel={setSel} layers={layers} />
        </Panel>
        <div className="ov-side">
          <Panel title="Selection" kicker="Map details" accent="core"><SelectionCard s={s} sel={sel} go={go} clear={() => setSel(null)} /></Panel>
          <Panel title="Critical alerts" kicker="Central dashboard" accent="worm" actions={<Badge tone={s.metrics.unacknowledgedCritical ? 'bad' : 'ok'}>{s.metrics.unacknowledgedCritical} critical</Badge>}>
            <AlertList alerts={s.alerts.filter((a) => !a.acknowledged)} goTo={go} limit={4} />
          </Panel>
        </div>
      </div>

      <div className="ov-intel">
        <Panel title="Resource telemetry" kicker="Spice & water" accent="spice" className="tele">
          <div className="tele-grid">
            <div>
              <Stat label="Spice output" value={n0(s.spiceYieldKgHr)} unit=" kg/h" sub={`reserve ${n0(s.spiceReserveKg)} kg`} />
              <LineChart ariaLabel="Spice output history" height={96} yMin={0} series={[{ name: 'Yield', color: '#ffc46a', values: th.map((t) => t.spiceYield), fill: true }]} />
            </div>
            <div>
              <Stat label="Depot reserve" value={n0(s.spiceReserveKg)} unit=" kg" sub={`${n0(s.economy.deliveredKgTotal)} kg delivered`} />
              <LineChart ariaLabel="Depot reserve history" height={96} series={[{ name: 'Reserve', color: '#f0a63c', values: th.map((t) => t.spiceReserveKg), fill: true }]} yFormat={(v) => `${Math.round(v / 1000)}k`} />
            </div>
            <div>
              <Stat label="Water reserve" value={n1(s.water.reservePct)} unit="%" tone={waterTone} sub={`${s.water.netBalanceLph >= 0 ? '+' : ''}${n1(s.water.netBalanceLph)} L/h net`} />
              <LineChart ariaLabel="Water reserve history" height={96} yMin={0} yMax={100} series={[{ name: 'Reserve %', color: '#4cc3e8', values: th.map((t) => t.waterPct), fill: true }]} />
            </div>
            <div>
              <Stat label="Net water flow" value={`${s.water.netBalanceLph >= 0 ? '+' : ''}${n0(s.water.netBalanceLph)}`} unit=" L/h" tone={s.water.netBalanceLph < 0 ? 'warn' : 'ok'} sub={`cooling ${Math.round(s.water.allocation.throttle * 100)}% granted`} />
              <LineChart ariaLabel="Net water flow history" height={96} series={[{ name: 'Net', color: '#6fd3a1', values: th.map((t) => t.netWaterLph), fill: true }]} />
            </div>
          </div>
          <Legend items={[{ name: 'Spice', color: '#ffc46a' }, { name: 'Water', color: '#4cc3e8' }]} />
        </Panel>

        <Panel title="Sandworm threat" kicker="Live monitoring" accent="worm" actions={<Btn small onClick={() => go('sandworm')}>Open</Btn>}>
          <div className="threat-mini">
            <Ring value={s.sandworm.threatIndex} label={s.sandworm.threatLevel} tone={threatTone} size={104} />
            <ul className="exp">
              {s.hazard.zoneExposure.map((e) => {
                const z = s.zones.find((q) => q.id === e.zoneId)!;
                return <li key={e.zoneId}><span>{z.name.split(' ')[0]}</span><Badge tone={e.band === 'CLEAR' ? 'ok' : e.band === 'WATCH' ? 'info' : e.band === 'DANGER' ? 'warn' : 'bad'}>{z.status === 'HAZARD_LOCK' ? 'LOCK' : e.band}</Badge><em>{n1(e.distance)} u</em></li>;
              })}
            </ul>
          </div>
          {sworm.length ? <AlertList alerts={sworm} goTo={go} limit={2} /> : <p className="note">No open sandworm alerts. Breach probability {n0(s.sandworm.breachProbabilityPct)}% over the next 30 minutes.</p>}
        </Panel>

        <Panel title="Route intelligence" kicker="Fleet & pathfinding" accent="path" actions={<Btn small onClick={() => go('pathfinding')}>Open</Btn>}>
          <table className="tbl mini">
            <thead><tr><th>Unit</th><th>State</th><th>Destination</th><th>Risk</th><th>km</th></tr></thead>
            <tbody>
              {s.fleet.units.map((u) => (
                <tr key={u.id} className={u.state === 'HELD' ? 'row-warn' : ''}>
                  <td>{u.callsign.replace('CARRYALL', 'CA').replace('TANKER', 'TK')}</td><td><Badge tone={u.state === 'HELD' ? 'warn' : u.state === 'IDLE' ? 'dim' : 'info'}>{u.state}</Badge></td>
                  <td>{u.mission ? u.mission.targetName.split(' ').slice(0, 2).join(' ') : '—'}</td><td>{u.mission ? n1(u.routeRisk) : '—'}</td><td>{u.mission ? n1(u.routeDistanceKm) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="note"><b>{s.fleet.totalReplans}</b> replans · <b>{s.fleet.completedMissions}</b> delivered · <b>{s.fleet.abortedMissions}</b> aborted · policy {title(s.fleet.routeAlgorithm)}.</p>
          {reroutes.length > 0 && <ul className="xin">{reroutes.map((e) => <li key={e.seq}><Badge tone="info">T+{e.tick}</Badge><span>{e.summary}</span></li>)}</ul>}
        </Panel>

        <Panel title="Transaction security" kicker="Ledger monitoring" accent="sec" actions={<Btn small onClick={() => go('security')}>Open</Btn>}>
          <div className="sec-mini">
            <Ring value={s.audit.integrityScorePct} label="integrity" tone={s.audit.chainIntact ? 'ok' : 'bad'} size={96} display={Math.round(s.audit.integrityScorePct)} />
            <div>
              <Badge tone={s.audit.chainIntact ? 'ok' : 'bad'}>{s.audit.chainIntact ? 'CHAIN INTACT' : `BROKEN @ #${s.audit.brokenAtIndex}`}</Badge>
              <p className="note">{n0(s.ledgerTotal)} blocks · {s.audit.flaggedCount} flagged · {s.audit.tamperedCount} tampered · head <code>{shortHash(s.audit.headHash, 8)}</code></p>
              {s.economy.settlementHold && <Badge tone="warn">REVENUE ESCROW {n0(s.economy.escrowSolaris)} Sol</Badge>}
            </div>
          </div>
          <div className="chain-strip">{s.transactions.slice(-30).map((t) => <i key={t.index} className={`blk ${t.status.toLowerCase()} ${t.kind === 'TRADE' ? 'trade' : ''}`} title={`#${t.index} ${t.category}: ${t.status}`} />)}</div>
          <ul className="sealed">
            {s.transactions.slice(-4).reverse().map((t) => <li key={t.index}><code>#{t.index}</code><span>{t.category.replace(/_/g, ' ')}</span><Badge tone={t.status === 'VERIFIED' ? 'ok' : t.status === 'FLAGGED' ? 'warn' : 'bad'}>{t.status}</Badge></li>)}
          </ul>
          <Btn small role="operator" variant="primary" onClick={() => act('POST', '/api/security/audit', undefined, 'Full ledger audit complete')}>Verify ledger now</Btn>
        </Panel>
      </div>

      <Panel title="Event timeline" kicker={`Last 48 ticks · ${s.bus.published} events published, depth ≤ ${s.bus.maxDepthSeen}`} accent="core">
        <Timeline s={s} go={go} />
        <p className="note">One lane per engine. Larger, ringed dots are warnings and critical events. Click a dot to open that engine.</p>
      </Panel>

      <div className="ov-bottom">
        <Panel title="Cross-engine event feed" kicker="Typed bus" accent="core" className="feed-panel"><EventFeed events={s.events} limit={28} compact /></Panel>
        <Panel title="Active missions" kicker="Fleet" accent="path">
          {s.fleet.units.filter((u) => u.mission).length === 0 ? <p className="empty">No convoys deployed.</p> : (
            <ul className="missions">
              {s.fleet.units.filter((u) => u.mission).map((u) => (
                <li key={u.id}><strong>{u.callsign}</strong><span>{u.mission!.kind === 'SPICE_HAUL' ? 'Spice haul' : 'Water resupply'} → {u.mission!.targetName}</span><Badge tone={u.state === 'HELD' ? 'warn' : 'info'}>{u.mission!.phase === 'ABORTED' ? 'ABORTED' : u.state}</Badge><em>risk {n1(u.routeRisk)} · {n1(u.routeDistanceKm)} km</em></li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}
