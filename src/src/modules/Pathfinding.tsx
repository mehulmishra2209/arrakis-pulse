import { useEffect, useRef, useState } from 'react';
import type { FleetUnit, GridPoint, PathAlgorithm, PathfindingResult, SimulationState, TerrainType } from '@engine/types';
import { GRID_COLS, GRID_ROWS, mapToGrid, TERRAIN_META } from '@engine/pathfinder';
import { query } from '../api/client';
import { act } from '../store';
import { EventFeed } from '../ui/EventFeed';
import { Badge, Btn, Meter, Panel, Segmented, Slider, Stat, Switch } from '../ui/kit';
import { n0, n1, title } from '../ui/format';
import { ProvChip } from '../environmentUi';
import { TerrainPanel } from '../terrainUi';

const CELL = 26;
const TERRAIN_COLOR: Record<TerrainType, string> = {
  firm_sand: '#b98a4e', rock_outcrop: '#5c4b46', dune_ridge: '#d3a762', drum_sand: '#8d5b3a', coriolis_storm: '#cdb58a', worm_zone: '#7d2f25',
};
const STATE_TONE = { IDLE: 'dim', ENROUTE: 'info', LOADING: 'info', RETURNING: 'ok', HELD: 'warn', REPAIR: 'bad' } as const;
const cx = (g: number) => g * CELL + CELL / 2;

type Mode = 'plan' | 'paint' | 'inspect';
/** Display-only thresholds for the slope hatch (degrees of local P90 slope); they never feed routing. */
const SLOPE_HATCH = [8, 16] as const;

