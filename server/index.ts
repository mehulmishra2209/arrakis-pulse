import { loadConfig, loadDotEnv } from './config';
import { createApp } from './app';
import { SimulationRuntime } from './runtime';
import { LiveFeed } from './liveData';

const dotenvKeys = loadDotEnv();
const config = loadConfig();
const runtime = new SimulationRuntime(config);
const live = new LiveFeed(runtime.sim, undefined, 5 * 60_000, undefined, process.env.ARRAKIS_WEATHER_URL || undefined);
const app = createApp(config, runtime, live);
if (['1', 'true', 'yes', 'on'].includes((process.env.ARRAKIS_LIVE_DATA ?? '').toLowerCase())) void live.setEnabled(true).then((st) => console.log(`[ARRAKIS-PULSE] live environment: ${st.state} (${st.site.name}) - ${st.note}`));

const server = app.listen(config.port, config.host, () => {
  const base = `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`;
  console.log(`[ARRAKIS-PULSE] API listening on ${base} (${config.production ? 'production' : 'development'})`);
  console.log(`[ARRAKIS-PULSE] ${runtime.restoredFromDisk ? `restored tick ${runtime.sim.state.clock.tick} from disk` : 'fresh simulation'}; ledger ${runtime.sim.state.audit.chainIntact ? 'verified' : 'FAILED VERIFICATION'}`);
  if (config.onboardingBypass) console.warn(`[ARRAKIS-PULSE] WARNING: ARRAKIS_ONBOARDING_BYPASS is on, so ?intro=0 skips operator onboarding. For tests and troubleshooting only${config.production ? '; do NOT leave this on in a production deployment' : ''}.`);
  if (config.staticDir) console.log(`[ARRAKIS-PULSE] serving built client from ${config.staticDir}`);
  else console.log('[ARRAKIS-PULSE] no built client found; run `npm run build`, or use `npm run dev` and open http://localhost:5173');
  if (dotenvKeys.length) console.log(`[ARRAKIS-PULSE] loaded ${dotenvKeys.length} setting(s) from .env (${dotenvKeys.join(', ')})`);
  if (config.devSecretsFile) {
    // Development convenience only: the token travels in the URL *fragment*, which browsers never send to servers.
    console.log(`[ARRAKIS-PULSE] dev credentials stored in ${config.devSecretsFile} (run \`npm run keys\` to show them again)`);
    const origins = [...(config.staticDir ? [base] : []), 'http://localhost:5173'];
    for (const o of origins) {
      console.log(`[ARRAKIS-PULSE] operator sign-in:  ${o}/#access=${config.operatorToken}`);
      console.log(`[ARRAKIS-PULSE] admin sign-in:     ${o}/#access=${config.adminToken}`);
    }
  } else {
    console.log('[ARRAKIS-PULSE] operator/admin keys come from your environment (ARRAKIS_OPERATOR_TOKEN / ARRAKIS_ADMIN_TOKEN); enter one via Access in the UI.');
  }
});

function shutdown() {
  live.stop();
  runtime.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
