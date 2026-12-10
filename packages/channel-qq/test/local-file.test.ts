/**
 * 本地文件的两个场景与两个解析。
 *
 * 这里钉两件真缺陷，它们都不会在单聊 + cwd==workspace 的开发机上显形：
 *
 *  - **群聊的本地文件**：分片上传四步全部按单聊路径 `/v2/users/{openid}/…` 写死，
 *    于是群里调 `qq_send_file` 是拿 `group_openid` 打单聊接口（`file_info` 又是场景
 *    绑定的），必然失败。所以上传与发送都必须按对端场景分开。
 *  - **工作区相对路径**：存在性检查曾经拿**原样路径**做 `existsSync`（相对进程 cwd
 *    解析），而权限判定按 `rootDir()` 解析。cwd ≠ workspace 时同一个路径「越界」
 *    同时「不存在」，文件永远发不出去。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Context, tools as toolsKey, type ToolDefinition, type ToolRegistry } from '@noa/core';
import { createQqBotChannel } from '../src/runtime.js';
import { registerSendFileTool } from '../src/send-file-tool.js';

function jsonResponse(status: number, body: unknown): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: status < 400, status, json: () => Promise.resolve(body) };
}

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** 一个真实存在的临时文件：分片上传要读它的字节。 */
function realFile(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'noa-qq-local-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  writeFileSync(file, 'local-bytes');
  return file;
}

interface Call {
  url: string;
  /** 只有 JSON 请求有 body；预签名 URL 的 PUT 是裸二进制。 */
  body: Record<string, unknown>;
  method?: string;
}

/** 请求体：JSON 请求解析成对象，二进制（分片 PUT）记成空对象。 */
function bodyOf(init: { body?: string | Uint8Array } | undefined): Record<string, unknown> {
  if (typeof init?.body !== 'string') return {};
  return JSON.parse(init.body) as Record<string, unknown>;
}

/**
 * 一个通道 + 一个记录每次 REST 调用的假 fetch。
 *
 * 上传四步的响应都按平台形状给：prepare 回 `upload_id` + 分片、part_finish 回 200、
 * merge（`/files`）回 `file_info`、消息接口回消息 id。
 */
function rig(opts: { failMerge?: (fileType: unknown) => boolean } = {}): {
  send: (peerId: string, rich: unknown) => Promise<string[]>;
  calls: Call[];
} {
  const calls: Call[] = [];
  const channel = createQqBotChannel({
    appId: 'app',
    clientSecret: 'secret',
    brain: () => Promise.resolve('unused'),
    fetchFn: async (url, init) => {
      const target = String(url);
      const call: Call = {
        url: target,
        body: bodyOf(init),
        ...(init?.method !== undefined ? { method: init.method } : {}),
      };
      calls.push(call);
      if (target.includes('/getAppAccessToken')) return jsonResponse(200, { access_token: 't', expires_in: 7200 });
      if (target.includes('/gateway')) return jsonResponse(200, { url: 'wss://gateway.test' });
      if (target.includes('/upload_prepare')) {
        return jsonResponse(200, {
          upload_id: 'up-1',
          parts: [{ index: 1, presigned_url: 'https://cdn.test/part_1', block_size: 10_485_760 }],
        });
      }
      // 预签名 URL 的裸 PUT：签名在 URL 里，不带鉴权头。
      if (target === 'https://cdn.test/part_1') return jsonResponse(200, {});
      if (target.includes('/upload_part_finish')) return jsonResponse(200, {});
      if (target.endsWith('/files')) {
        // The merge is where the platform finally commits to a container, so it
        // is the realistic place a declared voice type is refused after a
        // successful prepare.
        if (opts.failMerge?.(call.body['file_type']) === true) {
          return jsonResponse(400, { message: 'unsupported media container' });
        }
        return jsonResponse(200, { file_info: 'FILE_INFO' });
      }
      return jsonResponse(200, { id: `out-${calls.length}` });
    },
    socketFactory: async () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onClose: () => undefined }),
    log: () => undefined,
  });
  return {
    calls,
    send: (peerId, rich) => channel.send(peerId, '看图', 'IN1', rich as never),
  };
}