function GridMap(props: {
  s: SimulationState; mode: Mode; brush: TerrainType; plan: PathfindingResult | null; start: GridPoint | null; goal: GridPoint | null;
  layers: { heat: boolean; routes: boolean; relief: boolean }; inspected: GridPoint | null; onInspect: (p: GridPoint) => void; onPick: (p: GridPoint) => void; onPaint: (cells: GridPoint[]) => void; pending: GridPoint[]; setPending: (c: GridPoint[]) => void;
}) {
  const { s } = props;
  const drag = useRef(false);
  const at = (e: React.PointerEvent<SVGSVGElement>): GridPoint | null => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * GRID_COLS);
    const y = Math.floor(((e.clientY - r.top) / r.height) * GRID_ROWS);
    return x >= 0 && y >= 0 && x < GRID_COLS && y < GRID_ROWS ? { x, y } : null;
  };
  const add = (p: GridPoint | null) => {
    if (!p || props.pending.some((q) => q.x === p.x && q.y === p.y)) return;
    props.setPending([...props.pending, p]);
  };
  const zoneCells = s.zones.map((z) => ({ z, c: mapToGrid(z.x, z.y) }));
  const siteCells = s.water.sites.map((w) => ({ w, c: mapToGrid(w.x, w.y) }));
  const geo = s.geo;
  const eMin = geo?.stats.minElevM ?? 0;
  const eSpan = Math.max(1, (geo?.stats.maxElevM ?? 1) - eMin);
  return (
    <svg
      className={`gridmap mode-${props.mode}`}
      viewBox={`0 0 ${GRID_COLS * CELL} ${GRID_ROWS * CELL}`}
      role="img"
      aria-label="Interactive terrain map with fleet routes and hazard overlay"
      onPointerDown={(e) => {
        const p = at(e);
        if (!p) return;
        if (props.mode === 'plan') return props.onPick(p);
        if (props.mode === 'inspect') return props.onInspect(p);
        drag.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        add(p);
      }}
      onPointerMove={(e) => { if (drag.current) add(at(e)); }}
      onPointerUp={() => { if (drag.current) { drag.current = false; props.onPaint(props.pending); } }}
    >
      {s.terrain.map((row, y) => row.map((t, x) => <rect key={`${x},${y}`} x={x * CELL} y={y * CELL} width={CELL} height={CELL} fill={TERRAIN_COLOR[t]} stroke="#0c0910" strokeOpacity=".35" strokeWidth=".6" />))}
      {geo && props.layers.relief && (
        <g pointerEvents="none" data-testid="relief-layer">
          <defs>
            <pattern id="slope-hatch-1" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="8" stroke="#10131f" strokeWidth="1.4" opacity=".55" /></pattern>
            <pattern id="slope-hatch-2" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="5" stroke="#10131f" strokeWidth="1.8" opacity=".85" /></pattern>
          </defs>
          {geo.layers.elevM.map((e, i) => {
            const t = (e - eMin) / eSpan;
            const x = (i % GRID_COLS) * CELL;
            const y = Math.floor(i / GRID_COLS) * CELL;
            const sl = geo.layers.slopeP90Deg[i];
            return (
              <g key={i}>
                <rect x={x} y={y} width={CELL} height={CELL} fill={t < 0.5 ? '#17306b' : '#ffffff'} opacity={Math.abs(t - 0.5) * 0.9} />
                {sl >= SLOPE_HATCH[0] && <rect x={x} y={y} width={CELL} height={CELL} fill={sl >= SLOPE_HATCH[1] ? 'url(#slope-hatch-2)' : 'url(#slope-hatch-1)'} />}
              </g>
            );
          })}
        </g>
      )}
      {props.layers.heat && s.cellRisk.map((v, i) => v >= 3 ? <rect key={i} x={(i % GRID_COLS) * CELL} y={Math.floor(i / GRID_COLS) * CELL} width={CELL} height={CELL} fill="#ff2e1f" opacity={Math.min(0.75, v / 28)} pointerEvents="none" /> : null)}
      {s.stormCells.map((c, i) => <rect key={i} x={c.x * CELL} y={c.y * CELL} width={CELL} height={CELL} fill="#f3e2b8" opacity=".5" pointerEvents="none" />)}
      {props.pending.map((c, i) => <rect key={i} x={c.x * CELL} y={c.y * CELL} width={CELL} height={CELL} fill={TERRAIN_COLOR[props.brush]} stroke="#fff" strokeDasharray="3 2" opacity=".85" pointerEvents="none" />)}

      {props.layers.routes && s.fleet.units.filter((u) => u.path.length).map((u) => (
        <polyline key={u.id} points={[u.pos, ...u.path].map((p) => `${cx(p.x)},${cx(p.y)}`).join(' ')} fill="none" stroke={u.kind === 'TANKER' ? '#4cc3e8' : '#8cf0b8'} strokeWidth="2.6" strokeDasharray="6 4" strokeLinecap="round" pointerEvents="none" />
      ))}
      {props.inspected && <rect x={props.inspected.x * CELL + 1} y={props.inspected.y * CELL + 1} width={CELL - 2} height={CELL - 2} fill="none" stroke="#fff" strokeWidth="2.4" pointerEvents="none" />}
      {props.plan?.found && <polyline points={props.plan.path.map((p) => `${cx(p.x)},${cx(p.y)}`).join(' ')} fill="none" stroke="#ffe08a" strokeWidth="3.4" strokeLinejoin="round" pointerEvents="none" />}

      {zoneCells.map(({ z, c }) => <g key={z.id} pointerEvents="none"><path d={`M${cx(c.x)},${cx(c.y) - 10} l10,10 l-10,10 l-10,-10z`} fill={z.status === 'HAZARD_LOCK' ? '#3a1612' : '#ffd37a'} stroke={z.status === 'HAZARD_LOCK' ? '#ff3d2e' : '#4a2210'} strokeWidth="2" /><text x={cx(c.x)} y={cx(c.y) + 24} className="map-l" textAnchor="middle">{z.name.split(' ')[0]} {n0(z.stockKg)}kg</text></g>)}
      {siteCells.map(({ w, c }) => <g key={w.id} pointerEvents="none"><path d={`M${cx(c.x)},${cx(c.y) - 10} q8,12 0,18 q-8,-6 0,-18z`} fill="#4cc3e8" stroke="#e6f9ff" strokeWidth="1.2" /><text x={cx(c.x)} y={cx(c.y) + 24} className="map-l" textAnchor="middle">{n0(w.cacheL)} L</text></g>)}
      <rect x={cx(s.fleet.depot.cell.x) - 9} y={cx(s.fleet.depot.cell.y) - 9} width="18" height="18" fill="#14110d" stroke="#ffe3b0" strokeWidth="2" pointerEvents="none" />
      {s.fleet.units.map((u) => (
        <g key={u.id} pointerEvents="none">
          <path d={`M${cx(u.pos.x)},${cx(u.pos.y) - 9} l8,16 h-16z`} fill={u.state === 'HELD' ? '#ff6b3d' : u.kind === 'TANKER' ? '#4cc3e8' : '#6fd3a1'} stroke="#071018" strokeWidth="1.5" />
          <text x={cx(u.pos.x)} y={cx(u.pos.y) - 12} className="map-l" textAnchor="middle">{u.callsign.replace('CARRYALL', 'CA').replace('TANKER', 'TK')}</text>
        </g>
      ))}
      {s.sandworm.worms.map((w) => <circle key={w.id} cx={(w.x / 100) * GRID_COLS * CELL} cy={(w.y / 100) * GRID_ROWS * CELL} r="8" fill="#ff5a36" stroke="#fff" strokeWidth="2" pointerEvents="none" />)}
      {props.start && <g pointerEvents="none"><circle cx={cx(props.start.x)} cy={cx(props.start.y)} r="9" fill="none" stroke="#fff" strokeWidth="2.4" /><text x={cx(props.start.x)} y={cx(props.start.y) + 4} className="map-l" textAnchor="middle">A</text></g>}
      {props.goal && <g pointerEvents="none"><circle cx={cx(props.goal.x)} cy={cx(props.goal.y)} r="9" fill="none" stroke="#ffe08a" strokeWidth="2.4" /><text x={cx(props.goal.x)} y={cx(props.goal.y) + 4} className="map-l" textAnchor="middle">B</text></g>}
    </svg>
  );
}

