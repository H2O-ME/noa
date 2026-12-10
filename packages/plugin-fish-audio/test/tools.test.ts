/**
 * Tool behaviour for the ported Fish Audio plugin: argument validation, safe
 * no-key failure, offline estimate, and the exact request shapes sent to Fish's
 * TTS and ASR endpoints. Network is ALWAYS an injected fake client — no test
 * here reaches a real endpoint.
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Config, effectiveAsrModel, effectiveTtsModel, isLanguage, isVoiceId } from '../src/config.js';
import { FishClient } from '../src/client.js';
import {
  adaptTags,
  fishAccount,
  fishSpeak,
  fishTranscribe,
  fishVoices,
  SPEAK_PARAMETERS,
} from '../src/tools.js';

function validate(config: unknown) {
  return (Config['~standard'] as { validate(v: unknown): { value?: unknown; issues?: { message: string }[] } })
    .validate(config);
}

const KEY = 'fish-test-key';

/** A fake client that records calls and returns canned payloads. */
function fakeClient(overrides: Partial<FishClient> = {}): FishClient & {
  calls: { method: string; path: string; body?: unknown }[];
} {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  return {
    calls,
    async postForBytes(p: string, body: Record<string, unknown>) {
      calls.push({ method: 'POST', path: p, body });
      return new Uint8Array([1, 2, 3, 4]);
    },
    async postMultipart(p: string, form: FormData) {
      calls.push({ method: 'POST', path: p, body: form });
      if (p === '/v1/asr') {
        return new TextEncoder().encode(JSON.stringify({
          text: 'hello world',
          segments: [{ start: 0, end: 1, text: 'hello world' }],
          duration: 1,
        }));
      }
      return new Uint8Array([1, 2, 3, 4]);
    },
    async getJSON(p: string) {
      calls.push({ method: 'GET', path: p });
      return { items: [{ id: 'abcdefgh', title: 'Voice' }], total: 1 };
    },
    ...overrides,
  } as unknown as FishClient & { calls: { method: string; path: string; body?: unknown }[] };
}

describe('Config', () => {
  it('accepts an empty object and the known fields, and rejects unknown keys', () => {
    expect(validate(undefined).issues).toBeUndefined();
    const ok = validate({ apiKey: '{env:FISH_API_KEY}', baseURL: 'https://api.fish.audio', timeoutMs: 1000 });
    expect(ok.issues).toBeUndefined();
    expect(validate({ timeoutMs: 'soon' }).issues?.[0]?.message).toMatch(/number/u);
    expect(validate({ nope: 1 }).issues?.[0]?.message).toMatch(/unknown setting/u);
  });

  it('validates voice ids and language hints without trusting arbitrary strings', () => {
    expect(isVoiceId('abcdefgh12345678')).toBe(true);
    expect(isVoiceId('short')).toBe(false);
    expect(isVoiceId('has space in id')).toBe(false);
    expect(isLanguage('zh-CN')).toBe(true);
    expect(isLanguage('../../etc/passwd')).toBe(false);
  });

  it('resolves aliases now and applies the retirement cutoff by date', () => {
    expect(effectiveTtsModel('drama-3-preview')).toBe('drama-3');
    expect(effectiveTtsModel('s2.1-pro-free')).toBe('s3-pro-free');
    expect(effectiveTtsModel('s3-pro')).toBe('s3-pro');
    // transcribe-1 retires 2026-12-31; before then it keeps its id.
    expect(effectiveAsrModel('transcribe-1')).toBe(
      new Date().toISOString().slice(0, 10) >= '2026-12-31' ? 'transcribe-2-pro' : 'transcribe-1',
    );
  });
});

describe('adaptTags', () => {
  it('converts bracket cues to parens for s1 only', () => {
    expect(adaptTags('[happy] hi', 's1')).toBe('(happy) hi');
    expect(adaptTags('[happy] hi', 's3-pro')).toBe('[happy] hi');
  });
});

