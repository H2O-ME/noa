/**
 * `noa send` — out-of-process proactive sending (Hermes `send.py` shape).
 *
 * The resident channel (`runtime.ts`) speaks through the outbox with its
 * budget + passive-window ledger; this door is the OPERATOR's standalone
 * sender, for scripts and one-off messages where no kernel is booted:
 * it mints its own token, uploads, sends, and reports the platform message
 * id — the only success evidence the platform gives.
 *
 * Credential source, in order: `--app-id`/`--secret` flags, then the
 * deployment config's QQ row (`plugins.entries` for `@noa/channel-qq`),
 * expanded through the same `{env:NAME}` rules a boot uses.
 *
 * Media (Hermes `send.py` mapping, kept identical):
 *  - `.jpg/.jpeg/.png/.webp/.gif` → image (1), `.mp4/.mov/.avi/.mkv/.webm/.3gp` → video (2),
 *    `.ogg/.opus` → voice (3), other audio → voice (3), everything else → file (4).
 *  - `--image/--video/--voice/--file` force the type.
 *  - LOCAL files go the chunked four-step upload (`uploadLocalFile`), exactly
 *    like the resident channel — a base64 inline upload caps at ~5MB on the
 *    platform, the chunked path is the one that works for real files.
 *  - Voice: QQ accepts SILK only for `file_type 3`. A `.silk` file passes; an
 *    `.ogg/.opus` is sent as-is (the platform accepts those for voice);
 *    anything else (mp3/wav/…) is REFUSED with the reason — transcoding
 *    needs a decoder this product does not ship, and pretending otherwise
 *    would send a file the platform rejects as a voice bubble.
 *  - Caption on a media bubble: QQ ignores `content` on `msg_type 7`, so the
 *    caption is sent as its OWN text message first (Hermes `send.py:241`),
 *    then the media. The media message carries no caption field.
 *
 * `--format markdown` sends `msg_type 2` with `[title](url)` blue links;
 * without it, plain `msg_type 0`. Media always rides `msg_type 7`.
 *
 * Exit codes: 0 sent (message id printed), 2 usage/config error, 1 send failure.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AccessTokenManager, QqApi } from '@noa/channel-qq';
import { errMessage } from '@noa/core';
import type { Config } from './config.js';
import { CHANNEL_ROW_ID } from './channel-row.js';

/** What `noa send` was asked to do, parsed. */
export interface SendRequest {
  readonly type: 'c2c' | 'group';
  readonly target: string;
  readonly content?: string;
  readonly contentFile?: string;
  readonly markdown: boolean;
  readonly media?: { readonly kind: 'image' | 'video' | 'voice' | 'file'; readonly path: string };
  readonly appId?: string;
  readonly secret?: string;
}

/** Parse `noa send` argv (everything after the `send` verb). */
export function parseSendArgs(argv: readonly string[]): SendRequest | { readonly error: string } {
  let type: 'c2c' | 'group' | undefined;
  let target: string | undefined;
  let content: string | undefined;
  let contentFile: string | undefined;
  let markdown = false;
  let media: SendRequest['media'];
  let appId: string | undefined;
  let secret: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const value = (): string | undefined => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return undefined;
      i += 1;
      return v;
    };
    switch (arg) {
      case '--type': {
        const v = value();
        if (v !== 'c2c' && v !== 'group') return { error: '--type 需要 c2c 或 group' };
        type = v;
        break;
      }
      case '--target': {
        const v = value();
        if (v === undefined) return { error: '--target 需要一个 openid' };
        target = v;
        break;
      }
      case '--content': {
        const v = value();
        if (v === undefined) return { error: '--content 需要文本' };
        content = v;
        break;
      }
      case '--content-file': {
        const v = value();
        if (v === undefined) return { error: '--content-file 需要一个路径' };
        contentFile = v;
        break;
      }
      case '--format': {
        const v = value();
        if (v !== 'markdown') return { error: '--format 只支持 markdown（缺省纯文本）' };
        markdown = true;
        break;
      }
      case '--app-id': {
        const v = value();
        if (v === undefined) return { error: '--app-id 需要值' };
        appId = v;
        break;
      }
      case '--secret': {
        const v = value();
        if (v === undefined) return { error: '--secret 需要值' };
        secret = v;
        break;
      }
      case '--image':
      case '--video':
      case '--voice':
      case '--file': {
        const v = value();
        if (v === undefined) return { error: `${arg} 需要一个路径` };
        media = { kind: arg.slice(2) as 'image' | 'video' | 'voice' | 'file', path: v };
        break;
      }
      default:
        return { error: `未知选项：${arg}` };
    }
  }
  if (type === undefined) return { error: '缺少 --type c2c|group' };
  if (target === undefined) return { error: '缺少 --target <openid>' };
  if (content === undefined && contentFile === undefined && media === undefined) {
    return { error: '缺少要发的内容（--content / --content-file / --image|--video|--voice|--file）' };
  }
  return {
    type,
    target,
    ...(content !== undefined ? { content } : {}),
    ...(contentFile !== undefined ? { contentFile } : {}),
    markdown,
    ...(media !== undefined ? { media } : {}),
    ...(appId !== undefined ? { appId } : {}),
    ...(secret !== undefined ? { secret } : {}),
  };
}

