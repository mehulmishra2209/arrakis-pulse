import { SseClient } from './sseClient';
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
import { LiveFeed } from './liveData';
import { MONITORED_STATUSES, SecurityMonitor, routeLabel } from './securityMonitor';

function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Request body failed validation.', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

export function createApp(config: ServerConfig, runtime: SimulationRuntime, live: LiveFeed = new LiveFeed(runtime.sim), monitor: SecurityMonitor = new SecurityMonitor()) {
  const app = express();
  const sim = runtime.sim;
  app.disable('x-powered-by');
  // Only behind an explicitly configured, trusted proxy: otherwise req.ip is the socket address and X-Forwarded-For is ignored.
  if (config.trustProxy !== false) app.set('trust proxy', config.trustProxy);

  // ---- rejected-request monitor (in memory, bounded, no tokens or bodies) ----
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (!req.path.startsWith('/api') || !MONITORED_STATUSES.has(res.statusCode)) return;
      monitor.record({
        status: res.statusCode,
        code: String(res.locals.errorCode ?? 'UNKNOWN'),
        method: req.method,
        route: routeLabel(req.route?.path ? `${req.baseUrl}${req.route.path}` : undefined, req.path),
        role: req.role ?? null,
        tokenPresented: Boolean(req.header('authorization')),
        client: monitor.clientId(req.ip),
      });
    });
    next();
  });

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
    const client = new SseClient(res, { maxBacklogBytes: config.sseMaxBacklogBytes, stallMs: config.sseStallMs });
    client.sendSnapshot(runtime.snapshotJson());
    const unsubscribe = runtime.subscribe((json) => client.sendSnapshot(json));
    const heartbeat = setInterval(() => client.heartbeat(), 15_000);
    // Also checked while the simulation is paused (no snapshots are produced then).
    const stallWatch = setInterval(() => client.checkStall(), Math.min(5_000, config.sseStallMs));
    req.on('close', () => {
      client.close();
      clearInterval(heartbeat);
      clearInterval(stallWatch);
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
  // Admin only (changed from operator in the security phase): a reset discards the ledger chain, the event log and the saved state.
  app.post('/api/sim/reset', admin, (_req, res) => {
    runtime.reset('admin');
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

  // ---- live environment (optional real weather; falls back to the simulator) ----
  app.get('/api/live', viewer, (_req, res) => res.json({ ok: true, live: live.status() }));
  app.post('/api/live', operator, async (req, res, next) => {
    try {
      const b = parse(schemas.live, req.body);
      if (b.enabled && sim.state.environment) {
        throw new ApiError(409, 'ENVIRONMENT_CONFLICT', 'A stored-dataset environment (REPLAY/HYBRID) is active. Switch it to SIMULATED before enabling live weather.');
      }
      let status;
      try { status = await live.setEnabled(b.enabled, b.site); }
      catch (e) { throw new ApiError(400, 'UNKNOWN_SITE', e instanceof Error ? e.message : 'Invalid request.'); }
      res.json({ ok: true, live: status, state: runtime.snapshot() });
    } catch (e) { next(e); }
  });

  // ---- hybrid environment: stored real datasets (REPLAY) and what-if branches (HYBRID) ----
  app.get('/api/environment', viewer, (_req, res) => {
    res.json({
      ok: true,
      mode: sim.state.environment?.mode ?? 'SIMULATED',
      current: sim.state.environment ?? null,
      datasets: sim.listDatasets(),
      rejected: runtime.catalog.rejected,
      liveWeatherEnabled: live.status().enabled,
    });
  });
  app.post('/api/environment', operator, (req, res) => {
    const b = parse(schemas.environment, req.body);
    if (b.mode !== 'SIMULATED' && live.status().enabled) {
      throw new ApiError(409, 'ENVIRONMENT_CONFLICT', 'Live weather is on. Switch it off before using a stored dataset (the two would fight over the scenario).');
    }
    try {
      sim.setEnvironment(b, actor(req));
    } catch (e) {
      throw new ApiError(400, 'BAD_ENVIRONMENT', e instanceof Error ? e.message : 'Invalid environment request.');
    }
    ok(res);
  });

  // ---- hybrid terrain: stored real relief (REAL_RELIEF) scales route cost; SIMULATED is the default ----
  app.get('/api/terrain-source', viewer, (_req, res) => {
    res.json({
      ok: true,
      mode: sim.state.geo?.mode ?? 'SIMULATED',
      current: sim.state.geo ?? null,
      datasets: sim.listTerrainDatasets(),
      rejected: runtime.terrainCatalog.rejected,
    });
  });
  app.post('/api/terrain-source', operator, (req, res) => {
    const b = parse(schemas.terrainSource, req.body);
    try {
      sim.setTerrainSource(b, actor(req));
    } catch (e) {
      throw new ApiError(400, 'BAD_TERRAIN_SOURCE', e instanceof Error ? e.message : 'Invalid terrain source request.');
    }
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
  app.get('/api/security/rejections', operator, (_req, res) => {
    res.json({ ok: true, ...monitor.snapshot() });
  });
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
      let html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
      // Only a server started with ARRAKIS_ONBOARDING_BYPASS=true tells the client that `?intro=0` may skip onboarding.
      if (config.onboardingBypass) html = html.replace('</head>', '<meta name="arrakis-onboarding-bypass" content="true"></head>');
      res.type('html').send(html);
    });
  }

  // ---- error handler ------------------------------------------------------
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.locals.errorCode = err.code;
      res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      res.locals.errorCode = 'BAD_JSON';
      res.status(400).json({ ok: false, error: { code: 'BAD_JSON', message: 'Request body is not valid JSON.' } });
      return;
    }
    if ((err as { type?: string }).type === 'entity.too.large') {
      res.locals.errorCode = 'TOO_LARGE';
      res.status(413).json({ ok: false, error: { code: 'TOO_LARGE', message: 'Request body too large.' } });
      return;
    }
    console.error('[api] unhandled error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Internal server error.' } });
  });

  return app;
}

export { roleForToken };
