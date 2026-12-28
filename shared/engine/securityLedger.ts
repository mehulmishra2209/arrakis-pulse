import { sha256Hex } from './crypto';
import type { Signer } from './crypto';
import type {
  LedgerAuditSummary,
  SpiceTransaction,
  TransactionStatus,
} from './types';

export const GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

export const AUTHORIZED_ROUTES = new Set([
  'SIETCH-TABR->CARTHAG-EXCHANGE',
  'SIETCH-TABR->ARRAKEEN-VAULT',
  'SIETCH-JACURUTU->ARRAKEEN-VAULT',
  'CAVE-OF-RIDGES->GUILD-HEIGHLINER',
  'CAVE-OF-RIDGES->ARRAKEEN-VAULT',
  'SIETCH-UMBU->CARTHAG-EXCHANGE',
  'SIETCH-UMBU->ARRAKEEN-VAULT',
  'ARRAKEEN-VAULT->GUILD-HEIGHLINER',
]);

export interface RecordFields {
  id: string;
  timestamp: string;
  cycle: number;
  sourceSietch: string;
  destinationGuild: string;
  commodity: SpiceTransaction['commodity'];
  kind: SpiceTransaction['kind'];
  category: string;
  detail: string;
  refSeq: number;
  quantityKg: number;
  unitPriceSolaris: number;
}

type HashedFields = RecordFields & { index: number; prevHash: string };

/**
 * Memoised SHA-256 of canonical payload strings. The key is the exact payload text, so an altered
 * block (different text) can never hit a stale entry: tamper detection is unaffected, while
 * re-auditing an unchanged chain costs a map lookup per block instead of a hash.
 */
const digestCache = new Map<string, string>();
function digest(payload: string): string {
  const hit = digestCache.get(payload);
  if (hit !== undefined) return hit;
  const h = sha256Hex(payload);
  if (digestCache.size > 60_000) digestCache.clear();
  digestCache.set(payload, h);
  return h;
}

const clean = (v: string) => v.replace(/[|\r\n]+/g, '/').slice(0, 240);

export function canonicalPayload(tx: HashedFields): string {
  return [
    tx.index,
    tx.id,
    tx.timestamp,
    tx.cycle,
    tx.sourceSietch,
    tx.destinationGuild,
    tx.commodity,
    tx.kind,
    clean(tx.category),
    clean(tx.detail),
    tx.refSeq,
    tx.quantityKg.toFixed(2),
    tx.unitPriceSolaris.toFixed(2),
    tx.prevHash,
  ].join('|');
}

export function createSignedTransaction(
  params: HashedFields,
  signer: Signer,
): SpiceTransaction {
  const routeKey = `${params.sourceSietch}->${params.destinationGuild}`;
  const blockHash = digest(canonicalPayload(params));
  const signature = signer.sign(blockHash, params.sourceSietch);
  return {
    ...params,
    authorizedRoute: params.kind === 'OPERATION' ? true : AUTHORIZED_ROUTES.has(routeKey),
    blockHash,
    signature,
    status: 'VERIFIED',
    anomalyScore: 0,
    anomalyReasons: [],
  };
}

/** Appends one signed record to an existing chain and returns the new chain (input is not mutated). */
export function appendRecord(
  chain: SpiceTransaction[],
  fields: RecordFields,
  signer: Signer,
): { chain: SpiceTransaction[]; tx: SpiceTransaction } {
  const last = chain[chain.length - 1];
  const tx = createSignedTransaction(
    { ...fields, index: chain.length, prevHash: last ? last.blockHash : GENESIS_HASH },
    signer,
  );
  return { chain: [...chain, tx], tx };
}

export interface LedgerAnchor {
  index: number;
  hash: string;
}

export interface VolumeStats { mean: number; std: number }

/** Trimmed mean / deviation of TRADE quantities: the baseline for the volume Z-score. */
export function computeVolumeStats(transactions: SpiceTransaction[]): VolumeStats {
  const quantities = transactions
    .filter((t) => t.kind === 'TRADE')
    .map((t) => t.quantityKg)
    .sort((a, b) => a - b);
  let mean = 0;
  let std = 80;
  if (quantities.length > 0) {
    const trim = Math.floor(quantities.length * 0.15);
    const core = quantities.slice(trim, Math.max(trim + 1, quantities.length - trim));
    mean = core.reduce((s, v) => s + v, 0) / core.length;
    const variance = core.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / Math.max(1, core.length);
    std = Math.max(80, mean * 0.18, Math.sqrt(variance));
  }
  return { mean, std };
}

