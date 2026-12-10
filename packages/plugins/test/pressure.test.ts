/**
 * The assembly-side pressure resolver: catalog window → policy, explicit
 * limit precedence, and the warn-once stand-downs.
 *
 * The contract that matters at runtime: an unknown window must NOT throw or
 * fabricate a threshold — it stands the gates down (overflow recovery alone)
 * and says so once.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ModelCatalogPort } from '@noa/core';
import { PressureWarner, resolvePressureFor } from '../src/pressure.js';

function portWith(window: number | undefined): ModelCatalogPort {
  return {
    label: 'test',
    describe: async () => (window === undefined ? undefined : { contextWindow: window }),
    automatic: async () => undefined,
    capabilities: async () => (window === undefined ? undefined : { contextWindow: window }),
  } as ModelCatalogPort;
}

describe('resolvePressureFor', () => {
  it('derives the threshold from the catalog window', async () => {
    const warner = new PressureWarner();
    const policy = await resolvePressureFor('m1', portWith(1_000_000), undefined, {}, warner);
    expect(policy?.thresholdTokens).toBe(800_000);
  });

  it('lets an explicit limit win, priced from the window', async () => {
    const warner = new PressureWarner();
    const policy = await resolvePressureFor('m1', portWith(1_000_000), undefined, { explicitLimit: 300_000 }, warner);
    expect(policy?.thresholdTokens).toBe(300_000);
    expect(policy?.explicitLimit).toBe(300_000);
  });

  it('keeps an explicit limit threshold-only when no window is known', async () => {
    const warner = new PressureWarner();
    const policy = await resolvePressureFor('m1', portWith(undefined), undefined, { explicitLimit: 100_000 }, warner);
    expect(policy?.thresholdTokens).toBe(100_000);
    expect(policy?.retainTokens).toBe(16_000);
  });

  it('stands down (undefined) with one warning when no window is known', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const warner = new PressureWarner();
    expect(await resolvePressureFor('mX', portWith(undefined), undefined, {}, warner)).toBeUndefined();
    expect(await resolvePressureFor('mX', portWith(undefined), undefined, {}, warner)).toBeUndefined();
    expect(await resolvePressureFor('mY', undefined, undefined, {}, warner)).toBeUndefined();
    const lines = warn.mock.calls.map((call) => String(call[0]));
    warn.mockRestore();
    // Once per model (mX and mY), not per call.
    expect(lines.filter((line) => line.includes('mX'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('mY'))).toHaveLength(1);
  });

  it('stands down when the arithmetic cannot stand', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const warner = new PressureWarner();
    // 10k window with the default 65,536 headroom: headroom >= window.
    expect(await resolvePressureFor('tiny', portWith(10_000), undefined, {}, warner)).toBeUndefined();
    warn.mockRestore();
  });

  it('reads the window from capabilities when describe has none', async () => {
    const port = {
      label: 'test',
      describe: async () => undefined,
      automatic: async () => undefined,
      capabilities: async () => ({ contextWindow: 200_000 }),
    } as unknown as ModelCatalogPort;
    const warner = new PressureWarner();
    const policy = await resolvePressureFor('m2', port, undefined, {}, warner);
    expect(policy?.contextWindow).toBe(200_000);
  });
});
