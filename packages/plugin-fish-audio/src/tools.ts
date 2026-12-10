/**
 * Fish Audio tools — the model-facing surface of the port.
 *
 * Four tools, mirroring the marketplace plugin's own tool list where Noa has a
 * place for them:
 *
 *  - `fish_speak`     — expressive TTS to a local audio file (billed).
 *  - `fish_transcribe`— batch ASR of a local audio file (billed).
 *  - `fish_voices`    — search / list / get the voice library (free reads via
 *                       Fish's /model endpoints; auditioning a voice is a
 *                       `fish_speak` call with that voice id).
 *  - `fish_account`   — offline model catalogue + cost estimate; no billing
 *                       reads here, because Noa has no operator billing surface.
 *
 * Deliberately NOT ported:
 *  - `fish_settings` / `fish_pronunciations`: they write Hermes's config.yaml and
 *    multi-profile dictionary store. Noa keeps settings in its own row config;
 *    a plugin must not mutate the operator's document behind the host's back.
 *  - voice cloning / design / cover images / consent approvals: a larger,
 *    credential-heavy surface than a QQ bot needs in the first port.
 *  - live dictation, voice markers, MEDIA: tags: Noa has no streaming mic seam,
 *    no output-transform hook, and QQ outbounds are file attachments only.
 *
 * Every tool returns a JSON string, like the rest of Noa's tools. Failures are
 * classified and safe: no upstream body, no key, no stack trace reaches the model.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cacheRoot } from '@noa/core';
import {
  ASR_MODEL_IDS,
  DEFAULT_ASR_MODEL,
  DEFAULT_TTS_MODEL,
  effectiveAsrModel,
  effectiveTtsModel,
  isAsrModel,
  isLanguage,
  isTtsModel,
  isVoiceId,
  TTS_MODELS,
  type FishAudioConfig,
} from './config.js';
import { FishAudioError, FishClient, redact, RESPONSE_CAP } from './client.js';

/** Local cache for generated audio: `~/.noa/cache/fish-audio/`. */
async function audioDir(): Promise<string> {
  const dir = path.join(cacheRoot(), 'fish-audio');
  await mkdir(dir, { recursive: true });
  return dir;
}

const SETUP = 'Fish Audio is not configured: set apiKey (or FISH_API_KEY) in the plugin config.';

/** A validation failure from tool arguments — reported as a safe result. */
class InputError extends Error {}

function require(condition: unknown, message: string): void {
  if (!condition) throw new InputError(message);
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' ? value : undefined;
}

function bool(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  return typeof value === 'boolean' ? value : fallback;
}

function num(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Uniform tool envelope: success payload or a safe error, never a thrown error. */
function ok(payload: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...payload });
}

function fail(err: unknown, apiKey: string): string {
  if (err instanceof FishAudioError || err instanceof InputError) {
    return JSON.stringify({ ok: false, error: redact(err.message, apiKey) });
  }
  return JSON.stringify({ ok: false, error: 'Fish Audio could not complete this call. Check the inputs and try again.' });
}

/**
 * The one client per tool call: config is read live so an operator edit takes
 * effect. Tests inject a client through the optional `injected` argument — the
 * production call path never does, so no tool can be made to talk to a host the
 * operator did not configure.
 */
function client(config: FishAudioConfig, injected?: FishClient): FishClient {
  if (injected !== undefined) return injected;
  const apiKey = config.apiKey?.trim() ?? '';
  if (!apiKey) throw new InputError(SETUP);
  return new FishClient({
    apiKey,
    baseURL: config.baseURL ?? 'https://api.fish.audio',
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  });
}

/** Adapt Fish's bracket emotion cues for the model family; S1 uses parens. */
export function adaptTags(text: string, model: string): string {
  if (model !== 's1') return text;
  return text.replace(/\[([a-z ]{1,40})\]/gu, '($1)');
}

/** Map an output format to the Fish wire format and file extension. */
function audioFormat(requested: string | undefined): { ext: string; wire: string } {
  const ext = requested ?? 'ogg';
  require(ext === 'ogg' || ext === 'mp3' || ext === 'wav', 'format must be ogg, mp3 or wav.');
  return { ext, wire: ext === 'ogg' ? 'opus' : ext };
}

