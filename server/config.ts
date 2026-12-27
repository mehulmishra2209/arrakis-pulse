import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ServerConfig {
  port: number;
  host: string;
  production: boolean;
  allowedOrigins: string[];
  ledgerSecret: string;
  operatorToken: string;
  adminToken: string;
  viewerToken: string | null;
  publicRead: boolean;
  dataDir: string;
  persist: boolean;
  tickMs: number;
  autostart: boolean;
  staticDir: string | null;
  /** Test/dev only: lets `?intro=0` skip the operator onboarding screen. Off by default; never enable on a public deployment. */
  onboardingBypass: boolean;
  rateLimitPerMin: number;
  /** Express `trust proxy` setting: false (default) or an explicit hop count / address list. Never `true`. */
  trustProxy: false | number | string;
  maxStreams: number;
  /** Per-viewer SSE write backlog (bytes) above which frames are skipped for that viewer. */
  sseMaxBacklogBytes: number;
  /** A viewer whose backlog stays above the limit this long (ms) is disconnected. */
  sseStallMs: number;
  /** Directory of real dataset files for REPLAY/HYBRID modes. */
  datasetDir: string;
  /** Load synthetic test fixtures too (never in a real deployment; they are always labelled as fixtures). */
  allowFixtures: boolean;
  fixtureDir: string;
  /** Directory of real terrain relief files (built offline by `npm run terrain:fetch`). */
  terrainDir: string;
  terrainFixtureDir: string;
  /** Where freshly generated development secrets were written (null when supplied via environment). */
  devSecretsFile: string | null;
}

/** Strict parser for ARRAKIS_TRUST_PROXY: unset/false = off; 1..5 = hop count; else a list of IPs/CIDRs or the loopback/linklocal/uniquelocal names. `true` is refused. */
export function parseTrustProxy(v: string | undefined): false | number | string {
  const t = (v ?? '').trim();
  if (t === '' || t.toLowerCase() === 'false' || t === '0') return false;
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n >= 1 && n <= 5) return n;
    throw new Error('ARRAKIS_TRUST_PROXY hop count must be between 1 and 5.');
  }
  if (t.toLowerCase() === 'true') throw new Error('ARRAKIS_TRUST_PROXY=true would trust every proxy and let clients spoof their address; give a hop count (1-5) or the proxy addresses.');
  const items = t.split(',').map((s) => s.trim());
  const ok = (s: string) => /^(loopback|linklocal|uniquelocal)$/.test(s) || /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(s);
  if (!items.every(ok)) throw new Error('ARRAKIS_TRUST_PROXY must be false, a hop count (1-5), or a comma-separated list of proxy IPs/CIDRs or loopback/linklocal/uniquelocal.');
  return items.join(',');
}

const rand = (n = 24) => randomBytes(n).toString('base64url');

const bool = (v: string | undefined, dflt: boolean) =>
  v === undefined || v === '' ? dflt : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

/**
 * Reads configuration from the environment. In production every secret must be supplied;
 * in development missing secrets are generated once and stored (mode 0600) under the data
 * directory so the persisted ledger keeps verifying across restarts. No secret is ever sent to
 * the browser or compiled into the client bundle.
 */
/**
 * Minimal .env reader (no dependency). Only fills variables that are NOT already set, so real environment
 * variables always win. Values are never logged.
 */