/** Verifies one block (hash, chain link, signature) and fraud-scores it if it is a TRADE. */
function scoreOne(
  transactions: SpiceTransaction[],
  idx: number,
  stats: VolumeStats,
  signer: Signer,
): { tx: SpiceTransaction; tampered: boolean; sigFailed: boolean } {
  const tx = transactions[idx];
  const expectedPrev = idx === 0 ? GENESIS_HASH : transactions[idx - 1].blockHash;
  const expectedHash = digest(canonicalPayload(tx));
  const prevLinkBroken = tx.prevHash !== expectedPrev;
  const hashMismatch = tx.blockHash !== expectedHash;
  const sigMismatch = !signer.verify(tx.blockHash, tx.sourceSietch, tx.signature);
  const tampered = prevLinkBroken || hashMismatch || sigMismatch;

  const reasons: string[] = [];
  let anomalyScore = 0;
  if (hashMismatch) { reasons.push('SHA-256 payload digest mismatch (block altered)'); anomalyScore += 75; }
  if (prevLinkBroken) { reasons.push('Broken hash-chain link to predecessor block'); anomalyScore += 60; }
  if (sigMismatch) { reasons.push('HMAC signature verification failed'); anomalyScore += 50; }

  const routeKey = `${tx.sourceSietch}->${tx.destinationGuild}`;
  const authorizedRoute = tx.kind === 'OPERATION' ? true : AUTHORIZED_ROUTES.has(routeKey);

  if (tx.kind === 'TRADE') {
    if (!authorizedRoute) { reasons.push(`Unauthorized transit corridor (${routeKey})`); anomalyScore += 48; }
    const z = (tx.quantityKg - stats.mean) / stats.std;
    if (Math.abs(z) >= 2.2) {
      reasons.push(`Volume Z-score outlier (z=${z.toFixed(2)}, ${tx.quantityKg} kg)`);
      anomalyScore += Math.min(45, Math.round(Math.abs(z) * 12));
    }
    if (tx.commodity === 'MELANGE_RAW' && tx.unitPriceSolaris < 480) {
      reasons.push(`Below-floor spice valuation (${tx.unitPriceSolaris} Sol/kg)`);
      anomalyScore += 32;
    }
    const recent = transactions
      .slice(Math.max(0, idx - 3), idx)
      .filter((p) => p.kind === 'TRADE' && p.sourceSietch === tx.sourceSietch && Math.abs(tx.cycle - p.cycle) <= 1);
    if (recent.length >= 2) { reasons.push('Rapid split-manifest velocity burst'); anomalyScore += 28; }
  }
  anomalyScore = Math.min(100, anomalyScore);
  const status: TransactionStatus = tampered ? 'TAMPERED' : anomalyScore >= 40 ? 'FLAGGED' : 'VERIFIED';
  return { tx: { ...tx, authorizedRoute, status, anomalyScore, anomalyReasons: reasons }, tampered, sigFailed: sigMismatch };
}

function integrityScore(tampered: number, flagged: number, anchorOk: boolean): number {
  const penalty = Math.min(100, tampered * 35 + (anchorOk ? 0 : 35)) + Math.min(30, flagged * 3);
  return Math.max(0, Math.round((100 - penalty) * 10) / 10);
}

function anchorCheck(transactions: SpiceTransaction[], anchor: LedgerAnchor | null): boolean {
  return anchor === null || (anchor.index < transactions.length && transactions[anchor.index].blockHash === anchor.hash);
}

/**
 * Full pass: re-verifies every block's SHA-256 hash, hash-chain link and HMAC signature, checks
 * the chain head against an out-of-band anchor, and scores TRADE records for sabotage indicators
 * (volume Z-score, unauthorised corridors, below-floor pricing, split-manifest velocity).
 * OPERATION records are integrity-checked but not fraud-scored.
 */
