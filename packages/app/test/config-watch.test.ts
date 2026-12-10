/**
 * The reload watcher: signature polling, debounce, and the transitions that must
 * NOT trigger a reload.
 *
 * The load-bearing negative is the missing file. The kernel's plugin reader
 * treats an absent document as "no rows", so a watcher that reported a deletion
 * (or the gap between an editor's temp-file rename) would tear the live tree
 * down. These tests drive injected timers, so they assert the ordering the
 * production timer would produce without sleeping.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fileSignature, watchConfigChanges } from '../src/config-watch.js';

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

interface FakeTimer { fn: () => void; ms: number; cleared: boolean }

/**
 * A watcher over a mutable signature, with manual timers.
 *
 * `run(ms)` fires the oldest live timer with that delay (the poll timer or the
 * settle timer); `flush()` lets the async body it started finish.
 */
async function rig(initial: string | undefined, onChange?: () => Promise<void>) {
  let sig = initial;
  const timers: FakeTimer[] = [];
  const reloads: number[] = [];
  const errors: unknown[] = [];
  const watch = await watchConfigChanges({
    signature: () => Promise.resolve(sig),
    onChange: async () => {
      reloads.push(reloads.length + 1);
      if (onChange !== undefined) await onChange();
    },
    intervalMs: 1_000,
    settleMs: 100,
    onError: (err) => errors.push(err),
    setTimeoutFn: (fn, ms) => {
      const timer: FakeTimer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    watch,
    reloads,
    errors,
    set: (next: string | undefined) => {
      sig = next;
    },
    /** Fire one live timer with the given delay, then let its async body settle. */
    run: async (ms: number): Promise<void> => {
      const timer = timers.find((candidate) => !candidate.cleared && candidate.ms === ms);
      if (timer === undefined) throw new Error(`no live timer at ${ms}ms`);
      timer.cleared = true;
      timer.fn();
      await flush();
    },
    live: (ms: number) => timers.filter((candidate) => !candidate.cleared && candidate.ms === ms).length,
  };
}

describe('watchConfigChanges', () => {
  it('reloads once after a change has settled, and not for the boot signature', async () => {
    const r = await rig('A');
    // Boot state is the baseline: the first poll must not reload.
    await r.run(1_000);
    expect(r.reloads).toHaveLength(0);

    r.set('B');
    await r.run(1_000); // poll notices, arms the settle timer
    expect(r.reloads).toHaveLength(0);
    await r.run(100); // settle
    expect(r.reloads).toHaveLength(1);

    // A quiet file stays quiet.
    await r.run(1_000);
    expect(r.reloads).toHaveLength(1);
    r.watch.stop();
  });

  it('coalesces a burst into one reload of the final state', async () => {
    const r = await rig('A');
    r.set('B');
    await r.run(1_000);
    r.set('C');
    await r.run(1_000); // a second poll while B's settle is pending
    await r.run(100);
    expect(r.reloads).toHaveLength(1);
    r.watch.stop();
  });

  it('ignores a missing file instead of treating it as an empty one', async () => {
    const r = await rig('A');
    r.set(undefined);
    await r.run(1_000);
    await r.run(1_000);
    expect(r.reloads).toHaveLength(0);

    // The file coming BACK is a real change.
    r.set('B');
    await r.run(1_000);
    await r.run(100);
    expect(r.reloads).toHaveLength(1);
    r.watch.stop();
  });

  it('reports a failed reload, keeps polling, and retries only on the next edit', async () => {
    let fail = true;
    const r = await rig('A', async () => {
      if (fail) throw new Error('broken row');
    });
    r.set('B');
    await r.run(1_000);
    await r.run(100);
    expect(r.errors.map((err) => String(err))).toEqual(['Error: broken row']);

    // Same signature: no storm.
    await r.run(1_000);
    expect(r.live(100)).toBe(0);
    expect(r.errors).toHaveLength(1);

    fail = false;
    r.set('C');
    await r.run(1_000);
    await r.run(100);
    expect(r.reloads).toHaveLength(2);
    r.watch.stop();
  });

  it('stops both timers', async () => {
    const r = await rig('A');
    r.set('B');
    await r.run(1_000);
    r.watch.stop();
    expect(r.live(1_000)).toBe(0);
    expect(r.live(100)).toBe(0);
  });
});

describe('fileSignature', () => {
  it('changes when the file changes and is undefined when it is absent', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-sig-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.json');
    expect(await fileSignature(file)).toBeUndefined();
    await writeFile(file, '{"a":1}', 'utf8');
    const first = await fileSignature(file);
    expect(first).toBeDefined();
    await writeFile(file, '{"a":2}', 'utf8');
    expect(await fileSignature(file)).not.toBe(first);
  });
});