// ---------------------------------------------------------------------------
// fish_speak
// ---------------------------------------------------------------------------

export const SPEAK_PARAMETERS = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'Text to speak. Emotion cues like [happy] or [whispering] work with s3/drama-3.' },
    voice: { type: 'string', description: 'Fish voice id (8–128 chars). Defaults to the configured voice.' },
    model: { type: 'string', enum: [...TTS_MODELS.map((row) => row.id), 'drama-3-preview', 's2.1-pro-free'], description: 'TTS model. Default s3-pro.' },
    format: { type: 'string', enum: ['ogg', 'mp3', 'wav'], description: 'Audio format. Default ogg.' },
    speed: { type: 'number', description: 'Speaking rate, 0.5–2.0.' },
    language: { type: 'string', description: 'BCP-47 hint for number/date spelling, e.g. en, zh-CN.' },
    speakers: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4, description: '2–4 voice ids for dialogue; use <|speaker:N|> in text.' },
    pronunciations: { type: 'object', additionalProperties: { type: 'string' }, description: 'Word → phonetic form (CMU Arpabet; drama-3 also takes IPA). Max 200.' },
    spoken_as: { type: 'object', additionalProperties: { type: 'string' }, description: 'Word → plain-text respelling. Max 200.' },
  },
  required: ['text'],
  additionalProperties: false,
} as const;

export async function fishSpeak(args: Record<string, unknown>, config: FishAudioConfig, injected?: FishClient): Promise<string> {
  const apiKey = config.apiKey?.trim() ?? '';
  try {
    const c = client(config, injected);
    const text = str(args, 'text');
    require(typeof text === 'string' && text.trim().length > 0, 'Nothing to say: text is empty.');

    const requested = str(args, 'model') ?? config.model ?? DEFAULT_TTS_MODEL;
    require(isTtsModel(requested), `Unknown TTS model "${requested}".`);
    const model = effectiveTtsModel(requested);
    const family = model === 's1' ? 's1' : model === 'drama-3' ? 'drama' : model.startsWith('s2') ? 's2' : 's3';

    const voice = str(args, 'voice') ?? config.voice;
    if (voice !== undefined) require(isVoiceId(voice), 'voice must be a Fish voice id (8–128 chars).');
    const speakers = args['speakers'];
    const speakerList = speakers === undefined ? undefined : speakers as unknown[];
    if (speakerList !== undefined) {
      require(Array.isArray(speakerList) && speakerList.length >= 2 && speakerList.length <= 4,
        'speakers must contain 2–4 voice ids.');
      require(speakerList.every(isVoiceId), 'speakers must all be Fish voice ids.');
      require(TTS_MODELS.find((row) => row.id === model)?.multiSpeaker === true,
        `Model ${model} does not support multiple speakers.`);
    }

    const speed = num(args, 'speed') ?? 1;
    require(speed >= 0.5 && speed <= 2, 'speed must be between 0.5 and 2.0.');
    const language = str(args, 'language');
    if (language !== undefined) require(isLanguage(language), 'language must be a BCP-47 tag such as en or zh-CN.');

    const body: Record<string, unknown> = {
      text: adaptTags(text!, family),
      model,
      format: audioFormat(str(args, 'format')).wire,
      prosody: { speed },
    };
    if (voice !== undefined) body['reference_id'] = voice;
    if (speakerList !== undefined) body['reference_id'] = speakerList;
    if (language !== undefined) body['language'] = language;

    const pronunciationBody = pronunciationFields(args);
    if (pronunciationBody !== undefined) body['pronunciation_dictionary'] = pronunciationBody;

    const audio = await c.postForBytes('/v1/tts', body, model);
    const ext = audioFormat(str(args, 'format')).ext;
    const file = path.join(await audioDir(), `fish-${randomUUID()}.${ext}`);
    await writeFile(file, audio);

    return ok({
      file_path: file,
      model,
      voice: voice ?? null,
      billing: 'fish-audio',
      note: 'Audio saved locally. Send it with the QQ file tool if the user should receive it; keep a short text reply too.',
    });
  } catch (err) {
    return fail(err, apiKey);
  }
}

