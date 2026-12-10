/**
 * The pressure policy: ONE arithmetic for every compact trigger.
 *
 * Pinned because three consumers (turn-boundary gate, per-request gate,
 * overflow recovery) must agree on the threshold, and the formula is
 * DSH's `min(W×0.8, W−O−B)` with ZCode's output-reserve floor folded in.
 */
import { describe, expect, it } from 'vitest';
import {
  ContextPressureError,
  outputReserveTokens,
  resolveCompactPressure,
} from '../src/compact-policy.js';

describe('outputReserveTokens', () => {
  it('uses the configured output cap first', () => {
    expect(outputReserveTokens(1_000_000, { configuredOutputCap: 4096 })).toBe(4096);
  });

  it('floors at 21000 and follows the 8% rule for large windows', () => {
    expect(outputReserveTokens(128_000)).toBe(21_000);
    // 8% of 1M = 80k, capped by the 32k baseline.
    expect(outputReserveTokens(1_000_000)).toBe(32_000);
    expect(outputReserveTokens(400_000)).toBe(32_000);
  });

  it('never returns zero', () => {
    expect(outputReserveTokens(10)).toBeGreaterThanOrEqual(1);
  });
});

describe('resolveCompactPressure', () => {
  it('prices the DSH trigger on a 1M window', () => {
    const p = resolveCompactPressure('m', 1_000_000);
    // reserve = min(32000, max(21000, 80000)) = 32000; headroom 65536.
    expect(p.outputReserveTokens).toBe(32_000);
    // min(1M*0.8, 1M-32000-65536) = min(800000, 902464) = 800000.
    expect(p.thresholdTokens).toBe(800_000);
    // retain = (1M-32000)*0.16.
    expect(p.retainTokens).toBe(154_880);
    expect(p.summaryMaxTokens).toBe(65_536);
  });

  it('lets the headroom term bind on a small window', () => {
    const p = resolveCompactPressure('m', 128_000);
    // reserve 21000; headroom term = 128000-21000-65536 = 41464 < 102400.
    expect(p.thresholdTokens).toBe(41_464);
  });

  it('explicit limit wins outright (when the retained tail still fits under it)', () => {
    const p = resolveCompactPressure('m', 1_000_000, { explicitLimit: 300_000 });
    expect(p.thresholdTokens).toBe(300_000);
    expect(p.explicitLimit).toBe(300_000);
  });

  it('refuses an explicit limit at or below the retained tail', () => {
    // retain = 154880 on a 1M window; a 50k limit would compact to MORE than
    // the trigger — the arithmetic refuses instead of silently standing down.
    expect(() => resolveCompactPressure('m', 1_000_000, { explicitLimit: 50_000 }))
      .toThrow(ContextPressureError);
  });

  it('throws a named error when the arithmetic cannot stand', () => {
    expect(() => resolveCompactPressure('m', 0)).toThrow(ContextPressureError);
    // headroom >= window.
    expect(() => resolveCompactPressure('m', 10_000)).toThrow(/headroom/);
    // window - reserve - headroom <= 0.
    expect(() => resolveCompactPressure('m', 100_000, { headroomTokens: 90_000 })).toThrow(ContextPressureError);
  });
});
