/**
 * Session ids name log files and derived spill directories. Generated ids are
 * safe segments; an id read back from a tampered/corrupt log header is not.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSafeSessionId } from '../src/ids.js';
import { Session } from '../src/session.js';

describe('session id validation', () => {
  it('accepts generated / UUID-shaped ids, rejects traversal and separators', () => {
    expect(isSafeSessionId('sess_abc123def456')).toBe(true);
    expect(isSafeSessionId('sess_550e8400e29b41d4a716446655440000')).toBe(true);
    for (const bad of ['..', '.', '../etc', '../../tmp/x', 'a/b', 'a\\b', 'C:x', '', 'x'.repeat(129)]) {
      expect(isSafeSessionId(bad)).toBe(false);
    }
  });

  it('Session.create refuses an unsafe id before writing a traversal file', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'noa-sess-id-'));
    await expect(Session.create(dir, '../../../../tmp/noa-evil-session')).rejects.toThrow(/unsafe session id/);
  });

  it('Session.open falls back to the filename id for a tampered header instead of throwing', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'noa-sess-open-'));
    const file = path.join(dir, 'sess_realtest01.jsonl');
    // A structurally valid v2 header whose id is a path traversal (tampered log).
    const header = { type: 'session', v: 2, id: '../../../../tmp/evil', createdAt: Date.now() };
    await writeFile(file, `${JSON.stringify(header)}\n`, 'utf8');

    const session = await Session.open(file);
    // The in-memory identity is the safe filename basename, not the traversal.
    const id = (session as unknown as { id: string }).id;
    expect(id).toBe('sess_realtest01');
  });
});
