// Starts the production server on a free port with throw-away secrets, runs both browser suites, stops the server.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeWeather } from './fake-weather.mjs';

if (!fs.existsSync('dist/index.html')) { console.error('Run `npm run build` first.'); process.exit(1); }
fs.mkdirSync('e2e/out', { recursive: true });
const port = 4100 + Math.floor(Math.random() * 500);
const env = {
  ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_ONBOARDING_BYPASS: 'true', ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_ALLOW_FIXTURES: 'true', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '100000', /* test traffic only; the limiter itself is covered by tests/api.test.ts */
  ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-e2e-')),
  ARRAKIS_OPERATOR_TOKEN: 'operator-token-123456', ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567', ARRAKIS_LEDGER_SECRET: 'e2e-secret-0123456789abcdef',
  E2E_BASE_URL: `http://127.0.0.1:${port}`,
  ARRAKIS_WEATHER_URL: `http://127.0.0.1:${port + 500}/v1/forecast`, E2E_WEATHER_BASE: `http://127.0.0.1:${port + 500}`,
};
const weather = await startFakeWeather(port + 500);
const server = spawn('node_modules/.bin/tsx', ['server/index.ts'], { env, stdio: 'ignore' });
const up = async () => { for (let i = 0; i < 60; i++) { try { if ((await fetch(`${env.E2E_BASE_URL}/api/health`)).ok) return true; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 250)); } return false; };
let failed = 0;
try {
  if (!(await up())) throw new Error('server did not start');
  for (const suite of ['e2e/controls.mjs', 'e2e/map-security.mjs', 'e2e/workflows.mjs', 'e2e/live.mjs', 'e2e/mobile.mjs', 'e2e/hybrid.mjs', 'e2e/terrain.mjs', 'e2e/audit.mjs'].filter((x) => !process.env.E2E_ONLY || x.includes(process.env.E2E_ONLY))) {
    console.log(`\n=== ${suite}`);
    const code = await new Promise((res) => spawn('node', [suite], { env, stdio: 'inherit' }).on('exit', res));
    if (code) failed++;
  }
} finally { server.kill(); weather.close(); }
console.log(failed ? `\n${failed} suite(s) FAILED` : '\nAll E2E suites passed');
process.exit(failed ? 1 : 0);