describe('local file upload follows the conversation kind', () => {
  it('uploads a group local file through /v2/groups/ and sends it as a group message', async () => {
    const file = realFile('shot.png');
    const { send, calls } = rig();

    await send('group:G1', { localFile: { fileType: 1, path: file } });

    const uploads = calls.filter((call) => call.url.includes('/upload'));
    // 四步全部落在群接口上；任何一条走了 /v2/users/ 都是把 group_openid 打去单聊。
    expect(uploads.map((call) => call.url)).toEqual([
      'https://api.sgroup.qq.com/v2/groups/G1/upload_prepare',
      'https://api.sgroup.qq.com/v2/groups/G1/upload_part_finish',
    ]);
    // 合并（`/files`）与发送也必须是同一场景。
    expect(calls.some((call) => call.url.endsWith('/v2/groups/G1/files'))).toBe(true);
    // 配文单独先发（QQ 的 msg_type 7 只渲染 media，配文骑在气泡上会被平台丢弃），
    // 媒体条裸发。
    const messages = calls.filter((call) => call.url.includes('/messages'));
    expect(messages.map((call) => call.url)).toEqual([
      'https://api.sgroup.qq.com/v2/groups/G1/messages',
      'https://api.sgroup.qq.com/v2/groups/G1/messages',
    ]);
    expect(messages[0]?.body['msg_type']).toBe(0);
    expect(messages[0]?.body['content']).toBe('看图');
    expect(messages[1]?.body['msg_type']).toBe(7);
    expect(messages[1]?.body['media']).toEqual({ file_info: 'FILE_INFO' });
    expect(messages[1]?.body['content']).toBeUndefined();
  });

  it('still uploads a c2c local file through /v2/users/ and sends it as a c2c message', async () => {
    const file = realFile('shot.png');
    const { send, calls } = rig();

    await send('c2c:U1', { localFile: { fileType: 1, path: file } });

    expect(calls.some((call) => call.url.includes('/v2/users/U1/upload_prepare'))).toBe(true);
    expect(calls.some((call) => call.url.includes('/v2/users/U1/upload_part_finish'))).toBe(true);
    expect(calls.some((call) => call.url.includes('/v2/groups/'))).toBe(false);
    const message = calls.find((call) => call.url.includes('/messages'));
    expect(message?.url).toContain('/v2/users/U1/messages');
  });

  it('retries a rejected voice upload as a FILE instead of losing the audio', async () => {
    // Fish Audio's ogg is the live case: audio the platform may refuse as a
    // bubble. A thrown error would lose the file, and a text link to a
    // server-local path is useless to the person on the phone — so the retry is
    // a plain file attachment. The refusal is at MERGE: the prepare step
    // already has its own as-file retry (`upload.ts`), so this pins the second
    // layer, for a type the platform accepted at prepare and refused at commit.
    const file = realFile('speech.ogg');
    const { send, calls } = rig({ failMerge: (fileType) => fileType === 3 });

    await send('c2c:U1', { localFile: { fileType: 3, path: file } });

    const prepares = calls.filter((call) => call.url.includes('/upload_prepare'));
    expect(prepares.map((call) => call.body['file_type'])).toEqual([3, 4]);
    const media = calls.find((call) => call.url.includes('/messages') && call.body['msg_type'] === 7);
    expect(media?.body['media']).toEqual({ file_info: 'FILE_INFO' });
  });

  it('does not retry a non-voice upload that failed', async () => {
    const file = realFile('shot.png');
    const { send, calls } = rig({ failMerge: () => true });

    await expect(send('c2c:U1', { localFile: { fileType: 1, path: file } })).rejects.toThrow();
    // One prepare, no second container: an image is not audio.
    expect(calls.filter((call) => call.url.includes('/upload_prepare'))).toHaveLength(1);
  });
});

