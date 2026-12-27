/**
 * Time-of-day lighting derived from SIMULATED time (the server's `timestamp`), so the scenery
 * reflects the simulation: pause it and the sun stops; run at 4x and a day passes in ~48 s.
 * Pure functions, no DOM: covered by unit tests.
 */
export type Phase = 'night' | 'dawn' | 'day' | 'dusk';
export type SceneFlavour = 'desert' | 'mountain';

export interface SunState {
  /** Decimal local hour 0..24 (UTC of the simulation clock). */
  hours: number;
  /** -1 (midnight) .. +1 (noon). */
  elevation: number;
  /** Elevation of the sun above the horizon in degrees (negative below). */
  degrees: number;
  /** Horizontal position across the sky, % (sun rises left, sets right). */
  x: number;
  /** Vertical position, % from top of the sky box. */
  y: number;
  phase: Phase;
  /** 0 at night .. 1 at day: how visible the sun disc is. */
  sunOpacity: number;
  /** 0 by day .. 1 at night: star visibility. */
  starOpacity: number;
  /** Rim light on dune/ridge crests: strongest when the sun is low. */
  rimOpacity: number;
  /** Darkening overlay alpha for the land (night). */
  nightAlpha: number;
}

export const localHours = (iso: string): number => {
  const d = new Date(iso);
  return d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export function sunState(hours: number): SunState {
  const h = ((hours % 24) + 24) % 24;
  const angle = (2 * Math.PI * (h - 6)) / 24; // sunrise 06:00, noon 12:00, sunset 18:00
  const elevation = Math.sin(angle);
  const t = clamp((h - 6) / 12, 0, 1); // daylight progress
  const phase: Phase = elevation < -0.12 ? 'night' : elevation < 0.18 ? (h < 12 ? 'dawn' : 'dusk') : 'day';
  const x = 8 + 84 * t;
  const y = 74 - 58 * Math.max(0, elevation) + (elevation < 0 ? 30 * -elevation : 0);
  return {
    hours: h,
    elevation,
    degrees: Math.round(Math.asin(clamp(elevation, -1, 1)) * (180 / Math.PI) * 10) / 10,
    x,
    y,
    phase,
    sunOpacity: smooth(-0.22, 0.2, elevation),
    starOpacity: 1 - smooth(-0.3, 0.22, elevation),
    rimOpacity: 0.12 + 0.55 * (1 - clamp(Math.abs(elevation - 0.12) / 0.55, 0, 1)),
    nightAlpha: 0.7 * (1 - smooth(-0.25, 0.22, elevation)),
  };
}

type RGB = [number, number, number];
const hex = (c: string): RGB => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const css = (c: RGB) => `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;

interface Palette { top: RGB; mid: RGB; hor: RGB; glow: RGB; cloud: RGB }
const P: Record<SceneFlavour, Record<'night' | 'twilight' | 'day', Palette>> = {
  desert: {
    night: { top: hex('#04040c'), mid: hex('#0d0b1c'), hor: hex('#2a1630'), glow: hex('#6a7cff'), cloud: hex('#1a1a30') },
    twilight: { top: hex('#1b1235'), mid: hex('#8a3d24'), hor: hex('#e08a3a'), glow: hex('#ffb060'), cloud: hex('#c9783a') },
    day: { top: hex('#2f4f86'), mid: hex('#c98a4a'), hor: hex('#f6d28f'), glow: hex('#fff1c8'), cloud: hex('#f0d9b0') },
  },
  mountain: {
    night: { top: hex('#05070f'), mid: hex('#0e1428'), hor: hex('#2a2438'), glow: hex('#9fb0ff'), cloud: hex('#202840') },
    twilight: { top: hex('#141a38'), mid: hex('#6a4a58'), hor: hex('#d99a62'), glow: hex('#ffc08a'), cloud: hex('#b07a68') },
    day: { top: hex('#27406e'), mid: hex('#8b7b8a'), hor: hex('#e8c79a'), glow: hex('#fff4da'), cloud: hex('#e6d4c4') },
  },
};

/** Sky gradient stops, sun glow and cloud tint blended continuously from the sun's elevation. */
export function skyColors(sun: SunState, flavour: SceneFlavour) {
  const pal = P[flavour];
  const e = sun.elevation;
  // night -> twilight -> day, with twilight peaking when the sun sits on the horizon
  const toTwilight = smooth(-0.3, 0.02, e);
  const toDay = smooth(0.08, 0.5, e);
  const lerp = (k: keyof Palette) => mix(mix(pal.night[k], pal.twilight[k], toTwilight), pal.day[k], toDay);
  return { top: css(lerp('top')), mid: css(lerp('mid')), hor: css(lerp('hor')), glow: css(lerp('glow')), cloud: css(lerp('cloud')) };
}

/** CSS custom properties applied to the environment root. */
export function lightVars(sun: SunState, flavour: SceneFlavour): Record<string, string> {
  const c = skyColors(sun, flavour);
  return {
    '--sky-top': c.top,
    '--sky-mid': c.mid,
    '--sky-hor': c.hor,
    '--sun-glow': c.glow,
    '--cloud-tint': c.cloud,
    '--sun-x': `${sun.x.toFixed(2)}%`,
    '--sun-y': `${sun.y.toFixed(2)}%`,
    '--sun-o': sun.sunOpacity.toFixed(3),
    '--star-o': sun.starOpacity.toFixed(3),
    '--rim-o': sun.rimOpacity.toFixed(3),
    '--night-a': sun.nightAlpha.toFixed(3),
  };
}

/** Planet terminator rotation for the galaxy view (degrees), tied to local time. */
export function terminatorAngle(hours: number): number {
  return Math.round(((((hours % 24) + 24) % 24) / 24) * 360 * 10) / 10;
}

/** Orbital phase of a satellite after `tick` simulation ticks (period in ticks). */
export function orbitAngle(tick: number, periodTicks: number, offsetDeg = 0): number {
  return (offsetDeg + (tick / periodTicks) * 360) % 360;
}
