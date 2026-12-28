import { useEffect, useMemo, useState } from 'react';
import type { SimulationState, SpiceTransaction } from '@engine/types';
import { getJson } from '../api/client';
import { act, useCan } from '../store';
import { EventFeed } from '../ui/EventFeed';
import { Badge, Btn, Panel, Ring, Segmented, Stat } from '../ui/kit';
import { n0, shortHash } from '../ui/format';
import { ChainStrip } from '../ui/heroes';

type Filter = 'all' | 'trade' | 'operation' | 'flagged' | 'tampered';
const PAGE = 200;
const ROWS = 12;

interface RejectionReport {
  since: string; total: number; byStatus: Record<string, number>; byCode: Record<string, number>; byRoute: Record<string, number>;
  recent: Array<{ at: string; status: number; code: string; method: string; route: string; role: string | null; tokenPresented: boolean; client: string }>;
  warnings: Array<{ level: 'WARNING' | 'CRITICAL'; kind: string; message: string }>;
  ringSize: number;
}

/** Rejected and suspicious API requests (operator and admin only). In-memory on the server, never part of the ledger; no tokens or bodies. */
function RejectionsPanel({ tick }: { tick: number }) {
  const canSee = useCan('operator');
  const [r, setR] = useState<RejectionReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!canSee) return;
    let live = true;
    getJson<RejectionReport & { ok: boolean }>('/api/security/rejections').then((x) => {
      if (!live) return;
      const ok = x && Array.isArray(x.recent) && Array.isArray(x.warnings) && x.byStatus && typeof x.total === 'number' && typeof x.since === 'string';
      if (ok) { setR(x); setErr(null); } else { setR(null); setErr('unexpected response'); }
    }).catch((e) => live && setErr(String(e?.message ?? e)));
    return () => { live = false; };
  }, [canSee, Math.floor(tick / 5)]);
  return (
    <Panel title="Rejected requests" kicker="Operator and admin" accent="sec">
      {!canSee && <p className="note">Requires operator access. Open Access to enter a key.</p>}
      {canSee && err && <p className="note" role="status">Could not load the rejection report: {err}</p>}
      {canSee && r && (
        <>
          {r.warnings.map((w) => <p key={w.kind + w.message} className={w.level === 'CRITICAL' ? 'alert-line crit' : 'alert-line warn'} role="alert"><Badge tone={w.level === 'CRITICAL' ? 'bad' : 'warn'}>{w.level}</Badge> {w.message}</p>)}
          <p className="note" data-testid="rejections-summary">{r.total} rejected request{r.total === 1 ? '' : 's'} since {r.since.slice(11, 19)}Z{Object.keys(r.byStatus).length ? ' · ' + Object.entries(r.byStatus).map(([k, v]) => `${k}×${v}`).join(' ') : ''}. Held in server memory only (last {r.ringSize} listed); no tokens or request bodies are kept, and it is not part of the ledger.</p>
          {r.recent.length === 0 ? <p className="note">No rejected requests recorded.</p> : (
            <table className="tbl" aria-label="Recent rejected requests">
              <thead><tr><th>Time</th><th>Status</th><th>Code</th><th>Route</th><th>Role</th><th>Client</th></tr></thead>
              <tbody>{r.recent.slice(0, 8).map((x, i) => <tr key={i}><td>{x.at.slice(11, 19)}Z</td><td>{x.status}</td><td><code>{x.code}</code></td><td><code>{x.method} {x.route}</code></td><td>{x.role ?? (x.tokenPresented ? 'invalid token' : 'none')}</td><td><code>{x.client}</code></td></tr>)}</tbody>
            </table>
          )}
        </>
      )}
    </Panel>
  );
}

const tone = (t: SpiceTransaction) => (t.status === 'TAMPERED' ? 'bad' : t.status === 'FLAGGED' ? 'warn' : 'ok');

