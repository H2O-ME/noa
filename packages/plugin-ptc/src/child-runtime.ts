/**
 * The child-process code runtime: the same program, in its own OS process.
 *
 * ## Why a second vessel exists
 *
 * The worker runtime (`code-runtime.ts`) is the default because it starts in
 * ~10-20ms. But a THREAD cannot enforce three things, and each one is a real
 * failure rather than a theoretical one:
 *
 *  1. **Killing a synchronous runaway.** `worker.terminate()` must return to the
 *     event loop to land. A program in `while (true) {}` never does, so the
 *     terminate can be delayed indefinitely — the host's `maxWallMs` timer fires
 *     but nothing dies. `child.kill('SIGKILL')` is enforced by the kernel and
 *     always lands.
 *  2. **A real memory ceiling.** `resourceLimits.maxOldGenerationSizeMb` is a V8
 *     soft limit; a thread that overruns the heap can still tear down the
 *     process it shares. A child gets `--max-old-space-size` AND an RSS poll
 *     that SIGKILLs, so the ceiling is enforced from outside and the damage is
 *     confined to a process that owns nothing.
 *  3. **Crash isolation.** A native segfault or `process.abort()` in a thread
 *     takes the whole bot down. In a child it is one exit code.
 *
 * ## What is shared with the worker path
 *
 * Everything that is not the vessel. The program is stripped the same way, the
 * binding namespace is built the same way (`index.ts`), and the WIRE PROTOCOL is
 * byte-identical — `call` / `log` / `done` / `reply`. That is deliberate: the
 * hostile-peer validation on the host side (`parseChildMessage` here mirrors
 * `parseWorkerMessage`) is a security control, and two independent
 * implementations of it would drift. The child entry (`child-worker.ts`) is a
 * transcription of `worker.ts` with `postMessage` swapped for `process.send`.
 *
 * ## The budget that degrades
 *
 * A separate process cannot report its own event-loop utilization to this one,
 * so `computeMs` — a MEASURED busy-time budget in worker mode — becomes wall
 * clock in child mode. That is a real regression in precision: a program idling
 * on a slow tool call burns the budget it would not have burned as a thread.
 * `childRuntimeConfig` therefore raises the compute budget to the wall ceiling
 * rather than quietly leaving a 60s budget that a slow-but-correct program will
 * trip. The operator opts into this by setting `runtime: "child"`.
 *
 * ## IPC vs stdout
 *
 * `fork` (not `spawn`) is the right primitive here: it opens a structured IPC
 * channel, so tool calls and replies ride `process.send`, while **stdout stays
 * free for the program's own output**. The child still captures console writes
 * into its own byte-capped log (same as the worker), and this side re-caps it —
 * a child that ignores the log protocol cannot flood the conversation.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { jsonByteLength, snapshotJson } from './json.js';
import type { JsonValue } from './json.js';
import type { CodeBindingNamespace, CodeRunRequest, CodeRunResult, CodeRuntimeConfig } from './code-runtime.js';

/** The child entry: source world loads `child-worker.ts`, built world the sibling bundle. */
const CHILD_PATH = fileURLToPath(
  new URL(new URL(import.meta.url).pathname.endsWith('.ts') ? './child-worker.ts' : './child-worker.mjs', import.meta.url),
);

/** How often the host polls the child's RSS to enforce the memory ceiling. */
const RSS_POLL_INTERVAL_MS = 100;

/** Bytes per MiB, for the RSS ceiling's comparison. */
const MIB = 1024 * 1024;

/**
 * The budgets a child run actually uses.
 *
 * The ONE change is `computeMs`: see the module note on why a measured busy-time
 * budget cannot exist across a process boundary. Raising it to `maxWallMs` makes
 * the wall ceiling the single timeout in force, instead of an inert 60s value
 * that would kill every long-but-healthy program.
 * @param config - the resolved row budgets.
 * @returns the budgets to run a child with.
 */
export function childRuntimeConfig(config: CodeRuntimeConfig): CodeRuntimeConfig {
  return { ...config, computeMs: config.maxWallMs };
}

/* ── the port wire (mirrors code-runtime.ts, kept separate on purpose) ────── */