/** The QQ `file_type` for a media path (Hermes `send.py` mapping). */
export function mediaFileType(mediaPath: string, forced?: 'image' | 'video' | 'voice' | 'file'): 1 | 2 | 3 | 4 {
  if (forced === 'image') return 1;
  if (forced === 'video') return 2;
  if (forced === 'voice') return 3;
  if (forced === 'file') return 4;
  const ext = path.extname(mediaPath).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) return 1;
  if (['.mp4', '.mov', '.avi', '.mkv', '.webm', '.3gp'].includes(ext)) return 2;
  if (['.silk', '.ogg', '.opus', '.mp3', '.m2a', '.wav', '.m4a', '.flac'].includes(ext)) return 3;
  return 4;
}

/**
 * Voice preflight: QQ's voice bubble accepts SILK (and, in practice, ogg/opus
 * containers the platform transcodes). Anything else is refused HERE rather
 * than uploaded to be rejected — the honest answer the spec asks for.
 * @returns an error line, or undefined when the file may go.
 */
export function voiceRejection(mediaPath: string): string | undefined {
  const ext = path.extname(mediaPath).toLowerCase();
  if (ext === '.silk' || ext === '.ogg' || ext === '.opus') return undefined;
  return `语音只接受 silk（.silk）或 ogg/opus，收到的是 ${ext || '（无扩展名）'}：`
    + '请先转码为 silk 再发送；本产品不内置转码（mp3/wav → silk）。';
}

/**
 * Resolve credentials: flags win, else the config's QQ row.
 * @returns the pair, or an error line naming what to fill.
 */
export function resolveSendCredentials(
  req: SendRequest,
  config: Config,
): { appId: string; clientSecret: string } | { error: string } {
  const row = config.plugins?.entries?.find((e) => e.id === CHANNEL_ROW_ID);
  const rowConfig = (row?.config ?? {}) as { appId?: unknown; clientSecret?: unknown };
  const appId = req.appId ?? (typeof rowConfig.appId === 'string' && rowConfig.appId.length > 0 ? rowConfig.appId : undefined);
  const secret = req.secret ?? (typeof rowConfig.clientSecret === 'string' && rowConfig.clientSecret.length > 0 ? rowConfig.clientSecret : undefined);
  if (appId === undefined || secret === undefined) {
    return {
      error: '没有 QQ 凭据：请用 --app-id/--secret，或在 ~/.noa/config.json 的 '
        + '"@noa/channel-qq" 行里填 appId / clientSecret（可用 {env:NAME} 引用）。',
    };
  }
  return { appId, clientSecret: secret };
}

/**
 * Run one `noa send`. Returns the process exit code; the success line (with
 * the platform message id) goes to stdout, failures to stderr.
 * @param opts - argv (after `send`), the loaded config, and test seams.
 */
export async function runSend(opts: {
  argv: readonly string[];
  config: Config;
  /** Test seam: the API client factory (defaults to a real one). */
  makeApi?: (creds: { appId: string; clientSecret: string }) => QqApi;
  log?: (line: string) => void;
}): Promise<number> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const parsed = parseSendArgs(opts.argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    return 2;
  }
  const creds = resolveSendCredentials(parsed, opts.config);
  if ('error' in creds) {
    console.error(creds.error);
    return 2;
  }

  let text = parsed.content ?? '';
  if (parsed.contentFile !== undefined) {
    try {
      text = await readFile(parsed.contentFile, 'utf8');
    } catch (err) {
      console.error(`读不到 --content-file ${parsed.contentFile}：${errMessage(err)}`);
      return 2;
    }
  }

  // Voice is validated BEFORE any network call: a refusal here costs nothing.
  if (parsed.media !== undefined && mediaFileType(parsed.media.path, parsed.media.kind) === 3) {
    const rejection = voiceRejection(parsed.media.path);
    if (rejection !== undefined) {
      console.error(rejection);
      return 2;
    }
  }

  const api = opts.makeApi !== undefined
    ? opts.makeApi(creds)
    : new QqApi(
        new AccessTokenManager(creds.appId, creds.clientSecret, globalThis.fetch as never),
        globalThis.fetch as never,
      );

  try {
    // Caption first, as its own text message (QQ ignores `content` on msg_type 7).
    if (text.trim().length > 0) {
      const sent = parsed.markdown
        ? await api.sendMarkdown(parsed.type, parsed.target, text)
        : await api.sendText(parsed.type, parsed.target, text);
      for (const m of sent) log(`sent ${m.id}`);
    }
    if (parsed.media !== undefined) {
      const fileType = mediaFileType(parsed.media.path, parsed.media.kind);
      const fileInfo = await api.uploadLocal(parsed.type, parsed.target, { fileType, path: parsed.media.path });
      const sent = await api.sendMedia(parsed.type, parsed.target, fileInfo);
      for (const m of sent) log(`sent ${m.id}`);
    }
    return 0;
  } catch (err) {
    console.error(`发送失败：${errMessage(err)}`);
    return 1;
  }
}
