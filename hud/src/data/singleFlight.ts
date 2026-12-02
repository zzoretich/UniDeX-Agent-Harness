// singleFlight.ts — the Agents tab's one scheduler for `aos agent list --json` (spec 2026-11-29-agents-chat §4.7; T10). A read
// is asked for at most every `every` ms, never two at once, and a want that comes while one is in flight is answered by
// the one that follows it. `want()` resolves when the read it scheduled or joined has finished, so a caller that needs the
// answer (New group's new row) waits on the same scheduler instead of reading itself. Pure over injected timers.

export interface SingleFlightOptions {
  /** The least time between the starts of two reads. */
  every: number;
  /** One read; the scheduler never runs two at once. A read that throws is ignored (it has told the tab its own way). */
  read(): Promise<void>;
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(t: unknown): void;
}

export class SingleFlight {
  private busy = false;
  private again = false;
  /** A `soon` want came while a read was in flight: the read after it starts at once. */
  private againSoon = false;
  private timer: unknown = null;
  private at = 0;
  /** Those waiting for a read that has not started: resolved when the next one to start ends. */
  private waiters: (() => void)[] = [];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(private readonly o: SingleFlightOptions) {
    this.now = o.now ?? (() => Date.now());
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /** Asks for a read: at once when `soon` (still never beside another), else when `every` has passed since the last began.
   *  Resolves when the read that answers it has finished: the one already waiting, or the one after the one in flight. */
  want(o: { soon?: boolean } = {}): Promise<void> {
    const done = new Promise<void>((resolve) => { this.waiters.push(resolve); });
    this.arm(o.soon === true);
    return done;
  }

  /** Stops asking (the tab is gone); anyone waiting is let go. */
  stop(): void {
    if (this.timer !== null) { this.clearTimer(this.timer); this.timer = null; }
    this.again = false;
    this.againSoon = false;
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  private arm(soon: boolean): void {
    if (this.busy) { this.again = true; if (soon) this.againSoon = true; return; }
    const wait = soon ? 0 : Math.max(0, this.at + this.o.every - this.now());
    if (this.timer !== null) {
      if (!soon) return;
      this.clearTimer(this.timer);
    }
    this.timer = this.setTimer(() => { this.timer = null; void this.run(); }, wait);
  }

  private async run(): Promise<void> {
    this.busy = true;
    this.at = this.now();
    const mine = this.waiters;
    this.waiters = [];
    try { await this.o.read(); } catch { /* the read reports its own failure */ } finally { this.busy = false; }
    for (const r of mine) r();
    if (this.again) { const soon = this.againSoon; this.again = false; this.againSoon = false; this.arm(soon); }
  }
}
