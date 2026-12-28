import { useState } from 'react';
import type { SimulationState, WaterMode, WaterPolicy } from '@engine/types';
import { WaterFlow } from '../ui/heroes';
import { act } from '../store';
import { Legend, LineChart } from '../ui/charts';
import { EventFeed } from '../ui/EventFeed';
import { Badge, Btn, Meter, Panel, Segmented, Slider, Stat } from '../ui/kit';
import { n0, n1 } from '../ui/format';
import { EnvProvenancePanel } from '../environmentUi';

function Tank({ uid, name, cur, cap, temp, purity }: { uid: string; name: string; cur: number; cap: number; temp: number; purity: number }) {
  const f = cur / cap;
  const y = 12 + (1 - f) * 96;
  return (
    <figure className="tank">
      <svg viewBox="0 0 80 124" role="img" aria-label={`${name}: ${Math.round(f * 100)} percent full`}>
        <defs>
          <linearGradient id={`tk-${uid}`} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#7fe0ff" /><stop offset="1" stopColor="#1d6f9a" /></linearGradient>
          <clipPath id={`tc-${uid}`}><rect x="8" y="12" width="64" height="96" rx="10" /></clipPath>
        </defs>
        <rect x="8" y="12" width="64" height="96" rx="10" fill="#0b1520" stroke="#6fc9e6" strokeOpacity=".5" strokeWidth="1.5" />
        <g clipPath={`url(#tc-${uid})`}>
          <rect x="8" y={y} width="64" height={108 - y} fill={`url(#tk-${uid})`} opacity=".9" />
          <path className="wave" d={`M-20,${y} q15,-5 30,0 t30,0 t30,0 t30,0 t30,0 V120 H-20z`} fill="#bff0ff" opacity=".35" />
        </g>
        {[0.25, 0.5, 0.75].map((t) => <line key={t} x1="8" x2="16" y1={108 - t * 96} y2={108 - t * 96} stroke="#bde8f7" strokeOpacity=".5" />)}
        <text x="40" y="66" textAnchor="middle" className="tank-pct">{Math.round(f * 100)}%</text>
      </svg>
      <figcaption><strong>{name}</strong><span>{n0(cur)} / {n0(cap)} L · {temp}°C · {purity}% pure</span></figcaption>
    </figure>
  );
}

