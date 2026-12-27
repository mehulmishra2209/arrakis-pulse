import type {
  GridPoint,
  PathAlgorithm,
  PathfindingOptions,
  PathfindingResult,
  TerrainType,
} from './types';
import { CELL_KM, reliefEdgeFactor } from './terrainRelief';
import type { ReliefField } from './terrainRelief';

export const GRID_COLS = 28;
export const GRID_ROWS = 18;

export const TERRAIN_META: Record<
  TerrainType,
  { label: string; baseCost: number; waterCost: number; wormRisk: number; passable: boolean }
> = {
  firm_sand: {
    label: 'Firm Erg Sand',
    baseCost: 1.0,
    waterCost: 4.5,
    wormRisk: 1.2,
    passable: true,
  },
  rock_outcrop: {
    label: 'Shield Rock Outcrop',
    baseCost: 1.35,
    waterCost: 5.2,
    wormRisk: 0.05,
    passable: true,
  },
  dune_ridge: {
    label: 'Shifting Dune Ridge',
    baseCost: 1.75,
    waterCost: 7.4,
    wormRisk: 2.1,
    passable: true,
  },
  drum_sand: {
    label: 'Acoustic Drum Sand',
    baseCost: 1.3,
    waterCost: 6.0,
    wormRisk: 14.5,
    passable: true,
  },
  coriolis_storm: {
    label: 'Coriolis Storm Cell',
    baseCost: 2.6,
    waterCost: 15.0,
    wormRisk: 6.5,
    passable: true,
  },
  worm_zone: {
    label: 'Active Shai-Hulud Sign',
    baseCost: 2.2,
    waterCost: 9.0,
    wormRisk: 32.0,
    passable: true,
  },
};

export function createInitialDesertGrid(): TerrainType[][] {
  const grid: TerrainType[][] = Array.from({ length: GRID_ROWS }, () =>
    Array.from({ length: GRID_COLS }, () => 'firm_sand' as TerrainType),
  );

  // Shield wall & rock outcrops (safe low-seismic ridges)
  const rocks: Array<[number, number]> = [
    [2, 2], [3, 2], [4, 2], [4, 3], [5, 3], [6, 3],
    [3, 13], [4, 13], [5, 13], [5, 14], [6, 14],
    [13, 4], [14, 4], [14, 5], [15, 5], [15, 6],
    [19, 11], [20, 11], [21, 11], [21, 12], [22, 12],
    [24, 3], [25, 3], [25, 4],
  ];
  for (const [x, y] of rocks) grid[y][x] = 'rock_outcrop';

  // Dune ridges
  const dunes: Array<[number, number]> = [
    [8, 6], [8, 7], [9, 7], [9, 8], [10, 8],
    [11, 12], [12, 12], [12, 13], [13, 13],
    [17, 2], [18, 2], [18, 3], [19, 3],
    [22, 7], [23, 7], [23, 8],
  ];
  for (const [x, y] of dunes) grid[y][x] = 'dune_ridge';

  // Drum sand basins (high seismic amplification)
  for (let y = 7; y <= 10; y++) {
    for (let x = 11; x <= 14; x++) {
      grid[y][x] = 'drum_sand';
    }
  }
  for (let y = 3; y <= 5; y++) {
    for (let x = 19; x <= 21; x++) {
      grid[y][x] = 'drum_sand';
    }
  }

  // Active worm zones
  const wormCells: Array<[number, number]> = [
    [13, 9], [14, 9], [14, 10], [15, 9], [15, 10],
    [16, 13], [17, 13], [17, 14],
  ];
  for (const [x, y] of wormCells) grid[y][x] = 'worm_zone';

  // Coriolis storm pocket
  const stormCells: Array<[number, number]> = [
    [7, 10], [8, 10], [8, 11], [9, 11], [9, 12],
    [20, 6], [21, 6], [21, 7],
  ];
  for (const [x, y] of stormCells) grid[y][x] = 'coriolis_storm';

  return grid;
}

export function keyOf(x: number, y: number): number {
  return y * GRID_COLS + x;
}

/** Maps the 0..100 simulation plane onto the 28x18 tactical grid. */
export function mapToGrid(x: number, y: number): GridPoint {
  return {
    x: Math.max(0, Math.min(GRID_COLS - 1, Math.floor((x / 100) * GRID_COLS))),
    y: Math.max(0, Math.min(GRID_ROWS - 1, Math.floor((y / 100) * GRID_ROWS))),
  };
}

export function gridToMap(p: GridPoint): { x: number; y: number } {
  return { x: ((p.x + 0.5) / GRID_COLS) * 100, y: ((p.y + 0.5) / GRID_ROWS) * 100 };
}

