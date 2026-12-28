import { useId } from 'react';
import type { SimulationState } from '@engine/types';
import { GRID_COLS, GRID_ROWS } from '@engine/pathfinder';
import { Panel } from './kit';
import { clamp, n0, n1, pct, shortHash } from './format';
import { ProvChip } from '../environmentUi';

/**
 * Engine hero visualisations. Every mark is drawn from the live SimulationState the server pushes (zones, crawlers,
 * sensors, reservoirs, ledger blocks); nothing is randomised, interpolated from invented readings or looped from a
 * recording. Motion is CSS only (transform/opacity/stroke-dashoffset), so there is no JS animation loop and
 * prefers-reduced-motion switches all of it off. All of these values are SIMULATED and labelled as such.
 */

const MAP_H = 28; // the field is drawn 100 wide by 28 tall; the map's y (0..100) is compressed into the band 7..20 (a panorama, not to scale)

const CRAWLER_COLOR = { HARVESTING: '#ffc46a', RECALLING: '#7fd8f0', FAULT: '#ff6549', IDLE: '#8d8296' } as const;

/** Spice Optimization: extraction fields, crawler operations, field reserves. */
export function SpiceField({ s }: { s: SimulationState }) {
  const gid = useId().replace(/:/g, '');
  const zy = (y: number) => 7 + (y / 100) * 13;
  const haulers = s.fleet.units.filter((u) => u.kind === 'HAULER');
  const outbound = s.fleet.units.filter((u) => u.mission?.kind === 'SPICE_HAUL').length;
  return (
    <Panel title="Extraction field" kicker="Live crawler operations" accent="spice" className="wide hero hero-spice"
      actions={<ProvChip p="SIMULATED" />}>
      <div className="hero-frame">
        <div className="field-box">
        <svg className="spice-field" viewBox={`0 0 100 ${MAP_H}`} role="img"
          aria-label={`Extraction field: ${s.zones.length} zones, ${s.harvesters.length} crawlers, ${n0(s.spiceYieldKgHr)} kilograms per hour live output`}>
          <defs>
            <linearGradient id={`${gid}-sky`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#3a1d12" /><stop offset=".55" stopColor="#a4561f" stopOpacity=".9" /><stop offset="1" stopColor="#2a1408" /></linearGradient>
            <radialGradient id={`${gid}-rich`}><stop offset="0" stopColor="#ffd37a" stopOpacity=".95" /><stop offset="1" stopColor="#ff9a3c" stopOpacity="0" /></radialGradient>
          </defs>
          <rect width="100" height={MAP_H} fill={`url(#${gid}-sky)`} />
          <g className="dunes" aria-hidden>
            <path d={`M-10 ${MAP_H * 0.42} Q10 ${MAP_H * 0.3} 30 ${MAP_H * 0.42} T70 ${MAP_H * 0.4} T110 ${MAP_H * 0.38} V${MAP_H} H-10Z`} fill="#6b3416" opacity=".55" />
            <path d={`M-10 ${MAP_H * 0.62} Q15 ${MAP_H * 0.5} 38 ${MAP_H * 0.62} T80 ${MAP_H * 0.6} T115 ${MAP_H * 0.58} V${MAP_H} H-10Z`} fill="#4a210d" opacity=".7" />
            <path d={`M-10 ${MAP_H * 0.82} Q20 ${MAP_H * 0.72} 45 ${MAP_H * 0.82} T90 ${MAP_H * 0.8} T115 ${MAP_H * 0.78} V${MAP_H} H-10Z`} fill="#2e1408" opacity=".85" />
          </g>
          {s.zones.map((z) => {
            const locked = z.status === 'HAZARD_LOCK';
            const out = clamp(z.liveYieldKgHr / 260, 0, 1);
            return (
              <g key={z.id} data-zone={z.id} data-locked={locked || undefined}>
                <title>{`${z.name}: richness ${pct(z.richness)}, ${z.currentHarvesters}/${z.maxHarvesters} crawlers, ${n0(z.liveYieldKgHr)} kg/h, buffer ${n0(z.stockKg)} kg${locked ? ', HAZARD LOCK' : ''}`}</title>
                <circle cx={z.x} cy={zy(z.y)} r={3 + z.richness * 5} fill={`url(#${gid}-rich)`} opacity={locked ? 0.25 : 0.4 + z.richness * 0.5} />
                {!locked && out > 0.05 && [0, 1].map((i) => (
                  <circle key={i} className="plume" cx={z.x + (i - 0.5) * 1.6} cy={zy(z.y) - 0.5} r={0.4 + out * 0.6} fill="#ffe2a8" style={{ animationDelay: `${i * 0.9}s`, animationDuration: `${3.2 - out * 1.4}s` }} />
                ))}
                {locked && <circle cx={z.x} cy={zy(z.y)} r="4.6" fill="none" stroke="#ff6549" strokeWidth=".35" strokeDasharray="1 .8" className="lock-ring" />}
                <rect x={z.x - 4} y={zy(z.y) + 3.4} width="8" height=".8" fill="rgba(0,0,0,.55)" />
                <rect x={z.x - 4} y={zy(z.y) + 3.4} width={8 * clamp(z.stockKg / 1200, 0, 1)} height=".8" fill={z.stockKg > 1000 ? '#ffb04a' : '#ffd37a'} />
              </g>
            );
          })}
          {s.harvesters.map((h) => (
            <g key={h.id}>
              <title>{`${h.callsign}: ${h.state.toLowerCase()}${h.parkedBy ? ` (parked by ${h.parkedBy.toLowerCase().replace('_', ' ')})` : ''}, integrity ${Math.round(h.integrityPct)}%, load ${n0(h.spiceLoadKg)} kg`}</title>
              <rect x={h.x - 0.7} y={zy(h.y) - 0.4} width="1.4" height=".9" rx=".2" fill={CRAWLER_COLOR[h.state]} stroke="#1a0d05" strokeWidth=".2" />
            </g>
          ))}
          {haulers.map((u) => (
            <path key={u.id} d={`M${((u.pos.x + 0.5) / GRID_COLS) * 100},${zy(((u.pos.y + 0.5) / GRID_ROWS) * 100) - 1} l.9,1.7 h-1.8z`} fill="#6fd3a1" stroke="#06140d" strokeWidth=".2">
              <title>{`${u.callsign}: ${u.state.toLowerCase()}`}</title>
            </path>
          ))}
        </svg>
        {s.zones.map((z) => (
          <span key={z.id} className={`fld-tag ${z.status === 'HAZARD_LOCK' ? 'locked' : ''}`} style={{ left: `${z.x}%`, top: `${((zy(z.y) + 4.6) / MAP_H) * 100}%` }}>{z.name.split(' ').slice(0, 2).join(' ')}</span>
        ))}
        </div>
        <ul className="hero-legend" aria-label="Extraction field legend">
          <li><i style={{ background: CRAWLER_COLOR.HARVESTING }} />Harvesting</li>
          <li><i style={{ background: CRAWLER_COLOR.RECALLING }} />Recalling</li>
          <li><i style={{ background: CRAWLER_COLOR.FAULT }} />Fault</li>
          <li><i style={{ background: CRAWLER_COLOR.IDLE }} />Idle or parked</li>
          <li><i className="tri" />Hauler</li>
          <li>Glow = richness · bar = field buffer · {outbound} pickup run{outbound === 1 ? '' : 's'} under way · positions are the map's, compressed vertically</li>
        </ul>
      </div>
    </Panel>
  );
}

const STOPS: Array<[number, [number, number, number]]> = [[0, [16, 22, 46]], [0.35, [122, 58, 90]], [0.6, [255, 138, 60]], [1, [255, 242, 176]]];
/** Quiet = deep blue, strong = white-hot, so small differences between sensors stay visible. */
const heat = (v: number) => {
  const t = clamp(v / 100, 0, 1);
  let i = 1;
  while (i < STOPS.length - 1 && t > STOPS[i][0]) i++;
  const [t0, c0] = STOPS[i - 1], [t1, c1] = STOPS[i];
  const f = clamp((t - t0) / (t1 - t0), 0, 1);
  return `rgb(${c0.map((c, k) => Math.round(c + (c1[k] - c) * f)).join(', ')})`;
};

/** Sandworm Threat Prediction: seismic waterfall (each row a sensor, each column one of its last readings) with worm tracks. */
export function SeismicWaterfall({ s }: { s: SimulationState }) {
  const sw = s.sandworm;
  const sensors = sw.sensors;
  const cols = Math.max(1, ...sensors.map((x) => x.history.length));
  const rowH = 14, labW = 132, cellW = 12;
  const H = sensors.length * rowH + 4;
  return (
    <Panel title="Seismic waterfall" kicker="Movement intelligence" accent="worm" className="wide hero hero-worm" actions={<ProvChip p="SIMULATED" />}>
      <div className="wf-wrap">
        <svg className="waterfall" viewBox={`0 0 ${labW + cols * cellW + 74} ${H}`} role="img"
          aria-label={`Seismic waterfall of ${sensors.length} sensors over their last ${cols} readings; threat index ${sw.threatIndex}`}>
          {sensors.map((se, r) => (
            <g key={se.id} transform={`translate(0 ${r * rowH + 2})`} data-sensor={se.id}>
              <title>{`${se.label}: ${se.rmsVibration} RMS at ${se.dominantHz} Hz, ${se.status.toLowerCase()}`}</title>
              <text x="0" y={rowH - 4} className="wf-l">{se.label.length > 19 ? se.label.slice(0, 18) + '…' : se.label}</text>
              {se.history.map((v, c) => <rect key={c} x={labW + c * cellW} y="0" width={cellW - 1} height={rowH - 2} fill={heat(v)} />)}
              <text x={labW + cols * cellW + 6} y={rowH - 4} className={`wf-v ${se.status !== 'ONLINE' ? 'hot' : ''}`}>{Math.round(se.rmsVibration)} {se.status === 'ONLINE' ? '' : se.status === 'ALERT' ? '!' : '~'}</text>
            </g>
          ))}
          <rect className="wf-scan" x={labW + cols * cellW - 2} y="0" width="2" height={H} />
        </svg>
        <div className="wf-worms" role="list" aria-label="Tracked sandworms">
          {sw.worms.length === 0 && <p className="note">No worm tracks.</p>}
          {sw.worms.map((w) => (
            <div key={w.id} role="listitem" className="wf-worm" style={{ ['--ag' as string]: `${clamp(w.agitation, 0, 100)}%` }}>
              <span className="wf-name">{w.designation}</span>
              <span className="wf-meta">{Math.round(w.headingDeg)}° · {n1(w.speedKmh)} km/h · depth {n0(w.depthM)} m{w.targetZoneId ? ` · homing ${s.zones.find((z) => z.id === w.targetZoneId)?.name ?? w.targetZoneId}` : ''}</span>
              <span className="wf-bar" aria-hidden><i /></span>
              <span className="wf-ag">agitation {Math.round(w.agitation)}</span>
            </div>
          ))}
        </div>
      </div>
      <p className="note">Rows are the seismic array's own recent readings (oldest left, newest right, marked by the bright edge); colour runs from quiet to strong. Threat index {sw.threatIndex}/100 ({sw.threatLevel.toLowerCase()}), breach probability {Math.round(sw.breachProbabilityPct)}%.</p>
    </Panel>
  );
}

/** Water Intelligence: where every litre per hour comes from and goes, drawn from the engine's own flow breakdown. */
export function WaterFlow({ s }: { s: SimulationState }) {
  const w = s.water;
  const b = w.breakdown;
  const sources = [
    { k: 'Vaporators', v: Math.abs(b.vaporatorsLph) },
    { k: 'Stillsuit reclaim', v: Math.abs(b.stillsuitReclaimLph) },
    ...(b.rainfallLph != null ? [{ k: 'Rainfall (reanalysis)', v: Math.abs(b.rainfallLph) }] : []),
  ];
  const sinks = [
    { k: 'Crawler cooling', v: Math.abs(b.harvesterCoolingDrawLph) },
    { k: 'Population', v: Math.abs(b.populationDrawLph) },
    { k: 'Evaporation & seepage', v: Math.abs(b.evaporationLossLph) },
  ];
  const sum = (a: Array<{ v: number }>) => a.reduce((t, x) => t + x.v, 0);
  const inT = sum(sources), outT = sum(sinks);
  const k = 150 / Math.max(1, inT, outT);
  const gap = 10;
  const stack = (list: typeof sources, g: number) => {
    const hs = list.map((x) => Math.max(3, x.v * k));
    let y = 130 - (hs.reduce((a, b) => a + b, 0) + (list.length - 1) * g) / 2;
    return list.map((x, i) => { const seg = { ...x, y, h: hs[i] }; y += hs[i] + g; return seg; });
  };
  const L = stack(sources, gap), R = stack(sinks, gap);
  const LT = stack(sources, 0), RT = stack(sinks, 0); // where each ribbon meets the tank: stacked flush
  const fill = clamp(w.reservePct / 100, 0, 1);
  return (
    <Panel title="Water flow" kicker="Reserve visualisation" accent="water" className="wide hero hero-water" actions={<ProvChip p="SIMULATED" />}>
      <svg className="water-flow" viewBox="0 0 640 260" role="img"
        aria-label={`Water flow: inflow ${n0(inT)} litres per hour, outflow ${n0(outT)}, reserve ${n1(w.reservePct)} percent`}>
        <rect x="262" y="30" width="116" height="200" rx="6" className="wf-tank" />
        <rect x="262" y={30 + 200 * (1 - fill)} width="116" height={200 * fill} rx="6" className="wf-level" />
        <path className="wf-wave" d={`M262 ${30 + 200 * (1 - fill)} q14.5 -7 29 0 t29 0 t29 0 t29 0 v4 h-116z`} />
        <text x="320" y="118" className="wf-pct" textAnchor="middle">{n1(w.reservePct)}%</text>
        <text x="320" y="138" className="wf-sub" textAnchor="middle">{n0(w.totalReserveL)} L</text>
        <text x="320" y="154" className="wf-sub" textAnchor="middle">{w.netBalanceLph >= 0 ? '+' : '−'}{n1(Math.abs(w.netBalanceLph))} L/h net</text>
        {L.map((x, i) => {
          const sy = x.y + x.h / 2, ty = LT[i].y + LT[i].h / 2;
          return (
            <g key={x.k} data-flow={x.k}>
              <path d={`M150 ${sy} C206 ${sy}, 206 ${ty}, 262 ${ty}`} className="band in" strokeWidth={x.h} />
              <path d={`M150 ${sy} C206 ${sy}, 206 ${ty}, 262 ${ty}`} className="flowline" />
              <text x="142" y={sy - 2} textAnchor="end" className="wf-lab">{x.k}</text>
              <text x="142" y={sy + 13} textAnchor="end" className="wf-num">{n0(x.v)} L/h</text>
            </g>
          );
        })}
        {R.map((x, i) => {
          const sy = x.y + x.h / 2, ty = RT[i].y + RT[i].h / 2;
          return (
            <g key={x.k} data-flow={x.k}>
              <path d={`M378 ${ty} C434 ${ty}, 434 ${sy}, 490 ${sy}`} className="band out" strokeWidth={x.h} />
              <path d={`M378 ${ty} C434 ${ty}, 434 ${sy}, 490 ${sy}`} className="flowline" />
              <text x="498" y={sy - 2} className="wf-lab">{x.k}</text>
              <text x="498" y={sy + 13} className="wf-num">{n0(x.v)} L/h</text>
            </g>
          );
        })}
        <text x="12" y="16" className="wf-cap">INFLOW L/h</text>
        <text x="628" y="16" textAnchor="end" className="wf-cap">OUTFLOW L/h</text>
      </svg>
      <p className="note">Band thickness is proportional to litres per hour from the water engine's breakdown. Allocation is {w.allocation.mode.toLowerCase()}; cooling granted {Math.round(w.allocation.throttle * 100)}%.</p>
    </Panel>
  );
}

/** Transaction Security: the newest blocks of the hash chain as linked nodes. */
export function ChainStrip({ s }: { s: SimulationState }) {
  const tail = s.transactions.slice(-14);
  const a = s.audit;
  const anchorIdx = s.ledgerAnchor?.index ?? -1;
  return (
    <Panel title="Ledger chain" kicker="Live hash-chain" accent="sec" className="wide hero hero-sec" actions={<ProvChip p="SIMULATED" />}>
      <ol className="chain" aria-label={`Newest ${tail.length} ledger blocks, oldest first`}>
        {tail.map((t, i) => {
          const linked = i === 0 || t.prevHash === tail[i - 1].blockHash;
          return (
            <li key={t.index} className={`cn st-${t.status.toLowerCase()} ${linked ? '' : 'unlinked'} ${i === tail.length - 1 ? 'head' : ''}`} data-index={t.index} data-status={t.status}>
              <span className="cn-n">#{t.index}</span>
              <span className="cn-k">{t.kind === 'TRADE' ? t.commodity.replace('_', ' ').toLowerCase() : t.category.replace(/_/g, ' ').toLowerCase()}</span>
              <code className="cn-h">{shortHash(t.blockHash, 6)}</code>
              <span className="cn-s">{t.status.toLowerCase()}{t.index === anchorIdx ? ' · anchor' : ''}</span>
            </li>
          );
        })}
      </ol>
      <p className="note">
        {a.chainIntact ? 'Every link in the visible window carries the previous block\'s hash.' : `Chain broken at block #${a.brokenAtIndex}.`}{' '}
        Showing the newest {tail.length} of {n0(s.ledgerTotal)} blocks; a red or detached node means a failed link or signature.
      </p>
    </Panel>
  );
}
