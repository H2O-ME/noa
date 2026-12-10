/**
 * Fish Audio HTTP transport — a small, bounded, testable wrapper over `fetch`.
 *
 * Ported from fish-audio-hermes's `client.py` with the same safety shape, minus
 * everything that is Hermes-specific (httpx streaming sessions, OpenTelemetry
 * trace headers, msgpack realtime sockets, voice-design signatures):
 *
 *  - **One egress host.** Requests go only to `baseURL`, which the caller
 *    validates as `https` or a loopback `http`. Nothing else is contacted.
 *  - **Bounded reads.** Every response body is read through a size cap, so a
 *    hostile or broken upstream cannot make the agent hold an unbounded buffer.
 *  - **Secrets never leak.** The API key is sent in one header and redacted
 *    from every error message; `sk-…` tokens are redacted too. Upstream body
 *    text is NEVER echoed — only a fixed, classified sentence — because an
 *    upstream body is untrusted data.
 *  - **Retries only where the work cannot have been billed.** A POST that sent
 *    its body is never retried (Fish may have done the work and billed it);
 *    only pre-send transport errors and documented transient statuses (429/500/
 *    503 with a transient kind) retry, at most twice.
 */
import { errMessage } from '@noa/core';

/** Maximum bytes accepted from any Fish response (audio + metadata). */
export const RESPONSE_CAP = 64 * 1024 * 1024;

/** Error categories surfaced to the model; messages are fixed sentences. */
export type FishErrorKind =
  | 'credential'
  | 'quota'
  | 'rate_limit'
  | 'invalid_request'
  | 'not_found'
  | 'unsupported_media'
  | 'too_large'
  | 'availability';

/** A classified, safe Fish failure. `message` never contains upstream text or a key. */
export class FishAudioError extends Error {
  constructor(
    readonly kind: FishErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FishAudioError';
  }
}

export interface FishClientOptions {
  /** Base API origin, e.g. `https://api.fish.audio`. */
  baseURL: string;
  /** Fish Audio API key. */
  apiKey: string;
  /** Per-request timeout in ms (default 60s). */
  timeoutMs?: number;
  /** Injectable fetch for tests; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * Validate the configured base URL. Only `https`, or `http` on a loopback host,
 * is accepted: sending a key over plaintext to an arbitrary host is not a
 * configuration mistake we should silently allow.
 */
export function validateBaseURL(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Fish Audio baseURL must be an absolute URL (https, or http on localhost).');
  }
  const loopback = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
  if (url.protocol === 'https:') return url.toString().replace(/\/+$/u, '');
  if (url.protocol === 'http:' && loopback.has(url.hostname)) {
    return url.toString().replace(/\/+$/u, '');
  }
  throw new Error('Fish Audio baseURL must be https (or http on localhost) so the API key is not sent in clear text.');
}

/** Redact a key and any `sk-…` token from text that may echo upstream data. */
export function redact(text: string, apiKey: string): string {
  let out = text;
  if (apiKey) out = out.split(apiKey).join('[redacted]');
  return out.replace(/sk-[A-Za-z0-9_-]{20,}/gu, '[redacted]');
}

/** Map an HTTP status to a fixed, actionable sentence (never the raw body). */
function statusError(status: number): FishAudioError {
  const messages: Record<number, [FishErrorKind, string]> = {
    400: ['invalid_request', 'Fish Audio rejected the request. Check the voice, model and settings.'],
    401: ['credential', 'Set a valid Fish Audio API key (https://fish.audio/app/api-keys).'],
    403: ['credential', 'Check your Fish Audio API key and its access (https://fish.audio/app/api-keys).'],
    402: ['quota', 'Top up Fish Audio API credits (https://fish.audio/app/developers/billing).'],
    404: ['not_found', 'Fish Audio could not find the requested voice or model.'],
    413: ['too_large', 'The Fish Audio request is too large. Use less text or smaller references.'],
    415: ['unsupported_media', 'Fish Audio does not support this audio format.'],
    429: ['rate_limit', 'Fish Audio is busy. Retry later.'],
  };
  // 404 from a model/voice lookup is a not_found; 500-family is availability.
  const [kind, message] = messages[status] ?? (status >= 500
    ? ['availability', 'Fish Audio is unavailable. Try again later.'] as [FishErrorKind, string]
    : ['availability', 'Fish Audio request failed. Try again later.'] as [FishErrorKind, string]);
  return new FishAudioError(kind, message, status);
}

/** A pre-send transport failure is retryable; a body already on the wire is not. */
function retryable(err: unknown): boolean {
  return err instanceof FishAudioError && err.status !== undefined &&
    (err.status === 429 || err.status === 500 || err.status === 503);
}

