import { useEffect, useRef } from 'react';

/**
 * Shared canvas animation loop: capped frame rate, devicePixelRatio capped at 1, paused when the
 * tab is hidden or the layer is not the visible scene. `draw` receives CSS-pixel dimensions.
 */
function useCanvasLoop(
  ref: React.RefObject<HTMLCanvasElement | null>,
  active: boolean,
  fps: number,
  scale: number,
  setup: (w: number, h: number) => (t: number, dt: number, ctx: CanvasRenderingContext2D) => void,
  deps: unknown[],
) {
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !active) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return; // no canvas support: the scene simply has no particles
    let raf = 0, last = 0, w = 0, h = 0;
    let draw: (t: number, dt: number, c: CanvasRenderingContext2D) => void = () => undefined;
    const resize = () => {
      w = Math.max(1, Math.floor(canvas.clientWidth * scale));
      h = Math.max(1, Math.floor(canvas.clientHeight * scale));
      canvas.width = w; canvas.height = h;
      draw = setup(w, h);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    const interval = 1000 / fps;
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      if (document.hidden || t - last < interval) return;
      const dt = Math.min(0.1, (t - last) / 1000);
      last = t;
      draw(t, dt, ctx);
    };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, fps, scale, ...deps]);
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
}

/**
 * Wind-blown sand and dust. Ambient motes are always present on the desert scene; a Coriolis
 * storm raises the count and turns motes into streaks (intensity 0..1 from the scenario setting).
 */
export function DustField({ active, intensity, storm }: { active: boolean; intensity: number; storm: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const n = Math.round(34 + intensity * 150);
  useCanvasLoop(ref, active, storm ? 30 : 20, 0.75, (w, h) => {
    const r = rng(77);
    const p = Array.from({ length: n }, () => ({ x: r() * w, y: h * (0.25 + 0.75 * r()), v: 0.5 + r() * 1.5, z: 0.3 + r() * 0.7, o: 0.1 + r() * 0.3, ph: r() * 6.28 }));
    return (t, dt, ctx) => {
      ctx.clearRect(0, 0, w, h);
      const wind = (storm ? 260 : 46) * (0.6 + intensity);
      for (const s of p) {
        s.x += wind * s.v * s.z * dt;
        s.y += Math.sin(t * 0.0006 + s.ph) * 6 * dt;
        if (s.x > w + 40) { s.x = -40; s.y = h * (0.25 + 0.75 * r()); }
        const a = s.o * (storm ? 0.9 : 0.55);
        ctx.fillStyle = `rgba(236,190,120,${a})`;
        if (storm) {
          ctx.strokeStyle = `rgba(236,190,120,${a})`;
          ctx.lineWidth = 0.8 + s.z;
          ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(s.x - 14 - 30 * s.z * (0.5 + intensity), s.y - 1.5); ctx.stroke();
        } else {
          ctx.beginPath(); ctx.arc(s.x, s.y, 0.7 + s.z * 1.1, 0, 6.2832); ctx.fill();
        }
      }
    };
  }, [n, storm]);
  return <canvas ref={ref} className="dust" aria-hidden />;
}

/** Slow soft mist for the mountain scene: a few pre-rendered radial sprites drifting at different speeds. */
export function MistField({ active }: { active: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useCanvasLoop(ref, active, 20, 0.5, (w, h) => {
    const sprite = document.createElement('canvas');
    sprite.width = sprite.height = 128;
    const sc = sprite.getContext('2d');
    if (sc) {
      const g = sc.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, 'rgba(214,196,190,0.5)'); g.addColorStop(1, 'rgba(214,196,190,0)');
      sc.fillStyle = g; sc.fillRect(0, 0, 128, 128);
    }
    const r = rng(41);
    const m = Array.from({ length: 12 }, () => ({ x: r() * w, y: h * (0.45 + 0.5 * r()), s: w * (0.18 + r() * 0.25), v: 6 + r() * 16, o: 0.12 + r() * 0.22 }));
    return (_t, dt, ctx) => {
      ctx.clearRect(0, 0, w, h);
      for (const s of m) {
        s.x += s.v * dt;
        if (s.x - s.s > w) s.x = -s.s;
        ctx.globalAlpha = s.o;
        ctx.drawImage(sprite, s.x - s.s / 2, s.y - s.s / 4, s.s, s.s / 2);
      }
      ctx.globalAlpha = 1;
    };
  }, []);
  return <canvas ref={ref} className="mist" aria-hidden />;
}