/** Build Fish's pronunciation_dictionary payload from the two word maps. */
function pronunciationFields(args: Record<string, unknown>): unknown[] | undefined {
  const pron = args['pronunciations'];
  const spoken = args['spoken_as'];
  if (pron === undefined && spoken === undefined) return undefined;
  for (const [name, value] of [['pronunciations', pron], ['spoken_as', spoken]] as const) {
    require(value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value) &&
      Object.values(value as Record<string, unknown>).every((v) => typeof v === 'string')),
      `${name} must be an object of strings.`);
  }
  const pronCount = pron === undefined ? 0 : Object.keys(pron as object).length;
  const spokenCount = spoken === undefined ? 0 : Object.keys(spoken as object).length;
  require(pronCount + spokenCount <= 200, 'pronunciations + spoken_as allow at most 200 entries.');
  const keys = [...Object.keys((pron ?? {}) as object), ...Object.keys((spoken ?? {}) as object)];
  require(new Set(keys).size === keys.length, 'A word may appear in only one of pronunciations / spoken_as.');
  const items = [
    ...Object.entries((pron ?? {}) as Record<string, string>).map(([key, value]) => ({ key, value })),
    ...Object.entries((spoken ?? {}) as Record<string, string>).map(([key, value]) => ({ key, value, type: 'alias' })),
  ];
  return [{ items }];
}

// ---------------------------------------------------------------------------
// fish_transcribe
// ---------------------------------------------------------------------------

export const TRANSCRIBE_PARAMETERS = {
  type: 'object',
  properties: {
    file_path: { type: 'string', description: 'Local audio file to transcribe.' },
    model: { type: 'string', enum: [...ASR_MODEL_IDS], description: 'ASR model. Default transcribe-2-pro.' },
    language: { type: 'string', description: 'Optional BCP-47 language hint.' },
    timestamps: { type: 'boolean', description: 'Include word segments. Default true.' },
    diarize: { type: 'string', enum: ['auto', 'true', 'false'], description: 'Speaker diarization. Default auto.' },
    srt: { type: 'boolean', description: 'Also write an .srt subtitle file. Default false.' },
  },
  required: ['file_path'],
  additionalProperties: false,
} as const;

/**
 * Sniff the real container from the bytes — the same discipline as Hermes's
 * `_audio_kind`, because a model-supplied path must not be able to make the
 * plugin upload a non-audio secret file under a lying name. The check is on
 * magic bytes only (header, ADTS before MP3 since ADTS also frame-syncs), and
 * the extension plays no part: a mislabeled or content-exfiltrating file is
 * refused *before* any request leaves the machine, rather than merely sampled.
 */