describe('fish_speak', () => {
  it('fails safely when no key is configured, without any client at all', async () => {
    const c = fakeClient();
    const out = JSON.parse(await fishSpeak({ text: 'hello' }, {})) as Record<string, unknown>;
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toMatch(/not configured/u);
    expect(c.calls).toHaveLength(0);
  });

  it('rejects unknown model and empty text before any request', async () => {
    const c = fakeClient();
    const out = JSON.parse(await fishSpeak({ text: '' }, { apiKey: KEY }, c)) as Record<string, unknown>;
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toMatch(/empty/u);
    const bad = JSON.parse(await fishSpeak({ text: 'hi', model: 'bogus' }, { apiKey: KEY }, c)) as Record<string, unknown>;
    expect(bad['ok']).toBe(false);
    expect(String(bad['error'])).toMatch(/Unknown TTS model/u);
    expect(c.calls).toHaveLength(0);
  });

  it('POSTs the effective model, adapted cues and prosody, then writes a local file', async () => {
    const c = fakeClient();
    const out = JSON.parse(await fishSpeak(
      { text: '[happy] hi', model: 'drama-3-preview', speed: 1.5, format: 'ogg', voice: 'abcdefgh' },
      { apiKey: KEY },
      c,
    )) as { ok: boolean; file_path: string; model: string };
    expect(out.ok).toBe(true);
    expect(out.model).toBe('drama-3');
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]?.path).toBe('/v1/tts');
    const body = c.calls[0]?.body as Record<string, unknown>;
    expect(body['text']).toBe('[happy] hi');
    expect(body['model']).toBe('drama-3');
    expect(body['reference_id']).toBe('abcdefgh');
    expect(body['prosody']).toEqual({ speed: 1.5 });
    const bytes = await readFile(out.file_path);
    expect([...bytes]).toEqual([1, 2, 3, 4]);
  });

  it('the tool schema gates format and speaker count at the model boundary', () => {
    const props = SPEAK_PARAMETERS.properties as Record<string, Record<string, unknown>>;
    expect(props['format']?.['enum']).toEqual(['ogg', 'mp3', 'wav']);
    expect(props['speakers']?.['minItems']).toBe(2);
    expect(props['speakers']?.['maxItems']).toBe(4);
    expect(SPEAK_PARAMETERS.required).toEqual(['text']);
  });
});

describe('fish_transcribe', () => {
  it('rejects a missing file before any request', async () => {
    const c = fakeClient();
    const out = JSON.parse(await fishTranscribe({}, { apiKey: KEY }, c)) as Record<string, unknown>;
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toMatch(/file_path/u);
    expect(c.calls).toHaveLength(0);
  });

  it('rejects a file whose bytes are not audio, even with an audio extension', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-fish-sniff-'));
    const fakeAudio = path.join(dir, 'clip.wav');
    await writeFile(fakeAudio, new TextEncoder().encode('{"not": "audio at all"}'));
    const c = fakeClient();
    const out = JSON.parse(await fishTranscribe({ file_path: fakeAudio }, { apiKey: KEY }, c)) as Record<string, unknown>;
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toMatch(/unsupported/u);
    expect(c.calls).toHaveLength(0);
  });

  it('transcribes a local file and writes an SRT when asked', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'noa-fish-srt-'));
    const audioFile = path.join(dir, 'clip.wav');
    // A real RIFF/WAVE header (12 bytes) plus padding: the sniff accepts this
    // container and rejects arbitrary bytes, which is exactly the boundary.
    await writeFile(audioFile, new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 1, 2, 3,
    ]));
    const c = fakeClient();
    const out = JSON.parse(await fishTranscribe({ file_path: audioFile, srt: true }, { apiKey: KEY }, c)) as {
      ok: boolean;
      text: string;
      model: string;
      srt_path: string;
      segments: unknown[];
    };
    expect(out.ok).toBe(true);
    expect(out.text).toBe('hello world');
    expect(out.model).toBe('transcribe-2-pro');
    expect(c.calls[0]?.path).toBe('/v1/asr');
    const srt = await readFile(out.srt_path, 'utf8');
    expect(srt).toMatch(/hello world/u);
    expect(out.segments).toHaveLength(1);
  });
});

describe('fish_voices / fish_account', () => {
  it('fish_voices requires a supported action', async () => {
    const c = fakeClient();
    const out = JSON.parse(await fishVoices({ action: 'delete' }, { apiKey: KEY }, c)) as Record<string, unknown>;
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toMatch(/action/u);
    expect(c.calls).toHaveLength(0);
  });

  it('fish_voices searches and returns bounded items', async () => {
    const c = fakeClient();
    const out = JSON.parse(await fishVoices({ action: 'search', query: 'warm' }, { apiKey: KEY }, c)) as {
      ok: boolean;
      items: unknown[];
      total: number;
    };
    expect(out.ok).toBe(true);
    expect(out.items).toHaveLength(1);
    expect(c.calls[0]).toMatchObject({ method: 'GET', path: '/model' });
  });

  it('fish_account.models is offline and lists both model kinds', () => {
    const out = JSON.parse(fishAccount({ action: 'models' }, {})) as {
      ok: boolean;
      models: { kind: string }[];
    };
    expect(out.ok).toBe(true);
    expect(out.models.some((m) => m.kind === 'tts')).toBe(true);
    expect(out.models.some((m) => m.kind === 'asr')).toBe(true);
  });

  it('fish_account.estimate computes from text bytes without a key', () => {
    const out = JSON.parse(fishAccount({ action: 'estimate', text: '你好', model: 's3-pro' }, {})) as {
      ok: boolean;
      billable_bytes: number;
      usd_estimate: number;
    };
    expect(out.ok).toBe(true);
    expect(out.billable_bytes).toBe(6); // 你好 = 6 UTF-8 bytes
    expect(out.usd_estimate).toBeCloseTo((6 / 1_000_000) * 15);
  });

  it('fish_account.estimate accepts exactly one measure', () => {
    const out = JSON.parse(fishAccount({ action: 'estimate', text: 'a', bytes: 2 }, {})) as Record<string, unknown>;
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toMatch(/exactly one/u);
  });
});
