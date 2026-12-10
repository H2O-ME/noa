/**
 * The compaction pressure policy: ONE pure function from the model window to
 * the numbers every gate agrees on.
 *
 * Ported from DeepSeek Harness's `compaction-basic` (`config.ts`), with the
 * ZCode reserve rule folded in:
 *
 *  - **trigger = `min(W × 0.8, W − O − B)`** — DSH's formula. `W` is the
 *    model's context window, `O` the output reservation (`provider.maxTokens`
 *    when the operator set one, else ZCode's `min(maxOutput ?? 32000,
 *    max(21000, 8% × W))`, else DSH adapter default… see the resolver), `B`
 *    the headroom (operator `autoCompactHeadroomTokens`, default 65,536).
 *  - **retain = `(W − O) × 0.16`** in *tokens*, priced by the heuristic meter.
 *    Retention is a token budget, not a message count or a char count, so the
 *    same fraction holds for a 128k window and a 1M window.
 *  - **summary cap = headroom** (DSH: summary `maxTokens` defaults to the
 *    headroom, reasoning tokens included).
 *
 * Why one function: the pre-flight gate, the per-request gate and the
 * overflow recovery must never disagree about when to compress or how much
 * to keep. A window the arithmetic cannot stand (`W − O − B ≤ 0`, or the
 * retained budget at/over the trigger) throws `ContextPressureError` — the
 * caller warns once and keeps serving (overflow recovery stays available),
 * exactly the DSH posture. This module never reads a catalog or a config
 * file: it prices what it is handed.
 */
import type { ToolDefinition } from './types.js';
import { estimateMessageTokens } from './estimate.js';

/** Default pressure fraction (DSH `DEFAULT_THRESHOLD_RATIO`). */
export const DEFAULT_THRESHOLD_RATIO = 0.8;
/** Default verbatim-tail fraction of `W − O` (DSH `DEFAULT_RETAIN_RATIO`). */
export const DEFAULT_RETAIN_RATIO = 0.16;
/** Default headroom beyond the output reservation (DSH `headroomTokens`). */
export const DEFAULT_HEADROOM_TOKENS = 65_536;
/** ZCode's normal-request output baseline, used when no cap is configured. */
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 32_000;
/** ZCode's reserve floor: `max(21_000, 8% × W)`, capped at the baseline. */
export const OUTPUT_RESERVE_MIN_TOKENS = 21_000;
export const OUTPUT_RESERVE_RATIO = 0.08;

/** A pressure policy that survived resolution: every gate reads these. */
export interface CompactPressure {
  readonly contextWindow: number;
  readonly thresholdTokens: number;
  readonly retainTokens: number;
  readonly outputReserveTokens: number;
  readonly headroomTokens: number;
  readonly summaryMaxTokens: number;
  /** The operator's explicit token limit, when one replaced the arithmetic. */
  readonly explicitLimit?: number;
}

/** The knobs a caller may override; every one defaults to the DSH values. */
export interface CompactPolicyOptions {
  thresholdRatio?: number;
  retainRatio?: number;
  headroomTokens?: number;
  /** Operator's explicit prompt-token limit; wins over the arithmetic. */
  explicitLimit?: number;
  /** `provider.maxTokens` — the routed output reservation, when set. */
  configuredOutputCap?: number;
  /** Catalog `maxOutput` for the model, when known. */
  catalogMaxOutput?: number;
}

/**
 * A window/policy combination the arithmetic cannot stand. Named so a caller
 * can catch exactly this (warn once, keep serving) instead of matching text.
 */
export class ContextPressureError extends Error {
  readonly targetKey: string;
  constructor(targetKey: string, message: string) {
    super(message);
    this.name = 'ContextPressureError';
    this.targetKey = targetKey;
  }
}

/**
 * The output reservation for one route (DSH: header `maxTokens`, else the
 * adapter default, else 0 — folded with ZCode's reserve rule, which gives a
 * nonzero floor even when nothing is configured):
 *
 *  1. the operator's `provider.maxTokens`, when set;
 *  2. else `min(catalogMaxOutput ?? 32000, max(21000, 8% × W))` (ZCode).
 *
 * A 0 reservation is never returned: the trigger formula subtracts it, and a
 * zero would let the gate price a request that itself cannot fit.
 * @param window - the model's context window in tokens.
 * @param opts - the configured cap and the catalog cap, when known.
 * @returns the reservation in tokens (always ≥ 1).
 */