export function loadDotEnv(file = path.resolve(process.cwd(), '.env'), env: NodeJS.ProcessEnv = process.env): string[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const loaded: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m || raw.trimStart().startsWith('#')) continue;
    let v = m[2];
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1); else v = v.replace(/\s+#.*$/, '');
    if (v !== '' && env[m[1]] === undefined) { env[m[1]] = v; loaded.push(m[1]); }
  }
  return loaded;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, root = process.cwd()): ServerConfig {
  const production = env.NODE_ENV === 'production';
  const dataDir = path.resolve(root, env.ARRAKIS_DATA_DIR ?? 'data');
  const persist = bool(env.ARRAKIS_PERSIST, true);

  let ledgerSecret = env.ARRAKIS_LEDGER_SECRET ?? '';
  let operatorToken = env.ARRAKIS_OPERATOR_TOKEN ?? '';
  let adminToken = env.ARRAKIS_ADMIN_TOKEN ?? '';
  let devSecretsFile: string | null = null;

  const missing = [
    !ledgerSecret && 'ARRAKIS_LEDGER_SECRET',
    !operatorToken && 'ARRAKIS_OPERATOR_TOKEN',
    !adminToken && 'ARRAKIS_ADMIN_TOKEN',
  ].filter(Boolean) as string[];

  if (missing.length > 0) {
    if (production) {
      throw new Error(
        `Missing required environment variables for production: ${missing.join(', ')}. ` +
          'Copy .env.example, set strong random values, and export them before `npm start`.',
      );
    }
    devSecretsFile = path.join(dataDir, '.dev-secrets.json');
    let stored: Record<string, string> = {};
    try {
      stored = JSON.parse(fs.readFileSync(devSecretsFile, 'utf8'));
    } catch {
      /* first run */
    }
    stored.ledgerSecret ??= rand(32);
    stored.operatorToken ??= rand();
    stored.adminToken ??= rand();
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(devSecretsFile, JSON.stringify(stored, null, 2), { mode: 0o600 });
    ledgerSecret ||= stored.ledgerSecret;
    operatorToken ||= stored.operatorToken;
    adminToken ||= stored.adminToken;
  }

  if (ledgerSecret.length < 16) throw new Error('ARRAKIS_LEDGER_SECRET must be at least 16 characters.');
  if (operatorToken.length < 12 || adminToken.length < 12) {
    throw new Error('Operator and admin tokens must be at least 12 characters.');
  }
  if (operatorToken === adminToken) throw new Error('Operator and admin tokens must differ.');

  const port = Number(env.PORT ?? 4100);
  const staticDir = path.resolve(root, 'dist');
  const origins = (env.ARRAKIS_ALLOWED_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:4100,http://127.0.0.1:4100')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    port,
    host: env.HOST ?? '127.0.0.1',
    production,
    allowedOrigins: origins,
    ledgerSecret,
    operatorToken,
    adminToken,
    viewerToken: env.ARRAKIS_VIEWER_TOKEN || null,
    publicRead: bool(env.ARRAKIS_PUBLIC_READ, true),
    dataDir,
    persist,
    tickMs: Math.max(100, Number(env.ARRAKIS_TICK_MS ?? 2000)),
    autostart: bool(env.ARRAKIS_AUTOSTART, true),
    staticDir: fs.existsSync(path.join(staticDir, 'index.html')) ? staticDir : null,
    onboardingBypass: bool(env.ARRAKIS_ONBOARDING_BYPASS, false),
    rateLimitPerMin: Number(env.ARRAKIS_RATE_LIMIT ?? 240),
    trustProxy: parseTrustProxy(env.ARRAKIS_TRUST_PROXY),
    maxStreams: Math.max(1, Number(env.ARRAKIS_MAX_STREAMS ?? 64)),
    sseMaxBacklogBytes: Math.max(65_536, Number(env.ARRAKIS_SSE_MAX_BACKLOG_BYTES ?? 524_288)),
    sseStallMs: Math.max(1_000, Number(env.ARRAKIS_SSE_STALL_MS ?? 30_000)),
    datasetDir: path.resolve(root, env.ARRAKIS_DATASET_DIR ?? 'datasets'),
    allowFixtures: bool(env.ARRAKIS_ALLOW_FIXTURES, false),
    fixtureDir: path.resolve(root, 'tests/fixtures/environment'),
    terrainDir: path.resolve(root, env.ARRAKIS_TERRAIN_DIR ?? 'datasets/terrain'),
    terrainFixtureDir: path.resolve(root, 'tests/fixtures/terrain'),
    devSecretsFile,
  };
}