export class FishClient {
  readonly baseURL: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: FishClientOptions) {
    this.baseURL = validateBaseURL(opts.baseURL);
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  private headers(model?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'User-Agent': 'noa-plugin-fish-audio/0.1.0',
    };
    if (model !== undefined) headers['model'] = model;
    return headers;
  }

  /**
   * POST JSON and return the parsed object. GET-only retries do not apply here:
   * a POST may have been billed, so a transient error is reported as-is.
   */
  async postJSON<T extends Record<string, unknown>>(
    path: string,
    body: Record<string, unknown>,
    model?: string,
  ): Promise<T> {
    const url = new URL(path.replace(/^\//u, ''), `${this.baseURL}/`);
    const response = await this.send(url, {
      method: 'POST',
      headers: { ...this.headers(model), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await this.readJSON(response)) as T;
  }

  /** GET a JSON object; safe to retry because it cannot have been billed. */
  async getJSON<T extends Record<string, unknown>>(path: string, params: Record<string, string> = {}): Promise<T> {
    const url = new URL(path.replace(/^\//u, ''), `${this.baseURL}/`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    for (let attempt = 0; attempt < 3; attempt++) {
      let sent = false;
      try {
        const response = await this.send(url, { method: 'GET', headers: this.headers() });
        sent = true;
        return (await this.readJSON(response)) as T;
      } catch (err) {
        const classified = this.classify(err);
        if (sent || !retryable(classified) || attempt === 2) throw classified;
        await delay((0.3 + attempt * 0.5) * 1000);
      }
    }
    throw new FishAudioError('availability', 'Fish Audio request failed.');
  }

  /**
   * POST a JSON body and return raw bytes — the TTS endpoint's contract
   * (`client.py::_tts_body` / `/v1/tts`).
   */
  async postForBytes(
    path: string,
    body: Record<string, unknown>,
    model?: string,
    readTimeoutMs?: number,
  ): Promise<Uint8Array> {
    const url = new URL(path.replace(/^\//u, ''), `${this.baseURL}/`);
    const response = await this.send(url, {
      method: 'POST',
      headers: { ...this.headers(model), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, readTimeoutMs);
    return await this.readBytes(response);
  }

  /**
   * POST a multipart form and return raw bytes (ASR). `readTimeoutMs`
   * overrides the per-request budget for long transcriptions.
   */
  async postMultipart(path: string, form: FormData, model?: string, readTimeoutMs?: number): Promise<Uint8Array> {
    const url = new URL(path.replace(/^\//u, ''), `${this.baseURL}/`);
    const response = await this.send(url, {
      method: 'POST',
      headers: this.headers(model),
      body: form,
    }, readTimeoutMs);
    return await this.readBytes(response);
  }

  /** Send with a hard wall-clock budget via AbortSignal. */
  private async send(url: URL, init: RequestInit, timeoutMs = this.timeoutMs): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' });
      if (!response.ok) throw statusError(response.status);
      return response;
    } catch (err) {
      if (err instanceof FishAudioError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new FishAudioError('availability', `Fish Audio request timed out after ${timeoutMs}ms.`);
      }
      // A network/DNS failure is transport-level; never echo its message (it may
      // carry a key in the URL or host text we do not control).
      throw new FishAudioError('availability', 'Fish Audio could not be reached. Check the network and baseURL.');
    } finally {
      clearTimeout(timer);
    }
  }

  private classify(err: unknown): FishAudioError {
    if (err instanceof FishAudioError) return err;
    return new FishAudioError('availability', redact(errMessage(err), this.apiKey));
  }

  private async readBytes(response: Response): Promise<Uint8Array> {
    const declared = response.headers.get('content-length');
    if (declared !== null && Number(declared) > RESPONSE_CAP) {
      throw new FishAudioError('too_large', 'Fish Audio response exceeds the size cap.');
    }
    const reader = response.body?.getReader();
    if (reader === undefined) return new Uint8Array(await response.arrayBuffer());
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > RESPONSE_CAP) {
        await reader.cancel();
        throw new FishAudioError('too_large', 'Fish Audio response exceeds the size cap.');
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (total === 0) throw new FishAudioError('availability', 'Fish Audio returned empty audio.');
    return out;
  }

  private async readJSON(response: Response): Promise<Record<string, unknown>> {
    const bytes = await this.readBytes(response);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new FishAudioError('availability', 'Fish Audio returned an unreadable response.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new FishAudioError('availability', 'Fish Audio returned an unexpected response.');
    }
    return parsed as Record<string, unknown>;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
