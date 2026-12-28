import { useEffect, useRef, useState } from 'react';
import { Environment } from './environments/Environment';
import { FpsGuard } from './environments/FpsGuard';
import { Intro } from './Intro';
import { OnboardingBoundary } from './OnboardingBoundary';
import { useOperator } from './operator';
import { bypassActive } from './onboarding';
import { MODULES, useModule } from './nav';
import { Overview } from './modules/Overview';
import { Pathfinding } from './modules/Pathfinding';
import { Sandworm } from './modules/Sandworm';
import { Security } from './modules/Security';
import { Spice } from './modules/Spice';
import { Water } from './modules/Water';
import { effectiveScene, replayIntro, setScenePref, usePrefs } from './prefs';
import { SceneDock } from './SceneDock';
import { LiveBadge, LiveDialog } from './liveEnv';
import { AccessDialog, AlertDrawer, ConnectionBanner, OperatorDialog, Rail, ScenarioDialog, Toasts, TopBar, accentOf } from './Shell';
import { start, useApp } from './store';

type Dialog = 'scenario' | 'access' | 'alerts' | 'live' | 'operator' | null;
const FALLBACK_TIME = '2026-12-11T14:00:00.000Z';

export default function App() {
  const { state: s } = useApp();
  const prefs = usePrefs();
  const [module, go] = useModule();
  const [dialog, setDialog] = useState<Dialog>(null);
  const operator = useOperator();
  // If the identity disappears while the app is open (another tab cleared it, or it was reset), return to the name screen: never an unidentified dashboard.
  const hadOperator = useRef(operator !== null);
  useEffect(() => {
    if (hadOperator.current && operator === null && !bypassActive()) replayIntro();
    hadOperator.current = operator !== null;
  }, [operator]);
  useEffect(() => start(), []);
  useEffect(() => { document.title = `${MODULES.find((m) => m.id === module)?.label ?? 'Command'} · ARRAKIS PULSE`; }, [module]);

  const mod = MODULES.find((m) => m.id === module)!;
  // The opening sequence plays over the galaxy; afterwards the scene follows the module (or the user's choice).
  const env = prefs.introSeen ? effectiveScene(prefs.scene, mod.env) : 'galaxy';
  const storm = s?.scenario === 'coriolis_storm';

  // Hotkeys: 1-6 modules, A/D/M/G scene. Ignored while typing or when a dialog is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey || dialog || !prefs.introSeen) return;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      const n = Number(e.key);
      if (n >= 1 && n <= MODULES.length) return go(MODULES[n - 1].id);
      const scene = ({ a: 'auto', d: 'desert', m: 'mountain', g: 'galaxy' } as const)[e.key.toLowerCase() as 'a'];
      if (scene) setScenePref(scene);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialog, go, prefs.introSeen]);

  return (
    <div className={`app acc-${accentOf(module)}`} data-module={module} data-scene={env} data-fx={prefs.fx} data-alarm={(s?.metrics.unacknowledgedCritical ?? 0) > 0 ? '1' : '0'}>
      <a className="skip-link" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Skip to main content</a>
      <Environment env={env} fx={prefs.introSeen ? prefs.fx : 'lite'} timeIso={s?.timestamp ?? FALLBACK_TIME} tick={s?.clock.tick ?? 0} storm={!!storm} stormIntensity={s?.scenarioConfig.stormIntensity ?? 0.3} alarm={(s?.metrics.unacknowledgedCritical ?? 0) > 0} />
      <div className="identity" aria-hidden data-identity={module} />
      <FpsGuard active={prefs.fx === 'full' && prefs.introSeen} sceneKey={env} />
      <Rail module={module} go={go} />
      <div className="main-col">
        <TopBar module={module} extra={<LiveBadge onClick={() => setDialog('live')} />} onScenario={() => setDialog('scenario')} onAccess={() => setDialog('access')} onAlerts={() => setDialog('alerts')} onOperator={() => setDialog('operator')} />
        <ConnectionBanner onAccess={() => setDialog('access')} />
        {!s ? (
          <div className="splash"><div className="splash-ring" /><p>Establishing uplink to Arrakis…</p></div>
        ) : (
          <main key={module} className="stage" id="main" tabIndex={-1} aria-label={mod.label}>
            <div className="warp" aria-hidden />
            {module === 'overview' && <Overview s={s} go={go} />}
            {module === 'spice' && <Spice s={s} />}
            {module === 'sandworm' && <Sandworm s={s} />}
            {module === 'water' && <Water s={s} />}
            {module === 'security' && <Security s={s} />}
            {module === 'pathfinding' && <Pathfinding s={s} />}
          </main>
        )}
      </div>
      <SceneDock s={s} moduleEnv={mod.env} shown={env} />
      {dialog === 'scenario' && <ScenarioDialog onClose={() => setDialog(null)} />}
      {dialog === 'live' && <LiveDialog onClose={() => setDialog(null)} />}
      {dialog === 'access' && <AccessDialog onClose={() => setDialog(null)} />}
      {dialog === 'operator' && <OperatorDialog onClose={() => setDialog(null)} />}
      {dialog === 'alerts' && <AlertDrawer onClose={() => setDialog(null)} goTo={go} />}
      <Toasts />
      {!prefs.introSeen && <OnboardingBoundary><Intro /></OnboardingBoundary>}
    </div>
  );
}
