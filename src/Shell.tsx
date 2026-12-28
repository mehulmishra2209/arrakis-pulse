import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ModuleId, ScenarioPreset, SimulationState } from '@engine/types';
import { act, setAccessToken, toast, useApp } from './store';
import { OPERATOR_MAX, setOperator, useOperator } from './operator';
import { bypassActive } from './onboarding';
import { MODULES } from './nav';
import { Badge, Btn, Segmented, Slider } from './ui/kit';
import { simClock, simDate, title } from './ui/format';

export const SCENARIOS: Array<{ id: ScenarioPreset; label: string; blurb: string }> = [
  { id: 'nominal', label: 'Nominal Operations', blurb: 'Baseline desert activity. Patrolling worms, steady convoys.' },
  { id: 'worm_incursion', label: 'Worm Incursion', blurb: 'A Shai-Hulud homes on one zone. Watch lock, divert, reallocate and audit unfold across all engines.' },
  { id: 'drought', label: 'Cistern Breach / Drought', blurb: 'Seepage and vaporator collapse drain the reservoirs; cooling is throttled and spice output falls.' },
  { id: 'coriolis_storm', label: 'Coriolis Storm', blurb: 'Moving storm front adds drag, hides worm sign and rewrites route costs.' },
  { id: 'harvester_fault', label: 'Crawler Fault', blurb: 'A crawler goes loud and unstable, raising seismic signature.' },
  { id: 'siphon_attack', label: 'Siphon Attack', blurb: 'Rogue manifests enter the ledger stream; the security engine must flag them.' },
];

const MODULE_ENGINE: Partial<Record<ModuleId, string>> = { spice: 'spice', sandworm: 'sandworm', water: 'water', security: 'security', pathfinding: 'pathfinding' };

export function Rail({ module, go }: { module: ModuleId; go: (m: ModuleId) => void }) {
  const { state } = useApp();
  const badge = (id: ModuleId) => state?.alerts.filter((a) => !a.acknowledged && a.module === id && a.severity !== 'INFO').length ?? 0;
  const status = (id: ModuleId) => {
    const h = state?.metrics.engineHealth;
    if (!h) return 'wait';
    const pick = id === 'overview' ? h : h.filter((e) => e.engine === MODULE_ENGINE[id]);
    return pick.some((e) => e.status === 'CRITICAL') ? 'critical' : pick.some((e) => e.status === 'DEGRADED') ? 'degraded' : 'nominal';
  };
  return (
    <nav className="rail" aria-label="Engine modules">
      <div className="brand">
        <span className="brand-mark" aria-hidden>
          <svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="17" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M5 25c6-7 10-7 15-2s9 4 15-3" fill="none" stroke="currentColor" strokeWidth="1.6" /><circle cx="27" cy="12" r="3.2" fill="currentColor" /></svg>
        </span>
        <span className="brand-name">ARRAKIS<b>PULSE</b></span>
      </div>
      <ul>
        {MODULES.map((m, i) => (
          <li key={m.id}>
            <button className={`rail-btn ${module === m.id ? 'on' : ''} acc-${accentOf(m.id)}`} onClick={() => go(m.id)} aria-current={module === m.id ? 'page' : undefined} title={`${m.blurb} (key ${i + 1})`}>
              <span className={`rail-led st-${status(m.id)}`} aria-label={`${m.short} status ${status(m.id)}`} />
              <span className="glyph" aria-hidden>{m.glyph}</span>
              <span className="rail-label">{m.short}</span>
              <kbd aria-hidden>{i + 1}</kbd>
              {badge(m.id) > 0 && <span className="rail-badge">{badge(m.id)}</span>}
            </button>
          </li>
        ))}
      </ul>
      <div className="rail-foot">Spice &amp; Sand Protocol</div>
    </nav>
  );
}

export function accentOf(id: ModuleId) {
  return ({ overview: 'core', spice: 'spice', sandworm: 'worm', water: 'water', security: 'sec', pathfinding: 'path' } as const)[id];
}

