import type { CSSProperties, ReactNode } from 'react';
import { useCan } from '../store';
import type { Role } from '@engine/types';
import { clamp } from './format';

export type Accent = 'spice' | 'worm' | 'water' | 'sec' | 'path' | 'core';

export function Panel(props: {
  title?: ReactNode;
  kicker?: string;
  accent?: Accent;
  actions?: ReactNode;
  className?: string;
  children?: ReactNode;
  pad?: boolean;
}) {
  return (
    <section className={`panel acc-${props.accent ?? 'core'} ${props.className ?? ''}`}>
      {(props.title || props.actions) && (
        <header className="panel-head">
          <div>
            {props.kicker && <span className="kicker">{props.kicker}</span>}
            {props.title && <h3>{props.title}</h3>}
          </div>
          {props.actions && <div className="panel-actions">{props.actions}</div>}
        </header>
      )}
      <div className={props.pad === false ? '' : 'panel-body'}>{props.children}</div>
    </section>
  );
}

export function Stat(props: { label: string; value: ReactNode; unit?: string; sub?: ReactNode; tone?: 'ok' | 'warn' | 'bad' | 'dim'; accent?: Accent }) {
  return (
    <div className={`stat ${props.tone ? `tone-${props.tone}` : ''} acc-${props.accent ?? 'core'}`}>
      <span className="stat-label">{props.label}</span>
      <span className="stat-value">
        {props.value}
        {props.unit && <small>{props.unit}</small>}
      </span>
      {props.sub && <span className="stat-sub">{props.sub}</span>}
    </div>
  );
}

export function Meter(props: { value: number; max?: number; tone?: 'ok' | 'warn' | 'bad' | 'accent'; label?: ReactNode; right?: ReactNode; marker?: number; height?: number }) {
  const max = props.max ?? 100;
  const w = clamp((props.value / max) * 100, 0, 100);
  return (
    <div className="meter-wrap">
      {(props.label || props.right) && (
        <div className="meter-top"><span>{props.label}</span><span>{props.right}</span></div>
      )}
      <div className="meter" style={{ height: props.height }}>
        <i className={`tone-${props.tone ?? 'accent'}`} style={{ width: `${w}%` }} />
        {props.marker != null && <b style={{ left: `${clamp((props.marker / max) * 100, 0, 100)}%` }} />}
      </div>
    </div>
  );
}

export function Ring(props: { value: number; max?: number; size?: number; label: string; sub?: string; tone?: 'ok' | 'warn' | 'bad' | 'accent'; display?: ReactNode }) {
  const size = props.size ?? 108;
  const r = size / 2 - 8;
  const c = 2 * Math.PI * r;
  const f = clamp(props.value / (props.max ?? 100), 0, 1);
  return (
    <div className="ring" style={{ width: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${props.label} ${props.value}`}>
        <circle className="ring-bg" cx={size / 2} cy={size / 2} r={r} />
        <circle className={`ring-fg tone-${props.tone ?? 'accent'}`} cx={size / 2} cy={size / 2} r={r} strokeDasharray={`${c * f} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      </svg>
      <div className="ring-mid"><strong>{props.display ?? Math.round(props.value)}</strong><span>{props.label}</span></div>
      {props.sub && <em>{props.sub}</em>}
    </div>
  );
}

export function Badge(props: { tone?: 'ok' | 'warn' | 'bad' | 'info' | 'dim'; children: ReactNode; title?: string }) {
  return <span className={`badge b-${props.tone ?? 'dim'}`} title={props.title}>{props.children}</span>;
}

export function Btn(props: {
  children: ReactNode;
  onClick?: () => void;
  role?: Role;
  variant?: 'primary' | 'ghost' | 'danger' | 'quiet';
  disabled?: boolean;
  title?: string;
  active?: boolean;
  small?: boolean;
  className?: string;
  type?: 'button' | 'submit';
}) {
  const allowed = useCan(props.role ?? 'viewer');
  const off = props.disabled || !allowed;
  const why = !allowed ? `Requires ${props.role} access. Open Access to enter a key.` : props.title;
  return (
    <button
      type={props.type ?? 'button'}
      className={`btn v-${props.variant ?? 'ghost'} ${props.active ? 'is-on' : ''} ${props.small ? 'sm' : ''} ${props.className ?? ''}`}
      onClick={off ? undefined : props.onClick}
      disabled={off}
      aria-pressed={props.active}
      title={why}
    >
      {props.children}
    </button>
  );
}

export function Segmented<T extends string | number>(props: {
  value: T;
  options: Array<{ value: T; label: ReactNode; title?: string }>;
  onChange: (v: T) => void;
  role?: Role;
  label?: string;
}) {
  const allowed = useCan(props.role ?? 'viewer');
  return (
    <div className="seg" role="group" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          className={o.value === props.value ? 'on' : ''}
          aria-pressed={o.value === props.value}
          disabled={!allowed}
          title={!allowed ? `Requires ${props.role} access` : o.title}
          onClick={() => o.value !== props.value && props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch(props: { on: boolean; onChange: (v: boolean) => void; label: string; role?: Role; hint?: string }) {
  const allowed = useCan(props.role ?? 'viewer');
  return (
    <label className={`switch ${allowed ? '' : 'disabled'}`} title={!allowed ? `Requires ${props.role} access` : props.hint}>
      <input type="checkbox" role="switch" checked={props.on} disabled={!allowed} onChange={(e) => props.onChange(e.target.checked)} />
      <span className="track"><span className="thumb" /></span>
      <span className="switch-label">{props.label}</span>
    </label>
  );
}

export function Slider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  onChange: (v: number) => void;
  role?: Role;
  format?: (v: number) => string;
}) {
  const allowed = useCan(props.role ?? 'viewer');
  return (
    <label className="slider">
      <span className="slider-top">
        <span>{props.label}</span>
        <strong>{props.format ? props.format(props.value) : props.value}{props.unit}</strong>
      </span>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={props.value}
        disabled={!allowed}
        title={!allowed ? `Requires ${props.role} access` : undefined}
        onChange={(e) => props.onChange(Number(e.target.value))}
        style={{ '--pct': `${((props.value - props.min) / (props.max - props.min)) * 100}%` } as CSSProperties}
      />
    </label>
  );
}

export function Chip(props: { children: ReactNode; tone?: 'ok' | 'warn' | 'bad' | 'info' | 'dim' }) {
  return <span className={`chip c-${props.tone ?? 'dim'}`}>{props.children}</span>;
}

export function Empty(props: { children: ReactNode }) {
  return <p className="empty">{props.children}</p>;
}

export function Divider() {
  return <hr className="rule" />;
}