export function Water({ s }: { s: SimulationState }) {
  const w = s.water;
  const a = w.allocation;
  const [draft, setDraft] = useState<WaterPolicy | null>(null);
  const p = draft ?? w.policy;
  const modeTone = a.mode === 'EMERGENCY' ? 'bad' : a.mode === 'CONSERVE' ? 'warn' : 'ok';
  const f = w.forecast;
  const idxFor = (day: number | null) => (day == null ? -1 : Math.max(0, f.points.findIndex((pt) => pt.day >= day)));
  const markers = [
    ...(f.emptyAtDay.current != null ? [{ xIndex: idxFor(f.emptyAtDay.current), label: `dry ${f.emptyAtDay.current} d`, color: '#ff6b3d' }] : []),
  ].filter((m) => m.xIndex >= 0);
  const tanker = s.fleet.units.find((u) => u.kind === 'TANKER');
  const sustain = w.netBalanceLph >= 0 ? 'Sustainable: reserve is growing' : f.emptyAtDay.current != null ? `Not sustainable: dry in ${f.emptyAtDay.current} d` : 'Declining, but lasts beyond the horizon';

  return (
    <div className="grid-water">
      <div className="stat-row">
        <Panel accent="water"><Stat label="Reserve" value={n1(w.reservePct)} unit="%" tone={modeTone} sub={`${n0(w.totalReserveL)} / ${n0(w.totalCapacityL)} L`} /></Panel>
        <Panel accent="water"><Stat label="Net balance" value={`${w.netBalanceLph >= 0 ? '+' : ''}${n1(w.netBalanceLph)}`} unit=" L/h" tone={w.netBalanceLph < 0 ? 'warn' : 'ok'} sub={`in ${n0(w.inflowLph)} · out ${n0(w.outflowLph)}`} /></Panel>
        <Panel accent="water"><Stat label="Time to empty" value={w.daysRemaining >= 99 ? '∞' : n1(w.daysRemaining)} unit={w.daysRemaining >= 99 ? '' : ' d'} tone={w.daysRemaining < 2 ? 'bad' : undefined} sub={sustain} /></Panel>
        <Panel accent="water"><Stat label="Allocation mode" value={<Badge tone={modeTone}>{a.mode}</Badge>} sub={a.override ? `operator override (${a.override})` : 'automatic'} /></Panel>
        <Panel accent="water"><Stat label="Cooling granted" value={Math.round(a.throttle * 100)} unit="%" tone={a.throttle < 0.6 ? 'bad' : a.throttle < 1 ? 'warn' : 'ok'} sub={`${n0(a.coolingGrantedLph)} of ${n0(a.coolingDemandLph)} L/h`} /></Panel>
      </div>

      {s.environment && <EnvProvenancePanel env={s.environment} />}
      <WaterFlow s={s} />
      <Panel title="Reservoirs" kicker="Reservoir visualisation" accent="water" className="tanks-panel">
        <div className="tanks">{w.reservoirs.map((r) => <Tank key={r.id} uid={r.id} name={r.name} cur={r.currentL} cap={r.capacityL} temp={r.tempC} purity={r.purityPct} />)}</div>
        <LineChart ariaLabel="Reserve percentage history" height={110} yMin={0} yMax={100}
          series={[{ name: 'Reserve %', color: '#4cc3e8', values: w.history.map((h) => h.reservePct), fill: true }]} x={w.history.map((h) => h.cycle)} />
      </Panel>

      <Panel title="Allocation & resource distribution" kicker="Resource allocation" accent="water">
        <Meter value={a.coolingDemandLph} max={Math.max(a.coolingDemandLph, a.coolingBudgetLph, 1) * 1.1} tone="accent" label="Spice cooling demand" right={`${n0(a.coolingDemandLph)} L/h`} marker={a.coolingBudgetLph} />
        <Meter value={a.coolingGrantedLph} max={Math.max(a.coolingDemandLph, a.coolingBudgetLph, 1) * 1.1} tone={modeTone === 'ok' ? 'ok' : modeTone} label="Granted vs budget" right={`${n0(a.coolingGrantedLph)} L/h · budget ${n0(a.coolingBudgetLph)}`} />
        <Meter value={a.populationLph} max={Math.max(a.populationLph, 1) * 1.4} tone="accent" label="Population & stillsuit draw" right={`${n0(a.populationLph)} L/h`} />
        <p className="note">Why: {a.reason}. Availability factor {a.availabilityFactor.toFixed(2)}. Cooling granted below demand throttles spice extraction by the same ratio.</p>
        <h4 className="sub">Mode control</h4>
        <Segmented<string> label="Water mode override" role="operator" value={a.override ?? 'AUTO'}
          options={[{ value: 'AUTO', label: 'Auto' }, { value: 'NORMAL', label: 'Normal' }, { value: 'CONSERVE', label: 'Conserve' }, { value: 'EMERGENCY', label: 'Emergency' }]}
          onChange={(v) => act('POST', '/api/water/override', { mode: v === 'AUTO' ? null : (v as WaterMode) }, v === 'AUTO' ? 'Water mode automatic' : `Water mode forced: ${v}`)} />
        <table className="tbl mini">
          <thead><tr><th>Flow</th><th>L/h</th></tr></thead>
          <tbody>
            <tr><td>Vaporators</td><td>+{n1(w.breakdown.vaporatorsLph)}</td></tr>
            <tr><td>Stillsuit reclaim</td><td>+{n1(w.breakdown.stillsuitReclaimLph)}</td></tr>
            <tr><td>Crawler cooling (net of recycling)</td><td>−{n1(w.breakdown.harvesterCoolingDrawLph)}</td></tr>
            <tr><td>Population</td><td>−{n1(w.breakdown.populationDrawLph)}</td></tr>
            <tr><td>Evaporation &amp; seepage</td><td>−{n1(w.breakdown.evaporationLossLph)}</td></tr>
          </tbody>
        </table>
      </Panel>

      <Panel title="Policy" kicker="Distribution levers" accent="water">
        <Slider label="Ration level" value={p.rationLevelPct} min={50} max={120} unit="%" role="operator" onChange={(v) => setDraft({ ...p, rationLevelPct: v })} />
        <Slider label="Stillsuit reclaim" value={p.stillsuitReclaimPct} min={70} max={96} unit="%" role="operator" onChange={(v) => setDraft({ ...p, stillsuitReclaimPct: v })} />
        <Slider label="Vaporator boost" value={p.vaporatorBoostPct} min={60} max={130} unit="%" role="operator" onChange={(v) => setDraft({ ...p, vaporatorBoostPct: v })} />
        <Slider label="Cooling recycle" value={p.coolingRecyclePct} min={50} max={95} unit="%" role="operator" onChange={(v) => setDraft({ ...p, coolingRecyclePct: v })} />
        <div className="btn-row">
          <Btn variant="primary" role="operator" onClick={async () => { if (await act('POST', '/api/water/policy', p, 'Water policy applied')) setDraft(null); }}>Apply policy</Btn>
          <Btn role="operator" onClick={async () => { if (await act('POST', '/api/water/policy', w.forecast.optimizedPolicy, 'Optimised policy applied')) setDraft(null); }}>Apply optimised</Btn>
          <Btn variant="quiet" disabled={!draft} onClick={() => setDraft(null)}>Revert</Btn>
        </div>
      </Panel>

      <Panel title="Sustainability forecast — 14 days" kicker="Yield & reserve forecasting" accent="water" className="wide">
        <LineChart ariaLabel="Projected reserve under three policies" height={200} yMin={0} yMax={w.totalCapacityL}
          series={[
            { name: 'Current policy', color: '#4cc3e8', values: f.points.map((x) => x.currentPolicyL), fill: true },
            { name: 'Optimised policy', color: '#6fd3a1', values: f.points.map((x) => x.optimizedPolicyL) },
            { name: 'Storm branch', color: '#d6b27a', values: f.points.map((x) => x.stormScenarioL), dashed: true },
          ]}
          x={f.points.map((x) => `${x.day}d`)} markers={markers} yFormat={(v) => `${Math.round(v / 1000)}k`} />
        <Legend items={[{ name: 'Current policy', color: '#4cc3e8' }, { name: 'Optimised policy', color: '#6fd3a1' }, { name: 'Storm branch', color: '#d6b27a', dashed: true }]} />
        <p className="note">
          Curves use the live mass-balance and are clamped to [0, capacity]; depletion is stated explicitly.
          Dry-day: current <b>{f.emptyAtDay.current ?? 'not within 14 d'}</b>, optimised <b>{f.emptyAtDay.optimized ?? 'not within 14 d'}</b>, storm <b>{f.emptyAtDay.storm ?? 'not within 14 d'}</b>.
          Optimised policy = ration ≤ {f.optimizedPolicy.rationLevelPct}%, reclaim ≥ {f.optimizedPolicy.stillsuitReclaimPct}%, cooling recycle ≥ {f.optimizedPolicy.coolingRecyclePct}%.
        </p>
      </Panel>

      <Panel title="Resupply network" kicker="Vaporator sites & tanker" accent="water">
        <ul className="sites">
          {w.sites.map((site) => (
            <li key={site.id}>
              <Meter value={site.cacheL} max={site.cacheCapacityL} tone="accent" label={site.name} right={`${n0(site.cacheL)} L cached · ${n0(site.productionLph)} L/h`} />
            </li>
          ))}
        </ul>
        {tanker && (
          <p className="note">
            <b>{tanker.callsign}</b>: {tanker.state}{tanker.mission ? ` → ${tanker.mission.targetName}` : ''}{tanker.cargoL ? ` carrying ${n0(tanker.cargoL)} L` : ''}.
            Dispatch priority rises as reserve falls ({n1(s.water.reservePct)}%); in emergency it takes precedence.
          </p>
        )}
      </Panel>

      <Panel title="Inputs from other engines" kicker="Cross-engine" accent="water">
        <ul className="xin">
          <li><Badge tone="warn">SPICE</Badge><span>Crawlers in service request <b>{n0(a.coolingDemandLph)}</b> L/h; optimiser plan needs {n0(s.optimization.optimalWaterUsedLph)} L/h.</span></li>
          <li><Badge tone="warn">SANDWORM</Badge><span>{s.hazard.locks.length} hazard-locked zone(s) are idle and draw no coolant.</span></li>
          <li><Badge tone="ok">ROUTES</Badge><span>Tanker resupply raised the reserve by {n0(s.events.filter((e) => e.type === 'WATER_RESUPPLIED').length)} delivery event(s) in the visible window.</span></li>
          <li><Badge tone="dim">LEDGER</Badge><span>{s.transactions.filter((t) => t.category === 'WATER_ALLOCATION').length} allocation decision(s) sealed in the audit chain.</span></li>
        </ul>
      </Panel>

      <Panel title="Water events" kicker="Event feed" accent="water" className="feed-panel wide">
        <EventFeed events={s.events} limit={24} filter={(e) => e.type.startsWith('WATER_')} empty="No water events yet. Try the drought scenario." />
      </Panel>
    </div>
  );
}
