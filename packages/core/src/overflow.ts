/**
 * Context-overflow detection on the run-failure path.
 *
 * The provider's overflow error reaches core as a thrown Error whose message
 * is the only carrier (`HTTP 400: …maximum context length…`). The wire
 * client's classifier (`@noa/ai` `failure.ts`) owns the full taxonomy; core
 * cannot import it — `ai` depends on core for types, so the reverse edge
 * would cycle. What core needs here is narrower: ONE predicate, "did the
 * endpoint just say the request is too big for its window?" — the
 * overflow-recovery trigger (DSH bypasses the threshold on exactly this).
 *
 * The markers are the same category words ZCode collects for its reactive
 * compact (`context_length_exceeded`, `prompt_too_long`, …). Matching reads
 * a bounded, lowercased slice and is only ever used to DECIDE, never echoed.
 */
import { errMessage } from './errors.js';

const OVERFLOW_MARKERS = [
  'context_length_exceeded',
  'context_window_exceeded',
  'context length exceeded',
  'context window',
  'model_context_window_exceeded',
  'prompt_too_long',
  'prompt is too long',
  'maximum context length',
  'max context length',
  'too many tokens',
  'exceeds the maximum',
  'request_too_large',
  'input_too_long',
] as const;

/**
 * Whether a failure message is the endpoint's "request exceeds the window".
 * @param err - the thrown failure (Error or anything else).
 * @returns true when a marker matches.
 */
export function isContextOverflow(err: unknown): boolean {
  return isContextOverflowMessage(errMessage(err));
}

/** The message-only form (the run loop already holds the string). */
export function isContextOverflowMessage(message: string): boolean {
  const haystack = message.toLowerCase();
  return OVERFLOW_MARKERS.some((m) => haystack.includes(m));
}
