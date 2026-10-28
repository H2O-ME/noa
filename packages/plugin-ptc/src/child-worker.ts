/**
 * Spawn-only CHILD-PROCESS entry — the `runtime: "child"` counterpart of
 * `worker.ts`.
 *
 * It is a transcription of `worker.ts` with one substitution: `postMessage` on a
 * `MessagePort` becomes `process.send` on the fork IPC channel. Everything else —
 * the lossless-JSON gate, the byte-capped log buffer, the null-prototype binding
 * globals, the single terminal `done` — is the same program because it is the
 * same contract. Keeping the two files separate (rather than branching inside
 * one) is deliberate: `worker.ts` and this file are both SPAWN-ONLY entries that
 * must stay self-contained (node builtins only, erasable TypeScript) so Node can
 * load them directly in the source world, and so the built bundles carry no
 * shared module graph. A branch would drag `node:worker_threads` into the child
 * bundle and `node:child_process` into the worker bundle for no benefit.
 *
 * The `boot` message arrives OVER THE IPC CHANNEL rather than as `workerData`:
 * `fork` has no workerData equivalent, and a small handshake keeps the entry
 * able to validate its own inputs before running model code.
 *
 * Failure posture is inherited unchanged: a throw is reported as `done` with an
 * error, never left to become an unhandled rejection. A process that dies
 * without sending `done` is settled by the parent's `exit` handler.
 */

import { inspect } from 'node:util';

// ---------------------------------------------------------------- wire types

interface ErrorClassDecl {
  name: string;
  memberNameProperty: string;
}
interface NamespaceDecl {
  global: string;
  names: string[];
  errorClass?: ErrorClassDecl;
}
interface BootData {
  code: string;
  namespaces: NamespaceDecl[];
  maxOutputBytes: number;
}
type DoneFailure = { kind: 'exception' | 'invalid-output' | 'output-limit'; message: string };
type ReplyMessage =
  | { type: 'reply'; id: number; ok: true; value: unknown }
  | { type: 'reply'; id: number; ok: false; message: string };

if (typeof process.send !== 'function') {
  throw new Error('noa ptc child loaded without an IPC channel (fork, not spawn)');
}

/** Send one message to the host; a dead channel is not an error worth throwing over. */
function post(message: unknown): void {
  if (!process.connected) return;
  try {
    process.send?.(message);
  } catch {
    // The parent is gone or the channel closed mid-send; it is already settling
    // this run from its side.
  }
}

// -------------------------------------------------------- lossless JSON gate

function snapshotJson(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'number') return Number.isFinite(value as number) ? value : undefined;
  if (kind !== 'object') return undefined;
  const obj = value as object;
  if (seen.has(obj) || depth <= 0) return undefined;
  seen.add(obj);
  if (Array.isArray(obj)) {
    const out: unknown[] = [];
    for (const item of obj) {
      const snapped = snapshotJson(item, depth - 1, seen);
      if (snapped === undefined) return undefined;
      out.push(snapped);
    }
    return out;
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(obj)) {
    const snapped = snapshotJson(item, depth - 1, seen);
    if (snapped === undefined) return undefined;
    // Same `__proto__` contract as ptc/json.ts: keep it an own enumerable
    // property instead of silently re-pointing the prototype.
    if (key === '__proto__') {
      Object.defineProperty(out, key, { enumerable: true, writable: true, configurable: true, value: snapped });
    } else {
      out[key] = snapped;
    }
  }
  return out;
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

// ------------------------------------------------------------------ log path

/**
 * Ordered byte-capped capture charged with the exact JSON-log-array cost. On
 * overflow it emits the fitting prefix, reports the limit once, and drops the
 * rest — the host turns that into an explicit `output-limit` run failure.
 */
class LogBuffer {
  private bytes = 2; // "[]"
  private entries = 0;
  private truncated = false;
  private readonly sink: (text: string) => void;
  private readonly onLimit: () => void;
  readonly maxBytes: number;

  constructor(maxBytes: number, sink: (text: string) => void, onLimit: () => void) {
    this.maxBytes = maxBytes;
    this.sink = sink;
    this.onLimit = onLimit;
  }

  push(text: string): void {
    if (this.truncated) return;
    const separator = this.entries > 0 ? 1 : 0;
    const cost = jsonBytes(text) + separator;
    if (this.bytes + cost <= this.maxBytes) {
      this.bytes += cost;
      this.entries += 1;
      this.sink(text);
      return;
    }
    this.truncated = true;
    this.onLimit();
  }

  remaining(): number {
    return this.maxBytes - this.bytes;
  }
}

// ------------------------------------------------------------- capture setup

const INSPECT_OPTIONS = { depth: 4, maxArrayLength: 100, maxStringLength: 10_000 } as const;

