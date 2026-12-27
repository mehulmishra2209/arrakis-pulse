import { describe, expect, it } from 'vitest';
import { SseClient, type SseSink } from '../server/sseClient';

function sink() {
  const s = { written: [] as string[], writableLength: 0, destroyed: false, write(c: string) { this.written.push(c); return true; }, destroy() { this.destroyed = true; } };
  return s satisfies SseSink & Record<string, unknown>;
}
const opts = (now: () => number) => ({ maxBacklogBytes: 1000, stallMs: 30_000, now });

describe('SseClient backpressure', () => {
  it('writes every frame while the viewer keeps up', () => {
    const s = sink(); const c = new SseClient(s, opts(() => 0));
    for (let i = 0; i < 5; i++) c.sendSnapshot(`{"n":${i}}`);
    expect(s.written).toHaveLength(5);
    expect(s.written[4]).toBe('event: snapshot\ndata: {"n":4}\n\n');
    expect(c.skipped).toBe(0);
  });
  it('skips frames (and does not grow the buffer) while the backlog is over the cap', () => {
    const s = sink(); let t = 0; const c = new SseClient(s, opts(() => t));
    s.writableLength = 5000;
    for (let i = 0; i < 100; i++) c.sendSnapshot('{}');
    expect(s.written).toHaveLength(0);
    expect(c.skipped).toBe(100);
    expect(s.destroyed).toBe(false);
  });
  it('resumes with the newest frame once the viewer drains', () => {
    const s = sink(); const c = new SseClient(s, opts(() => 0));
    s.writableLength = 5000; c.sendSnapshot('{"n":1}');
    s.writableLength = 0; c.sendSnapshot('{"n":2}');
    expect(s.written).toEqual(['event: snapshot\ndata: {"n":2}\n\n']);
  });
  it('disconnects a viewer that stays stalled past stallMs, but not before', () => {
    const s = sink(); let t = 0; const c = new SseClient(s, opts(() => t));
    s.writableLength = 5000;
    c.sendSnapshot('{}'); t = 29_000; c.sendSnapshot('{}');
    expect(s.destroyed).toBe(false);
    t = 31_000; c.sendSnapshot('{}');
    expect(s.destroyed).toBe(true);
  });
  it('a viewer that drains in time resets the stall clock', () => {
    const s = sink(); let t = 0; const c = new SseClient(s, opts(() => t));
    s.writableLength = 5000; c.sendSnapshot('{}');
    t = 20_000; s.writableLength = 0; c.sendSnapshot('{}');
    t = 45_000; s.writableLength = 5000; c.sendSnapshot('{}'); // new stall begins at 45 s
    t = 60_000; c.sendSnapshot('{}');
    expect(s.destroyed).toBe(false);
  });
  it('detects a stall with no snapshots flowing (paused simulation) via checkStall', () => {
    const s = sink(); let t = 0; const c = new SseClient(s, opts(() => t));
    s.writableLength = 5000; c.sendSnapshot('{}');
    t = 40_000;
    expect(c.checkStall()).toBe(true);
    expect(s.destroyed).toBe(true);
  });
  it('skips heartbeats while backlogged and writes them otherwise; nothing after close', () => {
    const s = sink(); const c = new SseClient(s, opts(() => 0));
    c.heartbeat(); expect(s.written).toEqual([': keep-alive\n\n']);
    s.writableLength = 5000; c.heartbeat(); expect(s.written).toHaveLength(1);
    s.writableLength = 0; c.close(); c.heartbeat(); c.sendSnapshot('{}'); expect(s.written).toHaveLength(1);
  });
});
