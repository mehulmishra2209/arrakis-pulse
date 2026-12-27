// node e2e/run-cinematic.mjs <group> [<group> ...]
// groups: cinematic | contrast:desert | contrast:mountain | contrast:galaxy | perf | perf:running | shots:<name>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!fs.existsSync('dist/index.html')) { console.error('Run `npm run build` first.'); process.exit(1); }
fs.mkdirSync('e2e/out', { recursive: true });
const port = 4600 + Math.floor(Math.random() * 300);
const env = {
  ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_ONBOARDING_BYPASS: 'true', ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '100000', /* test traffic only; the limiter itself is covered by tests/api.test.ts */
  ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-cin-')),
  ARRAKIS_OPERATOR_TOKEN: 'operator-token-123456', ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567', ARRAKIS_LEDGER_SECRET: 'cinematic-secret-0123456789ab',
  E2E_BASE_URL: `http://127.0.0.1:${port}`,
};
const SCENES = ['desert', 'mountain', 'galaxy'];
const shots = (name, list) => list.map(([scene, hour, mode, file, mod, fx]) => ['shots.mjs', scene, String(hour), mode, `docs/screenshots/${file}`, mod ?? 'overview', fx ?? 'full']);
const JOBS = {
  cinematic: [['cinematic.mjs']],
  opening: [['opening.mjs']],
  'contrast:desert': [['contrast.mjs', 'desert', '12'], ['contrast.mjs', 'desert', '0'], ['contrast.mjs', 'desert', '12', 'spice']],
  'contrast:mountain': [['contrast.mjs', 'mountain', '12'], ['contrast.mjs', 'mountain', '0'], ['contrast.mjs', 'mountain', '12', 'sandworm']],
  'contrast:galaxy': [['contrast.mjs', 'galaxy', '12'], ['contrast.mjs', 'galaxy', '0'], ['contrast.mjs', 'galaxy', '12', 'security']],
  perf: SCENES.flatMap((s) => ['full', 'lite', 'off'].map((fx) => ['perf.mjs', s, fx, 'paused'])),
  ...Object.fromEntries(SCENES.map((s) => [`perf:${s}`, ['full', 'lite', 'off'].map((fx) => ['perf.mjs', s, fx, 'paused'])])),
  'perf:modules': ['overview', 'spice', 'sandworm', 'water', 'security', 'pathfinding'].map((m) => ['perf.mjs', 'auto', 'full', 'running', m]),
  'perf:running': SCENES.map((s) => ['perf.mjs', s, 'full', 'running']),
  'shots:desert': shots('desert', [['desert', 12, 'clean', 'desert-noon-scenery.png'], ['desert', 17.5, 'clean', 'desert-dusk-scenery.png'], ['desert', 0, 'clean', 'desert-night-scenery.png'], ['desert', 12, 'ui', 'desert-command-spice.png', 'spice']]),
  'shots:mountain': shots('mountain', [['mountain', 12, 'clean', 'mountain-noon-scenery.png'], ['mountain', 17.5, 'clean', 'mountain-dusk-scenery.png'], ['mountain', 0, 'clean', 'mountain-night-scenery.png'], ['mountain', 17.5, 'ui', 'mountain-command-sandworm.png', 'sandworm']]),
  'shots:galaxy': shots('galaxy', [['galaxy', 12, 'clean', 'galaxy-day-scenery.png'], ['galaxy', 0, 'clean', 'galaxy-night-scenery.png'], ['galaxy', 12, 'ui', 'galaxy-grand-command.png', 'overview'], ['galaxy', 12, 'ui', 'galaxy-security.png', 'security']]),
};
const groups = process.argv.slice(2);
for (const g of groups) if (!JOBS[g]) { console.error('unknown group', g, Object.keys(JOBS).join(', ')); process.exit(2); }
fs.mkdirSync('docs/screenshots', { recursive: true });

const server = spawn('node_modules/.bin/tsx', ['server/index.ts'], { env, stdio: 'ignore' });
const up = async () => { for (let i = 0; i < 80; i++) { try { if ((await fetch(`${env.E2E_BASE_URL}/api/health`)).ok) return true; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 250)); } return false; };
let failed = 0;
try {
  if (!(await up())) throw new Error('server did not start');
  for (const g of groups) for (const [script, ...args] of JOBS[g]) {
    const t0 = Date.now();
    const out = await new Promise((resolve) => {
      let pending = '';
      const onData = (d) => {
        pending += d;
        let i;
        while ((i = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, i); pending = pending.slice(i + 1);
          if (line.startsWith('RESULT ')) fs.appendFileSync('e2e/out/results.jsonl', line.slice(7) + '\n');
          else if (line.trim()) console.log(line);   // stream live so a hang shows where it stopped
        }
      };
      const c = spawn('node', [`e2e/${script}`, ...args], { env, detached: true });
      const killGroup = (sig) => { try { process.kill(-c.pid, sig); } catch { /* already gone */ } };
      c.stdout.on('data', onData); c.stderr.on('data', onData);
      const kill = setTimeout(() => killGroup('SIGKILL'), +(process.env.JOB_TIMEOUT_MS ?? 100000));
      c.on('exit', (code, signal) => { clearTimeout(kill); killGroup('SIGKILL'); /* never leave a browser behind */ resolve({ code: signal ? `killed by ${signal}` : code }); });
    });
    // Any non-zero exit OR a kill (null/signal) is a failure: a hung suite must never look green.
    if (out.code !== 0) { failed++; console.log(`  -> FAILED (${out.code}) after ${((Date.now() - t0) / 1000).toFixed(0)}s: e2e/${script} ${args.join(' ')}`); }
  }
} finally { server.kill(); }
console.log(failed ? `\n${failed} job(s) failed` : '\nAll jobs passed');
process.exit(failed ? 1 : 0);