/**
 * Install the console shim the program receives as its `console` argument.
 *
 * The program gets this INSTEAD of the real console, so `console.log` becomes a
 * log entry on the wire rather than a write to fd 1. Anything it manages to
 * write natively is dropped by the host's pipe drain — the log protocol stays
 * the only path into the conversation.
 * @param logs - the run's capped log buffer.
 * @returns the null-prototype console the program will see.
 */
function makeConsoleShim(logs: LogBuffer): Record<string, (...args: unknown[]) => void> {
  const shim = Object.create(null) as Record<string, (...args: unknown[]) => void>;
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    shim[level] = (...args: unknown[]): void => {
      logs.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, INSPECT_OPTIONS))).join(' '));
    };
  }
  return shim;
}

/** Route a stream's JS-level writes into the ordered buffer alongside console output. */
function captureStreamWrites(
  stream: { write(chunk: unknown, ...rest: unknown[]): boolean },
  logs: LogBuffer,
): void {
  stream.write = (chunk: unknown): boolean => {
    logs.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  };
}

// ---------------------------------------------------------------- bindings

interface BindingErrorCtor {
  new (memberName: string, message: string): Error;
}

/** Build the error class a namespace declares, so a binding throw carries its tool name. */
function makeErrorClass(decl: ErrorClassDecl): BindingErrorCtor {
  return class BindingCallError extends Error {
    constructor(memberName: string, message: string) {
      super(message);
      Object.defineProperty(this, 'name', { enumerable: true, value: decl.name });
      Object.defineProperty(this, decl.memberNameProperty, { enumerable: true, value: memberName });
    }
  };
}

/** The per-namespace reply plumbing: one in-flight table and id counter per run. */
interface BindingRuntime {
  namespaces: Record<string, (args: unknown) => Promise<unknown>>[];
  errorClassGlobals: unknown[];
  pending: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
}

/**
 * Build the null-prototype namespaces the program calls.
 *
 * Null prototype is load-bearing: a tool legitimately named `__proto__` or
 * `toString` must be an ordinary key, never a prototype collision. Each call
 * snapshots its arguments (lossless JSON only), sends a `call`, and parks a
 * promise until the host replies — so the program's `await` yields the real tool
 * result without the result ever entering the conversation.
 * @param boot - the host's boot payload.
 * @returns the namespaces, their error globals, and the pending-reply table.
 */
function createBindings(boot: BootData): BindingRuntime {
  let nextId = 1;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const errorClasses = new Map<string, BindingErrorCtor>();
  for (const namespace of boot.namespaces) {
    if (namespace.errorClass !== undefined) {
      errorClasses.set(namespace.global, makeErrorClass(namespace.errorClass));
    }
  }
  const bindingFailure = (namespace: NamespaceDecl, memberName: string, message: string): Error => {
    const ctor = errorClasses.get(namespace.global);
    return ctor !== undefined ? new ctor(memberName, message) : new Error(message);
  };

  const namespaces = boot.namespaces.map((namespace) => {
    const object = Object.create(null) as Record<string, (args: unknown) => Promise<unknown>>;
    for (const name of namespace.names) {
      Object.defineProperty(object, name, {
        enumerable: true,
        value: (args: unknown): Promise<unknown> => {
          const detached = snapshotJson(args, 64, new WeakSet());
          if (detached === undefined) {
            return Promise.reject(bindingFailure(namespace, name, 'tool arguments must be lossless JSON'));
          }
          return new Promise((resolve, reject) => {
            const id = nextId++;
            pending.set(id, {
              resolve,
              reject: (error: Error) => reject(bindingFailure(namespace, name, error.message)),
            });
            if (!process.connected) {
              pending.delete(id);
              reject(bindingFailure(namespace, name, 'the host channel is closed'));
              return;
            }
            try {
              process.send?.({ type: 'call', id, global: namespace.global, name, args });
            } catch (error: unknown) {
              pending.delete(id);
              reject(
                bindingFailure(
                  namespace,
                  name,
                  `binding arguments must be serializable: ${error instanceof Error ? error.message : String(error)}`,
                ),
              );
            }
          });
        },
      });
    }
    return object;
  });

  const errorClassGlobals: unknown[] = [];
  for (const namespace of boot.namespaces) {
    if (namespace.errorClass === undefined) continue;
    const ctor = errorClasses.get(namespace.global);
    if (ctor !== undefined) errorClassGlobals.push(ctor);
  }

  return { namespaces, errorClassGlobals, pending };
}

