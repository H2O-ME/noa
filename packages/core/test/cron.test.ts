/**
 * Cron expression math + the durable store, pinned at the pure layer.
 *
 * The two behaviours that matter: malformed expressions fail at the door,
 * and the dom/dow rule is the classic Vixie one (both restricted → either).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  loadCronFile,
  newCronId,
  nextCronTime,
  parseCronExpression,
  saveCronFile,
} from '../src/cron.js';

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

describe('parseCronExpression', () => {
  it('parses stars, lists, ranges and steps', () => {
    const spec = parseCronExpression('*/30 9-17 1,15 * 1-5');
    expect(spec.minute.values.has(0)).toBe(true);
    expect(spec.minute.values.has(30)).toBe(true);
    expect(spec.hour.values.has(9)).toBe(true);
    expect(spec.dom.values.has(15)).toBe(true);
    expect(spec.dow.values.has(5)).toBe(true);
    expect(spec.domRestricted).toBe(true);
    expect(spec.dowRestricted).toBe(true);
  });

  it('normalizes Sunday 7 to 0', () => {
    const spec = parseCronExpression('0 0 * * 7');
    expect(spec.dow.values.has(0)).toBe(true);
    expect(spec.dow.values.has(7)).toBe(false);
  });

  it('rejects malformed expressions', () => {
    expect(() => parseCronExpression('* * * *')).toThrow(/5 fields/);
    expect(() => parseCronExpression('61 * * * *')).toThrow(/minute/);
    expect(() => parseCronExpression('x * * * *')).toThrow();
  });
});

describe('nextCronTime', () => {
  it('finds the next daily fire strictly after the reference', () => {
    const from = new Date('2026-01-01T08:00:00');
    const next = nextCronTime('0 9 * * *', from);
    expect(next).toBeDefined();
    const d = new Date(next!);
    expect([d.getHours(), d.getMinutes()]).toEqual([9, 0]);
    expect(d.getTime()).toBeGreaterThan(from.getTime());
  });

  it('applies the dom/dow either-match rule when both are restricted', () => {
    // 2026-01-01 is a Thursday. "0 0 15 * 1" with both restricted fires on
    // the 15th OR on Mondays, whichever comes first after Jan 1: Monday Jan 5.
    const from = new Date('2026-01-01T00:00:00');
    const next = nextCronTime('0 0 15 * 1', from);
    const d = new Date(next!);
    expect(d.getDate()).toBe(5);
    expect(d.getDay()).toBe(1);
  });

  it('steps within the hour', () => {
    const from = new Date('2026-01-01T10:07:00');
    const d = new Date(nextCronTime('*/30 * * * *', from)!);
    expect([d.getHours(), d.getMinutes()]).toEqual([10, 30]);
  });

  it('returns undefined for an impossible date instead of hanging', () => {
    expect(nextCronTime('0 0 31 2 *', new Date('2026-01-01T00:00:00'))).toBeUndefined();
  });
});

describe('cron store', () => {
  it('round-trips through an atomic file and reads ENOENT as empty', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cron-'));
    dirs.push(dir);
    const file = path.join(dir, 'cron.json');
    expect((await loadCronFile(file)).entries).toEqual([]);
    const store = {
      version: 1 as const,
      entries: [{
        id: newCronId(1000),
        expr: '0 9 * * *',
        prompt: 'hi',
        createdAt: 1000,
      }],
    };
    await saveCronFile(store, file);
    expect(await loadCronFile(file)).toEqual(store);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(store);
  });

  it('throws on a corrupt store instead of pretending it is empty', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-cron-corrupt-'));
    dirs.push(dir);
    const file = path.join(dir, 'cron.json');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(file, '{not json', 'utf8');
    await expect(loadCronFile(file)).rejects.toThrow(/unreadable/);
  });
});