/* ── qq_send_file 的路径解析 ─────────────────────────────────────────────── */

/** 最小工具注册表（与 `plugin.test.ts` 同形）。 */
function fakeTools(): ToolRegistry & { tool(name: string): ToolDefinition | undefined } {
  const entries = new Map<string, ToolDefinition>();
  return {
    all: () => [...entries.values()],
    entries: () => [...entries.values()].map((tool) => ({ tool, permission: 'read' as const, owner: 'qqbot' })),
    find: (name) => entries.get(name),
    permissionFor: async (name) => (entries.has(name) ? 'read' : undefined),
    register: (tool) => {
      entries.set(tool.name, tool);
      return () => entries.delete(tool.name);
    },
    tool: (name) => entries.get(name),
  };
}

/** 装一个 `qq_send_file`，返回工具本体与它记录下来的发送参数。 */
function mountTool(rootDir: () => string): {
  tool: ToolDefinition;
  sent: Array<{ path: string; caption?: string }>;
} {
  const sent: Array<{ path: string; caption?: string }> = [];
  const tools = fakeTools();
  const root = Context.createRoot({ log: () => undefined });
  root.provide(toolsKey, tools);
  registerSendFileTool(root, {
    send: async (file) => {
      sent.push(file);
      return 'sent';
    },
    rootDir,
  });
  const tool = tools.tool('qq_send_file');
  if (tool === undefined) throw new Error('qq_send_file was not registered');
  return { tool, sent };
}

describe('qq_send_file resolves paths against the workspace, not the process cwd', () => {
  it('finds a workspace-relative file and hands the absolute path to the sender', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'noa-qq-ws-'));
    tempDirs.push(workspace);
    writeFileSync(path.join(workspace, 'shot.png'), 'png');
    // 测试进程的 cwd 是仓库根目录，与这个工作区不同——这正是缺陷显形的条件。
    expect(path.resolve(workspace)).not.toBe(process.cwd());

    const { tool, sent } = mountTool(() => workspace);
    const answer = await tool.execute({ path: 'shot.png' }, {} as never);

    expect(answer).toBe('sent');
    expect(sent).toEqual([{ path: path.join(workspace, 'shot.png'), caption: '' }]);
  });

  it('reports the resolved path when the file really is missing', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'noa-qq-ws-'));
    tempDirs.push(workspace);
    const { tool, sent } = mountTool(() => workspace);

    const answer = await tool.execute({ path: 'nope.png' }, {} as never);

    // 报的是工作区里的绝对路径：模型说的就是那里，报 cwd 下的路径只会误导它。
    expect(answer).toContain(path.join(workspace, 'nope.png'));
    expect(sent).toEqual([]);
  });

  it('classifies a workspace-relative path as read and an escape as read-external', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'noa-qq-ws-'));
    tempDirs.push(workspace);
    const { tool } = mountTool(() => workspace);

    await expect(Promise.resolve(tool.permissionFor?.({ path: 'shot.png' }))).resolves.toBe('read');
    await expect(Promise.resolve(tool.permissionFor?.({ path: '../outside.png' }))).resolves.toBe('read-external');
    // 绝对路径落在工作区内同样免费；空路径按缺省走越界那档，与「没有工作区」一致。
    await expect(Promise.resolve(tool.permissionFor?.({ path: path.join(workspace, 'shot.png') }))).resolves.toBe('read');
  });

  it('does not manufacture a workspace root when the assembly has none', async () => {
    // rootDir 为空（装配没有工作区）时不能 `path.resolve('', raw)`——那会把相对路径
    // 拼成进程 cwd 下的绝对路径，凭空造出一个根。此时如实按越界处理，路径保持原样。
    const { tool } = mountTool(() => '');
    await expect(Promise.resolve(tool.permissionFor?.({ path: 'shot.png' }))).resolves.toBe('read-external');
  });
});