export function Security({ s }: { s: SimulationState }) {
  const a = s.audit;
  const total = s.ledgerTotal;
  const [end, setEnd] = useState<number | null>(null);
  const [rows, setRows] = useState<SpiceTransaction[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [page, setPage] = useState(0);
  const [sel, setSel] = useState<SpiceTransaction | null>(null);
  const hi = end ?? total;
  const offset = Math.max(0, hi - PAGE);

  useEffect(() => {
    let live = true;
    getJson<{ transactions: SpiceTransaction[] }>(`/api/security/ledger?offset=${offset}&limit=${PAGE}`)
      .then((r) => live && setRows(r.transactions))
      .catch(() => live && setRows(s.transactions));
    return () => { live = false; };
  }, [offset, total, a.tamperedCount, a.flaggedCount, a.chainIntact, a.headHash]);

  const filtered = useMemo(() => {
    const list = [...rows].reverse().filter((t) =>
      filter === 'all' ? true : filter === 'trade' ? t.kind === 'TRADE' : filter === 'operation' ? t.kind === 'OPERATION' : filter === 'flagged' ? t.status === 'FLAGGED' : t.status === 'TAMPERED');
    return list;
  }, [rows, filter]);
  const pages = Math.max(1, Math.ceil(filtered.length / ROWS));
  const view = filtered.slice(page * ROWS, page * ROWS + ROWS);
  useEffect(() => setPage(0), [filter, offset]);
  const selected = sel ? rows.find((r) => r.index === sel.index) ?? sel : null;
  const refEvent = selected && selected.refSeq ? s.events.find((e) => e.seq === selected.refSeq) : null;
  const strip = s.transactions.slice(-36);
  const secEvents = s.events.filter((e) => e.type.startsWith('SECURITY_')).length;

  return (
    <div className="grid-sec">
      <ChainStrip s={s} />
      <Panel title="Integrity" kicker="Verification" accent="sec">
        <div className="sec-top">
          <Ring value={a.integrityScorePct} label="integrity" tone={a.chainIntact ? (a.integrityScorePct > 90 ? 'ok' : 'warn') : 'bad'} size={132} display={Math.round(a.integrityScorePct)} />
          <div className="sec-nums">
            <Stat label="Chain" value={<Badge tone={a.chainIntact ? 'ok' : 'bad'}>{a.chainIntact ? 'INTACT' : `BROKEN @ #${a.brokenAtIndex}`}</Badge>} />
            <Stat label="Blocks" value={n0(a.totalTransactions)} sub={`${a.verifiedCount} verified`} />
            <Stat label="Flagged" value={a.flaggedCount} tone={a.flaggedCount ? 'warn' : undefined} sub="fraud-scored trades" />
            <Stat label="Tampered" value={a.tamperedCount} tone={a.tamperedCount ? 'bad' : 'ok'} sub={`${a.signatureFailures} bad signatures`} />
            <Stat label="Head anchor" value={<Badge tone={a.anchorOk ? 'ok' : 'bad'}>{a.anchorOk ? 'MATCH' : 'MISMATCH'}</Badge>} sub={<code>{shortHash(a.headHash, 12)}</code>} />
          </div>
        </div>
        <div className="btn-row">
          <Btn variant="primary" role="operator" onClick={() => act('POST', '/api/security/audit', undefined, 'Full ledger audit complete')}>Verify entire ledger now</Btn>
          {!a.chainIntact && <Badge tone="bad">Fleet dispatch frozen until integrity is restored</Badge>}
        </div>
        <div className="chain-strip" aria-label="Most recent ledger blocks">
          {strip.map((t) => <i key={t.index} className={`blk ${t.status.toLowerCase()} ${t.kind === 'TRADE' ? 'trade' : ''}`} title={`#${t.index} ${t.category} — ${t.status}`} onClick={() => setSel(t)} />)}
        </div>
        <Legend />
      </Panel>

      <RejectionsPanel tick={s.clock.tick} />

      <Panel title="Red-team controls" kicker="Admin only" accent="sec">
        <p className="note">Attacks mutate the stored chain without re-hashing or re-signing, exactly as an intruder without the server key would have to. Detection, dispatch freeze and recovery then run through the real engines.</p>
        <div className="btn-col">
          <Btn role="admin" variant="danger" onClick={() => act('POST', '/api/security/inject', { kind: 'tamper' }, 'Block altered in storage')}>Tamper with a stored block</Btn>
          <Btn role="admin" variant="danger" onClick={() => act('POST', '/api/security/inject', { kind: 'siphon' }, 'Siphon manifest injected')}>Inject siphon manifest</Btn>
          <Btn role="admin" onClick={() => act('POST', '/api/security/inject', { kind: 'restore' }, 'Restored from last verified snapshot')}>Restore from verified snapshot</Btn>
        </div>
        <div className="honesty">
          <h4>What this does and does not guarantee</h4>
          <ul>
            <li><b>SHA-256 hash chain</b>: tamper-<em>evident</em>. Editing, reordering or deleting a block is detected.</li>
            <li><b>HMAC-SHA256 signature</b> (server-held key): only a key holder can mint a block that verifies. It authenticates to key holders; it is <em>not</em> non-repudiation.</li>
            <li><b>Head anchor</b>: catches truncation or full-chain replacement.</li>
            <li>The signing key never reaches this browser.</li>
          </ul>
        </div>
      </Panel>

      <Panel title="Ledger explorer" kicker="Transaction history" accent="sec" className="wide ledger-panel"
        actions={
          <Segmented<Filter> label="Filter" value={filter} onChange={setFilter}
            options={[{ value: 'all', label: 'All' }, { value: 'trade', label: 'Trades' }, { value: 'operation', label: 'Operations' }, { value: 'flagged', label: 'Flagged' }, { value: 'tampered', label: 'Tampered' }]} />
        }>
        <div className="ledger-wrap">
          <table className="tbl ledger">
            <thead><tr><th>#</th><th>Cycle</th><th>Category</th><th>Source → Dest</th><th>Qty</th><th>Status</th><th>Hash</th></tr></thead>
            <tbody>
              {view.map((t) => (
                <tr key={t.index} className={`${selected?.index === t.index ? 'sel' : ''} row-${tone(t)}`} onClick={() => setSel(t)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setSel(t)}>
                  <td>{t.index}</td><td>{t.cycle}</td><td>{t.category}</td>
                  <td>{t.sourceSietch.replace('ENGINE-', '⚙ ')} → {t.destinationGuild}</td>
                  <td>{t.kind === 'TRADE' ? `${n0(t.quantityKg)} kg` : '—'}</td>
                  <td><Badge tone={tone(t)}>{t.status}</Badge></td>
                  <td><code>{shortHash(t.blockHash, 8)}</code></td>
                </tr>
              ))}
              {view.length === 0 && <tr><td colSpan={7} className="empty">No blocks match this filter in the loaded window.</td></tr>}
            </tbody>
          </table>
          <div className="pager">
            <Btn small variant="quiet" disabled={page === 0} onClick={() => setPage(page - 1)}>‹ Newer</Btn>
            <span>Page {page + 1}/{pages} · window #{offset}–#{hi - 1} of {total}</span>
            <Btn small variant="quiet" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Older ›</Btn>
            <Btn small variant="quiet" disabled={offset === 0} onClick={() => setEnd(offset)}>Load earlier 200</Btn>
            <Btn small variant="quiet" disabled={end === null} onClick={() => setEnd(null)}>Latest</Btn>
          </div>
        </div>
        <aside className="block-detail" aria-live="polite">
          {selected ? (
            <>
              <header><h4>Block #{selected.index} · {selected.id}</h4><Badge tone={tone(selected)}>{selected.status}</Badge></header>
              <dl>
                <dt>Category</dt><dd>{selected.category} ({selected.kind})</dd>
                <dt>Detail</dt><dd>{selected.detail || '—'}</dd>
                <dt>Caused by</dt><dd>{selected.refSeq ? (refEvent ? `#${selected.refSeq}: ${refEvent.summary}` : `bus event #${selected.refSeq} (aged out of the live feed)`) : 'seed baseline'}</dd>
                <dt>Route</dt><dd>{selected.sourceSietch} → {selected.destinationGuild} {selected.kind === 'TRADE' ? (selected.authorizedRoute ? '(authorised)' : '(UNAUTHORISED)') : ''}</dd>
                {selected.kind === 'TRADE' && (<><dt>Manifest</dt><dd>{n0(selected.quantityKg)} kg @ {selected.unitPriceSolaris} Sol/kg</dd></>)}
                <dt>Block hash</dt><dd><code>{selected.blockHash}</code></dd>
                <dt>Prev hash</dt><dd><code>{selected.prevHash}</code></dd>
                <dt>HMAC signature</dt><dd><code>{selected.signature}</code></dd>
                <dt>Anomaly score</dt><dd>{selected.anomalyScore}/100</dd>
              </dl>
              {selected.anomalyReasons.length > 0 && <ul className="reasons">{selected.anomalyReasons.map((r) => <li key={r}>{r}</li>)}</ul>}
            </>
          ) : <p className="empty">Select a block to inspect its hashes, signature and the event that caused it.</p>}
        </aside>
      </Panel>

      <Panel title="Inputs from other engines" kicker="What is being sealed" accent="sec">
        <ul className="xin">
          {['SPICE_DELIVERY', 'WATER_ALLOCATION', 'ROUTE_DECISION', 'HAZARD_LOCK', 'RESOURCE_ALLOCATION', 'OPERATOR_ACTION'].map((c) => (
            <li key={c}><Badge tone="info">{c.replace('_', ' ')}</Badge><span><b>{s.transactions.filter((t) => t.category === c).length}</b> in the visible chain window</span></li>
          ))}
        </ul>
      </Panel>

      <Panel title="Security events" kicker={`${secEvents} in feed window`} accent="sec" className="feed-panel">
        <EventFeed events={s.events} limit={24} filter={(e) => e.type.startsWith('SECURITY_')} empty="No security events. The chain is quiet." />
      </Panel>
    </div>
  );
}

function Legend() {
  return (
    <ul className="legend wrap">
      <li><i className="blk verified" />verified</li><li><i className="blk verified trade" />trade</li><li><i className="blk flagged" />flagged</li><li><i className="blk tampered" />tampered</li>
    </ul>
  );
}
