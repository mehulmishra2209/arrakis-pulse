import { Component, memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { FxLevel } from '../prefs';
import { lightVars, localHours, sunState, terminatorAngle } from './lighting';
import { DustField, MistField } from './Particles';
import { StarField } from './StarField';
import { cloudBank, contour, crest, dunes, ridge, starList } from './terrain';

export type EnvName = 'galaxy' | 'desert' | 'mountain';
const W = 1600, H = 900;

// ---------------------------------------------------------------------------------------------
// Desert: dunes under a sky and sun that follow simulated time of day, ambient wind-blown dust.
// ---------------------------------------------------------------------------------------------
const DesertScene = memo(function DesertScene({ canvas, storm, intensity }: { canvas: boolean; storm: boolean; intensity: number }) {
  // Each dune layer is its own <svg> element so drift/parallax run on the compositor (no repaint).
  const layers = useMemo(() => [
    { d: dunes(11, W, 600, 46, H), stops: ['#c0693a', '#6a2f22'], drift: 0, k: 6 },
    { d: dunes(23, W, 660, 62, H), stops: ['#a4532b', '#4d2118'], drift: 0, k: 12 },
    { d: dunes(37, W, 735, 78, H), stops: ['#793923', '#2c120e'], drift: 70, k: 22 },
    { d: dunes(41, W, 820, 70, H), stops: ['#47201a', '#150a09'], drift: 48, k: 36 },
  ], []);
  const stars = useMemo(() => starList(5, 70, W, 520), []);
  return (
    <>
      <div className="sky" />
      <svg className="stars" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMax slice" aria-hidden>
        {stars.map((s, i) => <circle key={i} cx={s.x} cy={s.y} r={s.r} fill="#fff" opacity={s.o} />)}
      </svg>
      <div className="moons"><i /><i /></div>
      <div className="sun" />
      {layers.map((l, i) => (
        <div key={i} className="par" style={{ ['--k' as string]: l.k }}>
          <svg className={`layer ${l.drift ? 'drifting' : ''}`} style={{ ['--drift' as string]: `${l.drift}s` }} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMax slice" aria-hidden>
            <defs><linearGradient id={`dz-${i}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={l.stops[0]} /><stop offset="1" stopColor={l.stops[1]} /></linearGradient></defs>
            <path d={l.d} fill={`url(#dz-${i})`} />
            <path d={crest(l.d)} fill="none" stroke="var(--sun-glow)" strokeOpacity={`calc(var(--rim-o) * ${1 - i * 0.18})`} strokeWidth="1.8" />
          </svg>
        </div>
      ))}
      <div className="land-night" />
      <div className="haze" />
      {canvas && <DustField active intensity={storm ? Math.min(1, 0.3 + intensity * 1.2) : 0.12} storm={storm} />}
    </>
  );
});

// ---------------------------------------------------------------------------------------------
// Mountain: ridges with time-of-day atmospheric perspective, drifting clouds, mist and contours.
// ---------------------------------------------------------------------------------------------
const MountainScene = memo(function MountainScene({ canvas }: { canvas: boolean }) {
  const layers = useMemo(() => [
    { d: ridge(7, W, 470, 150, 0.56, H), fill: '#3b4668', haze: 0.62 },
    { d: ridge(19, W, 540, 170, 0.58, H), fill: '#4a4d6c', haze: 0.46 },
    { d: ridge(31, W, 620, 150, 0.6, H), fill: '#6a4a4c', haze: 0.3 },
    { d: ridge(43, W, 705, 130, 0.62, H), fill: '#432e32', haze: 0.16 },
    { d: ridge(59, W, 790, 90, 0.6, H), fill: '#1d1419', haze: 0.05 },
  ], []);
  const clouds = useMemo(() => [
    { blobs: cloudBank(3, 1600, 150, 60, 5), speed: 240, o: 0.5 },
    { blobs: cloudBank(9, 1600, 250, 80, 4), speed: 170, o: 0.62 },
    { blobs: cloudBank(15, 1600, 340, 70, 4), speed: 120, o: 0.7 },
  ], []);
  const contours = useMemo(() => [0, 1, 2, 3, 4, 5].map((i) => contour(70 + i, W, 640 + i * 38, 26)), []);
  const stars = useMemo(() => starList(8, 80, W, 480), []);
  return (
    <>
      <div className="sky" />
      <svg className="stars" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMax slice" aria-hidden>
        {stars.map((s, i) => <circle key={i} cx={s.x} cy={s.y} r={s.r} fill="#fff" opacity={s.o} />)}
      </svg>
      <div className="moons single"><i /></div>
      <div className="sun" />
      {clouds.map((c, i) => (
        <svg key={i} className="cloud-layer" style={{ ['--speed' as string]: `${c.speed}s`, opacity: c.o }} viewBox={`0 0 ${W * 2} ${H}`} preserveAspectRatio="xMinYMax slice" aria-hidden>
          <defs><radialGradient id={`cl-${i}`} cx=".5" cy=".5" r=".5"><stop offset="0" stopColor="currentColor" stopOpacity="1" /><stop offset="1" stopColor="currentColor" stopOpacity="0" /></radialGradient></defs>
          {[0, W].map((off) => c.blobs.map((b, j) => <ellipse key={`${off}-${j}`} cx={b.x + off} cy={b.y} rx={b.rx} ry={b.ry} fill={`url(#cl-${i})`} opacity={b.o} />))}
        </svg>
      ))}
      {layers.map((l, i) => (
        <div key={i} className="par" style={{ ['--k' as string]: 4 + i * 7 }}>
          <svg className="layer" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMax slice" aria-hidden>
            <defs><linearGradient id={`mt-haze-${i}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" style={{ stopColor: 'var(--sky-hor)' }} stopOpacity="1" /><stop offset="1" style={{ stopColor: 'var(--sky-hor)' }} stopOpacity="0" /></linearGradient></defs>
            <path d={l.d} fill={l.fill} />
            <path d={l.d} fill={`url(#mt-haze-${i})`} opacity={l.haze} />
            <path d={crest(l.d)} fill="none" stroke="var(--sun-glow)" strokeOpacity={`calc(var(--rim-o) * ${0.9 - i * 0.12})`} strokeWidth="1.5" />
            {i === 3 && <g className="contours" fill="none" stroke="#f2c9a0" strokeWidth="1">{contours.map((d, k) => <path key={k} d={d} opacity={0.05 + k * 0.012} />)}</g>}
          </svg>
        </div>
      ))}
      <div className="land-night" />
      {[0, 1, 2].map((i) => <div key={i} className="fogband" style={{ bottom: `${6 + i * 17}%`, animationDelay: `${-i * 14}s`, opacity: 0.5 - i * 0.12 }} />)}
      {canvas && <MistField active />}
    </>
  );
});

// ---------------------------------------------------------------------------------------------
// Galaxy: nebulae, distant galaxies, Arrakis limb with a terminator that follows local time,
// and orbital rings whose satellites advance with the SIMULATION clock (frozen when paused).
// ---------------------------------------------------------------------------------------------
const SATS = [
  { rx: 560, period: 96, offset: 20, r: 5 },
  { rx: 800, period: 48, offset: 140, r: 4 },
  { rx: 1060, period: 192, offset: 250, r: 6 },
];
/**
 * Nebulae and distant spiral galaxies, painted ONCE into a small canvas (1/3 resolution: the
 * gradients are smooth, so upscaling is invisible) and then only moved by a compositor transform.
 * This replaces four full-screen CSS gradients plus three SVG galaxies that had to be re-rasterised.
 */
function NebulaBackdrop() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return; // no canvas: the layer's CSS gradient fallback remains
    const w = (c.width = 560), h = (c.height = 320);
    const glow = (x: number, y: number, r: number, color: string) => {
      const g = ctx.createRadialGradient(x * w, y * h, 0, x * w, y * h, r * w);
      g.addColorStop(0, color); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    };
    glow(0.78, 0.3, 0.4, 'rgba(129,80,255,0.36)');
    glow(0.18, 0.72, 0.34, 'rgba(60,120,255,0.28)');
    glow(0.56, 0.86, 0.28, 'rgba(255,150,60,0.22)');
    glow(0.3, 0.2, 0.22, 'rgba(190,70,160,0.18)');
    const spiral = (x: number, y: number, size: number, rot: number, alpha: number) => {
      ctx.save(); ctx.translate(x * w, y * h); ctx.rotate((rot * Math.PI) / 180); ctx.scale(1, 0.24);
      for (const [r, a] of [[1, 0.5], [0.62, 0.7], [0.2, 0.95]] as const) {
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, size * r);
        g.addColorStop(0, `rgba(255,231,184,${a * alpha})`); g.addColorStop(0.3, `rgba(201,162,255,${0.42 * a * alpha})`); g.addColorStop(1, 'rgba(74,53,168,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, size * r, 0, 6.2832); ctx.fill();
      }
      ctx.restore();
    };
    spiral(0.15, 0.2, 80, -24, 0.85); spiral(0.78, 0.26, 50, 18, 0.55); spiral(0.5, 0.08, 28, -60, 0.45);
  }, []);
  return <canvas ref={ref} className="nebula" aria-hidden />;
}

const GalaxyScene = memo(function GalaxyScene({ canvas, tick }: { canvas: boolean; tick: number }) {
  return (
    <>
      <NebulaBackdrop />
      <StarField active={canvas} />
      {canvas && <div className="shooting" />}
      <div className="planet-limb"><i className="limb-shade" /></div>
      <svg className="orbits" viewBox={`0 380 ${W} 520`} preserveAspectRatio="xMidYMax slice" aria-hidden>
        <g transform="translate(800 990)">
          {SATS.map((s, i) => (
            <g key={i} transform="scale(1 0.26)">
              <ellipse rx={s.rx} ry={s.rx} fill="none" stroke="#e8c88a" strokeOpacity={0.3 - i * 0.06} strokeWidth={2.4 + i * 0.4} />
              <g className="sat" style={{ transform: `rotate(${s.offset + (tick / s.period) * 360}deg)` }}>
                <circle cx={s.rx} cy="0" r={s.r * 3.4} fill="#ffd9a0" opacity=".22" />
                <rect x={s.rx - s.r} y={-s.r} width={s.r * 2} height={s.r * 2} fill="#fff1d0" transform={`rotate(45 ${s.rx} 0)`} />
              </g>
            </g>
          ))}
        </g>
      </svg>
    </>
  );
});

// ---------------------------------------------------------------------------------------------
// Fallback if any scene throws: a plain gradient, so the dashboard never loses its backdrop.
// ---------------------------------------------------------------------------------------------
export class SceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(err: unknown) { console.warn('[scene] falling back to flat backdrop:', err); }
  render() { return this.state.failed ? <div className="scene-fallback" /> : this.props.children; }
}

export interface EnvironmentProps {
  env: EnvName;
  fx: FxLevel;
  timeIso: string;
  tick: number;
  storm: boolean;
  stormIntensity: number;
  alarm: boolean;
}

export function Environment({ env, fx, timeIso, tick, storm, stormIntensity, alarm }: EnvironmentProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const hours = localHours(timeIso);
  const quarter = Math.round(hours * 4) / 4;
  const sun = useMemo(() => sunState(quarter), [quarter]);
  const desertVars = useMemo(() => lightVars(sun, 'desert'), [sun]);
  const mountainVars = useMemo(() => lightVars(sun, 'mountain'), [sun]);
  const term = terminatorAngle(hours);
  // Terminator drift as a pure translate of a pre-painted shading strip (compositor only; never repaints a gradient).
  const galaxyVars = { ['--shade-x' as string]: `${(((term / 360) * 100 - 50)).toFixed(2)}%`, ['--term-angle' as string]: `${term}deg` };

  // Dark veil + warp streaks on every scene change (never white; skipped on first paint).
  const first = useRef(true);
  const [veil, setVeil] = useState(0);
  const [warping, setWarping] = useState(false);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    setVeil((v) => v + 1);
    setWarping(true);
    const t = setTimeout(() => setWarping(false), 1300);
    return () => clearTimeout(t);
  }, [env]);

  // Pointer parallax: writes two CSS variables directly (no React renders), full effects only.
  useEffect(() => {
    if (fx !== 'full') return;
    let raf = 0, px = 0, py = 0;
    const apply = () => { raf = 0; rootRef.current?.style.setProperty('--px', px.toFixed(3)); rootRef.current?.style.setProperty('--py', py.toFixed(3)); };
    const move = (e: PointerEvent) => { px = (e.clientX / window.innerWidth - 0.5) * -1; py = (e.clientY / window.innerHeight - 0.5) * -1; if (!raf) raf = requestAnimationFrame(apply); };
    window.addEventListener('pointermove', move, { passive: true });
    return () => { window.removeEventListener('pointermove', move); cancelAnimationFrame(raf); };
  }, [fx]);

  const canvasOn = (name: EnvName) => env === name && fx === 'full';
  return (
    <div ref={rootRef} className={`env env-${env} fx-${fx} ${storm ? 'is-storm' : ''} ${alarm ? 'is-alarm' : ''} ${warping ? 'is-warping' : ''}`} data-env={env} data-phase={sun.phase} aria-hidden>
      <SceneBoundary>
        <div className={`env-layer galaxy ${env === 'galaxy' ? 'on' : ''}`} style={galaxyVars}>
          <GalaxyScene canvas={canvasOn('galaxy')} tick={tick} />
        </div>
        <div className={`env-layer desert ${env === 'desert' ? 'on' : ''}`} style={desertVars}>
          <DesertScene canvas={canvasOn('desert')} storm={storm} intensity={stormIntensity} />
        </div>
        <div className={`env-layer mountain ${env === 'mountain' ? 'on' : ''}`} style={mountainVars}>
          <MountainScene canvas={canvasOn('mountain')} />
        </div>
      </SceneBoundary>
      {storm && <div className="storm-tint" />}
      <div className="env-vignette" />
      {veil > 0 && <div key={veil} className="scene-veil" />}
      {warping && fx === 'full' && <div className="warp-streaks" />}
    </div>
  );
}

export { sunState, localHours };
