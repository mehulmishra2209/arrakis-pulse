import { loadConfig } from './config';
import { createApp } from './app';
import { SimulationRuntime } from './runtime';

const config = loadConfig();
const runtime = new SimulationRuntime(config);
const app = createApp(config, runtime);

const server = app.listen(config.port, config.host, () => {
  const base = `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`;
  console.log(`[ARRAKIS-PULSE] API listening on ${base} (${config.production ? 'production' : 'development'})`);
  console.log(`[ARRAKIS-PULSE] ${runtime.restoredFromDisk ? `restored tick ${runtime.sim.state.clock.tick} from disk` : 'fresh simulation'}; ledger ${runtime.sim.state.audit.chainIntact ? 'verified' : 'FAILED VERIFICATION'}`);
  if (config.staticDir) console.log(`[ARRAKIS-PULSE] serving built client from ${config.staticDir}`);
  else console.log('[ARRAKIS-PULSE] no built client found; run `npm run build`, or use `npm run dev` and open http://localhost:5173');
  if (config.devSecretsFile) {
    // Development convenience only: the token travels in the URL *fragment*, which browsers never send to servers.
    console.log(`[ARRAKIS-PULSE] dev credentials stored in ${config.devSecretsFile}`);
    console.log(`[ARRAKIS-PULSE] operator console:  http://localhost:5173/#access=${config.operatorToken}`);
    console.log(`[ARRAKIS-PULSE] admin console:     http://localhost:5173/#access=${config.adminToken}`);
  }
});

function shutdown() {
  runtime.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
