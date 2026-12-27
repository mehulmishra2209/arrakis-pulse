import cors from 'cors';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Role, TerrainType } from '../shared/engine/types';
import { authenticate, requireRole, roleForToken } from './auth';
import type { ServerConfig } from './config';
import { ApiError } from './errors';
import type { SimulationRuntime } from './runtime';
import { schemas } from './schemas';

function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Request body failed validation.', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

export function createApp(config: ServerConfig, runtime: SimulationRuntime) {
  const app = express();
  const sim = runtime.sim;
  app.disable('x-powered-by');

  // ---- security headers ---------------------------------------------------
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    next();
  });

  // ---- CORS: explicit allow-list only ------------------------------------
  app.use(
    cors((req, cb) => {
      const origin = req.headers.origin;
      let allowed = !origin || config.allowedOrigins.includes(origin);
      if (!allowed && origin) {
        // The app's own origin is always allowed, so the bundled UI works on any host/port.
        // A page on another site cannot forge this: its Origin differs from our Host.
        try { allowed = new URL(origin).host === req.headers.host; } catch { allowed = false; }
      }
      if (!allowed) return cb(new ApiError(403, 'CORS_DENIED', `Origin ${origin} is not allowed.`));
      cb(null, {
        origin: true,
        methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
        allowedHeaders: ['Authorization', 'Content-Type'],
        maxAge: 600,
      });
    }),
  );

  app.use(express.json({ limit: '64kb' }));

  // ---- rate limiting (per client, mutating requests only) -----------------
  const hits = new Map<string, { n: number; reset: number }>();
  app.use((req, _res, next) => {
    if (req.method === 'GET' || req.method === 'OPTIONS') return next();
    const key = req.ip ?? 'unknown';
    const now = Date.now();
    const rec = hits.get(key);
    if (!rec || rec.reset < now) hits.set(key, { n: 1, reset: now + 60_000 });
    else if (++rec.n > config.rateLimitPerMin) return next(new ApiError(429, 'RATE_LIMITED', 'Too many requests; slow down.'));
    next();
  });

  app.use('/api', authenticate(config));

  const viewer = requireRole(config, 'viewer');
  const operator = requireRole(config, 'operator');
  const admin = requireRole(config, 'admin');
  const actor = (req: Request): Role => req.role ?? 'viewer';

  /** Standard success envelope. Mutations return the fresh snapshot so clients update immediately. */
  const ok = (res: Response, result?: unknown) =>
    res.json({ ok: true, result: result ?? null, state: runtime.snapshot() });

  // ---- read endpoints -----------------------------------------------------
  app.get('/api/health', (_req, res) => {
    const s = sim.state;
    res.json({
      ok: true,
      protocol: 'ARRAKIS-PULSE-5.0',
      tick: s.clock.tick,
      cycle: s.cycle,
      running: s.running,
      speed: s.speedMultiplier,
      scenario: s.scenario,
      publicRead: config.publicRead,
      persistence: config.persist,
    });
  });

  app.get('/api/whoami', (req, res) => {
    res.json({ ok: true, role: req.role ?? (config.publicRead ? 'viewer' : null), publicRead: config.publicRead });
  });

  app.get('/api/state', viewer, (_req, res) => {
    res.type('application/json').send(runtime.snapshotJson());
  });

  // Server-sent events: one snapshot on connect, then one per state change.
  app.get('/api/stream', viewer, (req, res) => {
    if (runtime.subscriberCount >= config.maxStreams) {
      throw new ApiError(503, 'TOO_MANY_STREAMS', 'The server is at its live-stream connection limit; retry shortly.');
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const send = (json: string) => res.write(`event: snapshot\ndata: ${json}\n\n`);
    send(runtime.snapshotJson());
    const unsubscribe = runtime.subscribe(send);
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.get('/api/security/ledger', viewer, (req, res) => {
    const q = parse(schemas.ledgerPage, req.query);
    res.json({ ok: true, ...sim.ledgerPage(q.offset, q.limit), audit: sim.state.audit });
  });

  app.get('/api/pathfinding/grid', viewer, (_req, res) => {
    res.json({ ok: true, grid: sim.state.terrain, cellRisk: sim.state.cellRisk, stormCells: sim.state.stormCells });
  });

  app.post('/api/pathfinding/solve', viewer, (req, res) => {
    const b = parse(schemas.solve, req.body);
    const result = sim.planRoute(b.start, b.goal, b.options);
    res.json({ ok: true, result });
  });

  app.post('/api/spice/optimize', viewer, (req, res) => {
    const b = parse(schemas.optimization, req.body);
    res.json({ ok: true, result: sim.previewOptimization(b) });
  });

  // ---- simulation control -------------------------------------------------
  app.post('/api/sim/start', operator, (req, res) => (sim.setRunning(true, actor(req)), ok(res)));
  app.post('/api/sim/resume', operator, (req, res) => (sim.setRunning(true, actor(req)), ok(res)));
  app.post('/api/sim/pause', operator, (req, res) => (sim.setRunning(false, actor(req)), ok(res)));
  app.post('/api/sim/step', operator, (req, res) => {
    if (sim.state.running) throw new ApiError(409, 'SIM_RUNNING', 'Pause the simulation before single-stepping.');
    sim.stepOnce(actor(req));
    ok(res);
  });
  app.post('/api/sim/speed', operator, (req, res) => {
    const b = parse(schemas.speed, req.body);
    sim.setSpeed(b.speedMultiplier, actor(req));
    ok(res);
  });
  app.post('/api/sim/reset', operator, (req, res) => {
    runtime.reset(actor(req) === 'admin' ? 'admin' : 'operator');
    ok(res);
  });
  app.post('/api/sim/scenario', operator, (req, res) => {
    const b = parse(schemas.scenario, req.body);
    sim.setScenario(b.scenario, b.config, actor(req));
    ok(res);
  });
  app.patch('/api/sim/scenario-config', operator, (req, res) => {
    const b = parse(schemas.scenarioConfig, req.body);
    sim.updateScenarioConfig(b, actor(req));
    ok(res);
  });

  // ---- spice --------------------------------------------------------------
  app.post('/api/spice/apply', operator, (req, res) => {
    const b = parse(schemas.optimization, req.body);
    sim.rebalanceFleet(Object.keys(b).length ? b : undefined, actor(req));
    ok(res);
  });
  app.post('/api/spice/autopilot', operator, (req, res) => {
    sim.setAutopilot(parse(schemas.autopilot, req.body).enabled, actor(req));
    ok(res);
  });

  // ---- sandworm / hazard --------------------------------------------------
  app.post('/api/sandworm/thumper', operator, (req, res) => {
    const b = parse(schemas.thumper, req.body);
    const active = b.active ?? (b.location ? true : !sim.state.sandworm.thumperActive);
    sim.setThumper(active, b.location, actor(req));
    ok(res);
  });
  app.post('/api/sandworm/recall', operator, (req, res) => {
    const b = parse(schemas.recall, req.body);
    sim.recallCrawlers(b.recall, actor(req));
    ok(res);
  });
  app.post('/api/zones/:zoneId/lock', operator, (req, res) => {
    const b = parse(schemas.zoneLock, req.body);
    if (!sim.setZoneLock(String(req.params.zoneId), b.locked, actor(req))) throw new ApiError(404, 'ZONE_NOT_FOUND', 'Unknown zone.');
    ok(res);
  });

  // ---- water --------------------------------------------------------------
  app.post('/api/water/policy', operator, (req, res) => {
    sim.setWaterPolicy(parse(schemas.waterPolicy, { ...sim.state.water.policy, ...(req.body ?? {}) }), actor(req));
    ok(res);
  });
  app.post('/api/water/override', operator, (req, res) => {
    sim.setWaterOverride(parse(schemas.waterOverride, req.body).mode, actor(req));
    ok(res);
  });

  // ---- security -----------------------------------------------------------
  app.post('/api/security/audit', operator, (req, res) => {
    const audit = sim.auditLedger(actor(req));
    ok(res, audit);
  });
  app.post('/api/security/inject', admin, (req, res) => {
    const b = parse(schemas.securityInject, req.body);
    const applied = sim.injectSecurity(b.kind, actor(req));
    if (!applied) throw new ApiError(409, 'NOT_APPLICABLE', b.kind === 'restore' ? 'No verified snapshot available to restore from.' : 'Ledger too short to tamper.');
    ok(res);
  });

  // ---- fleet & terrain ----------------------------------------------------
  app.post('/api/fleet/recalculate', operator, (req, res) => (sim.recalculateRoutes(actor(req)), ok(res)));
  app.post('/api/fleet/prefs', operator, (req, res) => {
    sim.setFleetPrefs(parse(schemas.fleetPrefs, req.body), actor(req));
    ok(res);
  });
  app.post('/api/fleet/:unitId/command', operator, (req, res) => {
    const b = parse(schemas.unitCommand, req.body);
    if (!sim.commandUnit(String(req.params.unitId), b.command, actor(req))) throw new ApiError(409, 'COMMAND_REJECTED', 'Unknown unit or the unit has no mission to recall.');
    ok(res);
  });
  app.post('/api/fleet/:unitId/dispatch', operator, (req, res) => {
    const b = parse(schemas.dispatch, req.body);
    const err = sim.dispatchUnit(String(req.params.unitId), b.targetId, actor(req));
    if (err) throw new ApiError(409, 'DISPATCH_REJECTED', err);
    ok(res);
  });
  app.post('/api/pathfinding/terrain', operator, (req, res) => {
    const b = parse(schemas.terrain, req.body);
    const n = sim.editTerrain(b.cells as Array<{ x: number; y: number; terrain: TerrainType }>, actor(req));
    ok(res, { cellsChanged: n });
  });
  app.post('/api/pathfinding/terrain/reset', operator, (req, res) => (sim.resetTerrain(actor(req)), ok(res)));

  // ---- alerts -------------------------------------------------------------
  app.post('/api/alerts/ack', operator, (req, res) => {
    const b = parse(schemas.alertAck, req.body);
    if (!sim.acknowledgeAlert(b.alertId, actor(req))) throw new ApiError(404, 'ALERT_NOT_FOUND', 'Unknown alert.');
    ok(res);
  });
  app.post('/api/alerts/ack-all', operator, (req, res) => ok(res, { acknowledged: sim.acknowledgeAll(actor(req)) }));

  app.use('/api', (_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'Unknown API route.')));

  // ---- production static serving with SPA fallback ------------------------
  if (config.staticDir) {
    const dir = config.staticDir;
    app.use(express.static(dir, { maxAge: '1h', index: false }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.type('html').send(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'));
    });
  }

  // ---- error handler ------------------------------------------------------
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ ok: false, error: { code: 'BAD_JSON', message: 'Request body is not valid JSON.' } });
      return;
    }
    if ((err as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({ ok: false, error: { code: 'TOO_LARGE', message: 'Request body too large.' } });
      return;
    }
    console.error('[api] unhandled error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Internal server error.' } });
  });

  return app;
}

export { roleForToken };