/** Tap read-out for one cell: real (derived) relief next to the simulated values for the same cell. */
function CellReadout({ s, cell }: { s: SimulationState; cell: GridPoint | null }) {
  const geo = s.geo;
  const ref = useRef<HTMLDivElement>(null);
  // On a phone the sticky bar and the fixed scene dock can cover the read-out after a tap: bring it into the clear area (no-op if already visible).
  useEffect(() => { if (cell) ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [cell?.x, cell?.y]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!geo) return null;
  if (!cell) return <p className="dim relief-read" role="status">Tap a cell to read its elevation, slope and relief.</p>;
  const i = cell.y * GRID_COLS + cell.x;
  const cls = s.terrain[cell.y][cell.x];
  const layerProv = (path: string) => geo.provenance.find((p) => p.path === path)?.provenance ?? 'DERIVED';
  return (
    <div className="relief-read" role="status" aria-live="polite" data-testid="cell-readout" ref={ref}>
      <strong>Cell ({cell.x}, {cell.y})</strong>
      <dl>
        <div><dt>Elevation</dt><dd>{geo.layers.elevM[i]} m <ProvChip p={layerProv('geo.layers.elevM')} /></dd></div>
        <div><dt>Local slope (P90)</dt><dd>{geo.layers.slopeP90Deg[i]}° <ProvChip p={layerProv('geo.layers.slopeP90Deg')} /></dd></div>
        <div><dt>Relief (P95 − P5)</dt><dd>{geo.layers.reliefM[i]} m <ProvChip p={layerProv('geo.layers.reliefM')} /></dd></div>
        <div><dt>Terrain class</dt><dd>{TERRAIN_META[cls].label} <ProvChip p="SIMULATED" /></dd></div>
        <div><dt>Worm risk</dt><dd>{n1(s.cellRisk[i])} <ProvChip p="SIMULATED" /></dd></div>
      </dl>
    </div>
  );
}

function UnitRow({ u, s }: { u: FleetUnit; s: SimulationState }) {
  const [target, setTarget] = useState('');
  const options = u.kind === 'HAULER' ? s.zones.filter((z) => z.status !== 'HAZARD_LOCK').map((z) => ({ id: z.id, name: `${z.name} (${n0(z.stockKg)} kg)` })) : s.water.sites.map((w) => ({ id: w.id, name: `${w.name} (${n0(w.cacheL)} L)` }));
  return (
    <li className={`unit st-${u.state.toLowerCase()}`}>
      <div className="unit-head">
        <strong>{u.callsign}</strong>
        <Badge tone={STATE_TONE[u.state]}>{u.operatorHold ? 'OPERATOR HOLD' : u.state}</Badge>
      </div>
      <p>{u.mission ? `${u.mission.kind === 'SPICE_HAUL' ? 'Haul' : 'Resupply'} → ${u.mission.targetName} (${u.mission.phase.toLowerCase()})` : 'Standing by at depot'}{u.holdReason ? ` — ${u.holdReason}` : ''}</p>
      <div className="unit-nums">
        <span>risk {n1(u.routeRisk)}</span><span>peak cell {n1(u.routeMaxCellRisk)}</span><span>{n1(u.routeDistanceKm)} km</span>{u.routeAscentM !== undefined && <span>climb {n0(u.routeAscentM)} m</span>}<span>{u.replans} replans</span>
        <span>{u.kind === 'HAULER' ? `${n0(u.cargoKg)} kg` : `${n0(u.cargoL)} L`}</span>
      </div>
      <Meter value={u.integrityPct} tone={u.integrityPct < 40 ? 'bad' : u.integrityPct < 75 ? 'warn' : 'ok'} label="Integrity" right={`${n0(u.integrityPct)}%`} height={5} />
      <div className="btn-row">
        <Btn small role="operator" variant="quiet" disabled={!u.mission || u.mission.phase === 'ABORTED'} onClick={() => act('POST', `/api/fleet/${u.id}/command`, { command: 'RECALL' }, `${u.callsign} recalled`)}>Recall</Btn>
        <Btn small role="operator" variant="quiet" onClick={() => act('POST', `/api/fleet/${u.id}/command`, { command: u.operatorHold ? 'RELEASE' : 'HOLD' })}>{u.operatorHold ? 'Release' : 'Hold'}</Btn>
        {u.state === 'IDLE' && (
          <>
            <select aria-label={`Dispatch target for ${u.callsign}`} value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Dispatch to…</option>
              {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <Btn small role="operator" disabled={!target} onClick={() => act('POST', `/api/fleet/${u.id}/dispatch`, { targetId: target }, `${u.callsign} dispatched`)}>Go</Btn>
          </>
        )}
      </div>
    </li>
  );
}

export function Pathfinding({ s }: { s: SimulationState }) {
  const [modeRaw, setMode] = useState<Mode>('plan');
  const [inspected, setInspected] = useState<GridPoint | null>(null);
  const [brush, setBrush] = useState<TerrainType>('rock_outcrop');
  const [start, setStart] = useState<GridPoint | null>(s.fleet.depot.cell);
  const [goal, setGoal] = useState<GridPoint | null>(null);
  const [algo, setAlgo] = useState<PathAlgorithm>('astar_risk');
  const [wr, setWr] = useState(s.fleet.wormRiskWeight);
  const [ww, setWw] = useState(s.fleet.waterWeight);
  const [plan, setPlan] = useState<PathfindingResult | null>(null);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const [layers, setLayers] = useState({ heat: true, routes: true, relief: true });
  const [pending, setPending] = useState<GridPoint[]>([]);
  const [rev, setRev] = useState(0);
  const [setting, setSetting] = useState<'A' | 'B'>('B');

  useEffect(() => {
    if (!start || !goal) { setPlan(null); return; }
    let live = true;
    query<PathfindingResult>('/api/pathfinding/solve', { start, goal, options: { algorithm: algo, wormRiskWeight: wr, waterWeight: ww } })
      .then((r) => { if (live) { setPlan(r); setPlanErr(null); } })
      .catch((e) => live && setPlanErr(e.message));
    return () => { live = false; };
  }, [start?.x, start?.y, goal?.x, goal?.y, algo, wr, ww, rev, s.terrain, s.geo?.layersSha256, s.geo?.reliefWeight]);

  const pick = (p: GridPoint) => {
    if (setting === 'A') { setStart(p); setSetting('B'); }
    else setGoal(p);
  };
  const f = s.fleet;
  const geo = s.geo;
  const mode: Mode = modeRaw === 'inspect' && !geo ? 'plan' : modeRaw; // real relief was switched off while inspecting
  const baseline = plan?.baselineComparison;

  return (
    <div className="grid-path">
      <Panel title="Terrain intelligence" kicker="Interactive map" accent="path" className="map-panel"
        actions={
          <div className="map-tools">
            <Segmented<Mode> label="Map mode" value={mode} onChange={(m) => { setMode(m); setPending([]); }} options={[{ value: 'plan', label: 'Plan route' }, { value: 'paint', label: 'Edit terrain' }, ...(geo ? [{ value: 'inspect' as Mode, label: 'Inspect cell' }] : [])]} />
            {geo && <Switch on={layers.relief} onChange={(v) => setLayers({ ...layers, relief: v })} label="Real relief" />}
            <Switch on={layers.heat} onChange={(v) => setLayers({ ...layers, heat: v })} label="Hazard field" />
            <Switch on={layers.routes} onChange={(v) => setLayers({ ...layers, routes: v })} label="Fleet routes" />
          </div>
        }>
        <GridMap s={s} mode={mode} brush={brush} plan={plan} start={start} goal={goal} layers={layers} inspected={inspected} onInspect={setInspected} onPick={pick} pending={pending} setPending={setPending}
          onPaint={(cells) => { setPending([]); if (cells.length) void act('POST', '/api/pathfinding/terrain', { cells: cells.map((c) => ({ ...c, terrain: brush })) }, `${cells.length} cell(s) set to ${TERRAIN_META[brush].label}`); }} />
        <div className="map-foot">
          {mode === 'paint' ? (
            <div className="brushes" role="group" aria-label="Terrain brush">
              {(Object.keys(TERRAIN_META) as TerrainType[]).map((t) => (
                <button key={t} className={brush === t ? 'on' : ''} onClick={() => setBrush(t)} aria-pressed={brush === t} title={`cost ${TERRAIN_META[t].baseCost}, worm risk ${TERRAIN_META[t].wormRisk}`}>
                  <i style={{ background: TERRAIN_COLOR[t] }} />{TERRAIN_META[t].label}
                </button>
              ))}
              <Btn small role="operator" variant="quiet" onClick={() => act('POST', '/api/pathfinding/terrain/reset', undefined, 'Terrain reset')}>Reset terrain</Btn>
              <span className="dim">Drag to paint. Editing triggers an immediate route recalculation for moving units.</span>
            </div>
          ) : mode === 'inspect' && geo ? (
            <CellReadout s={s} cell={inspected} />
          ) : (
            <div className="brushes">
              <Segmented<'A' | 'B'> label="Next map click sets" value={setting} onChange={setSetting} options={[{ value: 'A', label: 'A · start' }, { value: 'B', label: 'B · goal' }]} />
              <span className="dim">A defaults to the depot. Routes are solved by the server against live terrain, storm cells and the worm hazard field.</span>
            </div>
          )}
          <ul className="planet-legend">
            {(Object.keys(TERRAIN_META) as TerrainType[]).map((t) => <li key={t}><i style={{ background: TERRAIN_COLOR[t] }} />{TERRAIN_META[t].label}</li>)}
            <li><i className="lg-heat" />Live worm risk</li>
            {geo && layers.relief && <><li><i className="lg-relief" />Real elevation (dark low, light high)</li><li><i className="lg-hatch" />Steep local slope (hatch: ≥ {SLOPE_HATCH[0]}° / ≥ {SLOPE_HATCH[1]}°)</li></>}
          </ul>
        </div>
      </Panel>

      <Panel title="Route planner" kicker="Risk-weighted A*" accent="path">
        <Segmented<PathAlgorithm> label="Algorithm" value={algo} onChange={setAlgo}
          options={[{ value: 'astar_risk', label: 'A* risk-weighted' }, { value: 'dijkstra', label: 'Dijkstra' }, { value: 'shortest', label: 'Shortest' }]} />
        <Slider label="Worm-risk weight" value={wr} min={0} max={5} step={0.1} onChange={setWr} />
        <Slider label="Water-cost weight" value={ww} min={0} max={3} step={0.1} onChange={setWw} />
        {planErr && <p className="empty">{planErr}</p>}
        {plan?.found ? (
          <>
            <div className="opt-nums">
              <Stat label="Distance" value={n1(plan.distanceKm)} unit=" km" sub={baseline ? `shortest ${n1(baseline.shortestDistanceKm)} km` : undefined} />
              <Stat label="Worm risk" value={n1(plan.cumulativeWormRisk)} tone={baseline && plan.cumulativeWormRisk < baseline.shortestWormRisk ? 'ok' : undefined} sub={baseline ? `shortest ${n1(baseline.shortestWormRisk)}` : undefined} />
              <Stat label="Risk reduced" value={baseline ? n1(baseline.riskReductionPct) : '0'} unit="%" tone={baseline && baseline.riskReductionPct > 0 ? 'ok' : undefined} />
              <Stat label="Water" value={n0(plan.estimatedWaterL)} unit=" L" />
              {plan.ascentM !== undefined && <Stat label="Ascent" value={n0(plan.ascentM)} unit=" m" sub={`descent ${n0(plan.descentM ?? 0)} m · simulated route over derived relief`} />}
              <Stat label="Hazard cells" value={plan.hazardCellsCrossed} />
              <Stat label="Search" value={plan.explored.length} unit=" nodes" sub={`${plan.computeTimeMs} ms`} />
            </div>
          </>
        ) : <p className="empty">{start && goal ? 'No route found.' : 'Pick start and goal on the map.'}</p>}
        <div className="btn-row">
          <Btn small variant="quiet" onClick={() => { setGoal(null); setStart(f.depot.cell); }}>Reset points</Btn>
          <Btn small onClick={() => setRev((r) => r + 1)} disabled={!goal}>Re-solve on live hazards</Btn>
        </div>
      </Panel>

      {geo && <TerrainPanel geo={geo} />}

      <Panel title="Fleet control" kicker="Fleet optimisation" accent="path">
        <div className="fleet-top">
          <Stat label="Replans" value={f.totalReplans} />
          <Stat label="Completed" value={f.completedMissions} />
          <Stat label="Aborted" value={f.abortedMissions} tone={f.abortedMissions ? 'warn' : undefined} />
        </div>
        {f.suspendedBySecurity && <p className="banner bad inline">Dispatch frozen by the security engine: ledger failed verification.</p>}
        <Switch on={f.autoDispatch} role="operator" label="Auto-dispatch by priority" hint="Dispatcher scores spice stock, water urgency and route risk" onChange={(v) => act('POST', '/api/fleet/prefs', { autoDispatch: v }, v ? 'Auto-dispatch on' : 'Auto-dispatch off')} />
        <h4 className="sub">Fleet routing policy</h4>
        <Segmented<PathAlgorithm> label="Fleet algorithm" role="operator" value={f.routeAlgorithm} onChange={(v) => act('POST', '/api/fleet/prefs', { routeAlgorithm: v }, `Fleet routing: ${title(v)}`)}
          options={[{ value: 'astar_risk', label: 'A* risk' }, { value: 'dijkstra', label: 'Dijkstra' }, { value: 'shortest', label: 'Shortest' }]} />
        <div className="btn-row">
          <Btn role="operator" variant="primary" onClick={() => act('POST', '/api/fleet/recalculate', undefined, 'Routes recalculated')}>Recalculate all routes</Btn>
          <Btn role="operator" variant="quiet" onClick={() => act('POST', '/api/fleet/prefs', { wormRiskWeight: wr, waterWeight: ww }, 'Planner weights applied to fleet')}>Apply planner weights to fleet</Btn>
        </div>
      </Panel>

      <Panel title="Fleet" kicker="Positions & missions" accent="path" className="wide">
        <ul className="units">{f.units.map((u) => <UnitRow key={u.id} u={u} s={s} />)}</ul>
      </Panel>

      <Panel title="Inputs from other engines" kicker="Cross-engine" accent="path">
        <ul className="xin">
          <li><Badge tone="warn">SANDWORM</Badge><span>{s.sandworm.worms.length} worms projected onto {s.cellRisk.filter((v) => v >= 3).length} risk cells (peak {n1(Math.max(0, ...s.cellRisk))}); units hold above 15.</span></li>
          <li><Badge tone="info">SPICE</Badge><span>Dispatch scores pickup value: {n0(s.economy.fieldBufferKg)} kg waiting in field buffers at {n0(s.economy.priceSolaris)} Sol/kg.</span></li>
          <li><Badge tone="info">WATER</Badge><span>Tanker priority rises with scarcity (mode {s.water.allocation.mode}, reserve {n1(s.water.reservePct)}%).</span></li>
          <li><Badge tone="dim">LEDGER</Badge><span>{s.transactions.filter((t) => t.category === 'ROUTE_DECISION').length} route decisions sealed.</span></li>
        </ul>
      </Panel>

      <Panel title="Routing events" kicker="Event feed" accent="path" className="feed-panel wide">
        <EventFeed events={s.events} limit={30} filter={(e) => e.type.startsWith('FLEET_') || e.type === 'TERRAIN_MODIFIED' || e.type === 'TERRAIN_SOURCE_CHANGED'} empty="No routing events yet." />
      </Panel>
    </div>
  );
}
