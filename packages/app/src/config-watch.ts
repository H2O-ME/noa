/**
 * The reload watcher: notice a hand edit and converge the live kernel on it.
 *
 * Why a poll and not `fs.watch`: the config is replaced by an atomic rename
 * (`config-doc.ts`), and watcher semantics across that rename differ by
 * platform (inotify reports the OLD inode, Windows reports the directory, some
 * editors write-then-rename twice). A signature read is the same everywhere and
 * costs one `stat` — plus one readdir per skill root — every couple of seconds.
 *
 * The shape is deliberately a SIGNATURE source, not a file path: the host watches
 * two things that matter to a live reload (the config document and the skill
 * files the index is built from), and one timer over both means a single reload
 * for one edit rather than two racing rosters.
 *
 * Two rules keep this from being the bug it replaces:
 *
 *  - **A missing file is not a change.** `undefined` is ignored. The config
 *    reader treats a missing document as "no rows", so a deleted or half-renamed
 *    file must not tear the live tree down; the next existing signature is the
 *    next real signal.
 *  - **One reload at a time, debounced.** Writes land in bursts (an editor's
 *    temp+rename, a form's several keys); the file must be quiet for `settleMs`
 *    before it is read, and a change during a reload queues exactly one more.
 */
import { stat } from 'node:fs/promises';

export interface WatchOptions {
  /**
   * The current signature of everything this watcher follows.
   *
   * `undefined` means "nothing to compare" (the file is absent); it is never a
   * change. A stable string means "unchanged".
   */
  signature: () => Promise<string | undefined>;
  /** Converge the live state on the file. Throwing is reported, not fatal. */
  onChange: () => Promise<void>;
  /** How often the signature is read. */
  intervalMs?: number;
  /** How long the signature must hold still before a reload starts. */
  settleMs?: number;
  /** A failed signature read or reload. The watcher keeps polling. */
  onError?: (err: unknown) => void;
  /** Test seams: the timer pair, so a test drives time instead of sleeping. */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export interface Watch {
  stop(): void;
}

/**
 * The signature of one file: mtime, ctime and size.
 *
 * ctime is included on purpose. A writer that restores an old mtime (a copy
 * preserving timestamps) still moves ctime, and two saves of the same byte
 * length inside one mtime tick are exactly the edit a mtime-only signature
 * misses.
 * @param file - absolute path.
 * @returns the signature, or undefined when the file is absent or unreadable.
 */
export async function fileSignature(file: string): Promise<string | undefined> {
  const info = await stat(file).catch(() => undefined);
  if (info === undefined) return undefined;
  return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
}

/**
 * Start watching. The first signature is read before returning, so a change
 * made during boot is not mistaken for one made after it.
 * @param opts - signature source, reload action and timing.
 * @returns the handle; `stop()` cancels both timers.
 */
export async function watchConfigChanges(opts: WatchOptions): Promise<Watch> {
  const intervalMs = opts.intervalMs ?? 2_000;
  const settleMs = opts.settleMs ?? 250;
  const setTimeoutFn = opts.setTimeoutFn ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimeoutFn =
    opts.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let stopped = false;
  let last = await opts.signature().catch(() => undefined);
  /** A signature seen but not yet reloaded (debounce in progress). */
  let pending: string | undefined;
  let pollHandle: unknown;
  let settleHandle: unknown;
  let polling = false;
  let reloading = false;

  const schedulePoll = (): void => {
    if (stopped) return;
    pollHandle = setTimeoutFn(() => {
      pollHandle = undefined;
      void poll();
    }, intervalMs);
  };

  const scheduleSettle = (): void => {
    if (stopped) return;
    if (settleHandle !== undefined) clearTimeoutFn(settleHandle);
    settleHandle = setTimeoutFn(() => {
      settleHandle = undefined;
      void reload();
    }, settleMs);
  };

  const poll = async (): Promise<void> => {
    if (stopped) return;
    if (polling) {
      schedulePoll();
      return;
    }
    polling = true;
    try {
      const next = await opts.signature();
      // A change to the SAME new signature is already queued; re-arming the
      // settle timer on every poll would postpone the reload forever.
      if (!stopped && next !== undefined && next !== last && next !== pending) {
        pending = next;
        scheduleSettle();
      }
    } catch (err) {
      opts.onError?.(err);
    } finally {
      polling = false;
      schedulePoll();
    }
  };

  const reload = async (): Promise<void> => {
    if (stopped) return;
    if (reloading) {
      // The in-flight reload's finally re-arms when `pending` is still set.
      scheduleSettle();
      return;
    }
    let next: string | undefined;
    try {
      next = await opts.signature();
    } catch (err) {
      opts.onError?.(err);
      return;
    }
    if (stopped) return;
    if (next === undefined || next === last) {
      pending = undefined;
      return;
    }
    // Recorded BEFORE the reload: a failure must not retry in a loop against a
    // file that has not moved. The next edit is the next attempt.
    last = next;
    pending = undefined;
    reloading = true;
    try {
      await opts.onChange();
    } catch (err) {
      opts.onError?.(err);
    } finally {
      reloading = false;
      if (!stopped && pending !== undefined) scheduleSettle();
    }
  };

  schedulePoll();
  return {
    stop: () => {
      stopped = true;
      if (pollHandle !== undefined) clearTimeoutFn(pollHandle);
      if (settleHandle !== undefined) clearTimeoutFn(settleHandle);
    },
  };
}
