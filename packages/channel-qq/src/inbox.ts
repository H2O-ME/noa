/**
 * The QQ inbox: durable, append-only record of every inbound message.
 *
 * Hermes shape, ported: `adapter.py` persists dedup state
 * (`qqbot_seen_message_ids.json`, 24h window, atomic writes) so a WebSocket
 * Resume replay or a process restart never double-replies. Noa keeps that
 * discipline and extends it to a full inbox line per message:
 *
 *  - `~/.noa/cache/qqbot/inbox.jsonl` — one JSON line per inbound message,
 *    appended BEFORE any processing (the evidence of receipt survives a
 *    crash mid-turn);
 *  - `~/.noa/cache/qqbot/seen.json` — the dedup watermark (msg_id → first-seen
 *    epoch ms), persisted atomically so restarts keep the 24h window.
 *
 * Attachment bytes are downloaded IMMEDIATELY (the CDN URL expires quickly)
 * into `~/.noa/cache/qqbot/inbound/` and the local path rides the inbox line
 * — the same discipline Hermes applies in `_download_and_cache`. Images get
 * the kernel's content-addressed store via `admitImage` in the turn path;
 * every OTHER attachment (video/file/voice) lands here as a plain file so
 * the record is complete even when the model never reads it.
 *
 * Writes are serialized through one promise chain (two inbound messages must
 * not interleave a line) and the dedup file is written tmp+rename, so a
 * crash leaves either the old watermark or the new one, never a torn file.
 * A corrupt inbox/dedup file reads as empty-with-a-log-line, never a boot
 * failure: losing history is bad, dying over it is worse.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cacheRoot, errMessage } from '@noa/core';
import type { QqAttachment } from './types.js';

/** How long a seen msg_id suppresses a replay (Hermes: 24h). */
export const INBOX_DEDUPE_WINDOW_MS = 24 * 60 * 60_000;
/** Cap on retained dedup entries (Hermes: 1000; Noa keeps the larger bound). */
export const INBOX_DEDUPE_MAX = 4_096;

/** One attachment as recorded in the inbox line. */
export interface InboxAttachment {
  readonly kind: 'image' | 'voice' | 'other';
  readonly contentType?: string;
  readonly filename?: string;
  readonly size?: number;
  /** The local path the bytes were downloaded to, when the download succeeded. */
  readonly localPath?: string;
  /** Why the download did not happen/complete, in one line. */
  readonly downloadError?: string;
  /** QQ's free ASR text for a voice attachment, when the platform sent one. */
  readonly asrReferText?: string;
  /** The pre-converted WAV URL for a voice attachment, when sent. */
  readonly voiceWavUrl?: string;
}

/** One inbound message, as recorded. */
export interface InboxRecord {
  /** The platform message id (the dedup key). */
  readonly id: string;
  /** `c2c:<openid>` / `group:<openid>`. */
  readonly peerId: string;
  readonly kind: 'c2c' | 'group';
  /** Who sent it (`author.user_openid` / `author.member_openid`). */
  readonly actorId: string;
  readonly content: string;
  /** Epoch ms when the channel recorded it (receipt time, not platform time). */
  readonly receivedAt: number;
  readonly attachments: readonly InboxAttachment[];
  /** The turn that picked it up, once claimed (see `claimWatermark`). */
  readonly claimedAt?: number;
}

/** The dedup watermark document. */
interface SeenDocument {
  version: 1;
  /** msg_id → first-seen epoch ms. */
  seen: Record<string, number>;
}

export interface QqInboxOptions {
  /** Directory holding inbox.jsonl + seen.json; defaults under cacheRoot. */
  dir?: string;
  /** Clock seam for tests. */
  now?: () => number;
  log?: (line: string) => void;
}

/** The `~/.noa/cache/qqbot/` directory the inbox lives in. */
export function qqbotCacheDir(homedir?: string): string {
  return path.join(cacheRoot(homedir), 'qqbot');
}

export class QqInbox {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly logLine: (line: string) => void;
  private readonly seen = new Map<string, number>();
  /** Serializes appends + watermark writes (one writer, no interleaving). */
  private queue: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(opts: QqInboxOptions = {}) {
    this.dir = opts.dir ?? qqbotCacheDir();
    this.now = opts.now ?? (() => Date.now());
    this.logLine = opts.log ?? (() => undefined);
  }

  get inboxFile(): string {
    return path.join(this.dir, 'inbox.jsonl');
  }

  get seenFile(): string {
    return path.join(this.dir, 'seen.json');
  }

