// Screenshots every module at several viewports: node e2e/pages-shots.mjs <outDir>   (starts its own server)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const outDir = process.argv[2] ?? 'docs/screenshots/before';
fs.mkdirSync(outDir, { recursive: true });
const port = 4900 + Math.floor(Math.random() * 90);
const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_ONBOARDING_BYPASS: 'true', ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'true', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '100000', ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-shots-')), ARRAKIS_OPERATOR_TOKEN: 'operator-token-123456', ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567', ARRAKIS_LEDGER_SECRET: 'cinematic-secret-0123456789ab' };
process.env.E2E_BASE_URL = `http://127.0.0.1:${port}`;
const server = spawn('node_modules/.bin/tsx', ['server/index.ts'], { env, stdio: 'ignore' });
const { launchBrowser, openPage, sleep } = await import('./lib.mjs');
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${process.env.E2E_BASE_URL}/api/health`)).ok) break; } catch {} await sleep(250); }
const b = await launchBrowser();
const problems = [];
const VIEWS = [['desktop', 1600, 900], ['tablet-landscape', 1024, 768], ['tablet-portrait', 768, 1024]];
const MODS = ['overview', 'spice', 'sandworm', 'water', 'security', 'pathfinding'];
try {
  for (const [vn, w, h] of VIEWS) {
    const p = await openPage(b, { query: '?intro=0', viewport: { width: w, height: h }, problems });
    await sleep(3000);
    for (const m of MODS) {
      await p.evaluate((m) => (location.hash = '/' + m), m);
      await sleep(2200);
      await p.screenshot({ path: `${outDir}/${vn}-${m}.png` });
    }
    await p.close();
  }
  console.log('shots saved to', outDir, 'problems:', problems.length); problems.slice(0, 10).forEach((x) => console.log(x));
} finally { await b.close(); server.kill('SIGKILL'); }