export function TopBar(props: { onScenario: () => void; onAccess: () => void; onAlerts: () => void; onOperator?: () => void; module: ModuleId; extra?: ReactNode }) {
  const { state: s, role, connection } = useApp();
  const operator = useOperator();
  const [confirmReset, setConfirmReset] = useState(false);
  useEffect(() => {
    if (!confirmReset) return;
    const t = setTimeout(() => setConfirmReset(false), 3500);
    return () => clearTimeout(t);
  }, [confirmReset]);
  if (!s) return <header className="topbar" />;
  const unacked = s.alerts.filter((a) => !a.acknowledged && a.severity !== 'INFO').length;
  const crit = s.metrics.unacknowledgedCritical;
  const mod = MODULES.find((m) => m.id === props.module)!;
  const started = s.clock.tick > 0;
  return (
    <header className="topbar">
      <div className="top-title">
        <span className="kicker">{mod.blurb}</span>
        <h1>{mod.label}</h1>
      </div>

      <div className="top-clock" aria-live="off">
        <span className={`live-dot ${connection}`} title={`Connection: ${connection}`} />
        <div>
          <strong>SOL {s.sol}</strong>
          <span>{simDate(s.timestamp)} · {simClock(s.timestamp)} Z</span>
        </div>
        <div><strong>T+{s.clock.tick}</strong><span>cycle {s.cycle}</span></div>
      </div>

      <div className="top-controls" role="group" aria-label="Simulation controls">
        {s.running ? (
          <Btn variant="primary" role="operator" onClick={() => act('POST', '/api/sim/pause', undefined, 'Simulation paused')}>❚❚ Pause</Btn>
        ) : (
          <Btn variant="primary" role="operator" onClick={() => act('POST', started ? '/api/sim/resume' : '/api/sim/start', undefined, started ? 'Simulation resumed' : 'Simulation started')}>
            ▶ {started ? 'Resume' : 'Start'}
          </Btn>
        )}
        <Btn role="operator" disabled={s.running} title={s.running ? 'Pause to single-step' : 'Advance one tick'} onClick={() => act('POST', '/api/sim/step')}>⏭ Step</Btn>
        <Segmented
          label="Simulation speed"
          role="operator"
          value={s.speedMultiplier}
          options={[{ value: 1, label: '1×' }, { value: 2, label: '2×' }, { value: 4, label: '4×' }]}
          onChange={(v) => act('POST', '/api/sim/speed', { speedMultiplier: v })}
        />
        <Btn
          role="admin"
          variant={confirmReset ? 'danger' : 'ghost'}
          onClick={() => {
            if (!confirmReset) return setConfirmReset(true);
            setConfirmReset(false);
            void act('POST', '/api/sim/reset', undefined, 'Simulation reset to baseline');
          }}
        >
          {confirmReset ? 'Confirm reset?' : '↺ Reset'}
        </Btn>
      </div>
      {role !== 'operator' && role !== 'admin' && (
        <p className="ro-hint" role="note">Read-only: the simulation controls need an operator key. Use the access button (top right) to enter one.</p>
      )}

      <div className="top-right">
        {props.extra}
        {props.onOperator && (
          <button type="button" className="op-btn" onClick={props.onOperator} title={operator ? 'Change operator identity' : bypassActive() ? 'Onboarding was bypassed for testing; set a name' : 'Identify yourself'}>
            <span className="kicker">Operator</span>
            <strong>{operator ?? (bypassActive() ? 'Test mode' : 'Identify')}</strong>
          </button>
        )}
        <button className="scn-btn" onClick={props.onScenario} title="Configure scenario">
          <span className="kicker">Scenario</span>
          <strong>{title(s.scenario)}</strong>
        </button>
        <button className={`bell ${crit > 0 ? 'crit' : unacked > 0 ? 'warn' : ''}`} onClick={props.onAlerts} aria-label={`Alerts: ${unacked} open`}>
          <span aria-hidden>⚠</span>
          {unacked > 0 && <b>{unacked}</b>}
        </button>
        <button className="access-btn" onClick={props.onAccess}>
          <span className={`role-dot r-${role ?? 'none'}`} />
          {role ? role : 'no access'}
        </button>
      </div>
    </header>
  );
}

