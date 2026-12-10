/**
 * Hook composition, on top of the container's typed events.
 *
 * The three lifecycle points are ordinary container events now
 * (`beforeLlmCall` / `beforeToolCall` / `afterToolResult`), so a plugin hooks
 * in with the same `ctx.on(...)` it uses for anything else, and unloading takes
 * the hook back automatically. What remains here is the *composition*: turning
 * the event chains into the single `AgentHooks` object the loop consumes, plus
 * the tool-set guard that must survive any chain.
 *
 *  - `beforeLLMCall` is a waterfall: a hook that wraps the request calls
 *    `next()`, one that merely transforms it calls `next(rewritten)`.
 *  - `beforeToolCall` is serial and first-decisive-wins, with the approval
 *    gate registered at high priority (see `permission-gate.ts`) so
 *    permission is settled before any other hook sees the call. The call's
 *    `ToolCallScope` is forwarded verbatim, because the gate decides with the
 *    engine of the session that issued the call.
 *  - `afterToolResult` is a waterfall over the result text.
 *
 * Every chain runs under a wall-clock budget (`withHookTimeout`): a hook that
 * never settles must not hang the turn forever. The budget is enforced at the
 * CHAIN level — the race wraps the whole `ctx.waterfall` / `ctx.serial` call —
 * never inside the waterfall's `next()` delegation, so a timeout discards the
 * chain's outcome wholesale and the established fallbacks (original request,
 * original result, deny) apply to a whole chain, with
 * `assertToolSetUnchanged` still validating the request that is sent.
 */
import {
  afterToolResult as afterToolResultEvent,
  beforeLlmCall as beforeLlmCallEvent,
  beforeToolCall as beforeToolCallEvent,
  beforeTurnEnd as beforeTurnEndEvent,
  errMessage,
  type AgentHooks,
  type BeforeTurnEndContext,
  type BeforeTurnEndVerdict,
  type ChatRequest,
  type Context,
  type ToolCall,
  type ToolCallScope,
  type ToolCallVerdict,
  validateToolCallVerdict,
} from '@noa/core';

/**
 * One composed chain object per container root, cached.
 *
 * The identity matters: a wrapper (the headless auto-compact gate) replaces one
 * of these methods to gate every request, and the loop re-reads its hooks every
 * run. Handing back a fresh object each call would silently drop such a
 * wrapper — exactly the bug that made exec's auto-compact stop firing. The
 * methods still read the LIVE event chains, so caching the object costs nothing
 * in freshness.
 */
const composed = new WeakMap<Context, AgentHooks>();

/**
 * Wall-clock budget for one hook CHAIN invocation, modelled on Hermes'
 * `plugins.hook_callback_timeout` — on the order of seconds, not minutes: a
 * hook does in-process work (transform a request, classify a result), so
 * anything still running after a few seconds is stuck, not slow. 5s is the
 * same order as that knob and generous for in-process transforms, while
 * bounding a hung hook's damage to one turn segment instead of the run.
 *
 * This one budget governs every chain, `beforeToolCall` included. That chain
 * starts with the approval gate (`permission-gate.ts` — priority unchanged),
 * whose human-wait leg (the approval broker, budgeted in core at
 * `DEFAULT_APPROVAL_WAIT_MS`) legitimately exceeds 5s, so a slow human answer
 * is denied here as `hook timeout` — fail-closed, the same direction the
 * broker itself takes when its wait expires — but the deny reason now names
 * the hook instead of leaving the call hanging silently. Excluding the gate's
 * wait would need a gate-specific seam; out of scope here, and permission
 * verdict semantics are untouched either way.
 */
export const HOOK_CHAIN_TIMEOUT_MS = 5_000;

/** Raised when a hook chain exceeds its budget; carries the hook's name. */
export class HookTimeoutError extends Error {
  constructor(readonly hookName: string, readonly budgetMs: number) {
    super(`hook timeout: "${hookName}" chain exceeded ${budgetMs}ms budget`);
    this.name = 'HookTimeoutError';
  }
}

/**
 * Race a whole chain invocation against its budget. The chain promise keeps
 * running in the background after a timeout — JS cannot cancel a listener —
 * so its late settlement is swallowed here (both fates observed, never an
 * unhandled rejection) and the caller proceeds on the timeout path. The timer
 * is cleared whenever the chain settles first, so a fast chain never holds
 * the event loop open.
 */
async function withHookTimeout<T>(hookName: string, budgetMs: number, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new HookTimeoutError(hookName, budgetMs)), budgetMs);
  });
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function composeHooks(ctx: Context): AgentHooks {
  const cached = composed.get(ctx);
  if (cached !== undefined) return cached;
  const hooks = buildHooks(ctx);
  composed.set(ctx, hooks);
  return hooks;
}

