/**
 * Chain-level hook timeouts (`hooks.ts::withHookTimeout`).
 *
 * The budget wraps the WHOLE event chain, not a single listener, so a hung
 * listener must not strand a turn and the established fail directions still
 * apply to the whole chain: beforeLLMCall keeps the original request,
 * beforeToolCall denies with an actionable reason, afterToolResult keeps the
 * tool result. Fake timers let a never-settling listener be proven without
 * spending five real seconds per case.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  afterToolResult as afterToolResultEvent,
  beforeLlmCall as beforeLlmCallEvent,
  beforeToolCall as beforeToolCallEvent,
  Context,
  type ToolCall,
} from '@noa/core';
import { composeHooks, HOOK_CHAIN_TIMEOUT_MS, HookTimeoutError } from '../src/hooks.js';

afterEach(() => {
  vi.useRealTimers();
});

/** A listener that never settles: the wrapped chain can only finish by timeout. */
function hung(): Promise<never> {
  return new Promise<never>(() => undefined);
}

describe('composeHooks · chain-level timeout', () => {
  it('beforeToolCall denies with a hook-timeout reason when the chain hangs', async () => {
    vi.useFakeTimers();
    const ctx = Context.createRoot();
    ctx.on(beforeToolCallEvent, async () => await hung());
    const hooks = composeHooks(ctx);
    const call: ToolCall = { id: 'c1', name: 'echo', args: {}, rawArgs: '{}' };

    const pending = hooks.beforeToolCall!(call, {});
    await vi.advanceTimersByTimeAsync(HOOK_CHAIN_TIMEOUT_MS);
    await expect(pending).resolves.toMatchObject({
      action: 'deny',
      reason: expect.stringMatching(/^hook timeout:/u),
    });
  });

  it('beforeLLMCall keeps the original request when the chain hangs', async () => {
    vi.useFakeTimers();
    const ctx = Context.createRoot();
    ctx.on(beforeLlmCallEvent, async () => await hung());
    const hooks = composeHooks(ctx);
    const req = { messages: [], systemPrompt: 'base' };

    const pending = hooks.beforeLLMCall!(req);
    await vi.advanceTimersByTimeAsync(HOOK_CHAIN_TIMEOUT_MS);
    await expect(pending).resolves.toBe(req);
  });

  it('afterToolResult keeps the original result when the chain hangs', async () => {
    vi.useFakeTimers();
    const ctx = Context.createRoot();
    ctx.on(afterToolResultEvent, async () => await hung());
    const hooks = composeHooks(ctx);
    const call: ToolCall = { id: 'c1', name: 'echo', args: {}, rawArgs: '{}' };

    const pending = hooks.afterToolResult!(call, 'original result');
    await vi.advanceTimersByTimeAsync(HOOK_CHAIN_TIMEOUT_MS);
    await expect(pending).resolves.toBe('original result');
  });

  it('a fast chain settles before the budget and never builds a timeout error', async () => {
    vi.useFakeTimers();
    const ctx = Context.createRoot();
    ctx.on(beforeToolCallEvent, () => ({ action: 'allow' as const }));
    const hooks = composeHooks(ctx);
    const call: ToolCall = { id: 'c1', name: 'echo', args: {}, rawArgs: '{}' };

    await expect(hooks.beforeToolCall!(call, {})).resolves.toEqual({ action: 'allow' });
    // No pending timer is left to fire: advancing well past the budget must not
    // turn the settled chain into a late deny.
    await vi.advanceTimersByTimeAsync(HOOK_CHAIN_TIMEOUT_MS * 2);
  });

  it('exports a named timeout error carrying the hook name and budget', () => {
    const err = new HookTimeoutError('beforeToolCall', HOOK_CHAIN_TIMEOUT_MS);
    expect(err.name).toBe('HookTimeoutError');
    expect(err.hookName).toBe('beforeToolCall');
    expect(err.budgetMs).toBe(HOOK_CHAIN_TIMEOUT_MS);
    expect(err.message).toMatch(/^hook timeout:/u);
  });
});