/**
 * A cell marked as an active worm sign (`worm_zone`) is a confirmed hazard: for hold / abort /
 * damage decisions it counts as this much live worm risk on top of any sensed field. It is what makes
 * "no safe route" reachable: an operator-painted barrier of worm sign cannot be crossed safely.
 */
export const WORM_SIGN_RISK = 15;

/** Extra per-cell worm risk (row-major). Added on top of the terrain's intrinsic wormRisk. */
export type RiskLayer = ArrayLike<number>;

function neighborsOf(x: number, y: number): Array<{ x: number; y: number; stepLen: number }> {
  const dirs: Array<[number, number, number]> = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
  ];
  const out: Array<{ x: number; y: number; stepLen: number }> = [];
  for (const [dx, dy, stepLen] of dirs) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx >= 0 && nx < GRID_COLS && ny >= 0 && ny < GRID_ROWS) {
      out.push({ x: nx, y: ny, stepLen });
    }
  }
  return out;
}

/** Minimal binary min-heap keyed by f-score (ties broken toward deeper nodes). */
class OpenHeap {
  private nodes: number[] = [];
  constructor(
    private readonly f: Float64Array,
    private readonly g: Float64Array,
  ) {}
  get size() {
    return this.nodes.length;
  }
  private less(a: number, b: number): boolean {
    const fa = this.f[a];
    const fb = this.f[b];
    return fa < fb || (fa === fb && this.g[a] > this.g[b]);
  }
  push(n: number) {
    const arr = this.nodes;
    arr.push(n);
    let i = arr.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(arr[i], arr[parent])) break;
      [arr[i], arr[parent]] = [arr[parent], arr[i]];
      i = parent;
    }
  }
  pop(): number {
    const arr = this.nodes;
    const top = arr[0];
    const last = arr.pop()!;
    if (arr.length > 0) {
      arr[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < arr.length && this.less(arr[l], arr[m])) m = l;
        if (r < arr.length && this.less(arr[r], arr[m])) m = r;
        if (m === i) break;
        [arr[i], arr[m]] = [arr[m], arr[i]];
        i = m;
      }
    }
    return top;
  }
}

export interface PathSummary {
  distanceKm: number;
  estimatedWaterL: number;
  cumulativeWormRisk: number;
  hazardCellsCrossed: number;
  maxCellRisk: number;
  /** Only when real relief is supplied. */
  ascentM?: number;
  descentM?: number;
}

/** Scores an existing path against the current terrain and risk layer (used to re-evaluate in-flight routes). */
export function summarizePath(
  grid: TerrainType[][],
  path: GridPoint[],
  risk?: RiskLayer,
  relief?: ReliefField,
): PathSummary {
  let distanceKm = 0;
  let estimatedWaterL = 0;
  let cumulativeWormRisk = 0;
  let hazardCellsCrossed = 0;
  let maxCellRisk = 0;
  let ascentM = 0;
  let descentM = 0;
  for (let i = 1; i < path.length; i++) {
    const prev = path[i - 1];
    const curr = path[i];
    const stepLen = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const terrain = grid[curr.y][curr.x];
    const meta = TERRAIN_META[terrain];
    const extra = risk ? risk[keyOf(curr.x, curr.y)] ?? 0 : 0;
    distanceKm += stepLen * CELL_KM;
    // Relief scales the water estimate only; distance and worm risk never see it.
    const f = relief ? reliefEdgeFactor(relief, keyOf(prev.x, prev.y), keyOf(curr.x, curr.y), stepLen) : 1;
    estimatedWaterL += meta.waterCost * stepLen * f;
    if (relief) {
      const dz = relief.elevM[keyOf(curr.x, curr.y)] - relief.elevM[keyOf(prev.x, prev.y)];
      if (dz > 0) ascentM += dz;
      else descentM -= dz;
    }
    cumulativeWormRisk += (meta.wormRisk + extra) * stepLen;
    const hazard = extra + (terrain === 'worm_zone' ? WORM_SIGN_RISK : 0);
    if (hazard > maxCellRisk) maxCellRisk = hazard;
    if (terrain === 'worm_zone' || terrain === 'drum_sand' || terrain === 'coriolis_storm' || extra >= 10) {
      hazardCellsCrossed++;
    }
  }
  return {
    distanceKm: Math.round(distanceKm * 10) / 10,
    estimatedWaterL: Math.round(estimatedWaterL * 10) / 10,
    cumulativeWormRisk: Math.round(cumulativeWormRisk * 10) / 10,
    hazardCellsCrossed,
    maxCellRisk: Math.round(maxCellRisk * 10) / 10,
    ...(relief ? { ascentM: Math.round(ascentM * 10) / 10, descentM: Math.round(descentM * 10) / 10 } : {}),
  };
}