interface ChildCall {
  type: 'call';
  id: number;
  global: string;
  name: string;
  args: unknown;
}
interface ChildLog {
  type: 'log';
  text: string;
}
/** The child's own log buffer overflowed; the host settles the same failure. */
interface ChildOutputLimit {
  type: 'output-limit';
}
interface ChildDone {
  type: 'done';
  value?: unknown;
  error?: { kind: 'exception' | 'invalid-output' | 'output-limit'; message: string };
}
type ChildToHost = ChildCall | ChildLog | ChildOutputLimit | ChildDone;
type ReplyMessage =
  | { type: 'reply'; id: number; ok: true; value: JsonValue }
  | { type: 'reply'; id: number; ok: false; message: string };

/**
 * Shape gate for inbound IPC traffic. The peer runs MODEL CODE and can send
 * anything, so every message is re-validated and REBUILT field by field — junk
 * returns undefined and is dropped. A throw in a `message` listener would escape
 * into the parent's event loop, and the parent is the bot.
 * @param raw - whatever arrived on the channel.
 * @returns the validated message, or undefined when it is not one.
 */
function parseChildMessage(raw: unknown): ChildToHost | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  switch (m['type']) {
    case 'call': {
      if (typeof m['id'] !== 'number' || typeof m['global'] !== 'string' || typeof m['name'] !== 'string') {
        return undefined;
      }
      return { type: 'call', id: m['id'], global: m['global'], name: m['name'], args: m['args'] };
    }
    case 'log': {
      if (typeof m['text'] !== 'string') return undefined;
      return { type: 'log', text: m['text'] };
    }
    case 'output-limit':
      return { type: 'output-limit' };
    case 'done': {
      if (m['error'] === undefined) {
        return m['value'] !== undefined ? { type: 'done', value: m['value'] } : { type: 'done' };
      }
      const error = m['error'];
      if (typeof error !== 'object' || error === null) return undefined;
      const { kind, message } = error as Record<string, unknown>;
      if ((kind !== 'exception' && kind !== 'invalid-output' && kind !== 'output-limit') || typeof message !== 'string') {
        return undefined;
      }
      return { type: 'done', error: { kind, message } };
    }
    default:
      return undefined;
  }
}

/** The namespaces as the child declares them (names only — functions cannot cross a process). */
interface NamespaceDeclaration {
  global: string;
  names: string[];
  errorClass?: { name: string; memberNameProperty: string };
}

function declareNamespaces(bindings: CodeBindingNamespace[]): NamespaceDeclaration[] {
  return bindings.map((namespace) => ({
    global: namespace.global,
    names: Object.keys(namespace.functions),
    ...(namespace.errorClass !== undefined ? { errorClass: namespace.errorClass } : {}),
  }));
}

/* ── the run ──────────────────────────────────────────────────────────────── */

/** The mutable state one child run accumulates. */
interface ChildRunState {
  readonly request: CodeRunRequest;
  readonly budgets: CodeRuntimeConfig;
  readonly child: ChildProcess;
  readonly logs: string[];
  /** Combined outer-output ledger: the logs array's own syntax counted from 2 bytes ("[]"). */
  logBytes: number;
  settled: boolean;
  /** Binding-call ids already answered (a duplicate is ignored, not re-run). */
  readonly answered: Set<number>;
  /**
   * Settle the run — assigned once the teardown closure exists. The handlers
   * above it in the file take the state, so the callback has to be a member
   * rather than a free function.
   */
  finish: (result: CodeRunResult) => void;
}

/** Admit one exact log entry against the cap; false when the cap is crossed. */
function admitLog(state: ChildRunState, text: string): boolean {
  const cost = jsonByteLength(text) + (state.logs.length > 0 ? 1 : 0);
  if (state.logBytes + cost > state.budgets.maxOutputBytes) return false;
  state.logBytes += cost;
  state.logs.push(text);
  state.request.onLog?.(text);
  return true;
}

/**
 * One `call` from the program.
 *
 * Hostile-peer rules are identical to the worker path: a duplicate id is
 * ignored, an unknown name is answered as a failure, and a binding throw becomes
 * the program-side rejection — contained here, never a host crash.
 */
