import { useEffect, useRef } from 'react';

interface Star { x: number; y: number; z: number; tw: number; hue: number }

/**
 * Three-layer parallax star field on a single canvas. Capped at ~30 fps and 1.5x DPR, paused
 * when hidden/inactive, and drawn once (static) under prefers-reduced-motion.
 */
export function StarField({ active }: { active: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let w = 0, h = 0, raf = 0, last = 0;
    let seed = 1337;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const stars: Star[] = Array.from({ length: 150 }, () => ({ x: rand(), y: rand(), z: 0.25 + rand() * 0.75, tw: rand() * 6.28, hue: rand() }));

    const resize = () => {
      const dpr = 0.7; // stars are soft points: a 0.7x canvas, upscaled by CSS, is indistinguishable and ~half the pixels
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(0);
    };

    function draw(t: number) {
      ctx!.clearRect(0, 0, w, h);
      for (const s of stars) {
        const drift = (t * 0.004 * s.z) % 1;
        const x = ((s.x + drift) % 1) * w;
        const y = s.y * h;
        const tw = reduce ? 0.8 : 0.55 + 0.45 * Math.sin(t * 0.0012 * s.z + s.tw);
        ctx!.globalAlpha = tw * (0.35 + s.z * 0.65);
        ctx!.fillStyle = s.hue > 0.82 ? '#ffd9a0' : s.hue < 0.16 ? '#b9c6ff' : '#ffffff';
        const r = 0.4 + s.z * 1.15;
        if (r < 1.1) ctx!.fillRect(x, y, r * 1.6, r * 1.6);   // most stars: a cheap rect, not a path
        else { ctx!.beginPath(); ctx!.arc(x, y, r, 0, 6.2832); ctx!.fill(); }
      }
      ctx!.globalAlpha = 1;
    }

    function loop(t: number) {
      raf = requestAnimationFrame(loop);
      if (t - last < 66) return; // ~15 fps: drift is a few px/s and twinkle is gentle
      last = t;
      draw(t);
    }

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    if (active && !reduce) raf = requestAnimationFrame(loop);
    const vis = () => { cancelAnimationFrame(raf); if (!document.hidden && active && !reduce) raf = requestAnimationFrame(loop); };
    document.addEventListener('visibilitychange', vis);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); document.removeEventListener('visibilitychange', vis); };
  }, [active]);

  return <canvas ref={ref} className="starfield" aria-hidden />;
}