export function Modal(props: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const onClose = useRef(props.onClose);
  onClose.current = props.onClose;
  // Focus the dialog once, on open. (Depending on `props` here re-ran this on every render and stole focus from
  // the key field after each keystroke.) Prefer the first input so the key can be typed or pasted immediately.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('input, select, textarea');
    (first ?? ref.current)?.focus();
    // Give focus back to whatever opened the dialog (keyboard users otherwise land at the top of the page).
    return () => { if (opener && document.contains(opener)) opener.focus(); };
  }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return onClose.current();
      if (e.key !== 'Tab' || !ref.current) return;
      // Keep Tab inside the dialog while it is open.
      const f = [...ref.current.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((x) => !(x as HTMLButtonElement).disabled && x.offsetParent !== null);
      if (f.length === 0) { e.preventDefault(); ref.current.focus(); return; }
      const a = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (a === f[0] || a === ref.current)) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && a === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className={`modal ${props.wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={props.title} tabIndex={-1} ref={ref}>
        <header><h2>{props.title}</h2><button className="x" onClick={props.onClose} aria-label="Close">✕</button></header>
        {props.children}
      </div>
    </div>
  );
}

export function ScenarioDialog({ onClose }: { onClose: () => void }) {
  const { state: s } = useApp();
  const [pick, setPick] = useState<ScenarioPreset>(s?.scenario ?? 'nominal');
  const [cfg, setCfg] = useState(s?.scenarioConfig);
  if (!s || !cfg) return null;
  const apply = async () => {
    const r = await act('POST', '/api/sim/scenario', { scenario: pick, config: cfg }, `Scenario: ${title(pick)}`);
    if (r !== null) onClose();
  };
  return (
    <Modal title="Scenario configuration" onClose={onClose} wide>
      <div className="scn-grid">
        {SCENARIOS.map((sc) => (
          <button key={sc.id} className={`scn-card ${pick === sc.id ? 'on' : ''}`} onClick={() => setPick(sc.id)} aria-pressed={pick === sc.id}>
            <strong>{sc.label}</strong><span>{sc.blurb}</span>
            {s.scenario === sc.id && <Badge tone="info">active</Badge>}
          </button>
        ))}
      </div>
      <div className="scn-params">
        <Slider label="Storm intensity (yield drag)" value={cfg.stormIntensity} min={0.05} max={0.6} step={0.01} role="operator" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => setCfg({ ...cfg, stormIntensity: v })} />
        <Slider label="Worm aggression" value={cfg.wormAggression} min={0.6} max={2} step={0.05} role="operator" format={(v) => `${v.toFixed(2)}×`} onChange={(v) => setCfg({ ...cfg, wormAggression: v })} />
        <Slider label="Vaporator efficiency (drought)" value={cfg.vaporatorEfficiency} min={0.1} max={1} step={0.05} role="operator" format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => setCfg({ ...cfg, vaporatorEfficiency: v })} />
        <label className="field">
          <span>Incursion target zone</span>
          <select value={cfg.incursionZoneId} disabled={false} onChange={(e) => setCfg({ ...cfg, incursionZoneId: e.target.value })}>
            {s.zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
          </select>
        </label>
      </div>
      <footer className="modal-foot">
        <Btn variant="quiet" onClick={onClose}>Cancel</Btn>
        <Btn variant="primary" role="operator" onClick={apply}>Apply scenario</Btn>
      </footer>
    </Modal>
  );
}

export function OperatorDialog({ onClose }: { onClose: () => void }) {
  const operator = useOperator();
  const [val, setVal] = useState(operator ?? '');
  const [error, setError] = useState('');
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const c = setOperator(val);
    if (!c.ok) { setError(c.error); return; }
    toast('ok', `Operator identity set to ${c.name}.`);
    onClose();
  };
  return (
    <Modal title="Operator identity" onClose={onClose}>
      <p className="modal-copy dim">Letters, spaces, hyphens and apostrophes. A display name for this console, not a login: authority comes only from the access key and its role.</p>
      <form className="op-form" onSubmit={submit} noValidate>
        <label className="field">
          <span>Operator name</span>
          <input className="id-input" value={val} maxLength={OPERATOR_MAX} autoFocus autoComplete="nickname" spellCheck={false} aria-invalid={!!error} aria-describedby="op-dlg-err"
            onChange={(e) => { setVal(e.target.value); if (error) setError(''); }} />
        </label>
        <p id="op-dlg-err" className="id-err" role="alert">{error}</p>
        <div className="modal-actions">
          <button type="submit" className="btn v-primary">Save identity</button>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}

export function AccessDialog({ onClose }: { onClose: () => void }) {
  const { role, hasToken, connection } = useApp();
  const [val, setVal] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const key = val.trim();
    if (!key || busy) return;
    setBusy(true); setError(null);
    const r = await setAccessToken(key);
    setBusy(false);
    if (!r.ok) { setError(r.error ?? 'Authentication failed.'); return; }
    setVal('');
    toast(r.error ? 'error' : 'ok', r.error ?? `Authenticated as ${r.role}.`);
    onClose();
  };
  return (
    <Modal title="Access" onClose={onClose}>
      <p className="modal-copy">
        Current role: <Badge tone={role === 'admin' ? 'bad' : role === 'operator' ? 'ok' : 'dim'}>{role ?? 'none'}</Badge>
        {' '}· stream: <Badge tone={connection === 'live' ? 'ok' : 'warn'}>{connection}</Badge>
      </p>
      <p className="modal-copy dim">
        Viewing is open. Operator keys control the simulation; the admin key additionally unlocks the red-team ledger controls. Keys are held for this browser tab only and are never written to disk by the client.
      </p>
      <p className="modal-copy dim">
        Running locally in development? Run <code>npm run keys</code> in the project folder to print your operator key and a one-click sign-in link. In production, use the operator key your administrator configured on the server.
      </p>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="access-form">
        <label className="field">
          <span>Access key</span>
          <input type="password" value={val} onChange={(e) => { setVal(e.target.value); setError(null); }} autoComplete="off" spellCheck={false} placeholder="Paste operator or admin key" aria-invalid={!!error} />
        </label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <Btn variant="primary" type="submit" disabled={busy || !val.trim()}>{busy ? 'Verifying…' : 'Authenticate'}</Btn>
      </form>
      {hasToken && <Btn variant="quiet" onClick={() => void setAccessToken(null).then(onClose)}>Sign out</Btn>}
    </Modal>
  );
}

export function AlertDrawer({ onClose, goTo }: { onClose: () => void; goTo: (m: ModuleId) => void }) {
  const { state: s } = useApp();
  if (!s) return null;
  const open = s.alerts.filter((a) => !a.acknowledged);
  return (
    <Modal title={`Alerts (${open.length} open)`} onClose={onClose} wide>
      <div className="alert-tools">
        <Btn role="operator" disabled={open.length === 0} onClick={() => act('POST', '/api/alerts/ack-all', undefined, 'All alerts acknowledged')}>Acknowledge all</Btn>
      </div>
      <AlertList alerts={s.alerts} goTo={(m) => { goTo(m); onClose(); }} />
    </Modal>
  );
}

export function AlertList({ alerts, goTo, limit }: { alerts: SimulationState['alerts']; goTo: (m: ModuleId) => void; limit?: number }) {
  const list = (limit ? alerts.slice(0, limit) : alerts);
  if (list.length === 0) return <p className="empty">No alerts. All engines nominal.</p>;
  return (
    <ul className="alerts">
      {list.map((a) => (
        <li key={a.id} className={`alert sev-${a.severity.toLowerCase()} ${a.acknowledged ? 'acked' : ''}`}>
          <div className="alert-main">
            <strong>{a.title}</strong>
            <span>{a.detail}</span>
            <em>T+{a.tick} · {a.module}{a.eventSeq ? ` · event #${a.eventSeq}` : ''}</em>
          </div>
          <div className="alert-act">
            <Btn small variant="quiet" onClick={() => goTo(a.module)}>Open</Btn>
            {!a.acknowledged && <Btn small role="operator" onClick={() => act('POST', '/api/alerts/ack', { alertId: a.id })}>Ack</Btn>}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function ConnectionBanner({ onAccess }: { onAccess?: () => void } = {}) {
  const { connection, state, role } = useApp();
  if (connection === 'denied') return <div className="banner bad" role="alert">The server requires an access key to read state. {onAccess && <button type="button" className="banner-link" onClick={onAccess}>Enter key</button>}</div>;
  if (connection === 'offline' || (connection === 'connecting' && !state))
    return <div className="banner bad" role="alert">{state ? 'Connection to the Arrakis Pulse server lost. Showing the last known state; reconnecting…' : 'Connecting to the Arrakis Pulse server…'}</div>;
  if (state && !role) return null;
  if (role === 'viewer') return <div className="banner info">Read-only view. Enter an operator key to run the simulation. {onAccess && <button type="button" className="banner-link" onClick={onAccess}>Enter key</button>}</div>;
  return null;
}

export function Toasts() {
  const { toasts } = useApp();
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.text}</div>)}
    </div>
  );
}
