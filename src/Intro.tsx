import { useEffect, useRef, useState } from 'react';
import { markIntroSeen } from './prefs';
import { useApp } from './store';

type Step = { label: string; detail: string; state: 'wait' | 'ok' | 'warn' | 'bad' };

/**
 * Cinematic opening. The boot checklist is NOT scripted: each line resolves from the real
 * connection, role, ledger audit and engine health that the server reports.
 */
export function Intro() {
  const { state: s, connection, role } = useApp();
  const [shown, setShown] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);

  const eng = (id: string) => s?.metrics.engineHealth.find((e) => e.engine === id);
  const engStep = (id: string, label: string): Step => {
    const h = eng(id);
    return h ? { label, detail: `${h.status} · ${h.note}`, state: h.status === 'NOMINAL' ? 'ok' : h.status === 'DEGRADED' ? 'warn' : 'bad' } : { label, detail: 'awaiting telemetry', state: 'wait' };
  };
  const steps: Step[] = [
    { label: 'Uplink to Arrakis command server', detail: connection === 'live' ? 'live stream established' : connection === 'denied' ? 'access key required to read state' : connection === 'offline' ? 'no signal, retrying…' : 'connecting…', state: connection === 'live' ? 'ok' : connection === 'connecting' ? 'wait' : 'bad' },
    { label: 'Operator authority', detail: role ? `${role} access` : 'resolving…', state: role ? 'ok' : 'wait' },
    { label: 'Ledger verification', detail: s ? (s.audit.chainIntact ? `${s.audit.totalTransactions} blocks, chain intact, head anchored` : `FAILED at block #${s.audit.brokenAtIndex}`) : 'awaiting audit', state: !s ? 'wait' : s.audit.chainIntact ? 'ok' : 'bad' },
    engStep('spice', 'Spice economy engine'),
    engStep('sandworm', 'Sandworm threat engine'),
    engStep('water', 'Water intelligence engine'),
    engStep('security', 'Ledger security engine'),
    engStep('pathfinding', 'Route command engine'),
    { label: 'Simulation clock', detail: s ? `Sol ${s.sol} · tick ${s.clock.tick} · ${s.running ? `running ${s.speedMultiplier}×` : 'paused'}` : 'awaiting clock', state: s ? 'ok' : 'wait' },
  ];

  useEffect(() => {
    const t = setInterval(() => setShown((n) => Math.min(steps.length, n + 1)), 420);
    return () => clearInterval(t);
  }, [steps.length]);

  const ready = connection === 'live' && !!s;
  const enter = () => {
    if (leaving) return;
    setLeaving(true);
    setTimeout(markIntroSeen, 750);
  };
  useEffect(() => { btn.current?.focus(); }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && ready)) { e.preventDefault(); enter(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  return (
    <div className={`intro ${leaving ? 'leaving' : ''}`} role="dialog" aria-modal="true" aria-label="Arrakis Pulse opening sequence">
      <div className="intro-planet" aria-hidden />
      {[{ s: 'min(46vmin, 380px)', t: '90s', d: '14 10', o: 0.3, r: 1 }, { s: 'min(64vmin, 540px)', t: '140s', d: '2 9', o: 0.24, r: -1 }, { s: 'min(86vmin, 720px)', t: '210s', d: '14 10', o: 0.18, r: 1 }].map((r, i) => (
        <svg key={i} className="intro-ring" style={{ ['--s' as string]: r.s, ['--t' as string]: r.t, animationDirection: r.r < 0 ? 'reverse' : 'normal' }} viewBox="0 0 100 100" aria-hidden>
          <circle cx="50" cy="50" r="49" fill="none" stroke="#e8c88a" strokeOpacity={r.o} strokeDasharray={r.d.split(' ').map((n) => Number(n) / 6).join(' ')} strokeWidth="0.35" />
        </svg>
      ))}
      <div className="intro-body">
        <span className="kicker">The Spice &amp; Sand Protocol</span>
        <h1>ARRAKIS<b>PULSE</b></h1>
        <p className="intro-sub">Five engines. One civilisation. Command it.</p>
        <ol className="boot" aria-live="polite">
          {steps.slice(0, shown).map((st) => (
            <li key={st.label} className={`bs-${st.state}`}>
              <span className="bs-mark" aria-hidden>{st.state === 'ok' ? '✔' : st.state === 'warn' ? '▲' : st.state === 'bad' ? '✖' : '…'}</span>
              <span className="bs-label">{st.label}</span>
              <span className="bs-detail">{st.detail}</span>
            </li>
          ))}
        </ol>
        <div className="intro-actions">
          <button ref={btn} type="button" className="btn v-primary intro-go" onClick={enter} disabled={!ready && connection !== 'denied'} title={ready ? 'Enter the command centre (Enter)' : 'Waiting for the server'}>
            {ready ? 'Enter command centre' : connection === 'denied' ? 'Continue (access needed)' : 'Awaiting uplink…'}
          </button>
          <button type="button" className="link" onClick={enter}>Skip intro (Esc)</button>
        </div>
      </div>
    </div>
  );
}
