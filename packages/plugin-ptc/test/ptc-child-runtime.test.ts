/**
 * Real-child-process tests for the PTC child runtime: the same seam contract as
 * `ptc-runtime.test.ts`, plus the three properties a thread cannot provide —
 * which are the entire reason this vessel exists.
 *
 * The tests here are deliberately not a mirror of the worker suite. Behaviours
 * the two share (typed programs, thrown exceptions, binding routing, hostile
 * messages) are pinned once in the worker suite and once here only where the
 * transport differs; what gets a dedicated case is the divergent part:
 * SIGKILL on a synchronous spin, the wall ceiling, and process isolation.
 */
import { describe, expect, it } from 'vitest';
import { typeStrippingAvailable } from '@noa/core';
import {
  childRuntimeConfig,
  DEFAULT_CODE_RUNTIME_CONFIG,
  resolveCodeRuntimeConfig,
  runCode,
} from '../src/index.js';
import type { CodeBindingNamespace, CodeRuntimeConfig, JsonValue } from '../src/index.js';

/** A child-vessel config; overrides apply on top. */
function childConfig(overrides: Partial<CodeRuntimeConfig> = {}): CodeRuntimeConfig {
  return { ...DEFAULT_CODE_RUNTIME_CONFIG, runtime: 'child', ...overrides };
}

/** A worker-vessel config, to prove the default is unchanged. */
function workerConfig(overrides: Partial<CodeRuntimeConfig> = {}): CodeRuntimeConfig {
  return { ...DEFAULT_CODE_RUNTIME_CONFIG, ...overrides };
}

const echoNs = (calls: unknown[]): CodeBindingNamespace => {
  const functions = Object.create(null) as CodeBindingNamespace['functions'];
  functions['echo'] = async (args): Promise<JsonValue> => {
    calls.push(args);
    return (args as { text?: string })?.text ?? 'echo';
  };
  functions['fail'] = async (): Promise<JsonValue> => {
    throw new Error('boom');
  };
  return { global: 'tools', functions, errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } };
};

