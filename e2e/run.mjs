// Starts the production server on a free port with throw-away secrets, runs both browser suites, stops the server.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!fs.existsSync('dist/index.html')) { console.error('Run `npm run build` first.'); process.exit(1); }
fs.mkdirSync('e2e/out', { recursive: true });
const port = 4100 + Math.floor(Math.random() * 500);
const env = {
  ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500',
  ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-e2e-')),
  ARRAKIS_OPERATOR_TOKEN: 'operator-token-123456', ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567', ARRAKIS_LEDGER_SECRET: 'e2e-secret-0123456789abcdef',
  E2E_BASE_URL: `http://127.0.0.1:${port}`,
};
const server = spawn('node_modules/.bin/tsx', ['server/index.ts'], { env, stdio: 'ignore' });
const up = async () => { for (let i = 0; i < 60; i++) { try { if ((await fetch(`${env.E2E_BASE_URL}/api/health`)).ok) return true; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 250)); } return false; };
let failed = 0;
try {
  if (!(await up())) throw new Error('server did not start');
  for (const suite of ['e2e/controls.mjs', 'e2e/map-security.mjs']) {
    console.log(`\n=== ${suite}`);
    const code = await new Promise((res) => spawn('node', [suite], { env, stdio: 'inherit' }).on('exit', res));
    if (code) failed++;
  }
} finally { server.kill(); }
console.log(failed ? `\n${failed} suite(s) FAILED` : '\nAll E2E suites passed');
process.exit(failed ? 1 : 0);