function runSingleSearch(
  grid: TerrainType[][],
  start: GridPoint,
  goal: GridPoint,
  algorithm: PathAlgorithm,
  wormRiskWeight: number,
  waterWeight: number,
  risk?: RiskLayer,
  relief?: ReliefField,
): Omit<PathfindingResult, 'baselineComparison'> {
  const t0 = performance.now();
  const totalNodes = GRID_COLS * GRID_ROWS;
  const gScore = new Float64Array(totalNodes).fill(Infinity);
  const fScore = new Float64Array(totalNodes).fill(Infinity);
  const cameFrom = new Int32Array(totalNodes).fill(-1);
  const closed = new Uint8Array(totalNodes);

  const startKey = keyOf(start.x, start.y);
  const goalKey = keyOf(goal.x, goal.y);

  const heuristic = (x: number, y: number): number => {
    if (algorithm === 'dijkstra') return 0;
    const dx = Math.abs(goal.x - x);
    const dy = Math.abs(goal.y - y);
    // Octile distance: admissible because the cheapest possible edge costs >= 1.0 per unit length.
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };

  gScore[startKey] = 0;
  fScore[startKey] = heuristic(start.x, start.y);
  const open = new OpenHeap(fScore, gScore);
  open.push(startKey);
  const explored: GridPoint[] = [];

  const empty = (found: boolean, path: GridPoint[]) => {
    const s = summarizePath(grid, path, risk, relief);
    return {
      algorithm,
      found,
      path,
      explored,
      totalSteps: Math.max(0, path.length - 1),
      distanceKm: s.distanceKm,
      estimatedWaterL: s.estimatedWaterL,
      cumulativeWormRisk: s.cumulativeWormRisk,
      hazardCellsCrossed: s.hazardCellsCrossed,
      ...(s.ascentM !== undefined ? { ascentM: s.ascentM, descentM: s.descentM } : {}),
      computeTimeMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  };

  while (open.size > 0) {
    const current = open.pop();
    if (closed[current]) continue;
    closed[current] = 1;

    const cx = current % GRID_COLS;
    const cy = Math.floor(current / GRID_COLS);
    explored.push({ x: cx, y: cy });

    if (current === goalKey) {
      const path: GridPoint[] = [];
      let cursor = goalKey;
      while (cursor !== -1) {
        path.push({ x: cursor % GRID_COLS, y: Math.floor(cursor / GRID_COLS) });
        cursor = cameFrom[cursor];
      }
      path.reverse();
      return empty(true, path);
    }

    for (const nb of neighborsOf(cx, cy)) {
      const nbKey = keyOf(nb.x, nb.y);
      if (closed[nbKey]) continue;

      const meta = TERRAIN_META[grid[nb.y][nb.x]];
      if (!meta.passable) continue;
      const extra = risk ? risk[nbKey] ?? 0 : 0;

      // Relief factor: >= 1, applied to movement and water cost only. The 'shortest' baseline never sees it.
      const rf = relief && algorithm !== 'shortest' ? reliefEdgeFactor(relief, current, nbKey, nb.stepLen) : 1;
      const edgeCost =
        algorithm === 'shortest'
          ? nb.stepLen * (meta.baseCost * 0.4 + 0.6)
          : nb.stepLen *
            (meta.baseCost * rf +
              ((meta.wormRisk + extra) / 5) * wormRiskWeight +
              (meta.waterCost / 10) * waterWeight * rf);

      const tentativeG = gScore[current] + edgeCost;
      if (tentativeG < gScore[nbKey]) {
        cameFrom[nbKey] = current;
        gScore[nbKey] = tentativeG;
        fScore[nbKey] = tentativeG + heuristic(nb.x, nb.y);
        open.push(nbKey);
      }
    }
  }

  return empty(false, []);
}

export function findDesertPath(
  grid: TerrainType[][],
  start: GridPoint,
  goal: GridPoint,
  options: PathfindingOptions,
  risk?: RiskLayer,
  relief?: ReliefField,
): PathfindingResult {
  const primary = runSingleSearch(
    grid,
    start,
    goal,
    options.algorithm,
    options.wormRiskWeight,
    options.waterWeight,
    risk,
    relief,
  );

  const baseline =
    options.algorithm === 'shortest'
      ? primary
      : runSingleSearch(grid, start, goal, 'shortest', 0, 0, risk, relief);

  const riskReductionPct =
    baseline.cumulativeWormRisk > 0
      ? Math.round(
          ((baseline.cumulativeWormRisk - primary.cumulativeWormRisk) /
            baseline.cumulativeWormRisk) *
            1000,
        ) / 10
      : 0;

  return {
    ...primary,
    baselineComparison: {
      shortestDistanceKm: baseline.distanceKm,
      shortestWormRisk: baseline.cumulativeWormRisk,
      riskReductionPct,
    },
  };
}
