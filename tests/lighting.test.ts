import { describe, expect, it } from 'vitest';
import { lightVars, localHours, orbitAngle, skyColors, sunState, terminatorAngle } from '../src/environments/lighting';

describe('simulated time-of-day lighting', () => {
  it('reads local hours from the simulation timestamp (UTC)', () => {
    expect(localHours('2026-12-11T06:00:00.000Z')).toBe(6);
    expect(localHours('2026-12-11T18:30:00.000Z')).toBe(18.5);
  });

  it('noon is the brightest and midnight the darkest', () => {
    const noon = sunState(12), midnight = sunState(0);
    expect(noon.elevation).toBeCloseTo(1, 5);
    expect(noon.phase).toBe('day');
    expect(noon.sunOpacity).toBe(1);
    expect(noon.starOpacity).toBe(0);
    expect(midnight.elevation).toBeCloseTo(-1, 5);
    expect(midnight.phase).toBe('night');
    expect(midnight.sunOpacity).toBe(0);
    expect(midnight.starOpacity).toBe(1);
    expect(midnight.nightAlpha).toBeGreaterThan(noon.nightAlpha + 0.5);
  });

  it('the sun rises on one side and sets on the other, moving monotonically across the day', () => {
    const xs = [6, 8, 10, 12, 14, 16, 18].map((h) => sunState(h).x);
    expect(xs.every((x, i) => i === 0 || x > xs[i - 1])).toBe(true);
    expect(xs[0]).toBeLessThan(15);
    expect(xs.at(-1)!).toBeGreaterThan(85);
    // Highest in the sky at noon (smallest y), below the horizon line at night.
    expect(sunState(12).y).toBeLessThan(sunState(9).y);
    expect(sunState(0).y).toBeGreaterThan(sunState(12).y + 40);
  });

  it('phases and rim light follow the sun: dawn/dusk have the strongest crest light', () => {
    expect(sunState(6.5).phase).toBe('dawn');
    expect(sunState(17.5).phase).toBe('dusk');
    expect(sunState(21).phase).toBe('night');
    expect(sunState(7).rimOpacity).toBeGreaterThan(sunState(12).rimOpacity);
    expect(sunState(7).rimOpacity).toBeGreaterThan(sunState(0).rimOpacity);
  });

  it('wraps hours outside 0..24 and is continuous (no jumps larger than a small step per 15 minutes)', () => {
    expect(sunState(36).elevation).toBeCloseTo(sunState(12).elevation, 6);
    expect(sunState(-6).elevation).toBeCloseTo(sunState(18).elevation, 6);
    for (let h = 0; h < 24; h += 0.25) {
      const a = sunState(h), b = sunState(h + 0.25);
      if (Math.abs(b.x - a.x) > 20) continue; // the x wrap at night is invisible (sun below horizon)
      expect(Math.abs(b.elevation - a.elevation)).toBeLessThan(0.2);
      expect(Math.abs(b.sunOpacity - a.sunOpacity)).toBeLessThan(0.3);
      expect(Math.abs(b.starOpacity - a.starOpacity)).toBeLessThan(0.3);
    }
  });

  it('sky is dark at night and bright by day, for both scene flavours', () => {
    const lum = (c: string) => { const m = /rgb\((\d+), (\d+), (\d+)\)/.exec(c)!; return 0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]; };
    for (const f of ['desert', 'mountain'] as const) {
      const night = skyColors(sunState(0), f), day = skyColors(sunState(12), f), dusk = skyColors(sunState(18), f);
      expect(lum(night.hor)).toBeLessThan(60);
      expect(lum(day.hor)).toBeGreaterThan(170);
      expect(lum(dusk.hor)).toBeGreaterThan(lum(night.hor));
      expect(lum(dusk.hor)).toBeLessThan(lum(day.hor) + 1);
    }
  });

  it('emits well-formed CSS variables', () => {
    const v = lightVars(sunState(15), 'desert');
    for (const k of ['--sky-top', '--sky-mid', '--sky-hor', '--sun-glow', '--cloud-tint']) expect(v[k]).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
    for (const k of ['--sun-x', '--sun-y']) expect(v[k]).toMatch(/^-?\d+(\.\d+)?%$/);
    for (const k of ['--sun-o', '--star-o', '--rim-o', '--night-a']) expect(Number(v[k])).toBeGreaterThanOrEqual(0);
  });

  it('terminator and orbits are functions of simulated time only', () => {
    expect(terminatorAngle(0)).toBe(0);
    expect(terminatorAngle(12)).toBe(180);
    expect(orbitAngle(0, 96)).toBe(0);
    expect(orbitAngle(48, 96)).toBe(180);
    expect(orbitAngle(96, 96)).toBe(0);
    expect(orbitAngle(10, 96, 90)).toBeCloseTo(90 + 37.5, 5);
  });
});
