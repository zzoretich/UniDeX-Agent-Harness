import { test } from "node:test";
import assert from "node:assert/strict";
import { SingleFlight } from "./singleFlight";

// The Agents tab's one scheduler of `aos agent list --json` (T10): reads never overlap, a want during a read is answered by
// the next one, and `want()` resolves when the read it joined has finished. Driven with a manual clock and manual reads.
function rig(every = 3000) {
  let t = 1_000_000;
  const timers: { fn: () => void; at: number; id: number }[] = [];
  let ids = 0;
  const reads: { start: number; end: number | null; finish: () => void }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const sf = new SingleFlight({
    every,
    now: () => t,
    setTimer: (fn, ms) => { const id = ++ids; timers.push({ fn, at: t + ms, id }); return id; },
    clearTimer: (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); },
    read: () => new Promise<void>((resolve) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const r = { start: t, end: null as number | null, finish: () => { inFlight--; r.end = t; resolve(); } };
      reads.push(r);
    }),
  });
  /** Moves the clock and fires the timers that are due. */
  const advance = async (ms: number): Promise<void> => {
    t += ms;
    for (const x of timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)) { timers.splice(timers.indexOf(x), 1); x.fn(); }
    await flush();
  };
  return { sf, reads, timers, advance, max: () => maxInFlight };
}
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

test("two reads never overlap: a want during a read is answered by the one after it, never beside it", async () => {
  const { sf, reads, advance, max } = rig();
  let first = false;
  let second = false;
  const a = sf.want().then(() => { first = true; });
  await advance(0);
  assert.equal(reads.length, 1, "the first want reads");
  // New group asks while the read is in flight (the group was made after that read began): it waits for the next one.
  const b = sf.want({ soon: true }).then(() => { second = true; });
  await advance(10_000);
  assert.equal(reads.length, 1, "no second read starts while the first is in flight");
  assert.equal(first || second, false);
  reads[0].finish();
  await a;
  assert.equal(first, true, "the first want is answered by the first read");
  assert.equal(second, false, "the want that came during it is not");
  await advance(3000);
  assert.equal(reads.length, 2, "one read follows, LIVE_EVERY_MS later");
  assert.equal(second, false, "answered when it ends");
  reads[1].finish();
  await b;
  assert.equal(second, true);
  assert.equal(max(), 1, "never two in flight");
  await advance(60_000);
  assert.equal(reads.length, 2, "nothing more is asked for");
});

test("wants within the interval share one read; soon skips the interval, not the single flight", async () => {
  const { sf, reads, timers, advance } = rig();
  const done: string[] = [];
  void sf.want().then(() => done.push("a"));
  await advance(0);
  reads[0].finish();
  await flush();
  // 1 s after the last read began: two wants share one timer, set for the rest of the interval.
  await advance(1000);
  void sf.want().then(() => done.push("b"));
  void sf.want().then(() => done.push("c"));
  assert.equal(timers.length, 1);
  assert.equal(timers[0].at - 1_000_000 - 1000, 2000);
  // A want that cannot wait takes the timer's place: now, as one read for all three.
  void sf.want({ soon: true }).then(() => done.push("d"));
  assert.equal(timers.length, 1);
  await advance(0);
  assert.equal(reads.length, 2, "one read for b, c and d");
  reads[1].finish();
  await flush();
  assert.deepEqual(done, ["a", "b", "c", "d"]);
});

test("stop lets the waiting go and cancels the timer; a read that throws still answers its waiters", async () => {
  const stopped = rig();
  let freed = false;
  void stopped.sf.want().then(() => { freed = true; });
  stopped.sf.stop();
  await flush();
  assert.equal(freed, true);
  assert.equal(stopped.timers.length, 0);
  let n = 0;
  const sf = new SingleFlight({ every: 0, read: async () => { n++; throw new Error("boom"); } });
  await sf.want({ soon: true });
  assert.equal(n, 1);
});

test("a soon want that comes during a read keeps its hurry for the read after it (M3); New group's want joins the one read", async () => {
  const { sf, reads, advance } = rig();
  void sf.want();
  await advance(0);
  const b = sf.want({ soon: true });
  reads[0].finish();
  await flush();
  await advance(0);
  assert.equal(reads.length, 2, "the follow-up starts at once, not LIVE_EVERY_MS later");
  reads[1].finish();
  await b;
  // The tab's sequence for New group: the action's own want, then New group's, within the interval: one read answers both.
  const r2 = rig();
  void r2.sf.want();
  await r2.advance(0);
  r2.reads[0].finish();
  await flush();
  void r2.sf.want();
  const g = r2.sf.want({ soon: true });
  await r2.advance(0);
  assert.equal(r2.reads.length, 2);
  r2.reads[1].finish();
  await g;
  assert.equal(r2.max(), 1);
});
