/**
 * In-memory monitor of rejected API requests (401, 403, 400, 409, 413, 429). It lives in the server layer on purpose: an
 * unauthenticated caller must not be able to grow the ledger or the simulation state by sending bad requests, and nothing here
 * is part of the deterministic simulation. It is bounded (fixed ring buffer, capped counter maps) and never stores tokens,
 * secrets, request bodies, query strings or raw client addresses (only a per-process salted short hash of the address).
 */
import { createHash, randomBytes } from 'node:crypto';

export const RING_SIZE = 50;
const MAX_KEYS = 100;
const WINDOW_MS = 5 * 60_000;
export const SUSPICIOUS_AUTH_FAILURES = 5;

export interface Rejection {
  at: string;
  status: number;
  code: string;
  method: string;
  route: string;
  /** Role the caller authenticated as, or null if it presented no valid token. */
  role: string | null;
  tokenPresented: boolean;
  /** Short salted hash of the client address, stable within this process only. */
  client: string;
}

export interface MonitorWarning { level: 'WARNING' | 'CRITICAL'; kind: string; message: string; client?: string; count?: number }

export interface MonitorSnapshot {
  since: string;
  total: number;
  byStatus: Record<string, number>;
  byCode: Record<string, number>;
  byRoute: Record<string, number>;
  recent: Rejection[];
  warnings: MonitorWarning[];
  /** The 50-entry buffer is a window: older rejections are counted but not listed. */
  ringSize: number;
}

const SAFE_ROUTE = /[^A-Za-z0-9/_:.\-]/g;
/** Route label with no user-controlled cardinality: the matched route pattern when there is one, else a bounded, sanitised path. */
export function routeLabel(routePattern: string | undefined, path: string): string {
  if (routePattern) return routePattern.replace(SAFE_ROUTE, '?').slice(0, 80);
  const parts = path.split('?')[0].split('/').filter(Boolean).slice(0, 2).join('/');
  return `(unrouted) /${parts.replace(SAFE_ROUTE, '?')}`.slice(0, 80);
}

export class SecurityMonitor {
  private salt = randomBytes(8).toString('hex');
  private ring: Rejection[] = [];
  private total = 0;
  private byStatus = new Map<string, number>();
  private byCode = new Map<string, number>();
  private byRoute = new Map<string, number>();
  private since = new Date().toISOString();
  constructor(private now: () => number = Date.now) {}

  clientId(address: string | undefined): string {
    return createHash('sha256').update(`${this.salt}|${address ?? 'unknown'}`).digest('hex').slice(0, 10);
  }

  private bump(m: Map<string, number>, key: string) {
    if (m.has(key) || m.size < MAX_KEYS) m.set(key, (m.get(key) ?? 0) + 1);
    else m.set('(other)', (m.get('(other)') ?? 0) + 1);
  }

  record(r: Omit<Rejection, 'at'>): void {
    this.total++;
    this.bump(this.byStatus, String(r.status));
    this.bump(this.byCode, r.code.slice(0, 40));
    this.bump(this.byRoute, r.route);
    this.ring.push({ ...r, at: new Date(this.now()).toISOString() });
    if (this.ring.length > RING_SIZE) this.ring.shift();
  }

  snapshot(): MonitorSnapshot {
    const cutoff = this.now() - WINDOW_MS;
    const authFails = new Map<string, number>();
    let rate = 0;
    for (const r of this.ring) {
      if (Date.parse(r.at) < cutoff) continue;
      if (r.status === 401 || r.status === 403) authFails.set(r.client, (authFails.get(r.client) ?? 0) + 1);
      if (r.status === 429) rate++;
    }
    const warnings: MonitorWarning[] = [];
    for (const [client, count] of authFails) {
      if (count >= SUSPICIOUS_AUTH_FAILURES) {
        warnings.push({ level: 'CRITICAL', kind: 'repeated-auth-failures', client, count, message: `Client ${client} was refused ${count} times in the last 5 minutes (401/403): possible token guessing or privilege probing.` });
      }
    }
    if (rate > 0) warnings.push({ level: 'WARNING', kind: 'rate-limited', count: rate, message: `${rate} request(s) were rate-limited in the last 5 minutes.` });
    return {
      since: this.since,
      total: this.total,
      byStatus: Object.fromEntries(this.byStatus),
      byCode: Object.fromEntries(this.byCode),
      byRoute: Object.fromEntries(this.byRoute),
      recent: this.ring.slice().reverse(),
      warnings,
      ringSize: RING_SIZE,
    };
  }
}

export const MONITORED_STATUSES = new Set([400, 401, 403, 409, 413, 429]);
