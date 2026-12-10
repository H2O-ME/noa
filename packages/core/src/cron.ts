/**
 * Cron scheduling: the pure schedule algebra + durable store, no timers.
 *
 * Hermes shape reduced to what Noa needs:
 *  - one JSON file (`~/.noa/cron.json`) holding the schedules;
 *  - each entry: a 5-field cron expression (minute hour dom month dow), a
 *    prompt, a home channel (the peer the answer returns to);
 *  - next-fire computed arithmetically (the next minute boundary matching
 *    the expression), never by scanning;
 *  - the SCHEDULER (timers) lives in `cron-scheduler.ts`; this module is
 *    data + math, unit-testable without clocks.
 *
 * Expressions follow the standard 5-field form with `*`, lists (`,`), ranges
 * (`-`) and steps (`/`). Day-of-month/day-of-week follow the classic rule:
 * when both are restricted, a day matches if EITHER matches (Vixie cron).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cronPath } from './paths.js';
import { errMessage } from './errors.js';

/** One durable schedule row. */
export interface CronEntry {
  /** Stable id (uuid-ish); the `/cron` commands address rows by it. */
  readonly id: string;
  /** 5-field cron expression: `minute hour day-of-month month day-of-week`. */
  readonly expr: string;
  /** The prompt handed to the agent when the schedule fires. */
  readonly prompt: string;
  /**
   * The peer the answer returns to (`c2c:<openid>` / `group:<openid>`), or
   * undefined for "the current conversation" (the home channel at fire time).
   */
  readonly peerId?: string;
  /** Human label for lists; falls back to the prompt's first line. */
  readonly label?: string;
  /** Disabled rows never fire but stay listed. */
  readonly enabled?: boolean;
  /** Epoch ms of the last fire, when it has fired. */
  readonly lastRunAt?: number;
  /** Epoch ms of the next scheduled fire (maintained by the scheduler). */
  readonly nextRunAt?: number;
  readonly createdAt: number;
}

/** The durable store file's shape. */
export interface CronFile {
  readonly version: 1;
  readonly entries: readonly CronEntry[];
}

/** One parsed field: the set of allowed values. */
interface CronField {
  readonly values: ReadonlySet<number>;
}

function parseField(raw: string, min: number, max: number, field: string): CronField {
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) throw new Error(`cron: empty item in ${field} field`);
    const slash = trimmed.indexOf('/');
    const range = slash === -1 ? trimmed : trimmed.slice(0, slash);
    const stepRaw = slash === -1 ? undefined : trimmed.slice(slash + 1);
    const step = stepRaw === undefined ? 1 : Number.parseInt(stepRaw, 10);
    if (!Number.isInteger(step) || step <= 0) throw new Error(`cron: bad step in ${field} field: ${trimmed}`);
    let lo: number;
    let hi: number;
    if (range === '*') {
      lo = min;
      hi = max;
    } else if (range.includes('-')) {
      const dash = range.indexOf('-');
      lo = Number.parseInt(range.slice(0, dash), 10);
      hi = Number.parseInt(range.slice(dash + 1), 10);
    } else {
      lo = Number.parseInt(range, 10);
      hi = lo;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`cron: value out of range in ${field} field: ${trimmed} (allowed ${min}-${max})`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { values };
}

interface CronSpec {
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dom: CronField;
  readonly month: CronField;
  readonly dow: CronField;
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

/**
 * Parse a 5-field cron expression.
 * @param expr - `minute hour day-of-month month day-of-week`.
 * @returns the parsed spec.
 * @throws on any malformed field (the caller surfaces it as a config error).
 */
export function parseCronExpression(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/u);
  if (fields.length !== 5) {
    throw new Error(`cron: expected 5 fields (minute hour dom month dow), got ${fields.length}: ${expr}`);
  }
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  return {
    minute: parseField(minute, 0, 59, 'minute'),
    hour: parseField(hour, 0, 23, 'hour'),
    dom: parseField(dom, 1, 31, 'day-of-month'),
    month: parseField(month, 1, 12, 'month'),
    // Sunday is both 0 and 7 in cron; normalize 7 → 0.
    dow: normalizeDow(parseField(dow, 0, 7, 'day-of-week')),
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*',
  };
}

function normalizeDow(field: CronField): CronField {
  if (!field.values.has(7)) return field;
  const values = new Set(field.values);
  values.delete(7);
  values.add(0);
  return { values };
}

/** Whether a date matches the spec (local time, the operator's clock). */
function matches(spec: CronSpec, date: Date): boolean {
  if (!spec.minute.values.has(date.getMinutes())) return false;
  if (!spec.hour.values.has(date.getHours())) return false;
  if (!spec.month.values.has(date.getMonth() + 1)) return false;
  const domHit = spec.dom.values.has(date.getDate());
  const dowHit = spec.dow.values.has(date.getDay());
  // Classic rule: both restricted → either matches; else the restricted one.
  if (spec.domRestricted && spec.dowRestricted) return domHit || dowHit;
  if (spec.domRestricted) return domHit;
  if (spec.dowRestricted) return dowHit;
  return true;
}

/**
 * The next fire time STRICTLY AFTER `from`, or undefined when the expression
 * cannot fire within the search horizon (a February 31st).
 *
 * Scans minute-by-minute over at most ~4 years — cheap because it only runs
 * when a schedule is created or a fire lands, never per tick.
 * @param expr - the 5-field expression.
 * @param from - reference instant (defaults to now).
 * @returns the epoch ms of the next match, or undefined.
 */
export function nextCronTime(expr: string, from: Date = new Date()): number | undefined {
  const spec = parseCronExpression(expr);
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const horizon = from.getTime() + 4 * 366 * 24 * 60 * 60_000;
  while (cursor.getTime() <= horizon) {
    if (matches(spec, cursor)) return cursor.getTime();
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return undefined;
}

/** Load the store; a missing or corrupt file reads as an empty store. */
export async function loadCronFile(file: string = cronPath()): Promise<CronFile> {
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as { entries?: unknown };
    const entries = Array.isArray(parsed.entries) ? (parsed.entries as CronEntry[]) : [];
    return { version: 1, entries };
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 1, entries: [] };
    }
    // Corrupt is not "empty": surface it so the scheduler can log once
    // instead of silently dropping every schedule. The empty fallback here
    // keeps a boot from dying on a data file; the log line is the caller's.
    throw new Error(`cron store unreadable (${file}): ${errMessage(err)}`);
  }
}

/** Persist the store atomically (same-dir tmp + rename). */
export async function saveCronFile(store: CronFile, file: string = cronPath()): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${String(process.pid)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  const { rename } = await import('node:fs/promises');
  await rename(tmp, file);
}

/** A fresh entry id (collision-safe enough for one operator's file). */
export function newCronId(at: number = Date.now()): string {
  return `cron-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