function sniffAudioMime(bytes: Uint8Array): string | undefined {
  const has = (offset: number, ...expected: number[]): boolean =>
    expected.every((byte, i) => bytes[offset + i] === byte);
  // ADTS must precede MP3's broader frame-sync match, as in Hermes's _audio_kind.
  if (bytes[0] === 0xff && (bytes[1] === 0xf1 || bytes[1] === 0xf9)) return 'audio/aac';
  if (has(0, 0x49, 0x44, 0x33)) return 'audio/mpeg'; // "ID3"
  if ((bytes[0] ?? 0) >= 0xe0 && (((bytes[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg'; // MP3 frame sync
  if (has(0, 0x52, 0x49, 0x46, 0x46) && has(8, 0x57, 0x41, 0x56, 0x45)) return 'audio/wav'; // "RIFF....WAVE"
  if (has(0, 0x4f, 0x67, 0x67, 0x53)) return 'audio/ogg'; // "OggS"
  if (has(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'audio/webm'; // EBML
  if (has(0, 0x66, 0x4c, 0x61, 0x43)) return 'audio/flac'; // "fLaC"
  if (has(4, 0x66, 0x74, 0x79, 0x70)) return 'audio/mp4'; // "....ftyp"
  return undefined;
}
const MAX_INPUT_BYTES = 50 * 1024 * 1024;

export async function fishTranscribe(args: Record<string, unknown>, config: FishAudioConfig, injected?: FishClient): Promise<string> {
  const apiKey = config.apiKey?.trim() ?? '';
  try {
    const c = client(config, injected);
    const file = str(args, 'file_path');
    require(typeof file === 'string' && file.length > 0, 'file_path is required.');
    const bytes = await readFile(file!);
    require(bytes.byteLength > 0 && bytes.byteLength <= MAX_INPUT_BYTES,
      'Audio file is empty or exceeds 50 MiB.');
    const mime = sniffAudioMime(bytes);
    require(mime !== undefined, 'Audio file has an unsupported or mismatched media kind.');

    const requested = str(args, 'model') ?? DEFAULT_ASR_MODEL;
    require(isAsrModel(requested), `Unknown ASR model "${requested}".`);
    const model = effectiveAsrModel(requested);
    const language = str(args, 'language');
    if (language !== undefined) require(isLanguage(language), 'language must be a BCP-47 tag.');
    const diarize = str(args, 'diarize') ?? 'auto';
    require(diarize === 'auto' || diarize === 'true' || diarize === 'false', 'diarize must be auto, true or false.');
    const wantTimestamps = bool(args, 'timestamps', true);
    const wantSrt = bool(args, 'srt', false);

    const form = new FormData();
    form.set('ignore_timestamps', String(!(wantTimestamps || wantSrt)));
    if (model === 'transcribe-2-pro' || model === 'transcribe-1-pro') {
      form.set('diarize', diarize);
      form.set('tag_audio_events', 'false');
    }
    if (language !== undefined) form.set('language', language!);
    form.set('audio', new Blob([bytes], { type: mime }), path.basename(file!));

    const data = await c.postMultipart('/v1/asr', form, model, 300_000);
    const parsed = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>;
    require(typeof parsed['text'] === 'string', 'Fish Audio returned an invalid transcription.');
    const result: Record<string, unknown> = {
      text: parsed['text'],
      model,
      language_code: parsed['language_code'] ?? null,
      duration: parsed['duration'] ?? null,
      billing: 'fish-audio',
    };
    const segments = parsed['segments'];
    if (Array.isArray(segments)) result['segments'] = segments.slice(0, 500);
    const turns = parsed['speaker_turns'];
    if (Array.isArray(turns)) result['speaker_turns'] = turns;
    if (wantSrt && Array.isArray(segments)) {
      const srt = segmentsToSrt(segments);
      const out = path.join(await audioDir(), `fish-transcribe-${randomUUID()}.srt`);
      await writeFile(out, srt);
      result['srt_path'] = out;
    }
    return ok(result);
  } catch (err) {
    return fail(err, apiKey);
  }
}

/** Minimal SRT writer from Fish's `{start, end, text}` segments. */
function segmentsToSrt(segments: unknown[]): string {
  const stamp = (value: number): string => {
    const ms = Math.max(0, Math.round(value * 1000));
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    const r = ms % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
  };
  return segments.map((raw, i) => {
    const seg = raw as Record<string, unknown>;
    const start = typeof seg['start'] === 'number' ? seg['start'] : 0;
    const end = typeof seg['end'] === 'number' ? seg['end'] : start + 0.5;
    const text = typeof seg['text'] === 'string' ? seg['text'] : '';
    return `${i + 1}\n${stamp(start)} --> ${stamp(end)}\n${text}\n`;
  }).join('\n');
}

// ---------------------------------------------------------------------------
// fish_voices (read-only surface)
// ---------------------------------------------------------------------------

export const VOICES_PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['search', 'mine', 'get'], description: 'search the library, list your voices, or get one by id.' },
    query: { type: 'string', description: 'Search text (search).' },
    voice_id: { type: 'string', description: 'Voice id (get).' },
    page: { type: 'number', description: '1-based page (default 1).' },
    page_size: { type: 'number', description: 'Page size, 1–20 (default 10).' },
  },
  required: ['action'],
  additionalProperties: false,
} as const;

export async function fishVoices(args: Record<string, unknown>, config: FishAudioConfig, injected?: FishClient): Promise<string> {
  const apiKey = config.apiKey?.trim() ?? '';
  try {
    const c = client(config, injected);
    const action = str(args, 'action');
    require(action === 'search' || action === 'mine' || action === 'get', 'action must be search, mine or get.');
    const page = num(args, 'page') ?? 1;
    require(Number.isInteger(page) && page >= 1, 'page must be a positive integer.');
    const pageSize = num(args, 'page_size') ?? 10;
    require(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 20, 'page_size must be 1–20.');

    let data: Record<string, unknown>;
    if (action === 'get') {
      const id = str(args, 'voice_id');
      require(isVoiceId(id), 'voice_id must be a Fish voice id.');
      data = await c.getJSON(`/model/${id!}`);
    } else if (action === 'mine') {
      data = await c.getJSON('/model', { page: String(page), page_size: String(pageSize) });
    } else {
      const query = str(args, 'query') ?? '';
      data = await c.getJSON('/model', { query, page: String(page), page_size: String(pageSize) });
    }
    const items = Array.isArray(data['items']) ? data['items'] : [];
    return ok({
      action,
      items: items.slice(0, 20),
      total: data['total'] ?? null,
      billing: 'fish-audio',
    });
  } catch (err) {
    return fail(err, apiKey);
  }
}

// ---------------------------------------------------------------------------
// fish_account (offline catalogue + estimate)
// ---------------------------------------------------------------------------

export const ACCOUNT_PARAMETERS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['models', 'estimate'], description: 'models: the model catalogue; estimate: offline cost estimate.' },
    text: { type: 'string', description: 'Estimate: text to synthesise.' },
    bytes: { type: 'number', description: 'Estimate: UTF-8 bytes to synthesise.' },
    audio_seconds: { type: 'number', description: 'Estimate: ASR audio duration in seconds.' },
    model: { type: 'string', description: 'Estimate: TTS model id.' },
    asr_model: { type: 'string', description: 'Estimate: ASR model id.' },
  },
  required: ['action'],
  additionalProperties: false,
} as const;

/** Published list prices, USD. Kept minimal on purpose — Noa has no billing UI. */
const TTS_USD_PER_MBYTE: Readonly<Record<string, number>> = {
  's3-pro': 15, 's2.1-pro': 15, 's2-pro': 15, s1: 15, 's3-pro-free': 0, 'drama-3': 50,
};
const ASR_USD_PER_HOUR: Readonly<Record<string, number>> = {
  'transcribe-2-pro': 0.16, 'transcribe-1-pro': 0.36, 'transcribe-1': 0.36,
};

export function fishAccount(args: Record<string, unknown>, _config: FishAudioConfig): string {
  const apiKey = _config.apiKey?.trim() ?? '';
  try {
    const action = str(args, 'action');
    require(action === 'models' || action === 'estimate', 'action must be models or estimate.');
    if (action === 'models') {
      return ok({
        models: [
          ...TTS_MODELS.map((row) => ({ id: row.id, kind: 'tts', multi_speaker: row.multiSpeaker })),
          ...ASR_MODEL_IDS.map((id) => ({ id, kind: 'asr' })),
        ],
        note: 'Prices are published list prices and may change; the billed amount is what Fish charges.',
      });
    }
    const text = str(args, 'text');
    const bytes = num(args, 'bytes');
    const seconds = num(args, 'audio_seconds');
    const fields = [text !== undefined, bytes !== undefined, seconds !== undefined].filter(Boolean).length;
    require(fields === 1, 'Provide exactly one of text, bytes or audio_seconds.');
    if (seconds !== undefined) {
      require(seconds >= 0, 'audio_seconds must be non-negative.');
      const model = effectiveAsrModel(str(args, 'asr_model') ?? DEFAULT_ASR_MODEL);
      require(isAsrModel(model), 'Unknown ASR model.');
      const price = ASR_USD_PER_HOUR[model] ?? 0.16;
      return ok({ model, audio_seconds: seconds, usd_estimate: (seconds / 3600) * price, unit_price: { usd: price, unit: 'audio hour' } });
    }
    const requested = str(args, 'model') ?? DEFAULT_TTS_MODEL;
    require(isTtsModel(requested), 'Unknown TTS model.');
    const model = effectiveTtsModel(requested);
    const count = text !== undefined ? new TextEncoder().encode(text).byteLength : bytes!;
    require(count >= 0, 'bytes must be non-negative.');
    const price = TTS_USD_PER_MBYTE[model] ?? 15;
    return ok({
      model,
      billable_bytes: count,
      usd_estimate: (count / 1_000_000) * price,
      unit_price: { usd: price, unit: '1,000,000 UTF-8 bytes' },
    });
  } catch (err) {
    return fail(err, apiKey);
  }
}

/** Exported for tests: verify the response cap is the one the client enforces. */
export const FISH_RESPONSE_CAP = RESPONSE_CAP;
