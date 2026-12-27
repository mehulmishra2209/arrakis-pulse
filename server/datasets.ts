/**
 * Dataset catalogue for the hybrid REPLAY/HYBRID modes: loads, validates and hash-checks dataset files.
 *
 * A dataset file is { manifest, series }. Nothing is trusted: shape, units/ranges, strictly hourly time,
 * completeness (short gaps are interpolated and counted; long gaps reject the file), and the SHA-256 of
 * the series must all check out. Synthetic fixtures are only loaded when explicitly allowed and always
 * carry kind "fixture", so they can never be mistaken for real observations.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../shared/engine/crypto';
import type { EnvDataset, EnvSeries } from '../shared/engine/environment';

export const MAX_GAP_HOURS = 3;
export const MAX_FILE_BYTES = 2_000_000;
const RANGES = {
  tempC: [-40, 65],
  rhPct: [0, 100],
  windKmh: [0, 150],
  gustKmh: [0, 250],
  precipMm: [0, 200],
} as const;
type VarKey = keyof typeof RANGES;
const VAR_KEYS = Object.keys(RANGES) as VarKey[];

const nullableNum = z.number().finite().nullable();
const fileSchema = z
  .object({
    manifest: z
      .object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/),
        title: z.string().min(3).max(200),
        kind: z.enum(['observation', 'fixture']),
        sourceKind: z.enum(['station', 'reanalysis', 'satellite', 'fixture']),
        source: z.string().min(2).max(200),
        sourceUrl: z.string().url().max(300).refine((u) => u.startsWith('https://'), 'sourceUrl must be an https:// URL'),
        license: z.string().min(2).max(200),
        attribution: z.string().min(2).max(300),
        retrievedAt: z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'retrievedAt must be an ISO date'),
        region: z.object({ name: z.string().min(2).max(120), lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }).strict(),
        start: z.string(),
        end: z.string(),
        sampleCount: z.number().int(),
        variables: z.array(z.object({ key: z.enum(['tempC', 'rhPct', 'windKmh', 'gustKmh', 'precipMm']), unit: z.string().max(20), sourceName: z.string().max(60) }).strict()).length(5),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict(),
    series: z
      .object({
        time: z.array(z.string()),
        tempC: z.array(nullableNum),
        rhPct: z.array(nullableNum),
        windKmh: z.array(nullableNum),
        gustKmh: z.array(nullableNum),
        precipMm: z.array(nullableNum),
      })
      .strict(),
  })
  .strict();

const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;

function fillGaps(name: string, values: Array<number | null>): { out: number[]; filled: number } {
  const out = values.slice() as Array<number | null>;
  let filled = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== null) continue;
    let j = i;
    while (j < out.length && out[j] === null) j++;
    const run = j - i;
    if (i === 0 || j === out.length) throw new Error(`${name}: missing values at the start or end of the series`);
    if (run > MAX_GAP_HOURS) throw new Error(`${name}: gap of ${run} h exceeds the ${MAX_GAP_HOURS} h limit; refusing to invent data`);
    const a = out[i - 1] as number;
    const b = out[j] as number;
    for (let k = 0; k < run; k++) out[i + k] = a + ((b - a) * (k + 1)) / (run + 1);
    filled += run;
    i = j;
  }
  return { out: out as number[], filled };
}

/** Throws a descriptive Error on any problem. */
export function validateDataset(raw: unknown): EnvDataset {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`schema: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const { manifest, series } = parsed.data;
  const n = series.time.length;
  if (n < 24) throw new Error('needs at least 24 hourly samples');
  if (n > 24 * 400) throw new Error('too many samples (limit 400 days of hourly data)');
  for (const k of VAR_KEYS) if (series[k].length !== n) throw new Error(`${k}: ${series[k].length} values for ${n} timestamps`);
  if (manifest.sampleCount !== n) throw new Error(`manifest.sampleCount ${manifest.sampleCount} != ${n}`);
  for (let i = 0; i < n; i++) {
    if (!HOUR_RE.test(series.time[i])) throw new Error(`time[${i}] "${series.time[i]}" is not an hourly UTC timestamp`);
    if (i > 0 && Date.parse(series.time[i]) - Date.parse(series.time[i - 1]) !== 3_600_000) throw new Error(`time[${i}] does not follow time[${i - 1}] by exactly 1 h`);
  }
  if (manifest.start !== series.time[0] || manifest.end !== series.time[n - 1]) throw new Error('manifest start/end do not match the series');

  // Hash over the series exactly as stored (raw object preserves file key order).
  const rawSeries = (raw as { series: unknown }).series;
  if (sha256Hex(JSON.stringify(rawSeries)) !== manifest.sha256) throw new Error('sha256 mismatch: the data differ from what the manifest hashed');

  if (manifest.kind === 'fixture') {
    if (manifest.sourceKind !== 'fixture' || !manifest.title.startsWith('SYNTHETIC TEST FIXTURE')) throw new Error('a fixture must have sourceKind "fixture" and a title starting "SYNTHETIC TEST FIXTURE"');
  } else if (manifest.sourceKind === 'fixture') {
    throw new Error('an observation dataset cannot have sourceKind "fixture"');
  }

  let gapsFilled = 0;
  const filled: Record<string, number[]> = {};
  for (const k of VAR_KEYS) {
    if (k === 'precipMm' && series.precipMm.some((v) => v === null)) throw new Error('precipMm: missing values are not allowed (unknown rain must not be assumed to be zero)');
    const { out, filled: f } = fillGaps(k, series[k]);
    gapsFilled += f;
    const [lo, hi] = RANGES[k];
    const bad = out.findIndex((v) => v < lo || v > hi);
    if (bad >= 0) throw new Error(`${k}[${bad}] = ${out[bad]} is outside the plausible range ${lo}..${hi}`);
    filled[k] = out;
  }
  const outSeries: EnvSeries = { time: series.time, tempC: filled.tempC, rhPct: filled.rhPct, windKmh: filled.windKmh, gustKmh: filled.gustKmh, precipMm: filled.precipMm };
  return { manifest: { ...manifest, quality: { gapsFilled } }, series: outSeries };
}

export interface Catalog {
  datasets: EnvDataset[];
  rejected: Array<{ file: string; error: string }>;
}

export function loadCatalog(sources: Array<{ dir: string; fixtures: boolean }>): Catalog {
  const datasets: EnvDataset[] = [];
  const rejected: Catalog['rejected'] = [];
  for (const { dir, fixtures } of sources) {
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        if (fs.statSync(full).size > MAX_FILE_BYTES) throw new Error(`file larger than ${MAX_FILE_BYTES} bytes`);
        const ds = validateDataset(JSON.parse(fs.readFileSync(full, 'utf8')));
        if ((ds.manifest.kind === 'fixture') !== fixtures) throw new Error(fixtures ? 'only fixtures belong in the fixture directory' : 'fixtures must not be placed in the dataset directory');
        if (datasets.some((d) => d.manifest.id === ds.manifest.id)) throw new Error(`duplicate dataset id "${ds.manifest.id}"`);
        datasets.push(ds);
      } catch (e) {
        rejected.push({ file: f, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { datasets, rejected };
}
