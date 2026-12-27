/**
 * One SSE viewer with backpressure.
 *
 * Every state change is a full snapshot, so a frame that a slow viewer cannot take can safely be
 * skipped: the next frame that fits carries the complete, current state. A viewer that stops
 * reading entirely would otherwise make the server buffer every frame in memory (about 95 KB per
 * tick), so its backlog is capped and the connection is closed if it stays stalled.
 */
export interface SseSink {
  write(chunk: string): boolean;
  readonly writableLength: number;
  destroy(): void;
}

export interface SseOptions {
  maxBacklogBytes: number;
  stallMs: number;
  now?: () => number;
}

export class SseClient {
  skipped = 0;
  private stalledSince: number | null = null;
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly sink: SseSink, private readonly opts: SseOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** True when the viewer's backlog is over the cap. Also starts/clears the stall clock. */
  private backlogged(): boolean {
    const over = this.sink.writableLength > this.opts.maxBacklogBytes;
    if (!over) this.stalledSince = null;
    else if (this.stalledSince === null) this.stalledSince = this.now();
    return over;
  }

  sendSnapshot(json: string): void {
    if (this.closed) return;
    if (this.backlogged()) {
      this.skipped++;
      this.checkStall();
      return;
    }
    this.sink.write(`event: snapshot\ndata: ${json}\n\n`);
  }

  heartbeat(): void {
    if (this.closed || this.backlogged()) return;
    this.sink.write(': keep-alive\n\n');
  }

  /** Disconnects a viewer that has been over the cap for longer than stallMs. Returns true if dropped. */
  checkStall(): boolean {
    if (this.closed) return true;
    this.backlogged();
    if (this.stalledSince !== null && this.now() - this.stalledSince > this.opts.stallMs) {
      this.closed = true;
      this.sink.destroy();
      return true;
    }
    return false;
  }

  close(): void {
    this.closed = true;
  }
}
