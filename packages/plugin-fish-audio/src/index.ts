/**
 * `fish-audio` — expressive speech and transcription for Noa, ported from the
 * Hermes marketplace plugin (`fishaudio/fish-audio-hermes`).
 *
 * What the port keeps is the useful, plain part of the original: four tools
 * backed by Fish's public REST endpoints, the same safety discipline around the
 * API key and untrusted audio, and the model catalogue pared to what Noa uses.
 * What it drops is everything that only makes sense inside Hermes: CLI / Desktop
 * routes, project profiles, the voice-marker/MEDIA reply protocol, live
 * dictation, config.yaml writes, the settings/pronunciation CRUD tools, and the
 * `transform_llm_output` hook (Noa has no post-LLM output hook).
 *
 * The billed tools (speak/transcribe) are registered under `execute`: they
 * send text/audio to an external paid service or upload a local file.
 * `fish_voices` only GETs a library and `fish_account` never leaves the
 * machine, so they sit under `network`/`read` and never prompt.
 * Noa's `network` kind is a READ that leaves the machine (auto-allowed in
 * `auto`); a POST that spends money is not that, so it goes behind `execute`
 * and the operator's approval gate.
 *
 * Ships OFF (`advanced`): a key is a secret and every call is billable, so a
 * fresh install must not start spending by accident.
 */
import { registerTool, tools as toolsKey, type Context, type Plugin } from '@noa/core';
import { Config, type FishAudioConfig } from './config.js';
import {
  ACCOUNT_PARAMETERS,
  fishAccount,
  fishSpeak,
  fishTranscribe,
  fishVoices,
  SPEAK_PARAMETERS,
  TRANSCRIBE_PARAMETERS,
  VOICES_PARAMETERS,
} from './tools.js';

const plugin: Plugin<FishAudioConfig> = {
  name: '@noa/plugin-fish-audio',
  description: 'Expressive Fish Audio speech, transcription and voice search via the Fish Audio API.',
  manifest: {
    title: 'Fish Audio 语音',
    description: 'Fish Audio API：带情绪与多角色的语音合成、音频转写、音色库检索。调用按 Fish 账户计费。',
    tier: 'advanced',
  },
  Config,
  inject: [toolsKey],
  apply: (ctx: Context, config: FishAudioConfig): void => {
    registerTool(
      ctx,
      {
        name: 'fish_speak',
        description: [
          'Speak text with Fish Audio into a local audio file — expressive emotions, multiple speakers, word pronunciations.',
          'Use for expressive or multi-speaker speech; plain read-aloud does not need a special tool here.',
          'For s3/drama-3 put cues like [happy] or [whispering] before the words; drama-3 also takes <whisper>…</whisper>.',
          'For dialogue pass 2–4 voice ids in speakers and mark turns with <|speaker:N|>.',
          'Returns a local file_path; use the QQ file tool to send it if the user should hear it. CALLS ARE BILLED.',
        ].join(' '),
        parameters: SPEAK_PARAMETERS,
        execute: (args) => fishSpeak(args, config),
        timeoutMs: 120_000,
      },
      'execute',
    );

    registerTool(
      ctx,
      {
        name: 'fish_transcribe',
        description: [
          'Transcribe a local audio file with Fish Audio: speaker turns, timestamps and optional SRT subtitles.',
          'file_path is required. Use this when the user supplies an audio file to transcribe;',
          'voice notes that arrive in chat are already transcribed by the host.',
          'CALLS ARE BILLED.',
        ].join(' '),
        parameters: TRANSCRIBE_PARAMETERS,
        execute: (args) => fishTranscribe(args, config),
        timeoutMs: 300_000,
      },
      'execute',
    );

    registerTool(
      ctx,
      {
        name: 'fish_voices',
        description: [
          'Search the Fish Audio community voice library, list your own voices, or get one by id.',
          'Search and get are free reads; no billing.',
        ].join(' '),
        parameters: VOICES_PARAMETERS,
        execute: (args) => fishVoices(args, config),
        timeoutMs: 30_000,
      },
      // Pure GET reads against Fish's /model endpoints: searching or fetching a
      // voice cannot change anything on this machine and costs nothing, so —
      // like the built-in web fetch tools — it is `network` (auto-allowed),
      // not `execute`. The billed POSTs above (speak/transcribe) do send data
      // and spend money, so they stay behind the approval gate.
      'network',
    );

    registerTool(
      ctx,
      {
        name: 'fish_account',
        description: [
          'Offline Fish Audio helpers: list the supported models, or estimate the cost of a synthesis/transcription job.',
          'Makes no paid request and reads no balance; estimates use published list prices.',
        ].join(' '),
        parameters: ACCOUNT_PARAMETERS,
        execute: (args) => fishAccount(args, config),
      },
      'read',
    );
  },
};

export default plugin;
export { plugin };
