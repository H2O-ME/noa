/**
 * Fish Audio plugin settings and the model catalogue.
 *
 * Settings are the row's own `plugins.entries[fish-audio].config`, validated by
 * `objectConfig` before `apply` runs. The API key is a string field: the host's
 * config expansion resolves `{env:FISH_API_KEY}` to the environment value, so
 * the key never has to be written into config.json. An unset/unexpanded key is
 * treated as "not configured" — the tools return a setup message rather than
 * failing the boot, which is the same fail-soft shape as the QQ channel.
 *
 * The model catalogue is Fish's public capability table, without the dated
 * pricing machinery: Noa has no billing surface, and a price quoted from a
 * snapshot would go stale. Models are surfaced to the model through the tool
 * description and validated as exact ids.
 */
import { objectConfig, type ConfigSchema } from '@noa/core';

export interface FishAudioConfig {
  /** Fish Audio API key (use `{env:FISH_API_KEY}` in config.json). */
  apiKey?: string;
  /** API origin; https, or http on loopback. Default `https://api.fish.audio`. */
  baseURL?: string;
  /** Default TTS model. Default `s3-pro`. */
  model?: string;
  /** Default TTS voice id (8–128 chars, `[A-Za-z0-9_-]`). */
  voice?: string;
  /** Per-request timeout in ms. Default 60000. */
  timeoutMs?: number;
}

export const Config: ConfigSchema<FishAudioConfig> = objectConfig<FishAudioConfig>({
  apiKey: { type: 'string' },
  baseURL: { type: 'string' },
  model: { type: 'string' },
  voice: { type: 'string' },
  timeoutMs: { type: 'number' },
});

export const DEFAULT_BASE_URL = 'https://api.fish.audio';
export const DEFAULT_TTS_MODEL = 's3-pro';
export const DEFAULT_ASR_MODEL = 'transcribe-2-pro';

/** TTS models, in picker order, with the capabilities the tools need. */
export interface TtsModel {
  readonly id: string;
  readonly multiSpeaker: boolean;
}

export const TTS_MODELS: readonly TtsModel[] = [
  { id: 's3-pro', multiSpeaker: true },
  { id: 's3-pro-free', multiSpeaker: true },
  { id: 's2.1-pro', multiSpeaker: true },
  { id: 's2-pro', multiSpeaker: true },
  { id: 's1', multiSpeaker: false },
  { id: 'drama-3', multiSpeaker: true },
];

/** Legacy aliases accept the old ids but resolve to their current model. */
const ALIASES: Readonly<Record<string, string>> = {
  'drama-3-preview': 'drama-3',
  's2.1-pro-free': 's3-pro-free',
};

export const ASR_MODEL_IDS: readonly string[] = ['transcribe-2-pro', 'transcribe-1-pro', 'transcribe-1'];

/** Canonical TTS id after alias resolution and the S1 retirement cutoff. */
export function effectiveTtsModel(requested: string): string {
  const canonical = ALIASES[requested] ?? requested;
  // Fish retires s1 on 2026-12-31 and serves it as s3-pro from then on.
  if (canonical === 's1' && new Date().toISOString().slice(0, 10) >= '2026-12-31') return 's3-pro';
  return canonical;
}

/** Canonical ASR id after the transcribe-1 retirement cutoff. */
export function effectiveAsrModel(requested: string): string {
  if (requested === 'transcribe-1' && new Date().toISOString().slice(0, 10) >= '2026-12-31') {
    return 'transcribe-2-pro';
  }
  return requested;
}

/** Accept a model id only when it is one Fish actually offers. */
export function isTtsModel(id: string): boolean {
  return TTS_MODELS.some((row) => row.id === effectiveTtsModel(id));
}

export function isAsrModel(id: string): boolean {
  return ASR_MODEL_IDS.includes(effectiveAsrModel(id));
}

/** The voice-id shape Fish uses (reference ids), for tool-side validation. */
export function isVoiceId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/u.test(value);
}

/** A BCP-47-ish language hint, matching Fish's own validation. */
export function isLanguage(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,35}$/u.test(value);
}