describe('code runtime (child process)', () => {
  it('is available on the test Node', () => {
    expect(typeStrippingAvailable()).toBe(true);
  });

  it('returns the completion value and captured logs, same contract as the worker', async () => {
    const result = await runCode({ program: "console.log('hello'); return 42;", bindings: [] }, childConfig());
    expect(result.error).toBeUndefined();
    expect(result.value).toBe(42);
    expect(result.logs).toEqual(['hello']);
  });

  it('runs typed programs with top-level await', async () => {
    const result = await runCode(
      { program: 'const n: number = await Promise.resolve(7);\nreturn { n, list: [n] as number[] };', bindings: [] },
      childConfig(),
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual({ n: 7, list: [7] });
  });

  it('reports a thrown program as an exception failure with its message', async () => {
    const result = await runCode({ program: "throw new Error('kaput');", bindings: [] }, childConfig());
    expect(result.error?.kind).toBe('exception');
    expect(result.error?.message).toContain('kaput');
  });

  it('routes binding calls over IPC and returns their values', async () => {
    const calls: unknown[] = [];
    const result = await runCode(
      { program: "const a = await tools.echo({ text: 'one' });\nconst b = await tools.echo({ text: 'two' });\nreturn [a, b];", bindings: [echoNs(calls)] },
      childConfig(),
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(['one', 'two']);
    expect(calls).toEqual([{ text: 'one' }, { text: 'two' }]);
  });

  it('surfaces a throwing binding as a program-side rejection', async () => {
    const result = await runCode(
      {
        program: 'try { await tools.fail({}); } catch (e) { return `${(e as Error).name}:${(e as Error).message}:${(e as { toolName?: string }).toolName}`; }\nreturn "no-throw";',
        bindings: [echoNs([])],
      },
      childConfig(),
    );
    expect(result.error).toBeUndefined();
    expect(result.value).toBe('ToolCallError:boom:fail');
  });

  it('caps captured output and reports the limit', async () => {
    // Each entry is ~202 JSON bytes once quoted, so 500 of them blow past 1024.
    // The child's own LogBuffer sends `output-limit`, and the host ALSO re-caps
    // what arrives — either path must land on the same failure kind.
    const result = await runCode(
      { program: "for (let i = 0; i < 500; i += 1) console.log('x'.repeat(200));\nreturn 1;", bindings: [] },
      childConfig({ maxOutputBytes: 1024 }),
    );
    expect(result.error?.kind).toBe('output-limit');
    // Whatever was admitted before the cap stays as the prefix, never all 500.
    expect(result.logs.length).toBeLessThan(500);
  });

  it('reports non-erasable syntax before any process starts', async () => {
    const result = await runCode({ program: 'enum A { X }\nreturn A.X;', bindings: [] }, childConfig());
    expect(result.error?.kind).toBe('exception');
  });

  it('rejects a program whose completion value is not lossless JSON', async () => {
    const result = await runCode({ program: 'return () => 1;', bindings: [] }, childConfig());
    expect(result.error?.kind).toBe('invalid-output');
  });

  it('honours an outer abort', async () => {
    const controller = new AbortController();
    const pending = runCode(
      { program: 'await new Promise(() => undefined);', bindings: [], signal: controller.signal },
      childConfig({ maxWallMs: 20_000 }),
    );
    controller.abort('user interrupt');
    const result = await pending;
    expect(result.error?.kind).toBe('abort');
    expect(result.error?.message).toContain('user interrupt');
  });

  /**
   * THE case this vessel exists for.
   *
   * `worker.terminate()` must return to the event loop to take effect, so a
   * synchronous infinite loop can outrun it — the worker stays alive and the
   * host is left with a leaked thread. A child dies from SIGKILL regardless of
   * what its code is doing, so the wall ceiling is actually enforceable.
   */
  it('kills a synchronous infinite loop at the wall ceiling', async () => {
    const started = Date.now();
    const result = await runCode(
      { program: 'for (;;) { /* spin, never yield */ }', bindings: [] },
      childConfig({ maxWallMs: 1_500 }),
    );
    const elapsed = Date.now() - started;
    expect(result.error?.kind).toBe('timeout');
    expect(result.error?.message).toContain('wall-clock');
    // The ceiling must actually bound the run: a runaway that ignored it would
    // hang this suite until the 30s vitest timeout instead.
    expect(elapsed).toBeLessThan(10_000);
  }, 20_000);

  it('leaves the host event loop usable after killing a spinning child', async () => {
    // A leaked spinning PROCESS would keep burning a core; a leaked worker would
    // keep the parent's thread busy. Either way the next run must still work.
    const killed = await runCode(
      { program: 'for (;;) {}', bindings: [] },
      childConfig({ maxWallMs: 1_000 }),
    );
    expect(killed.error?.kind).toBe('timeout');
    const after = await runCode({ program: 'return "alive";', bindings: [] }, childConfig());
    expect(after.error).toBeUndefined();
    expect(after.value).toBe('alive');
  }, 20_000);
});

describe('runtime selection', () => {
  it('defaults to the worker vessel so existing rows keep their behaviour', () => {
    expect(resolveCodeRuntimeConfig().runtime).toBe('worker');
    expect(workerConfig().runtime).toBe('worker');
  });

  it('accepts the child vessel by name', () => {
    expect(resolveCodeRuntimeConfig({ runtime: 'child' }).runtime).toBe('child');
  });

  it('refuses an unknown vessel by name rather than falling back', () => {
    expect(() => resolveCodeRuntimeConfig({ runtime: 'docker' as unknown as 'child' })).toThrow(/runtime must be/u);
  });

  /**
   * The one budget that must CHANGE for the child vessel.
   *
   * `computeMs` is a MEASURED busy-time budget in worker mode, read from the
   * worker's own event-loop utilization. A separate process cannot report that,
   * so leaving 60s in place would kill every program that legitimately waits on
   * a slow tool call. The child therefore runs on the wall ceiling alone.
   */
  it('raises the compute budget to the wall ceiling for child runs', () => {
    const worker = workerConfig({ computeMs: 60_000, maxWallMs: 900_000 });
    expect(childRuntimeConfig(worker).computeMs).toBe(900_000);
    // Everything else is untouched — this helper adjusts ONE budget, it does not
    // re-decide which vessel to use (the caller already chose).
    expect(childRuntimeConfig(worker).maxWallMs).toBe(900_000);
    expect(childRuntimeConfig(worker).maxOutputBytes).toBe(worker.maxOutputBytes);
    expect(childRuntimeConfig(worker).runtime).toBe(worker.runtime);
  });
});
