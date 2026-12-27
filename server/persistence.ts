import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_VERSION } from '../shared/engine/context';
import type { SimulationState } from '../shared/engine/types';

interface Envelope {
  schemaVersion: number;
  savedAt: string;
  state: SimulationState;
}

export class Persistence {
  private file: string;
  constructor(dir: string) {
    this.file = path.join(dir, 'state.json');
    fs.mkdirSync(dir, { recursive: true });
  }

  /** Returns the saved state, or null if missing, unreadable or from another schema version. */
  load(): SimulationState | null {
    try {
      const env = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Envelope;
      if (env.schemaVersion !== SCHEMA_VERSION) {
        console.warn(`[persist] ignoring saved state (schema ${env.schemaVersion}, expected ${SCHEMA_VERSION})`);
        return null;
      }
      const s = env.state;
      if (!s || !Array.isArray(s.zones) || !Array.isArray(s.transactions) || !s.fleet || !s.water) {
        console.warn('[persist] saved state failed shape check; starting fresh');
        return null;
      }
      return s;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[persist] could not read saved state:', (err as Error).message);
      return null;
    }
  }

  /** Atomic write: temp file then rename, so a crash never leaves a half-written snapshot. */
  save(state: SimulationState): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    const env: Envelope = { schemaVersion: SCHEMA_VERSION, savedAt: new Date().toISOString(), state };
    fs.writeFileSync(tmp, JSON.stringify(env), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  clear(): void {
    try {
      fs.rmSync(this.file);
    } catch {
      /* nothing to clear */
    }
  }
}