function buildHooks(ctx: Context): AgentHooks {
  return {
    beforeLLMCall: async (req: ChatRequest): Promise<ChatRequest> => {
      const before = req.tools === undefined ? undefined : new Set(req.tools.map((tool) => tool.name));
      let out: ChatRequest;
      try {
        // Chain-level budget, not per-listener: the race wraps the WHOLE
        // waterfall, so a timeout discards the chain's outcome wholesale —
        // never a half-delegated `next()` rewrite — and the guard below still
        // validates the request that is actually sent (the original, here).
        out =
          (await withHookTimeout('beforeLLMCall', HOOK_CHAIN_TIMEOUT_MS, () =>
            ctx.waterfall(beforeLlmCallEvent, req),
          )) ?? req;
      } catch (err) {
        // A request-transform hook (goal persistence, prompt sections, ...) threw.
        // Run the turn on the original request rather than aborting a healthy model
        // call; the tool-set guard below is a security invariant, not hook error
        // handling, so it still validates the request that is actually sent.
        ctx.log('warn', `beforeLLMCall hook failed, using the original request: ${errMessage(err)}`);
        out = req;
      }
      assertToolSetUnchanged(before, out);
      return out;
    },
    beforeToolCall: async (call: ToolCall, scope?: ToolCallScope): Promise<ToolCallVerdict> => {
      let verdict: ToolCallVerdict | undefined;
      try {
        verdict = await withHookTimeout('beforeToolCall', HOOK_CHAIN_TIMEOUT_MS, () =>
          ctx.serial(beforeToolCallEvent, call, scope ?? {}),
        );
      } catch (err) {
        // A throwing/rejecting hook has proven itself untrustworthy; fail
        // closed with an actionable reason instead of aborting the whole run.
        // A timeout denies the same way, but names the hook and the budget —
        // the reason reaches the model, so "hook timeout" stays distinguishable
        // from a policy denial. (`HookTimeoutError`'s message already starts
        // with `hook timeout`, hence no `hook failed:` prefix on that branch.)
        if (err instanceof HookTimeoutError) {
          return { action: 'deny', reason: err.message };
        }
        return { action: 'deny', reason: `hook failed: ${errMessage(err)}` };
      }
      if (verdict === undefined) return { action: 'allow' };
      const malformed = validateToolCallVerdict(verdict);
      if (malformed !== undefined) {
        return { action: 'deny', reason: `malformed hook verdict (${malformed})` };
      }
      return verdict;
    },
    afterToolResult: async (call: ToolCall, result: string): Promise<string> => {
      try {
        return (
          (await withHookTimeout('afterToolResult', HOOK_CHAIN_TIMEOUT_MS, () =>
            ctx.waterfall(afterToolResultEvent, call, result),
          )) ?? result
        );
      } catch (err) {
        // Post-execution transforms (memory indexing, listeners) run AFTER the tool
        // already succeeded. Their failure must not discard the real result or replace
        // it with an exception that aborts the turn — keep the untransformed text.
        ctx.log('warn', `afterToolResult hook failed, keeping the tool result: ${errMessage(err)}`);
        return result;
      }
    },
    beforeTurnEnd: async (turnCtx: BeforeTurnEndContext): Promise<BeforeTurnEndVerdict | void> => {
      // Serial / first-decisive-wins, mirroring beforeToolCall. The first
      // plugin that returns `{ action: 'steer' }` (or `{ action: 'stop' }`)
      // wins; `undefined` passes to the next listener.
      try {
        // Same chain-level budget and the same fail direction as its siblings:
        // a hung turn-end hook must not pin an already-finished turn.
        const verdict = await withHookTimeout('beforeTurnEnd', HOOK_CHAIN_TIMEOUT_MS, () =>
          ctx.serial(beforeTurnEndEvent, turnCtx),
        );
        if (verdict === undefined || verdict === null) return;
        return verdict;
      } catch (err) {
        // A turn-end steer/stop hook failing must not abort an already-finished turn.
        ctx.log('warn', `beforeTurnEnd hook failed, ignoring its verdict: ${errMessage(err)}`);
        return;
      }
    },
  };
}

/**
 * The approval gate lives in its own module (`permission-gate.ts`): it is a
 * DECISION about one call, not part of how the chains are composed. Re-exported
 * here because this module is the package's hook seam and every existing
 * importer reads the gate from it.
 */
export { permissionGatePlugin } from './permission-gate.js';

/**
 * Prefix-cache and reach guard: the tool array's wire order is dictionary
 * sorted and part of the cached prefix, and the set itself is what the model
 * may call. A hook may narrow it (the PTC projection does) or hand back a
 * clone, never add — an addition has no approval record and silently widens
 * the model's reach. Compared by NAME SET, not array identity, because
 * legitimate plumbing clones the array.
 */
function assertToolSetUnchanged(before: Set<string> | undefined, req: ChatRequest): void {
  if (before === undefined || req.tools === undefined) return;
  const added = req.tools.filter((tool) => !before.has(tool.name));
  if (added.length > 0) {
    throw new Error(
      `beforeLLMCall hook added tools without approval: ${added.map((tool) => tool.name).join(', ')}`,
    );
  }
}