/** Resolve or reject the binding call the host just answered. */
function settleReply(
  pending: BindingRuntime['pending'],
  message: ReplyMessage,
): void {
  if (typeof message !== 'object' || message === null || message.type !== 'reply') return;
  const entry = pending.get(message.id);
  if (entry === undefined) return;
  pending.delete(message.id);
  if (message.ok) entry.resolve(message.value);
  else entry.reject(new Error(message.message));
}

// ------------------------------------------------------------------ boot

/**
 * Wait for the single `boot` message and validate it.
 *
 * The handshake exists because `fork` carries no `workerData`: the host sends
 * `boot` after arming its own listeners, which is also what guarantees no reply
 * can arrive before this side is ready to answer. The body is validated here
 * because it arrives over a channel rather than as an engine-provided value.
 * @returns the validated boot payload.
 */
async function waitForBoot(): Promise<BootData> {
  return await new Promise<BootData>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('ptc child: no boot message within 10s'));
    }, 10_000);
    timer.unref();
    process.once('message', (raw: unknown) => {
      clearTimeout(timer);
      const candidate = raw as { type?: unknown; code?: unknown; namespaces?: unknown; maxOutputBytes?: unknown };
      if (candidate.type !== 'boot' || typeof candidate.code !== 'string' || !Array.isArray(candidate.namespaces)) {
        reject(new Error('ptc child: malformed boot message'));
        return;
      }
      const maxOutputBytes = Number(candidate.maxOutputBytes);
      if (!Number.isFinite(maxOutputBytes) || maxOutputBytes < 128) {
        reject(new Error('ptc child: boot carried an unusable maxOutputBytes'));
        return;
      }
      resolve({
        code: candidate.code,
        namespaces: candidate.namespaces as NamespaceDecl[],
        maxOutputBytes,
      });
    });
  });
}

// ------------------------------------------------------------------ run

/** The program's completion value as a `done` payload, or a failure describing why not. */
function prepareDone(value: unknown, logs: LogBuffer, maxOutputBytes: number): { value?: unknown; error?: DoneFailure } {
  if (value === undefined) return {};
  const snapshot = snapshotJson(value, 64, new WeakSet());
  if (snapshot === undefined) {
    return { error: { kind: 'invalid-output', message: 'program completion must be lossless JSON' } };
  }
  if (jsonBytes(snapshot) > logs.remaining()) {
    return { error: { kind: 'output-limit', message: `outer output exceeded ${maxOutputBytes} bytes` } };
  }
  return { value: snapshot };
}

/** The program's throw as a `done` payload. */
function prepareException(error: unknown, logs: LogBuffer, maxOutputBytes: number): { error: DoneFailure } {
  let message: string;
  try {
    const detail = error instanceof Error ? (error.stack ?? error.message) : error;
    message = typeof detail === 'string' ? detail : String(detail);
  } catch {
    message = 'program threw an unrenderable value';
  }
  if (jsonBytes(message) > logs.remaining()) {
    return { error: { kind: 'output-limit', message: `outer output exceeded ${maxOutputBytes} bytes` } };
  }
  return { error: { kind: 'exception', message } };
}

/** The `AsyncFunction` constructor — the body is compiled as a strict async function. */
const AsyncFunction = (async () => undefined).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<unknown>;

/**
 * Compile and run the program, then send exactly one terminal `done`.
 * @param boot - the host's boot payload.
 * @param runtime - the binding namespaces and their error globals.
 * @param logs - the run's capped log buffer.
 * @param consoleShim - the console the program receives.
 */
async function runProgram(
  boot: BootData,
  runtime: BindingRuntime,
  logs: LogBuffer,
  consoleShim: Record<string, (...args: unknown[]) => void>,
): Promise<void> {
  try {
    const fn = new AsyncFunction(
      ...boot.namespaces.map((namespace) => namespace.global),
      ...boot.namespaces
        .filter((namespace) => namespace.errorClass !== undefined)
        .map((namespace) => namespace.errorClass!.name),
      'console',
      `'use strict';\n${boot.code}`,
    );
    const value = await fn(...runtime.namespaces, ...runtime.errorClassGlobals, consoleShim);
    post({ type: 'done', ...prepareDone(value, logs, boot.maxOutputBytes) });
  } catch (error: unknown) {
    post({ type: 'done', ...prepareException(error, logs, boot.maxOutputBytes) });
  }
}

const boot = await waitForBoot();
const logs = new LogBuffer(
  boot.maxOutputBytes,
  (text) => post({ type: 'log', text }),
  () => post({ type: 'output-limit' }),
);
const runtime = createBindings(boot);
process.on('message', (message: ReplyMessage) => {
  settleReply(runtime.pending, message);
});

const consoleShim = makeConsoleShim(logs);
captureStreamWrites(process.stdout, logs);
captureStreamWrites(process.stderr, logs);

await runProgram(boot, runtime, logs, consoleShim);
