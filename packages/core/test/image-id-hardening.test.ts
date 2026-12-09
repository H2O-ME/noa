/**
 * Image refs are read back from session logs, so their `id` is untrusted. A
 * forged `sha256:../../...` id must never be joined into an out-of-root path or
 * drive an out-of-root read before the digest check.
 */
import { describe, expect, it } from 'vitest';
import { imagePath, isSafeImageId, readImage } from '../src/image-store.js';
import type { ImageAttachmentRef } from '../src/images.js';

const ref = (id: string): ImageAttachmentRef => ({ id, mediaType: 'image/png', bytes: 1 });

describe('image id hardening', () => {
  it('accepts a real content digest id', () => {
    const id = `sha256:${'a'.repeat(64)}`;
    expect(isSafeImageId(id)).toBe(true);
    const p = imagePath(ref(id), '/tmp/noa-home');
    expect(typeof p).toBe('string');
    expect(p).toContain('images');
  });

  it.each([
    'sha256:../../../../etc/passwd',
    '../x',
    '/etc/passwd',
    'sha256:abc',
    `sha256:${'a'.repeat(65)}`,
    'sha256:' + 'g'.repeat(64),
    '',
  ])('rejects a non-digest / traversal id: %j', async (bad) => {
    expect(isSafeImageId(bad)).toBe(false);
    expect(imagePath(ref(bad), '/tmp/noa-home')).toBeUndefined();
    // readImage must refuse before any filesystem access (and never throw).
    await expect(readImage(ref(bad), '/tmp/noa-home')).resolves.toBeUndefined();
  });
});