export function outputReserveTokens(window: number, opts: CompactPolicyOptions = {}): number {
  if (opts.configuredOutputCap !== undefined && opts.configuredOutputCap > 0) {
    return Math.floor(opts.configuredOutputCap);
  }
  const baseline = opts.catalogMaxOutput !== undefined && opts.catalogMaxOutput > 0
    ? opts.catalogMaxOutput
    : DEFAULT_OUTPUT_RESERVE_TOKENS;
  const floor = Math.max(OUTPUT_RESERVE_MIN_TOKENS, Math.floor(window * OUTPUT_RESERVE_RATIO));
  return Math.max(1, Math.min(baseline, floor));
}

/**
 * Resolve the pressure policy for one model window.
 * @param targetKey - a stable id for the route (provider/model), used in the
 *   error and the warn-once bookkeeping by callers.
 * @param window - the model window in tokens; must be positive.
 * @param opts - ratio/headroom overrides and the output reservations.
 * @returns the resolved policy.
 * @throws {ContextPressureError} when the arithmetic cannot stand:
 *   `W − O − B ≤ 0`, a non-positive threshold, or a retained budget at/over
 *   the threshold.
 */
export function resolveCompactPressure(
  targetKey: string,
  window: number,
  opts: CompactPolicyOptions = {},
): CompactPressure {
  const thresholdRatio = opts.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO;
  const retainRatio = opts.retainRatio ?? DEFAULT_RETAIN_RATIO;
  const headroom = opts.headroomTokens ?? DEFAULT_HEADROOM_TOKENS;
  if (!Number.isFinite(window) || window <= 0) {
    throw new ContextPressureError(targetKey, `上下文窗口不可用（${window}），无法计算压缩压力`);
  }
  const reserve = outputReserveTokens(window, opts);
  const summaryMax = headroom > 0 ? headroom : DEFAULT_HEADROOM_TOKENS;
  if (headroom >= window) {
    throw new ContextPressureError(
      targetKey,
      `headroom（${headroom}）不小于窗口（${window}）：请调小 autoCompactHeadroomTokens 或换更大窗口的模型`,
    );
  }
  const triggerByRatio = Math.floor(window * thresholdRatio);
  const triggerByHeadroom = window - reserve - headroom;
  const threshold = opts.explicitLimit !== undefined
    ? Math.floor(opts.explicitLimit)
    : Math.floor(Math.min(triggerByRatio, triggerByHeadroom));
  if (threshold <= 0) {
    throw new ContextPressureError(
      targetKey,
      `窗口 ${window} − 输出保留 ${reserve} − headroom ${headroom} ≤ 0：请调小 autoCompactHeadroomTokens 或换更大窗口的模型`,
    );
  }
  const retain = Math.floor((window - reserve) * retainRatio);
  if (retain >= threshold) {
    throw new ContextPressureError(
      targetKey,
      `保留尾巴（${retain} tok）≥ 触发阈值（${threshold} tok）：窗口太小，请调大窗口或调小 retainRatio`,
    );
  }
  return {
    contextWindow: window,
    thresholdTokens: threshold,
    retainTokens: retain,
    outputReserveTokens: reserve,
    headroomTokens: headroom,
    summaryMaxTokens: summaryMax,
    ...(opts.explicitLimit !== undefined ? { explicitLimit: Math.floor(opts.explicitLimit) } : {}),
  };
}

/** Tool-schema tokens, priced with the same meter the gates use. */
const toolTokenCache = new WeakMap<ToolDefinition, number>();

export function toolImageTokens(tool: ToolDefinition): number {
  let tokens = toolTokenCache.get(tool);
  if (tokens === undefined) {
    tokens = estimateMessageTokens({
      role: 'system',
      id: '',
      ts: 0,
      content: `${tool.name} ${tool.description} ${JSON.stringify(tool.parameters)}`,
    });
    toolTokenCache.set(tool, tokens);
  }
  return tokens;
}
