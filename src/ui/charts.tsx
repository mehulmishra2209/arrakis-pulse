import { useId } from 'react';
import { clamp } from './format';

export interface Series { name: string; color: string; values: number[]; dashed?: boolean; fill?: boolean }

/** Small dependency-free SVG line/area chart. `x` are labels; `band` draws a shaded envelope. */
export function LineChart(props: {
  series: Series[];
  x?: string[];
  height?: number;
  yMin?: number;
  yMax?: number;
  band?: { low: number[]; high: number[]; color: string };
  yFormat?: (v: number) => string;
  markers?: Array<{ xIndex: number; label: string; color?: string }>;
  ariaLabel: string;
}) {
  const id = useId().replace(/:/g, '');
  const W = 560;
  const H = props.height ?? 170;
  const pad = { l: 44, r: 10, t: 10, b: 22 };
  const all = props.series.flatMap((s) => s.values).concat(props.band ? [...props.band.low, ...props.band.high] : []);
  const lo = props.yMin ?? Math.min(0, ...all);
  let hi = props.yMax ?? Math.max(1, ...all);
  if (hi === lo) hi = lo + 1;
  const n = Math.max(2, ...props.series.map((s) => s.values.length));
  const sx = (i: number) => pad.l + (i / (n - 1)) * (W - pad.l - pad.r);
  const sy = (v: number) => pad.t + (1 - clamp((v - lo) / (hi - lo), 0, 1)) * (H - pad.t - pad.b);
  const path = (vals: number[]) => vals.map((v, i) => `${i ? 'L' : 'M'}${sx(i).toFixed(1)},${sy(v).toFixed(1)}`).join('');
  const ticks = [0, 0.5, 1].map((t) => lo + (hi - lo) * t);
  const fmt = props.yFormat ?? ((v: number) => Math.round(v).toLocaleString());
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={props.ariaLabel} preserveAspectRatio="none">
      <defs>
        {props.series.map((s, i) => s.fill && (
          <linearGradient key={i} id={`${id}-g${i}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor={s.color} stopOpacity=".38" />
            <stop offset="1" stopColor={s.color} stopOpacity="0" />
          </linearGradient>
        ))}
      </defs>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={pad.l} x2={W - pad.r} y1={sy(t)} y2={sy(t)} className="grid-line" />
          <text x={pad.l - 6} y={sy(t) + 3} className="axis" textAnchor="end">{fmt(t)}</text>
        </g>
      ))}
      {props.x && props.x.map((lab, i) =>
        (i % Math.ceil(props.x!.length / 6) === 0 || i === props.x!.length - 1) ? (
          <text key={i} x={sx(i)} y={H - 6} className="axis" textAnchor="middle">{lab}</text>
        ) : null)}
      {props.band && props.band.high.length > 0 && props.band.low.length > 0 && (
        <path
          d={`${path(props.band.high)}${props.band.low.map((_v, i) => `L${sx(props.band!.low.length - 1 - i).toFixed(1)},${sy(props.band!.low[props.band!.low.length - 1 - i]).toFixed(1)}`).join('')}Z`}
          fill={props.band.color}
          opacity=".16"
        />
      )}
      {props.series.map((s, i) => s.values.length === 0 ? null : (
        <g key={s.name}>
          {s.fill && <path d={`${path(s.values)}L${sx(s.values.length - 1)},${H - pad.b}L${sx(0)},${H - pad.b}Z`} fill={`url(#${id}-g${i})`} />}
          <path d={path(s.values)} fill="none" stroke={s.color} strokeWidth="2" strokeDasharray={s.dashed ? '5 4' : undefined} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </g>
      ))}
      {props.markers?.map((m) => (
        <g key={m.label}>
          <line x1={sx(m.xIndex)} x2={sx(m.xIndex)} y1={pad.t} y2={H - pad.b} stroke={m.color ?? '#ff6b3d'} strokeDasharray="3 3" />
          <text x={sx(m.xIndex) + 4} y={pad.t + 10} className="axis" fill={m.color ?? '#ff6b3d'}>{m.label}</text>
        </g>
      ))}
    </svg>
  );
}

export function Legend({ items }: { items: Array<{ name: string; color: string; dashed?: boolean }> }) {
  return (
    <ul className="legend">
      {items.map((i) => (
        <li key={i.name}><i style={{ background: i.dashed ? 'transparent' : i.color, borderTop: i.dashed ? `2px dashed ${i.color}` : undefined }} />{i.name}</li>
      ))}
    </ul>
  );
}

export function Spark(props: { values: number[]; color?: string; width?: number; height?: number; min?: number; max?: number }) {
  const W = props.width ?? 120;
  const H = props.height ?? 28;
  const v = props.values.length > 1 ? props.values : [0, 0];
  const lo = props.min ?? Math.min(...v);
  const hi = props.max ?? Math.max(...v, lo + 1);
  const d = v.map((x, i) => `${i ? 'L' : 'M'}${((i / (v.length - 1)) * W).toFixed(1)},${(H - 2 - ((x - lo) / (hi - lo || 1)) * (H - 4)).toFixed(1)}`).join('');
  return (
    <svg className="spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
      <path d={d} fill="none" stroke={props.color ?? 'currentColor'} strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

/** Stacked horizontal bar: where lost output went. */
export function StackBar(props: { parts: Array<{ label: string; value: number; color: string }>; total: number }) {
  const total = Math.max(props.total, 1);
  return (
    <div>
      <div className="stackbar" role="img" aria-label="Output loss breakdown">
        {props.parts.filter((p) => p.value > 0.5).map((p) => (
          <i key={p.label} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} title={`${p.label}: ${Math.round(p.value)} kg/h`} />
        ))}
      </div>
      <ul className="legend wrap">
        {props.parts.map((p) => (
          <li key={p.label}><i style={{ background: p.color }} />{p.label} <b>{Math.round(p.value)}</b></li>
        ))}
      </ul>
    </div>
  );
}
