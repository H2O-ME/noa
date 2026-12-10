/**
 * The pressure-policy resolver: from the model in force to the numbers every
 * compaction gate reads.
 *
 * Lives in `plugins` because it joins facts from three owners — the window
 * (models.dev through the catalog port), the output reservation (the wire
 * client's configured cap), and the operator's explicit limit/headroom (the
 * kernel config) — and the assembly is the only place all three meet.
 *
 * The precedence (DSH-shaped):
 *
 *  1. operator `autoCompactTokenLimit` → the threshold is that number, and
 *     the window arithmetic only prices retention/summary caps;
 *  2. else the window arithmetic `min(W×0.8, W−O−B)` needs a window. When
 *     the catalog cannot name one, there is NO threshold: the launch runs on
 *     overflow recovery alone (the provider's own "too long" is the gate),
 *     and that fact is said ONCE at resolve time, not per turn.
 *
 * A window the arithmetic cannot stand (`ContextPressureError`) warns once
 * per target and disables the threshold gates — the launch keeps serving,
 * exactly DSH's `TargetPressureConfigError` posture.
 *
 * The resolver is read LIVE per session open and per request gate, because
 * `/model` moves the window under a running session. Construction is cheap
 * (one catalog lookup the caller already caches), so nothing is memoized
 * across model switches.
 */
import {
  resolveCompactPressure,
  ContextPressureError,
  type CompactPressure,
} from '@noa/core';
import type { ModelCatalogPort } from '@noa/core';

/** The knobs the config slice carries into the policy. */
export interface PressureKnobs {
  /** Operator's explicit prompt-token limit; wins over the arithmetic. */
  explicitLimit?: number;
  /** Headroom beyond the output reservation (default 65,536). */
  headroomTokens?: number;
  thresholdRatio?: number;
  retainRatio?: number;
}

/**
 * The warn-once bookkeeping for pressure resolution. One per kernel: a
 * target that failed resolution is named once, however many sessions hit it.
 */
export class PressureWarner {
  private readonly warned = new Set<string>();

  /**
   * Log a line once per key.
   * @param key - the idempotence key (a target, or a fixed label).
   * @param line - the line to print.
   */
  warnOnce(key: string, line: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(line);
  }
}

/**
 * Resolve the pressure policy for one model.
 * @param model - the model id in force.
 * @param port - the catalog port (window authority), when the assembly has one.
 * @param llmMaxTokens - the client's configured output cap, when known.
 * @param knobs - the operator's explicit knobs.
 * @param warner - the warn-once ledger (a throwaway one per call is fine for
 *   one-shot callers; the kernel keeps one for its lifetime).
 * @returns the policy, or undefined when no threshold can stand (no window,
 *   no explicit limit, or arithmetic that failed). Overflow recovery is NOT
 *   gated by this return — it works without a policy.
 */
export async function resolvePressureFor(
  model: string,
  port: ModelCatalogPort | undefined,
  llmMaxTokens: number | undefined,
  knobs: PressureKnobs,
  warner: PressureWarner,
): Promise<CompactPressure | undefined> {
  const explicit = knobs.explicitLimit;
  if (explicit !== undefined) {
    // An explicit limit prices retention from the window when we have one;
    // without a window there is nothing to retain against, so retention
    // stays at the strategy's char default and only the threshold applies.
    const window = await windowOf(model, port);
    if (window === undefined) {
      return {
        contextWindow: explicit,
        thresholdTokens: explicit,
        retainTokens: Math.floor(explicit * 0.16),
        outputReserveTokens: 0,
        headroomTokens: knobs.headroomTokens ?? 65_536,
        summaryMaxTokens: knobs.headroomTokens ?? 65_536,
        explicitLimit: explicit,
      };
    }
    try {
      return resolveCompactPressure(model, window, {
        explicitLimit: explicit,
        headroomTokens: knobs.headroomTokens,
        thresholdRatio: knobs.thresholdRatio,
        retainRatio: knobs.retainRatio,
        ...(llmMaxTokens !== undefined ? { configuredOutputCap: llmMaxTokens } : {}),
      });
    } catch (err) {
      if (err instanceof ContextPressureError) {
        warner.warnOnce(`pressure:${model}`, `上下文压力不可用（${model}）：${err.message} 本会话将只靠超窗恢复兜底。`);
        return undefined;
      }
      throw err;
    }
  }

  const window = await windowOf(model, port);
  if (window === undefined) {
    warner.warnOnce(
      `pressure-window:${model}`,
      `models.dev 没有「${model}」的上下文窗口：不会按比例压缩，只靠端点超窗恢复兜底。`
        + '可在 provider.contextWindow 里手写窗口大小。',
    );
    return undefined;
  }
  try {
    return resolveCompactPressure(model, window, {
      headroomTokens: knobs.headroomTokens,
      thresholdRatio: knobs.thresholdRatio,
      retainRatio: knobs.retainRatio,
      ...(llmMaxTokens !== undefined ? { configuredOutputCap: llmMaxTokens } : {}),
    });
  } catch (err) {
    if (err instanceof ContextPressureError) {
      warner.warnOnce(`pressure:${model}`, `上下文压力不可用（${model}）：${err.message} 本会话将只靠超窗恢复兜底。`);
      return undefined;
    }
    throw err;
  }
}

/** The catalog's window for one id, or undefined. Never throws. */
async function windowOf(model: string, port: ModelCatalogPort | undefined): Promise<number | undefined> {
  if (port === undefined) return undefined;
  try {
    const meta = await port.describe(model);
    if (meta?.contextWindow !== undefined && meta.contextWindow > 0) return meta.contextWindow;
    const caps = await port.capabilities?.(model);
    return caps?.contextWindow !== undefined && caps.contextWindow > 0 ? caps.contextWindow : undefined;
  } catch {
    return undefined;
  }
}
