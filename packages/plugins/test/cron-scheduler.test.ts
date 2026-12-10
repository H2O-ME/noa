/**
 * The cron scheduler against injected clock+timer seams.
 *
 * Pinned behaviours: the form-baked sink routing (peer/home), the persist
 * BEFORE the turn (a crash mid-turn still records the fire), and the
 * coalesced misfire (a fire due during downtime runs once, never a storm).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CronScheduler } from '../src/cron-scheduler.js';

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

interface FakeTimer { fn: () => void; ms: number; cleared: boolean }

function rig(opts: { homePeer?: string; failFire?: boolean } = {}) {
  const timers: FakeTimer[] = [];
  const fired: Array<{ prompt: string; peerId: string }> = [];
  const logs: string[] = [];
  let now = new Date('2026-01-01T08:00:00').getTime();
  const sink = {
    fire: async (prompt: string, peerId: string) => {
      if (opts.failFire === true) throw new Error('channel closed');
      fired.push({ prompt, peerId });
      return 'answer';
    },
    homePeer: () => opts.homePeer,
    log: (line: string) => logs.push(line),
  };
  return {
    sink,
    fired,
    logs,
    timers,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    setNow: (t: number) => { now = t; },
    setTimeoutFn: (fn: () => void, ms: number) => {
      const timer: FakeTimer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (handle: unknown) => {
      (handle as FakeTimer).cleared = true;
    },
    /** Run the most recently armed timer callback. */
    runTimer: () => {
      const timer = timers.at(-1);
      if (timer === undefined) throw new Error('no timer armed');
      timer.fn();
    },
  };
}

describe('CronScheduler', () => {
  it('adds, lists, removes and persists', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cronsched-'));
    dirs.push(dir);
    const file = path.join(dir, 'cron.json');
    const r = rig({ homePeer: 'c2c:U1' });
    const scheduler = new CronScheduler(r.sink, {
      file, now: r.now, setTimeoutFn: r.setTimeoutFn, clearTimeoutFn: r.clearTimeoutFn, tickMs: 60_000,
    });
    await scheduler.start();
    const row = await scheduler.add({ expr: '0 9 * * *', prompt: '早上好', label: 'daily' });
    expect(row.id.length).toBeGreaterThan(0);
    expect(row.nextRunAt).toBeDefined();
    expect(scheduler.list()).toHaveLength(1);

    // A fresh scheduler over the same file sees the row (durable round-trip).
    const again = new CronScheduler(r.sink, { file, now: r.now });
    await again.start();
    expect(again.list().map((e) => e.id)).toEqual([row.id]);
    expect(await again.remove(row.id)).toBe(true);
    expect(await again.remove(row.id)).toBe(false);
    again.stop();
    scheduler.stop();
  });

  it('rejects a bad expression at the door', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cronsched-bad-'));
    dirs.push(dir);
    const r = rig();
    const scheduler = new CronScheduler(r.sink, {
      file: path.join(dir, 'cron.json'),
      now: r.now,
    });
    await scheduler.start();
    await expect(scheduler.add({ expr: 'nope', prompt: 'x' })).rejects.toThrow();
    expect(scheduler.list()).toEqual([]);
    scheduler.stop();
  });

  it('fires into the named peer, then the home peer', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cronsched-fire-'));
    dirs.push(dir);
    const r = rig({ homePeer: 'c2c:HOME' });
    const scheduler = new CronScheduler(r.sink, {
      file: path.join(dir, 'cron.json'),
      now: r.now,
      setTimeoutFn: r.setTimeoutFn,
      clearTimeoutFn: r.clearTimeoutFn,
    });
    await scheduler.start();
    const named = await scheduler.add({ expr: '0 9 * * *', prompt: 'named', peerId: 'group:G1' });
    const home = await scheduler.add({ expr: '0 10 * * *', prompt: 'home' });
    await scheduler.fire(named.id);
    await scheduler.fire(home.id);
    expect(r.fired).toEqual([
      { prompt: 'named', peerId: 'group:G1' },
      { prompt: 'home', peerId: 'c2c:HOME' },
    ]);
    const after = scheduler.list().find((e) => e.id === named.id);
    expect(after?.lastRunAt).toBeDefined();
    scheduler.stop();
  });

  it('skips with a log line when nobody has spoken yet', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cronsched-nopeer-'));
    dirs.push(dir);
    const r = rig({ homePeer: undefined });
    const scheduler = new CronScheduler(r.sink, {
      file: path.join(dir, 'cron.json'),
      now: r.now,
    });
    await scheduler.start();
    const row = await scheduler.add({ expr: '0 9 * * *', prompt: 'orphan' });
    await scheduler.fire(row.id);
    expect(r.fired).toEqual([]);
    expect(r.logs.some((line) => line.includes('has no peer'))).toBe(true);
    scheduler.stop();
  });

  it('fires a due entry once when the timer wakes (coalesced misfire)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cronsched-due-'));
    dirs.push(dir);
    const r = rig({ homePeer: 'c2c:U1' });
    const scheduler = new CronScheduler(r.sink, {
      file: path.join(dir, 'cron.json'),
      now: r.now,
      setTimeoutFn: r.setTimeoutFn,
      clearTimeoutFn: r.clearTimeoutFn,
      tickMs: 60_000,
    });
    await scheduler.start();
    await scheduler.add({ expr: '0 9 * * *', prompt: 'due' });
    // Jump two days: the entry was due twice over, but must fire ONCE.
    r.advance(2 * 24 * 60 * 60_000);
    r.runTimer();
    // tick is async behind the timer callback; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(r.fired).toHaveLength(1);
    expect(r.fired[0]?.prompt).toBe('due');
    scheduler.stop();
  });

  it('logs (never throws) when the sink refuses a fire', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cronsched-fail-'));
    dirs.push(dir);
    const r = rig({ homePeer: 'c2c:U1', failFire: true });
    const scheduler = new CronScheduler(r.sink, {
      file: path.join(dir, 'cron.json'),
      now: r.now,
    });
    await scheduler.start();
    const row = await scheduler.add({ expr: '0 9 * * *', prompt: 'boom' });
    await scheduler.fire(row.id);
    expect(r.logs.some((line) => line.includes('fire failed'))).toBe(true);
    scheduler.stop();
  });
});
