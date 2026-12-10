/**
 * The durable inbox: claim-before-process, one line per message, attachments
 * downloaded on receipt.
 *
 * The invariants worth pinning are the restart ones: a claim made by a dead
 * process must still dedupe in the next, and an attachment's local copy must
 * exist (with the platform's ASR text alongside) before the turn runs.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { QqInbox } from '../src/inbox.js';
import type { QqAttachment } from '../src/types.js';

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function freshDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'noa-inbox-'));
  dirs.push(dir);
  return dir;
}

/** Drain the inbox's serialized write queue by appending a probe record. */
async function flush(inbox: QqInbox): Promise<void> {
  await inbox.append({ id: '__probe__', peerId: 'c2c:x', kind: 'c2c', actorId: 'x', content: '', receivedAt: 0, attachments: [] });
}

describe('QqInbox claim', () => {
  it('claims once in-process and survives a restart', async () => {
    const dir = await freshDir();
    const first = new QqInbox({ dir });
    await first.load();
    expect(first.claim('m1')).toBe(true);
    expect(first.claim('m1')).toBe(false);
    await flush(first);

    const second = new QqInbox({ dir });
    await second.load();
    expect(second.claim('m1')).toBe(false);
    expect(second.claim('m2')).toBe(true);
  });

  it('re-claims after the 24h window passes', async () => {
    const dir = await freshDir();
    let now = 1_000_000;
    const inbox = new QqInbox({ dir, now: () => now });
    await inbox.load();
    expect(inbox.claim('m1')).toBe(true);
    now += 24 * 60 * 60_000 + 1;
    expect(inbox.claim('m1')).toBe(true);
  });

  it('tolerates a corrupt watermark by starting fresh', async () => {
    const dir = await freshDir();
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(dir, 'seen.json'), '{broken', 'utf8');
    const logs: string[] = [];
    const inbox = new QqInbox({ dir, log: (line) => logs.push(line) });
    await inbox.load();
    expect(logs.some((line) => line.includes('watermark unreadable'))).toBe(true);
    expect(inbox.claim('m1')).toBe(true);
  });
});

describe('QqInbox append + downloadAttachment', () => {
  it('appends one JSON line per record', async () => {
    const dir = await freshDir();
    const inbox = new QqInbox({ dir });
    await inbox.load();
    await inbox.append({
      id: 'm9', peerId: 'c2c:U1', kind: 'c2c', actorId: 'U1', content: '你好', receivedAt: 42, attachments: [],
    });
    const lines = (await readFile(inbox.inboxFile, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 'm9', content: '你好' });
  });

  it('downloads immediately and keeps ASR text + wav url', async () => {
    const dir = await freshDir();
    const inbox = new QqInbox({ dir });
    const att: QqAttachment = {
      content_type: 'voice',
      url: 'https://cdn.test/v.silk',
      filename: 'v.silk',
      asr_refer_text: '转写文本',
      voice_wav_url: 'https://cdn.test/v.wav',
    };
    const out = await inbox.downloadAttachment(att, 'voice', async () => new Uint8Array([1, 2, 3]));
    expect(out.kind).toBe('voice');
    expect(out.asrReferText).toBe('转写文本');
    expect(out.voiceWavUrl).toBe('https://cdn.test/v.wav');
    expect(out.localPath).toBeDefined();
    expect(existsSync(out.localPath!)).toBe(true);
    expect(out.size).toBe(3);
  });

  it('records failures instead of throwing', async () => {
    const dir = await freshDir();
    const inbox = new QqInbox({ dir });
    const noUrl = await inbox.downloadAttachment({ filename: 'x.png' }, 'image', async () => new Uint8Array());
    expect(noUrl.downloadError).toBe('no url');
    const failed = await inbox.downloadAttachment(
      { url: 'https://cdn.test/x.png', filename: 'x.png' },
      'image',
      async () => { throw new Error('cdn down'); },
    );
    expect(failed.downloadError).toContain('cdn down');
    expect(failed.localPath).toBeUndefined();
  });
});
