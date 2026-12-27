// Shared helpers for the cinematic browser suites.
import { PNG } from 'pngjs';
import puppeteer from 'puppeteer-core';

export const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4100';
export const ADMIN = process.env.E2E_ADMIN_TOKEN ?? 'admin-token-1234567';
export const OP = process.env.E2E_OPERATOR_TOKEN ?? 'operator-token-123456';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launchBrowser() {
  let executablePath = process.env.CHROME_PATH;
  let extra = ['--no-sandbox'];
  if (!executablePath) {
    const { default: chromium } = await import('@sparticuz/chromium');
    executablePath = await chromium.executablePath();
    extra = chromium.args.filter((a) => a !== '--single-process' && a !== '--no-zygote');
  }
  const browser = await puppeteer.launch({ args: [...extra, '--disable-dev-shm-usage', '--hide-scrollbars'], executablePath, headless: process.env.CHROME_HEADLESS ?? 'shell', detached: true });
  // Chromium leaves zygote/renderer helpers behind when only the main PID is killed, so the whole
  // process GROUP is reaped, on close() and however else this process ends.
  const reap = () => {
    const pid = browser.process()?.pid;
    if (!pid) return;
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  };
  const close = browser.close.bind(browser);
  browser.close = async () => { try { await close(); } catch { /* browser already gone */ } finally { reap(); } };
  process.on('exit', reap);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { reap(); process.exit(130); });
  process.on('uncaughtException', (e) => { console.error(e); reap(); process.exit(1); });
  process.on('unhandledRejection', (e) => { console.error(e); reap(); process.exit(1); });
  return browser;
}

/** Opens the app with an operator key and records console problems. */
export async function openPage(browser, { query = '', viewport = { width: 1600, height: 900 }, problems = [] } = {}) {
  const p = await browser.newPage();
  p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`[console.${m.type()}] ${m.text()}`); });
  p.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`));
  await p.setViewport(viewport);
  await p.goto(`${BASE}/${query}#access=${OP}`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('.top-clock, .intro', { timeout: 20000 });
  return p;
}

export const post = (p, path, body) => p.evaluate(async (path, body, tok) => (await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: JSON.stringify(body ?? {}) })).status, path, body, path === '/api/sim/reset' ? ADMIN : OP);
export const getState = (p) => p.evaluate(async () => (await fetch('/api/state')).json());

/** Steps the (paused) simulation until the simulated local time is within 0.13 h of `hour`. */
export async function stepToHour(p, hour) {
  await post(p, '/api/sim/pause');
  for (let i = 0; i < 100; i++) {
    const s = await getState(p);
    const d = new Date(s.timestamp);
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    const diff = Math.min(Math.abs(h - hour), 24 - Math.abs(h - hour));
    if (diff <= 0.13) return h;
    const st = await post(p, '/api/sim/step');
    if (st === 429) { await sleep(1500); continue; } // server rate limit (by design): back off instead of failing silently
    if (st !== 200) throw new Error(`step failed with HTTP ${st}`);
  }
  throw new Error('could not reach target hour ' + hour);
}

export const decode = (buf) => PNG.sync.read(buf);
export const lum = (r, g, b) => {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
export const contrast = (l1, l2) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

/** Mean display luminance (0..255) and share of near-white pixels of a decoded PNG. */
export function frameStats(png) {
  let sum = 0, white = 0;
  const n = png.width * png.height;
  for (let i = 0; i < n; i++) {
    const r = png.data[i * 4], g = png.data[i * 4 + 1], b = png.data[i * 4 + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += y;
    if (r > 235 && g > 235 && b > 235) white++;
  }
  return { mean: sum / n, whiteShare: white / n };
}

/** Background luminance behind a text box: median of pixels that are not text-coloured. */
export function backgroundLuminance(png, rect, textRgb) {
  const x0 = Math.max(0, Math.floor(rect.x)), y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(png.width, Math.ceil(rect.x + rect.width)), y1 = Math.min(png.height, Math.ceil(rect.y + rect.height));
  const ls = [];
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
    const i = (y * png.width + x) * 4;
    const dr = png.data[i] - textRgb[0], dg = png.data[i + 1] - textRgb[1], db = png.data[i + 2] - textRgb[2];
    if (dr * dr + dg * dg + db * db < 70 * 70) continue; // looks like the text itself
    ls.push(lum(png.data[i], png.data[i + 1], png.data[i + 2]));
  }
  if (ls.length < 8) return null;
  ls.sort((a, b) => a - b);
  // Use the 80th percentile: the brightest plausible background under the text (worst case for light text).
  return ls[Math.floor(ls.length * 0.8)];
}
