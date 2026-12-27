/**
 * One-time migration: signs a pre-signature state file (data/state.json) with the configured ledger secret.
 * Review the file first; signing makes whatever it contains trusted. A backup is kept as state.json.pre-signing.bak.
 * Usage: ARRAKIS_LEDGER_SECRET=... npm run state:sign
 */
import path from 'node:path';
import { loadConfig } from '../server/config';
import { Persistence } from '../server/persistence';

const config = loadConfig(process.env, path.resolve(import.meta.dirname, '..'));
const r = new Persistence(config.dataDir, config.ledgerSecret).signLegacy();
console.log(r.migrated ? `signed ${config.dataDir}/state.json (backup: state.json.pre-signing.bak)` : `nothing done: ${r.reason}`);
process.exit(r.migrated || r.reason === 'already signed' ? 0 : 1);
