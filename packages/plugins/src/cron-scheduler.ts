/**
 * The cron SCHEDULER: one timer per kernel, durable rows, fire = a turn.
 *
 * The data and the math live in `core/cron.ts`; this file owns WHEN things
 * happen: it keeps one `setTimeout` armed for the earliest next fire, and on
 * wake it fires every due entry by handing its prompt to the target session
 * through the SAME door a chat message uses (`promptOnce`) — so a cron turn
 * is a turn, with the same approval gate, the same outbox budget, the same
 * held-answer machinery when the passive window has closed.
 *
 * Delivery (Hermes home-channel shape): an entry names a peer (`peerId`) or
 * leaves it to the home channel (the most recent chat). The fire goes
 * through the channel's reply seat with that peer's live passive window when
 * one exists; when the window has closed, `sendReply`'s held-answer path
 * delivers on the peer's next message — the answer is never silently
 * dropped, which is the whole point of running unattended work.
 *
 * Misfire policy: a fire that was due while the process was down fires ONCE
 * on the next wake (Hermes coalesces the same way) — never a storm of
 * catch-ups.
 *
 * The timer is unref'd: a scheduler must never keep a dying process alive.
 */
import {
  loadCronFile,
  saveCronFile,
  nextCronTime,
  newCronId,
  type CronEntry,
  type CronFile,
} from '@noa/core';
import type { CronFireSink, CronService } from '@noa/core';

export interface CronSchedulerOptions {
  /** The store file; defaults to `~/.noa/cron.json`. */
  file?: string;
  /** Clock seam for tests (defaults to Date.now). */
  now?: () => number;
  /** Timer seams for tests (defaults to the global timers). */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  /** Tick granularity: how often the timer re-arms itself to look (ms). */
  tickMs?: number;
  /** Log routing; defaults to the sink's own log (the assembly wires one). */
  log?: (line: string) => void;
}

/** Default re-arm cadence; next-fire is computed exactly, this is the cap. */
const DEFAULT_TICK_MS = 60_000;

export class CronScheduler implements CronService {
  private entries: CronEntry[] = [];
  private timer: unknown;
  private started = false;
  private readonly sink: CronFireSink;
  private readonly file: string | undefined;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly log: (line: string) => void;

  constructor(sink: CronFireSink, opts: CronSchedulerOptions = {}) {
    this.sink = sink;
    this.file = opts.file;
    this.now = opts.now ?? (() => Date.now());
    this.tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
    this.setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.log = opts.log ?? ((line) => sink.log(line));
  }

  /** Load the store and arm the timer. Idempotent; a corrupt store logs once. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      const store = await loadCronFile(this.file);
      this.entries = [...store.entries];
    } catch (err) {
      this.log(`cron: store unreadable, starting empty (the file is left alone): ${err instanceof Error ? err.message : String(err)}`);
      this.entries = [];
    }
    this.arm();
  }

  /** Stop the timer (the kernel's plugin teardown owns this call). */
  stop(): void {
    this.started = false;
    if (this.timer !== undefined) {
      this.clearTimeoutFn(this.timer);
      this.timer = undefined;
    }
  }

  list(): readonly CronEntry[] {
    return [...this.entries];
  }

  async add(entry: Omit<CronEntry, 'id' | 'createdAt'>): Promise<CronEntry> {
    // Validate now: a bad expression recorded is a fire that never happens
    // and nobody knows why until the operator lists. Fail at the door.
    nextCronTime(entry.expr, new Date(this.now()));
    const row: CronEntry = {
      ...entry,
      id: newCronId(this.now()),
      createdAt: this.now(),
      nextRunAt: nextCronTime(entry.expr, new Date(this.now())),
    };
    this.entries = [...this.entries, row];
    await this.persist();
    this.arm();
    return row;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    if (this.entries.length === before) return false;
    await this.persist();
    this.arm();
    return true;
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    let found = false;
    this.entries = this.entries.map((e) => {
      if (e.id !== id) return e;
      found = true;
      return {
        ...e,
        enabled,
        nextRunAt: enabled ? nextCronTime(e.expr, new Date(this.now())) : undefined,
      };
    });
    if (!found) return false;
    await this.persist();
    this.arm();
    return true;
  }

  /**
   * Fire one entry now (the timer's path and `/cron fire` share it).
   * Updates lastRunAt/nextRunAt and persists before the turn starts, so a
   * crash mid-turn still records that the fire happened.
   */
  async fire(id: string): Promise<void> {
    const entry = this.entries.find((e) => e.id === id);
    if (entry === undefined) throw new Error(`cron: unknown entry "${id}"`);
    const peerId = entry.peerId ?? this.sink.homePeer();
    if (peerId === undefined) {
      this.log(`cron: "${entry.label ?? entry.id}" has no peer to deliver to (nobody has spoken yet); skipped`);
      return;
    }
    const firedAt = this.now();
    this.entries = this.entries.map((e) =>
      e.id === id
        ? { ...e, lastRunAt: firedAt, nextRunAt: nextCronTime(e.expr, new Date(firedAt)) }
        : e,
    );
    await this.persist();
    this.log(`cron: fired "${entry.label ?? entry.id}" → ${peerId}`);
    try {
      await this.sink.fire(entry.prompt, peerId);
    } catch (err) {
      this.log(`cron: fire failed for "${entry.label ?? entry.id}": ${err instanceof Error ? err.message : String(err)}`);
    }
    this.arm();
  }

  /** Arm (or re-arm) the single timer for the earliest pending fire. */
  private arm(): void {
    if (!this.started) return;
    if (this.timer !== undefined) {
      this.clearTimeoutFn(this.timer);
      this.timer = undefined;
    }
    const now = this.now();
    let earliest: number | undefined;
    for (const e of this.entries) {
      if (e.enabled === false) continue;
      const next = e.nextRunAt ?? nextCronTime(e.expr, new Date(now));
      if (next !== undefined && (earliest === undefined || next < earliest)) earliest = next;
    }
    const delay = earliest === undefined ? this.tickMs : Math.max(0, Math.min(earliest - now, this.tickMs));
    this.timer = this.setTimeoutFn(() => {
      this.timer = undefined;
      void this.tick().catch((err: unknown) => {
        this.log(`cron: tick failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, delay);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Fire every entry whose time has come (coalesced: once each). */
  private async tick(): Promise<void> {
    if (!this.started) return;
    const now = this.now();
    const due = this.entries.filter(
      (e) => e.enabled !== false && (e.nextRunAt ?? Number.POSITIVE_INFINITY) <= now,
    );
    for (const entry of due) {
      await this.fire(entry.id);
    }
    this.arm();
  }

  private async persist(): Promise<void> {
    const store: CronFile = { version: 1, entries: this.entries };
    try {
      await saveCronFile(store, this.file);
    } catch (err) {
      this.log(`cron: could not persist schedules: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
