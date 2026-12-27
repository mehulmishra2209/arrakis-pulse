import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app';
import { loadConfig } from '../server/config';
import { SimulationRuntime } from '../server/runtime';

const MARK = 'arrakis-onboarding-bypass';
let server: Server | null = null;
afterEach(async () => { if (server) await new Promise<void>((r) => server!.close(() => r())); server = null; });

async function html(env: Record<string, string>, route = '/') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-ob-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.html'), '<!doctype html><html><head><title>t</title></head><body><div id="root"></div></body></html>');
  const config = loadConfig({ ARRAKIS_LEDGER_SECRET: 'bypass-ledger-secret-0123456789', ARRAKIS_OPERATOR_TOKEN: 'operator-token-123456', ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567', ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_DATA_DIR: path.join(root, 'data'), ...env } as NodeJS.ProcessEnv, root);
  const app = createApp(config, new SimulationRuntime(config));
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  const res = await fetch(`http://127.0.0.1:${(server!.address() as AddressInfo).port}${route}`);
  return { text: await res.text(), config };
}

describe('onboarding bypass is off unless the server is explicitly started with it', () => {
  it('a production server does not mark the page, so ?intro=0 cannot skip onboarding', async () => {
    const { text, config } = await html({ NODE_ENV: 'production' });
    expect(config.onboardingBypass).toBe(false);
    expect(text).not.toContain(MARK);
  });
  it('is off by default in every mode, including the SPA fallback routes', async () => {
    expect((await html({}, '/spice')).text).not.toContain(MARK);
  });
  it('only ARRAKIS_ONBOARDING_BYPASS=true marks the page (for tests and troubleshooting)', async () => {
    const { text, config } = await html({ ARRAKIS_ONBOARDING_BYPASS: 'true' });
    expect(config.onboardingBypass).toBe(true);
    expect(text).toContain(`<meta name="${MARK}" content="true">`);
  });
  it('other values do not enable it', async () => {
    for (const v of ['0', 'false', 'no', '', 'maybe']) expect((await html({ ARRAKIS_ONBOARDING_BYPASS: v })).config.onboardingBypass, v).toBe(false);
  });
});