export function auditAndScoreLedger(
  transactions: SpiceTransaction[],
  signer: Signer,
  auditTimestamp = new Date().toISOString(),
  anchor: LedgerAnchor | null = null,
): { transactions: SpiceTransaction[]; audit: LedgerAuditSummary; stats: VolumeStats } {
  const stats = computeVolumeStats(transactions);
  if (transactions.length === 0) {
    return {
      transactions: [],
      stats,
      audit: { totalTransactions: 0, verifiedCount: 0, flaggedCount: 0, tamperedCount: 0, chainIntact: true, brokenAtIndex: null, integrityScorePct: 100, lastAuditTimestamp: auditTimestamp, headHash: GENESIS_HASH, anchorOk: true, signatureFailures: 0 },
    };
  }
  let brokenAtIndex: number | null = null;
  let verifiedCount = 0, flaggedCount = 0, tamperedCount = 0, signatureFailures = 0;
  const scored = transactions.map((_, idx) => {
    const r = scoreOne(transactions, idx, stats, signer);
    if (r.sigFailed) signatureFailures++;
    if (r.tampered && brokenAtIndex === null) brokenAtIndex = idx;
    if (r.tx.status === 'TAMPERED') tamperedCount++;
    else if (r.tx.status === 'FLAGGED') flaggedCount++;
    else verifiedCount++;
    return r.tx;
  });
  const anchorOk = anchorCheck(transactions, anchor);
  if (!anchorOk && brokenAtIndex === null) brokenAtIndex = Math.min(anchor!.index, transactions.length - 1);
  return {
    transactions: scored,
    stats,
    audit: {
      totalTransactions: scored.length, verifiedCount, flaggedCount, tamperedCount,
      chainIntact: brokenAtIndex === null, brokenAtIndex,
      integrityScorePct: integrityScore(tamperedCount, flaggedCount, anchorOk),
      lastAuditTimestamp: auditTimestamp,
      headHash: transactions[transactions.length - 1].blockHash,
      anchorOk, signatureFailures,
    },
  };
}

/**
 * Incremental pass for blocks appended since `previous` was produced. Earlier blocks keep their
 * already-verified status; only blocks at index >= previous.totalTransactions are checked, scored
 * with the volume statistics of the last full pass. O(new blocks) instead of O(chain).
 */
export function auditAppended(
  transactions: SpiceTransaction[],
  previous: LedgerAuditSummary,
  stats: VolumeStats,
  signer: Signer,
  auditTimestamp: string,
  anchor: LedgerAnchor | null,
): { transactions: SpiceTransaction[]; audit: LedgerAuditSummary } {
  const from = previous.totalTransactions;
  const out = transactions.slice();
  let { verifiedCount, flaggedCount, tamperedCount, signatureFailures } = previous;
  let brokenAtIndex = previous.brokenAtIndex;
  for (let idx = from; idx < transactions.length; idx++) {
    const r = scoreOne(transactions, idx, stats, signer);
    out[idx] = r.tx;
    if (r.sigFailed) signatureFailures++;
    if (r.tampered && brokenAtIndex === null) brokenAtIndex = idx;
    if (r.tx.status === 'TAMPERED') tamperedCount++;
    else if (r.tx.status === 'FLAGGED') flaggedCount++;
    else verifiedCount++;
  }
  const anchorOk = anchorCheck(transactions, anchor);
  if (!anchorOk && brokenAtIndex === null) brokenAtIndex = Math.min(anchor!.index, transactions.length - 1);
  return {
    transactions: out,
    audit: {
      totalTransactions: out.length, verifiedCount, flaggedCount, tamperedCount,
      chainIntact: brokenAtIndex === null, brokenAtIndex,
      integrityScorePct: integrityScore(tamperedCount, flaggedCount, anchorOk),
      lastAuditTimestamp: auditTimestamp,
      headHash: out[out.length - 1].blockHash,
      anchorOk, signatureFailures,
    },
  };
}

/** Red-team helper: alters a payload without re-hashing or re-signing so the audit must catch it. */
export function tamperTransactionPayload(
  transactions: SpiceTransaction[],
  targetIndex: number,
  alteredQuantityKg: number,
): SpiceTransaction[] {
  return transactions.map((tx, idx) =>
    idx === targetIndex ? { ...tx, quantityKg: alteredQuantityKg } : tx,
  );
}

/**
 * Restores payload fields from a previously verified snapshot (the last chain that passed audit).
 * Only blocks whose stored hash still equals the snapshot's hash can be repaired this way, so an
 * attacker who replaced a block wholesale cannot use it to launder a forged chain.
 */
export function restoreFromVerifiedSnapshot(
  current: SpiceTransaction[],
  snapshot: SpiceTransaction[],
): SpiceTransaction[] {
  return current.map((tx, idx) => {
    const good = snapshot[idx];
    if (good && good.blockHash === tx.blockHash) {
      const { status: _s, anomalyScore: _a, anomalyReasons: _r, ...payload } = good;
      return { ...tx, ...payload, status: tx.status, anomalyScore: tx.anomalyScore, anomalyReasons: tx.anomalyReasons };
    }
    return tx;
  });
}
