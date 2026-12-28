import { useState } from 'react';
import type { EngineId, EventRecord } from '@engine/types';
import { Switch } from './kit';

export const ENGINE_COLOR: Record<EngineId, string> = {
  spice: '#f0a63c',
  sandworm: '#ff6b3d',
  water: '#4cc3e8',
  security: '#a690ff',
  pathfinding: '#6fd3a1',
  orchestrator: '#c9b79a',
};
export const ENGINE_LABEL: Record<EngineId, string> = {
  spice: 'SPICE', sandworm: 'WORM', water: 'WATER', security: 'LEDGER', pathfinding: 'ROUTE', orchestrator: 'CORE',
};
const QUIET = new Set(['CLOCK_TICK', 'SECURITY_RECORDED', 'HAZARD_FIELD_UPDATED']);

export function EventFeed(props: { events: EventRecord[]; limit?: number; filter?: (e: EventRecord) => boolean; compact?: boolean; empty?: string }) {
  const [quiet, setQuiet] = useState(false);
  const list = props.events
    .filter((e) => (quiet || !QUIET.has(e.type)) && (props.filter ? props.filter(e) : true))
    .slice(-(props.limit ?? 40))
    .reverse();
  return (
    <div className="feed">
      <div className="feed-tools">
        <Switch on={quiet} onChange={setQuiet} label="Show ledger writes & field updates" />
      </div>
      {list.length === 0 && <p className="empty">{props.empty ?? 'Awaiting events. Start the simulation or trigger a scenario.'}</p>}
      <ol>
        {list.map((e) => (
          <li key={e.seq} className={`ev sev-${e.severity.toLowerCase()}`} style={{ paddingLeft: `${Math.min(e.depth, 4) * 12}px` }}>
            <span className="ev-t">T+{e.tick}</span>
            <span className="ev-src" style={{ color: ENGINE_COLOR[e.source], borderColor: ENGINE_COLOR[e.source] }}>{ENGINE_LABEL[e.source]}</span>
            <span className="ev-body">
              <span className="ev-sum">{e.summary}</span>
              {!props.compact && (
                <span className="ev-meta">
                  #{e.seq}{e.causedBy ? ` ← #${e.causedBy}` : ''}
                  {e.consumedBy.length > 0 && (
                    <span className="ev-consumers">
                      {e.consumedBy.map((c) => <i key={c} title={`consumed by ${c}`} style={{ background: ENGINE_COLOR[c] }} />)}
                    </span>
                  )}
                </span>
              )}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
