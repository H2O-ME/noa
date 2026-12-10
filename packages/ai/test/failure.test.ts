/**
 * The user-facing failure taxonomy.
 *
 * Two invariants are pinned: the classification order (body markers before
 * status), and that no upstream text ever reaches the sentence — the chat
 * copy is one of a fixed set, by construction.
 */
import { describe, expect, it } from 'vitest';
import { classifyProviderFailure, isContextOverflow } from '../src/failure.js';
import { HttpError, ProviderProtocolError } from '../src/retry.js';

describe('classifyProviderFailure', () => {
  it('names overflow and quota from the body before the status', () => {
    expect(classifyProviderFailure(new Error('context_length_exceeded: prompt too large')).kind)
      .toBe('context_overflow');
    expect(classifyProviderFailure(new HttpError(400, 'insufficient_quota')).kind).toBe('quota');
    expect(isContextOverflow(new Error('maximum context length is 8192'))).toBe(true);
    expect(isContextOverflow(new Error('boom'))).toBe(false);
  });

  it('splits the rest by status', () => {
    expect(classifyProviderFailure(new HttpError(401, 'no')).kind).toBe('auth');
    expect(classifyProviderFailure(new HttpError(403, 'no')).kind).toBe('auth');
    expect(classifyProviderFailure(new HttpError(402, 'no')).kind).toBe('quota');
    expect(classifyProviderFailure(new HttpError(404, 'no')).kind).toBe('model_not_found');
    expect(classifyProviderFailure(new HttpError(429, 'no')).kind).toBe('rate_limit');
    expect(classifyProviderFailure(new HttpError(503, 'no')).kind).toBe('network');
    expect(classifyProviderFailure(new HttpError(408, 'no')).kind).toBe('timeout');
  });

  it('recognizes our own errors and transport failures', () => {
    expect(classifyProviderFailure(new Error('model returned an empty completion after retries')).kind)
      .toBe('empty_completion');
    expect(classifyProviderFailure(new ProviderProtocolError('bad json')).kind).toBe('protocol');
    expect(classifyProviderFailure(new TypeError('fetch failed')).kind).toBe('network');
    expect(classifyProviderFailure(new Error('request timed out after 30s')).kind).toBe('timeout');
  });

  it('falls back to unknown with the generic sentence', () => {
    const out = classifyProviderFailure(new Error('something odd'));
    expect(out.kind).toBe('unknown');
    expect(out.sentence).toContain('请稍后重试');
  });

  it('never echoes upstream text into the sentence', () => {
    const secret = 'sk-secret-leak-12345';
    const out = classifyProviderFailure(new HttpError(401, `bad key ${secret}`));
    expect(out.sentence).not.toContain(secret);
    expect(out.sentence).not.toContain('bad key');
  });
});