  /** The directory inbound attachment bytes are downloaded into. */
  get inboundDir(): string {
    return path.join(this.dir, 'inbound');
  }

  /** Load the watermark once; a corrupt file reads as empty with a log line. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.seenFile, 'utf8');
      const parsed = JSON.parse(raw) as { seen?: unknown };
      const seen = parsed.seen;
      if (typeof seen === 'object' && seen !== null && !Array.isArray(seen)) {
        const now = this.now();
        for (const [id, at] of Object.entries(seen as Record<string, unknown>)) {
          if (typeof at === 'number' && Number.isFinite(at) && now - at < INBOX_DEDUPE_WINDOW_MS) {
            this.seen.set(id, at);
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logLine(`qqbot inbox: dedup watermark unreadable, starting fresh: ${errMessage(err)}`);
      }
    }
  }

  /**
   * The atomic claim: true when this msg_id is NEW (and now recorded as
   * claimed), false when it was already claimed — in this process or a
   * previous one. The in-memory mark happens synchronously; the durable
   * write follows on the queue. A second claim of the same id in the same
   * tick still loses, which is the whole point: the inbox is the one door
   * and the claim is the lock.
   * @param msgId - the platform message id.
   * @returns true when newly claimed.
   */
  claim(msgId: string): boolean {
    const now = this.now();
    const seenAt = this.seen.get(msgId);
    if (seenAt !== undefined) {
      if (now - seenAt < INBOX_DEDUPE_WINDOW_MS) return false;
      this.seen.delete(msgId);
    }
    this.seen.set(msgId, now);
    if (this.seen.size > INBOX_DEDUPE_MAX) this.evict(now);
    this.queue = this.queue.then(() => this.persistSeen()).catch(() => undefined);
    return true;
  }

  /** Append one record line (serialized; never throws to the caller). */
  append(record: InboxRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    const write = this.queue.then(async () => {
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.inboxFile, line, 'utf8');
    });
    this.queue = write.catch(() => undefined);
    return write.catch((err: unknown) => {
      this.logLine(`qqbot inbox: append failed for ${record.id}: ${errMessage(err)}`);
    });
  }

  /**
   * Download one attachment's bytes to the inbound dir and return the record
   * fragment. The URL expires, so this runs as soon as the message lands —
   * before any turn processing. Failures are recorded, never thrown: the
   * message itself is still evidence and still gets its turn.
   */
  async downloadAttachment(
    att: QqAttachment,
    kind: InboxAttachment['kind'],
    fetchMedia: (url: string) => Promise<Uint8Array>,
  ): Promise<InboxAttachment> {
    const base: InboxAttachment = {
      kind,
      ...(att.content_type !== undefined ? { contentType: att.content_type } : {}),
      ...(att.filename !== undefined ? { filename: att.filename } : {}),
      ...(att.size !== undefined ? { size: att.size } : {}),
      ...(att.asr_refer_text !== undefined ? { asrReferText: att.asr_refer_text } : {}),
      ...(att.voice_wav_url !== undefined ? { voiceWavUrl: att.voice_wav_url } : {}),
    };
    const url = att.url;
    if (url === undefined || url.length === 0) return { ...base, downloadError: 'no url' };
    try {
      const bytes = await fetchMedia(url);
      await mkdir(this.inboundDir, { recursive: true });
      const name = safeName(att.filename ?? 'attachment');
      const localPath = path.join(this.inboundDir, `${this.now().toString(36)}-${name}`);
      await writeFile(localPath, bytes);
      return { ...base, localPath, size: bytes.byteLength };
    } catch (err) {
      return { ...base, downloadError: errMessage(err) };
    }
  }

  private evict(now: number): void {
    const cutoff = now - INBOX_DEDUPE_WINDOW_MS;
    for (const [id, at] of this.seen) {
      if (at <= cutoff) this.seen.delete(id);
    }
    while (this.seen.size > INBOX_DEDUPE_MAX) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  private async persistSeen(): Promise<void> {
    const doc: SeenDocument = { version: 1, seen: Object.fromEntries(this.seen) };
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.seenFile}.${String(process.pid)}.tmp`;
    await writeFile(tmp, `${JSON.stringify(doc)}\n`, 'utf8');
    await rename(tmp, this.seenFile);
  }
}

/** A filesystem-safe leaf name (no separators, no traversal). */
function safeName(raw: string): string {
  const leaf = path.basename(raw).replace(/[^\w.+-]+/gu, '_');
  return leaf.length > 0 && leaf !== '.' && leaf !== '..' ? leaf : 'attachment';
}
