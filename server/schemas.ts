import { z } from 'zod';

const num = (min: number, max: number) => z.number().finite().min(min).max(max);
const gridPoint = z.object({ x: z.number().int().min(0).max(27), y: z.number().int().min(0).max(17) });
const terrain = z.enum(['firm_sand', 'rock_outcrop', 'dune_ridge', 'drum_sand', 'coriolis_storm', 'worm_zone']);
const algorithm = z.enum(['astar_risk', 'dijkstra', 'shortest']);

export const scenarioPreset = z.enum([
  'nominal',
  'coriolis_storm',
  'harvester_fault',
  'siphon_attack',
  'worm_incursion',
  'drought',
]);

const scenarioConfig = z
  .object({
    stormIntensity: num(0.05, 0.6),
    wormAggression: num(0.6, 2),
    vaporatorEfficiency: num(0.1, 1),
    incursionZoneId: z.string().min(1).max(40),
  })
  .partial()
  .strict();

export const schemas = {
  speed: z.object({ speedMultiplier: z.union([z.literal(1), z.literal(2), z.literal(4)]) }).strict(),
  scenario: z.object({ scenario: scenarioPreset, config: scenarioConfig.optional() }).strict(),
  scenarioConfig,
  optimization: z
    .object({
      totalHarvesters: z.number().int().min(0).max(40),
      waterBudgetLph: num(0, 5000),
      maxRiskCeiling: num(5, 200),
      stormDrag: num(0, 0.6),
    })
    .partial()
    .strict(),
  autopilot: z.object({ enabled: z.boolean() }).strict(),
  environment: z
    .object({
      mode: z.enum(['SIMULATED', 'REPLAY', 'HYBRID']),
      datasetId: z.string().min(3).max(64).optional(),
      startTime: z.string().min(10).max(40).optional(),
      perturbation: z
        .object({ tempOffsetC: z.number().finite(), humidityScale: z.number().finite(), precipScale: z.number().finite(), windScale: z.number().finite() })
        .partial()
        .strict()
        .optional(),
    })
    .strict(),
  terrainSource: z
    .object({
      mode: z.enum(['SIMULATED', 'REAL_RELIEF']),
      datasetId: z.string().min(3).max(64).optional(),
      reliefWeight: z.number().finite().optional(),
    })
    .strict(),
  live: z.object({ enabled: z.boolean(), site: z.string().min(1).max(40).optional() }).strict(),
  thumper: z
    .object({
      active: z.boolean().optional(),
      location: z.object({ x: num(0, 100), y: num(0, 100) }).optional(),
    })
    .strict(),
  recall: z.object({ recall: z.boolean() }).strict(),
  zoneLock: z.object({ locked: z.boolean() }).strict(),
  waterPolicy: z
    .object({
      rationLevelPct: num(50, 120),
      stillsuitReclaimPct: num(70, 96),
      vaporatorBoostPct: num(60, 130),
      coolingRecyclePct: num(50, 95),
    })
    .strict(),
  waterOverride: z.object({ mode: z.enum(['NORMAL', 'CONSERVE', 'EMERGENCY']).nullable() }).strict(),
  securityInject: z.object({ kind: z.enum(['tamper', 'siphon', 'restore']) }).strict(),
  fleetPrefs: z
    .object({
      autoDispatch: z.boolean(),
      routeAlgorithm: algorithm,
      wormRiskWeight: num(0, 5),
      waterWeight: num(0, 3),
    })
    .partial()
    .strict(),
  unitCommand: z.object({ command: z.enum(['RECALL', 'HOLD', 'RELEASE']) }).strict(),
  dispatch: z.object({ targetId: z.string().min(1).max(60) }).strict(),
  terrain: z.object({ cells: z.array(gridPoint.extend({ terrain })).min(1).max(200) }).strict(),
  solve: z
    .object({
      start: gridPoint,
      goal: gridPoint,
      options: z
        .object({ algorithm: algorithm, wormRiskWeight: num(0, 5), waterWeight: num(0, 3) })
        .partial()
        .strict()
        .optional(),
    })
    .strict(),
  alertAck: z.object({ alertId: z.string().min(1).max(80) }).strict(),
  ledgerPage: z.object({
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
};
