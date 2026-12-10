/**
 * Transport safety for the Fish Audio client. These are the properties a port
 * must keep from fish-audio-hermes: one egress host, bounded reads, redacted
 * secrets, and no retry of a POST that may have been billed.
 */
import { describe, expect, it, vi } from 'vitest';
import { FishAudioError, FishClient, redact, validateBaseURL } from '../src/client.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('validateBaseURL', () => {
  it('accepts https and loopback http, folded to a trailing-slash-free origin', () => {
    expect(validateBaseURL('https://api.fish.audio/')).toBe('https://api.fish.audio');
    expect(validateBaseURL('http://localhost:8080')).toBe('http://localhost:8080');
    expect(validateBaseURL('http://127.0.0.1:9000/')).toBe('http://127.0.0.1:9000');
  });

  it('refuses plaintext http to a non-loopback host (the key would travel clear)', () => {
    expect(() => validateBaseURL('http://api.fish.audio')).toThrow(/https/u);
    expect(() => validateBaseURL('http://example.com')).toThrow(/https/u);
  });

  it('refuses non-URLs and non-http(s) schemes', () => {
    expect(() => validateBaseURL('not a url')).toThrow(/absolute URL/u);
    expect(() => validateBaseURL('ftp://api.fish.audio')).toThrow(/https/u);
  });
});

describe('redact', () => {
  it('removes the configured key and any sk- token, without echoing either', () => {
    const t1 = 'sk-' + 'A'.repeat(24); const t2 = 'sk-' + 'B'.repeat(24);
    const text = 'Bearer ' + t1 + ' and key abc123 and ' + t2;
    const out = redact(text, 'abc123');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain(t1);
    expect(out).not.toContain(t2);
    expect(out).toContain('[redacted]');
  });
});

describe('FishClient', () => {
  it('sends the key only in an Authorization header and never in the URL', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    const c = new FishClient({ apiKey: 'secret-key', baseURL: 'https://api.fish.audio', fetchImpl });
    await c.getJSON('/model/abc');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).not.toContain('secret-key');
    expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer secret-key' });
  });

  it('classifies a 401 as credential with a fixed sentence, never the upstream body', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ message: 'yoursecretkey was rejected, ' + 'sk-' + 'C'.repeat(24) }, 401));
    const c = new FishClient({ apiKey: 'yoursecretkey', baseURL: 'https://api.fish.audio', fetchImpl });
    await expect(c.getJSON('/model')).rejects.toMatchObject({ kind: 'credential' });
    const err = await c.getJSON('/model').catch((e: unknown) => e as FishAudioError);
    expect(err.message).toContain('valid Fish Audio API key');
    expect(err.message).not.toContain('sk-LEAK');
    expect(err.message).not.toContain('yoursecretkey');
  });

  it('does not retry a POST that reached the server, even on a transient status', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ message: 'busy' }, 503));
    const c = new FishClient({ apiKey: 'k', baseURL: 'https://api.fish.audio', fetchImpl });
    await expect(c.postJSON('/v1/tts', { text: 'hi' })).rejects.toBeInstanceOf(FishAudioError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries a GET on 503, and stops after three attempts', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ message: 'busy' }, 503));
    const c = new FishClient({ apiKey: 'k', baseURL: 'https://api.fish.audio', fetchImpl });
    await expect(c.getJSON('/model')).rejects.toMatchObject({ kind: 'availability' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('rejects a declared content-length beyond the cap before reading the body', async () => {
    const fetchImpl = vi.fn(async () => new Response('small', {
      status: 200,
      headers: { 'content-length': String(64 * 1024 * 1024 + 1) },
    }));
    const c = new FishClient({ apiKey: 'k', baseURL: 'https://api.fish.audio', fetchImpl });
    await expect(c.postMultipart('/v1/asr', new FormData(), 'transcribe-2-pro'))
      .rejects.toMatchObject({ kind: 'too_large' });
  });

  it('refuses redirects, so a key cannot be forwarded to a redirection target', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      return jsonResponse({ ok: true });
    });
    const c = new FishClient({ apiKey: 'k', baseURL: 'https://api.fish.audio', fetchImpl });
    await c.getJSON('/model');
  });
});
