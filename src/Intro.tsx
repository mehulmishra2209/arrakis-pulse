import { useEffect, useRef, useState, type FormEvent } from 'react';
import { clearOperator, getOperator, OPERATOR_MAX, setOperator, takeRecoveryNotice, useOperator } from './operator';
import { markIntroSeen } from './prefs';
import { useApp } from './store';

type Step = { label: string; detail: string; state: 'wait' | 'ok' | 'warn' | 'bad' };

type Stage = 'awaken' | 'title' | 'mission' | 'identify' | 'welcome' | 'boot';
const MISSION = [
  'Arrakis is a hostile world. Resources are scarce, threats are unpredictable, and survival depends on decisions made in time.',
  'This system exists to coordinate five things:',
];
const PILLARS = ['Environmental threat intelligence', 'Water resource management', 'Spice extraction optimisation', 'Navigation and route intelligence', 'Transaction security'];
const prefersReduced = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Cinematic opening: awakening, title, mission, operator identification, welcome, then the live boot checklist.
 * The boot checklist is NOT scripted: each line resolves from the real connection, role, ledger audit and engine health
 * that the server reports. The operator name is a display name only; it grants no access.
 */
export function Intro() {
  const { state: s, connection, role } = useApp();
  const operator = useOperator();
  const reduced = useRef(prefersReduced()).current;
  const [stage, setStage] = useState<Stage>(reduced ? 'mission' : 'awaken');
  const [leaving, setLeaving] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [notice] = useState(() => (takeRecoveryNotice() ? 'The stored operator identity was not valid and has been cleared. Please identify yourself again.' : ''));
  const [fresh, setFresh] = useState(false); // name typed in this sequence (Welcome) vs remembered from before (Welcome back)
  const [shown, setShown] = useState(0);
  const btn = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const afterScenes: Stage = operator ? 'welcome' : 'identify';
  const skipScenes = () => setStage((st) => (st === 'awaken' || st === 'title' || st === 'mission' ? afterScenes : st === 'welcome' ? 'boot' : st));

  // Scenes advance by themselves (never in reduced-motion, where the person advances) and can always be skipped.
  useEffect(() => {
    if (reduced) return;
    const ms = { awaken: 2800, title: 4200, mission: 8200, welcome: 2800 } as const;
    const next: Partial<Record<Stage, Stage>> = { awaken: 'title', title: 'mission', mission: afterScenes, welcome: 'boot' };
    if (!(stage in ms)) return;
    const t = setTimeout(() => setStage(next[stage]!), ms[stage as keyof typeof ms]);
    return () => clearTimeout(t);
  }, [stage, reduced, afterScenes]);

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
    if (stage !== 'boot') return;
    setShown(0);
    const t = setInterval(() => setShown((n) => Math.min(steps.length, n + 1)), reduced ? 60 : 420);
    return () => clearInterval(t);
  }, [stage, steps.length, reduced]);

  const ready = connection === 'live' && !!s;
  const enter = () => {
    if (leaving || !getOperator()) return; // never enters the application without a valid operator name
    setLeaving(true);
    setTimeout(markIntroSeen, 750);
  };
  useEffect(() => { if (stage === 'boot') btn.current?.focus(); if (stage === 'identify') input.current?.focus(); }, [stage]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // Esc leaves the intro only for an identified operator. Without a valid name it just skips the scenes: onboarding itself cannot be skipped.
      if (e.key === 'Escape') { e.preventDefault(); if (operator) enter(); else skipScenes(); return; }
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'BUTTON' || el.tagName === 'A')) return;
      if ((e.key === 'Enter' || e.key === ' ') && (stage === 'awaken' || stage === 'title' || stage === 'mission' || stage === 'welcome')) { e.preventDefault(); skipScenes(); }
      else if (e.key === 'Enter' && stage === 'boot' && ready) { e.preventDefault(); enter(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  useEffect(() => { if (!operator && (stage === 'welcome' || stage === 'boot')) setStage('identify'); }, [operator, stage]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const c = setOperator(draft);
    if (!c.ok) { setError(c.error); input.current?.focus(); return; }
    setError('');
    setFresh(true);
    setStage('welcome');
  };
  const changeIdentity = () => { clearOperator(); setFresh(false); setDraft(''); setError(''); setStage('identify'); };
  const sceneActive = stage === 'awaken' || stage === 'title' || stage === 'mission';

  return (
    <div className={`intro stage-${stage} ${leaving ? 'leaving' : ''}`} role="dialog" aria-modal="true" aria-label="Arrakis Pulse opening sequence">
      <div className="intro-planet" aria-hidden />
      <div className="intro-dust" aria-hidden />
      {[{ s: 'min(46vmin, 380px)', t: '90s', d: '14 10', o: 0.3, r: 1 }, { s: 'min(64vmin, 540px)', t: '140s', d: '2 9', o: 0.24, r: -1 }, { s: 'min(86vmin, 720px)', t: '210s', d: '14 10', o: 0.18, r: 1 }].map((r, i) => (
        <svg key={i} className="intro-ring" style={{ ['--s' as string]: r.s, ['--t' as string]: r.t, animationDirection: r.r < 0 ? 'reverse' : 'normal' }} viewBox="0 0 100 100" aria-hidden>
          <circle cx="50" cy="50" r="49" fill="none" stroke="#e8c88a" strokeOpacity={r.o} strokeDasharray={r.d.split(' ').map((n) => Number(n) / 6).join(' ')} strokeWidth="0.35" />
        </svg>
      ))}

      {stage === 'awaken' && (
        <div className="intro-body scene" key="awaken"><p className="scene-line awaken-line">A world of sand.<br />A civilisation that cannot look away.</p></div>
      )}

      {stage === 'title' && (
        <div className="intro-body scene" key="title">
          <span className="kicker title-kicker">The Spice &amp; Sand Protocol</span>
          <h1 className="mega" aria-label="ARRAKIS PULSE"><span className="mega-a">ARRAKIS</span><span className="mega-b">PULSE</span></h1>
          <p className="intro-sub title-sub">Five engines. One civilisation. Command it.</p>
        </div>
      )}

      {stage === 'mission' && (
        <div className="intro-body scene mission" key="mission">
          <h2 className="mission-title">The mission</h2>
          <p className="scene-line m1">{MISSION[0]}</p>
          <p className="scene-line m2">{MISSION[1]}</p>
          <ul className="pillars">{PILLARS.map((p, i) => <li key={p} style={{ ['--i' as string]: i }}><b aria-hidden>{String(i + 1).padStart(2, '0')}</b>{p}</li>)}</ul>
        </div>
      )}

      {stage === 'identify' && (
        <form className="intro-body scene identify" key="identify" onSubmit={submit} noValidate>
          <h2 className="id-title">Identify yourself, operator.</h2>
          <label htmlFor="op-name" className="id-label">Operator name</label>
          <input id="op-name" ref={input} className="id-input" value={draft} maxLength={OPERATOR_MAX} autoComplete="nickname" autoCapitalize="words" spellCheck={false}
            placeholder="Your name" aria-invalid={!!error} aria-describedby="op-help op-err" onChange={(e) => { setDraft(e.target.value); if (error) setError(''); }} />
          <p id="op-help" className="id-help">Letters, spaces, hyphens and apostrophes. This is a display name for the console, not a login: it does not grant access.</p>
          {notice && <p className="id-notice" role="status">{notice}</p>}
          <p id="op-err" className="id-err" role="alert">{error}</p>
          <div className="intro-actions">
            <button type="submit" className="btn v-primary intro-go id-go">Confirm identity</button>
          </div>
        </form>
      )}

      {stage === 'welcome' && (
        <div className="intro-body scene welcome" key="welcome" aria-live="polite">
          <p className="welcome-line">{operator ? <>Welcome{fresh ? '' : ' back'}, <b className="welcome-name">{operator}</b>.</> : 'Welcome, operator.'}</p>
          <p className="init-line">Arrakis intelligence system initialising…</p>
          <div className="intro-actions"><button type="button" className="link" onClick={changeIdentity}>Not you? Change identity</button></div>
        </div>
      )}

      {stage === 'boot' && (
        <div className="intro-body" key="boot">
          <span className="kicker">The Spice &amp; Sand Protocol</span>
          <h1>ARRAKIS<b>PULSE</b></h1>
          <p className="intro-sub">{operator ? <>Operator <b className="op-inline">{operator}</b> · Five engines. One civilisation.</> : 'Five engines. One civilisation. Command it.'}</p>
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
            <button type="button" className="link" onClick={changeIdentity}>{operator ? 'Change identity' : 'Identify yourself'}</button>
            <button type="button" className="link" onClick={enter}>Skip intro (Esc)</button>
          </div>
        </div>
      )}

      {stage !== 'boot' && (
        <div className="intro-skip">
          {sceneActive && <button type="button" className="link" onClick={skipScenes}>Skip scenes ›</button>}
          {operator && <button type="button" className="link" onClick={enter}>Skip intro (Esc)</button>}
        </div>
      )}
    </div>
  );
}