function handleChildCall(state: ChildRunState, message: ChildCall): void {
  if (state.answered.has(message.id)) return;
  state.answered.add(message.id);
  const reply = (payload: ReplyMessage): void => {
    if (state.settled || !state.child.connected) return;
    try {
      state.child.send(payload);
    } catch {
      // A channel that died mid-reply is the program's problem, not ours: the
      // exit handler is already settling this run.
    }
  };
  const namespace = state.request.bindings.find((item) => item.global === message.global);
  // Own-property lookup only: a forged `constructor` must not walk a prototype
  // chain and reach a callable nobody declared.
  const fn =
    namespace !== undefined && Object.hasOwn(namespace.functions, message.name)
      ? namespace.functions[message.name]
      : undefined;
  if (typeof fn !== 'function') {
    reply({
      type: 'reply',
      id: message.id,
      ok: false,
      message: `unknown binding ${JSON.stringify(`${message.global}.${message.name}`)}`,
    });
    return;
  }
  const args = snapshotJson(message.args);
  if (args === undefined) {
    reply({ type: 'reply', id: message.id, ok: false, message: 'tool arguments must be lossless JSON' });
    return;
  }
  void (async () => {
    try {
      const resolved = await fn(args);
      const value = snapshotJson(resolved);
      if (value === undefined) {
        reply({ type: 'reply', id: message.id, ok: false, message: 'tool result must be lossless JSON' });
      } else {
        reply({ type: 'reply', id: message.id, ok: true, value });
      }
    } catch (error: unknown) {
      reply({
        type: 'reply',
        id: message.id,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

/** The program's single terminal message. */
function handleChildDone(state: ChildRunState, message: ChildDone): void {
  const limitFailure = (): CodeRunResult => ({
    logs: state.logs,
    error: { kind: 'output-limit', message: `outer output exceeded ${state.budgets.maxOutputBytes} bytes` },
  });
  if (message.error !== undefined) {
    state.finish({ logs: state.logs, error: message.error });
    return;
  }
  if (message.value === undefined) {
    state.finish({ logs: state.logs });
    return;
  }
  const value = snapshotJson(message.value);
  if (value === undefined) {
    state.finish({ logs: state.logs, error: { kind: 'invalid-output', message: 'program completion must be lossless JSON' } });
    return;
  }
  if (state.logBytes + jsonByteLength(value) > state.budgets.maxOutputBytes) {
    state.finish(limitFailure());
    return;
  }
  state.finish({ logs: state.logs, value });
}

/** Route one validated inbound message to its handler. */
function handleChildMessage(state: ChildRunState, raw: unknown): void {
  if (state.settled) return;
  const message = parseChildMessage(raw);
  if (message === undefined) return;
  switch (message.type) {
    case 'log':
      if (!admitLog(state, message.text)) {
        state.finish({
          logs: state.logs,
          error: { kind: 'output-limit', message: `outer output exceeded ${state.budgets.maxOutputBytes} bytes` },
        });
      }
      return;
    case 'output-limit':
      state.finish({
        logs: state.logs,
        error: { kind: 'output-limit', message: `outer output exceeded ${state.budgets.maxOutputBytes} bytes` },
      });
      return;
    case 'call':
      handleChildCall(state, message);
      return;
    case 'done':
      handleChildDone(state, message);
      return;
  }
}

/**
 * Run one program in a fresh child process.
 *
 * Resolves through `result.error` for every PROGRAM outcome (a throw, an output
 * overflow, a timeout, a kill); it never rejects, matching `runCode`'s contract.
 * @param request - the program, its bindings and the outer abort signal.
 * @param code - the type-stripped program body.
 * @param config - the resolved budgets.
 * @returns the run outcome.
 */
export function runCodeInChild(
  request: CodeRunRequest,
  code: string,
  config: CodeRuntimeConfig,
): Promise<CodeRunResult> {
  return new Promise<CodeRunResult>((resolvePromise) => {
    const budgets = childRuntimeConfig(config);
    // `execArgv`: the heap cap, and NOTHING inherited — a parent's tsx/vitest
    // loader hooks must not leak into the isolate (same rule as the worker's
    // `execArgv: []`). Node applies these before the entry loads, so the ceiling
    // is in force for the whole process rather than as a soft V8 limit.
    const child: ChildProcess = fork(CHILD_PATH, [], {
      execArgv: [`--max-old-space-size=${String(budgets.maxOldGenerationSizeMb)}`],
      // Model code gets NO ambient environment (same posture as the worker's
      // `env: {}`): a program must not read this deployment's credentials.
      env: {},
      // The IPC channel is how bindings cross; stdio is routed to pipes so a
      // native-level write cannot corrupt the framing on fd 1.
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'json',
    });
    // Drain the pipes: the child patches console into its own log protocol, so
    // anything arriving here is native-level noise and must not become output.
    child.stdout?.on('data', () => undefined);
    child.stderr?.on('data', () => undefined);

    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let rssTimer: ReturnType<typeof setInterval> | undefined;

    const state: ChildRunState = {
      request,
      budgets,
      child,
      logs: [],
      logBytes: 2,
      settled: false,
      answered: new Set<number>(),
      // Replaced with the real closure below; declared first because the handler
      // functions receive this object and may fire before assignment.
      finish: () => undefined,
    };

    /** Tear down the process tree, then resolve exactly once. */
    const finish = (result: CodeRunResult): void => {
      if (state.settled) return;
      state.settled = true;
      if (rssTimer !== undefined) clearInterval(rssTimer);
      if (wallTimer !== undefined) clearTimeout(wallTimer);
      request.signal?.removeEventListener('abort', onAbort);
      // SIGKILL, not close(): the whole point of this vessel is that teardown
      // cannot be refused. A program still spinning in a sync loop dies here.
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone; nothing to enforce.
      }
      resolvePromise(result);
    };
    state.finish = finish;
    state.finish = finish;

    child.on('message', (raw: unknown) => { handleChildMessage(state, raw); });

    child.on('error', (error: Error) => {
      finish({ logs: state.logs, error: { kind: 'worker-exit', message: `child error: ${error.message}` } });
    });

    child.on('exit', (exitCode: number | null, signal: NodeJS.Signals | null) => {
      const how = signal !== null ? `killed by ${signal}` : `exited with code ${String(exitCode)}`;
      finish({ logs: state.logs, error: { kind: 'worker-exit', message: `child ${how} before completing` } });
    });

    // The wall ceiling is the ONLY timeout in force here (see the module note on
    // why the measured compute budget cannot cross a process boundary).
    wallTimer = setTimeout(() => {
      finish({ logs: state.logs, error: { kind: 'timeout', message: `wall-clock ceiling reached (${budgets.maxWallMs}ms)` } });
    }, budgets.maxWallMs);

    // The memory ceiling, enforced from OUTSIDE: V8's own limit is per-heap and
    // can be raised by the program's own allocations landing before a GC, so the
    // host watches resident set size and kills. This is the capability a thread
    // cannot offer.
    rssTimer = setInterval(() => {
      if (state.settled) return;
      const pid = child.pid;
      if (pid === undefined) return;
      const rss = processMemoryOf(pid);
      if (rss !== undefined && rss > budgets.maxOldGenerationSizeMb * MIB) {
        finish({
          logs: state.logs,
          error: {
            kind: 'output-limit',
            message: `child resident memory exceeded ${budgets.maxOldGenerationSizeMb}MB`,
          },
        });
      }
    }, RSS_POLL_INTERVAL_MS);

    const onAbort = (): void => {
      finish({ logs: state.logs, error: { kind: 'abort', message: String(request.signal?.reason ?? 'aborted') } });
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    // Boot the child LAST: every listener above must exist before it can speak,
    // or a program that finishes immediately would report into a missing handler.
    child.send({ type: 'boot', code, namespaces: declareNamespaces(request.bindings), maxOutputBytes: budgets.maxOutputBytes });
  });
}

/**
 * The child's resident set size in bytes, or undefined when this platform cannot
 * report one.
 *
 * Linux exposes it in `/proc/<pid>/status` (`VmRSS: <n> kB`), which is a plain
 * file read — no dependency, no subprocess. Windows and macOS have no equivalent
 * that is both cheap and portable from Node, so there the poll is skipped and
 * V8's own `--max-old-space-size` (already applied via `execArgv`) is the
 * enforced ceiling. Losing the outer layer is a graceful degradation, not a
 * correctness gap: the heap cap is still in force in the process we cannot
 * inspect.
 *
 * Read synchronously on purpose — it is one small file, polled at 100ms, and an
 * async read would let two polls interleave and report a stale size after a
 * newer one.
 * @param pid - the child's process id.
 * @returns bytes of resident memory, or undefined when unreadable.
 */
function processMemoryOf(pid: number): number | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(status);
    if (match === null) return undefined;
    const kb = Number(match[1]);
    return Number.isFinite(kb) ? kb * 1024 : undefined;
  } catch {
    // The process exited between the poll and the read: the exit handler owns
    // the outcome, and a missing file is not an error.
    return undefined;
  }
}
