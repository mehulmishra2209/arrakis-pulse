import { useEffect, useState } from 'react';
import type { OptimizationResult, SimulationState } from '@engine/types';
import { query } from '../api/client';
import { act } from '../store';
import { Legend, LineChart, StackBar } from '../ui/charts';
import { Badge, Btn, Chip, Meter, Panel, Slider, Stat, Switch } from '../ui/kit';
import { n0, n1, pct } from '../ui/format';
import { EventFeed } from '../ui/EventFeed';
import { ProvChip } from '../environmentUi';
import { SpiceField } from '../ui/heroes';

const LIM_COLOR = { WATER: '#4cc3e8', HAZARD: '#ff6b3d', STORM: '#d6b27a', TRANSPORT: '#6fd3a1', LOCK: '#c0392b', FAULT: '#a690ff' } as const;

export function Spice({ s }: { s: SimulationState }) {
  const cfg = s.optimizationConfig;
  const [draft, setDraft] = useState<typeof cfg | null>(null);
  const d = draft ?? cfg;
  const [preview, setPreview] = useState<OptimizationResult | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      query<OptimizationResult>('/api/spice/optimize', d).then(setPreview).catch(() => setPreview(null));
    }, 220);
    return () => clearTimeout(t);
  }, [d.totalHarvesters, d.waterBudgetLph, d.maxRiskCeiling, d.stormDrag, s.cycle % 4]);

  const e = s.economy;
  const loss = e.limiterLossKgHr;
  const lost = Object.values(loss).reduce((a, b) => a + b, 0);
  const f = s.yieldForecast;
  const lockedZones = s.zones.filter((z) => z.status === 'HAZARD_LOCK').length;
  const pendingPickups = s.fleet.units.filter((u) => u.mission?.kind === 'SPICE_HAUL' && u.mission.phase === 'OUTBOUND');
  const lastTrade = [...s.transactions].reverse().find((t) => t.category === 'SPICE_DELIVERY');

  return (
    <div className="grid-spice">
      <div className="stat-row">
        <Panel accent="spice"><Stat label="Live output" value={n0(s.spiceYieldKgHr)} unit=" kg/h" sub={`potential ${n0(e.potentialYieldKgHr)} kg/h`} /> <ProvChip p="SIMULATED" /></Panel>
        <Panel accent="spice"><Stat label="Efficiency" value={Math.round(e.productionEfficiency * 100)} unit="%" tone={e.productionEfficiency < 0.6 ? 'bad' : e.productionEfficiency < 0.85 ? 'warn' : 'ok'} sub={`${n0(lost)} kg/h lost to limiters`} /></Panel>
        <Panel accent="spice"><Stat label="Depot reserve" value={n0(s.spiceReserveKg)} unit=" kg" sub={`${n0(e.deliveredKgTotal)} kg delivered this run`} /> <ProvChip p="SIMULATED" /></Panel>
        <Panel accent="spice"><Stat label="Market price" value={n0(e.priceSolaris)} unit=" Sol/kg" sub={`scarcity index ${e.scarcityIndex.toFixed(2)}`} /> <ProvChip p="SIMULATED" /></Panel>
        <Panel accent="spice"><Stat label="Revenue" value={n0(e.revenueSolarisTotal)} unit=" Sol" sub="booked on physical delivery" /> <ProvChip p="SIMULATED" /></Panel>
        <Panel accent="spice"><Stat label="Field buffers" value={n0(e.fieldBufferKg)} unit=" kg" tone={e.fieldBufferKg / e.fieldBufferCapKg > 0.6 ? 'warn' : undefined} sub={`${pct(e.fieldBufferKg / e.fieldBufferCapKg)} of capacity awaiting haulers`} /></Panel>
      </div>

      <SpiceField s={s} />

      <Panel title="Extraction zones" kicker="Resource extraction" accent="spice" className="wide zones-panel">
        <div className="zone-grid">
          {s.zones.map((z) => {
            const ex = s.hazard.zoneExposure.find((x) => x.zoneId === z.id);
            const locked = z.status === 'HAZARD_LOCK';
            return (
              <article key={z.id} className={`zone-card ${locked ? 'locked' : ''}`}>
                <header>
                  <div><strong>{z.name}</strong><span>{z.sector} · richness {pct(z.richness)}</span></div>
                  <Badge tone={locked ? 'bad' : ex && ex.band !== 'CLEAR' ? 'warn' : 'ok'}>{locked ? 'HAZARD LOCK' : ex?.band ?? 'CLEAR'}</Badge>
                </header>
                <div className="zone-nums">
                  <Stat label="Crawlers" value={z.currentHarvesters} unit={`/${z.maxHarvesters}`} />
                  <Stat label="Live" value={n0(z.liveYieldKgHr)} unit=" kg/h" />
                  <Stat label="Efficiency" value={Math.round(z.efficiency * 100)} unit="%" tone={z.efficiency < 0.6 ? 'bad' : z.efficiency < 0.9 ? 'warn' : undefined} />
                </div>
                <Meter value={z.stockKg} max={1200} tone={z.stockKg > 1000 ? 'warn' : 'accent'} label="Field buffer" right={`${n0(z.stockKg)} kg`} marker={280} />
                <div className="chips">
                  {z.limiters.length === 0 ? <Chip tone="ok">unconstrained</Chip> : z.limiters.map((l) => <Chip key={l} tone={l === 'LOCK' ? 'bad' : 'warn'}>{l.toLowerCase()}</Chip>)}
                </div>
                <Btn small role="operator" variant={locked ? 'primary' : 'quiet'} onClick={() => act('POST', `/api/zones/${z.id}/lock`, { locked: !locked }, locked ? `${z.name} reopened` : `${z.name} locked`)}>
                  {locked ? 'Release lock' : 'Hazard lock'}
                </Btn>
              </article>
            );
          })}
        </div>
      </Panel>

      <Panel title="Yield forecast — next 12 cycles" kicker="Predictive analytics" accent="spice">
        <p className="note" data-testid="forecast-disclaimer"><ProvChip p="PREDICTED" /> Unvalidated simulation forecast: a model projection over simulated inputs, not an accuracy-validated prediction. It has not been tested against held-out data and carries no accuracy claim.</p>
        <LineChart
          ariaLabel="Expected spice yield forecast with confidence band"
          height={190}
          series={[
            { name: 'Expected', color: '#ffc46a', values: f.map((p) => p.expectedKgHr), fill: true },
            { name: 'Potential', color: '#8fa0c4', values: f.map(() => e.potentialYieldKgHr), dashed: true },
          ]}
          band={{ low: f.map((p) => p.lowKgHr), high: f.map((p) => p.highKgHr), color: '#ffc46a' }}
          x={f.map((p) => `+${p.tickOffset}`)}
          yMin={0}
        />
        <Legend items={[{ name: 'Expected kg/h', color: '#ffc46a' }, { name: 'Potential (no limiters)', color: '#8fa0c4', dashed: true }]} />
        <p className="note">
          Forecast scales live output by the projected cooling-water factor (reserve trend through the allocation curve) and the sandworm breach probability
          — now {f.length ? `${f[0].waterFactor.toFixed(2)}× water, ${pct(f[0].hazardLoss)} expected hazard loss` : 'n/a'}, at +12: {f.length ? `${f[12].waterFactor.toFixed(2)}× water, ${pct(f[12].hazardLoss)} loss` : 'n/a'}.
        </p>
      </Panel>

      <Panel title="Where output is going" kicker="Limiter attribution" accent="spice">
        <StackBar total={e.potentialYieldKgHr} parts={[
          { label: 'Delivered capacity', value: s.spiceYieldKgHr, color: '#ffc46a' },
          { label: 'Water', value: loss.water, color: LIM_COLOR.WATER },
          { label: 'Hazard', value: loss.hazard, color: LIM_COLOR.HAZARD },
          { label: 'Storm', value: loss.storm, color: LIM_COLOR.STORM },
          { label: 'Transport', value: loss.transport, color: LIM_COLOR.TRANSPORT },
          { label: 'Lock', value: loss.lock, color: LIM_COLOR.LOCK },
          { label: 'Fault', value: loss.fault, color: LIM_COLOR.FAULT },
        ]} />
        <p className="note">Losses are computed in sequence per zone, so each kg/h lost is attributed to exactly one cause.</p>
      </Panel>

      <Panel title="Crawler allocation optimizer" kicker="Resource optimisation" accent="spice" className="opt-panel">
        <div className="opt-grid">
          <div className="opt-controls">
            <Slider label="Crawlers in service" value={d.totalHarvesters} min={0} max={20} role="operator" onChange={(v) => setDraft({ ...d, totalHarvesters: v })} />
            <Slider label="Cooling water budget" value={d.waterBudgetLph} min={100} max={900} step={10} unit=" L/h" role="operator" onChange={(v) => setDraft({ ...d, waterBudgetLph: v })} />
            <Slider label="Seismic risk ceiling" value={d.maxRiskCeiling} min={20} max={140} role="operator" onChange={(v) => setDraft({ ...d, maxRiskCeiling: v })} />
            <Slider label="Storm drag assumption" value={d.stormDrag} min={0} max={0.5} step={0.01} role="operator" format={(v) => pct(v)} onChange={(v) => setDraft({ ...d, stormDrag: v })} />
            <div className="btn-row">
              <Btn variant="primary" role="operator" onClick={async () => { if (await act('POST', '/api/spice/apply', d, 'Crawler allocation applied')) setDraft(null); }}>Apply allocation</Btn>
              <Btn variant="quiet" disabled={!draft} onClick={() => setDraft(null)}>Revert</Btn>
            </div>
            <Switch on={s.autopilot} role="operator" label="Autopilot (rebalance when gain ≥ 6%)" hint="Applies the optimiser automatically, at most every 8 cycles" onChange={(v) => act('POST', '/api/spice/autopilot', { enabled: v }, v ? 'Autopilot engaged' : 'Autopilot off')} />
            <div className="btn-row">
              <Btn role="operator" onClick={() => act('POST', '/api/sandworm/recall', { recall: true }, 'Crawlers recalled')}>Recall all crawlers</Btn>
              <Btn role="operator" onClick={() => act('POST', '/api/sandworm/recall', { recall: false }, 'Crawlers redeployed')}>Redeploy</Btn>
            </div>
          </div>
          <div className="opt-result">
            <h4>Optimiser result <small>(under effective constraints: {n0(s.optimizationEffective.waterBudgetLph)} L/h granted, risk ≤ {n1(s.optimizationEffective.maxRiskCeiling)})</small></h4>
            {preview ? (
              <>
                <div className="opt-nums">
                  <Stat label="Optimal yield" value={n0(preview.optimalTotalYieldKgHr)} unit=" kg/h" />
                  <Stat label="vs naive" value={`${preview.yieldGainPct >= 0 ? '+' : ''}${n1(preview.yieldGainPct)}`} unit="%" tone={preview.yieldGainPct > 5 ? 'ok' : undefined} />
                  <Stat label="Cooling" value={n0(preview.optimalWaterUsedLph)} unit=" L/h" />
                  <Stat label="Risk score" value={n1(preview.optimalRiskScore)} />
                </div>
                <ul className="alloc">
                  {preview.allocations.map((a) => {
                    const z = s.zones.find((q) => q.id === a.zoneId)!;
                    return (
                      <li key={a.zoneId}>
                        <span>{z.name}</span>
                        <span className="cmp">{z.currentHarvesters} → <b>{a.optimalHarvesters}</b></span>
                        <Meter value={a.optimalHarvesters} max={z.maxHarvesters} height={6} />
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : <p className="empty">Computing…</p>}
          </div>
        </div>
      </Panel>

      <Panel title="Inputs from other engines" kicker="Cross-engine" accent="spice">
        <ul className="xin">
          <li><Badge tone="info">WATER</Badge><span>Cooling throttle <b>{Math.round(s.water.allocation.throttle * 100)}%</b> ({s.water.allocation.mode}); {n0(s.water.allocation.coolingGrantedLph)}/{n0(s.water.allocation.coolingDemandLph)} L/h granted. Costing <b>{n0(loss.water)}</b> kg/h.</span></li>
          <li><Badge tone="warn">SANDWORM</Badge><span>Threat {s.sandworm.threatLevel}; {lockedZones} zone(s) locked; risk ceiling tightened from {s.optimizationConfig.maxRiskCeiling} to <b>{n1(s.optimizationEffective.maxRiskCeiling)}</b>. Costing <b>{n0(loss.hazard + loss.lock)}</b> kg/h.</span></li>
          <li><Badge tone="ok">ROUTES</Badge><span>{pendingPickups.length} hauler(s) en route to pickups; buffers at {pct(e.fieldBufferKg / e.fieldBufferCapKg)}; transport limiter <b>{n0(loss.transport)}</b> kg/h.</span></li>
          <li><Badge tone="dim">LEDGER</Badge><span>{lastTrade ? <>Last delivery sealed as <b>{lastTrade.id}</b>: {n0(lastTrade.quantityKg)} kg, {lastTrade.status.toLowerCase()}.</> : 'No delivery sealed yet this run.'}</span></li>
        </ul>
      </Panel>

      <Panel title="Telemetry" kicker="Output & efficiency history" accent="spice">
        <LineChart ariaLabel="Spice yield and efficiency history" height={150}
          series={[{ name: 'Yield', color: '#ffc46a', values: s.telemetryHistory.map((t) => t.spiceYield), fill: true }]}
          x={s.telemetryHistory.map((t) => `C${t.cycle}`)} yMin={0} />
        <Legend items={[{ name: 'Live yield kg/h', color: '#ffc46a' }]} />
      </Panel>

      <Panel title="Spice & hazard events" kicker="Event feed" accent="spice" className="feed-panel">
        <EventFeed events={s.events} limit={24} filter={(ev) => ev.source === 'spice' || ev.type.startsWith('FLEET_DELIVERED')} empty="No spice events yet." />
      </Panel>
    </div>
  );
}
