/**
 * `qq_send_file`：把本地文件发到**本会话所在的 QQ 对话**。
 *
 * 从 `plugin.ts` 拆出，因为它是另一件事：那边是这一行的装配与生命周期，这里只有
 * 「模型怎么把一张图发回给它正在服务的那个人」。
 *
 * 为什么需要它：模型说的话自己会回去（`PeerTurns.run` 返回答案、回复座位发出去），
 * 但**文件不会**——agent 刚产出的截图只有被上传才到得了对方，而没有这个工具时模型
 * 唯一的动作是 `bash`/`open`，那是把图打开在**桌面上**给一个拿着手机的人看。
 *
 * 目标不由模型指定：`path` 之外没有第二个参数，发到哪由「当前会话属于哪个 QQ 对话」
 * 决定（`sendFileToCurrentConversation`）。所以这不是回到「能对任意对端发消息」的旧
 * 工具——那种工具的问题（`peerId` 从没告诉过模型）在这里依然不存在。
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { registerTool, type Context } from '@noa/core';

export interface SendFileToolOptions {
  /** 实际发送：由插件接上 outbox（窗口规则、配额、回落都在那边）。 */
  send: (file: { path: string; caption?: string }) => Promise<string>;
  /** 本进程的工作区，用来判断这次读取是否越界。 */
  rootDir: () => string;
}

/** 一次路径解析的结果：绝对路径 + 它是否落在工作区内。 */
interface ResolvedPath {
  /** 解析后的绝对路径；`root` 为空时就是 `path.resolve` 对原样路径的结果。 */
  abs: string;
  /** 是否在工作区内（`root` 为空时恒为 false：没有工作区可越界，也就无从判定）。 */
  inside: boolean;
}

/**
 * 把模型给的路径按**工作区**解析，并判定是否越界。
 *
 * 抽成纯函数是因为权限判定与存在性检查必须用同一条规则。它们曾经各写各的：
 * `permissionFor` 按 `rootDir()` 解析，`execute` 却拿原样路径做 `existsSync`（相对
 * **进程 cwd** 解析）——cwd ≠ workspace 时，一个工作区内的相对路径被判成越界需要审批
 * （错的方向），同时又在本地「找不到」（直接不发）。两份解析一旦漂移，错法还是两个
 * 方向的，所以这里只留一份。
 * @param root - 工作区根目录（空串 = 装配没有工作区）。
 * @param raw - 模型给的路径，绝对或相对。
 * @returns 绝对路径与「是否在工作区内」。
 */
function resolveInWorkspace(root: string, raw: string): ResolvedPath {
  // root 为空时 `path.resolve('', raw)` 会把相对路径解析成进程 cwd 下的绝对路径——
  // 那不是「工作区内的路径」，而是一个凭空造出来的根。保持原样路径，越界判定如实为
  // false（与 `permissionFor` 从前的 `root.length > 0` 同一语义）。
  if (root.length === 0) return { abs: raw, inside: false };
  const abs = path.resolve(root, raw);
  return { abs, inside: abs === root || abs.startsWith(root + path.sep) };
}

/** 注册这一个工具（owner = 本插件 fiber，随行卸载一起消失）。 */
export function registerSendFileTool(ctx: Context, options: SendFileToolOptions): void {
  registerTool(
    ctx,
    {
      name: 'qq_send_file',
      description:
        'Send a LOCAL file (image/video/audio/document) to the QQ chat this conversation belongs to. Use this when the user asked to be sent a picture or file over QQ — do NOT use bash/open for that. Args: path (required, absolute or workspace-relative), caption (optional text shown with the file).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local file path, workspace-relative or absolute.' },
          caption: { type: 'string', description: 'Optional text sent together with the file.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      /** 工作区内的文件是 agent 自己产出的：读取免费；越界读取才过审批门。 */
      permissionFor(args: Record<string, unknown>) {
        const raw = typeof args['path'] === 'string' ? args['path'] : '';
        return resolveInWorkspace(options.rootDir(), raw).inside ? 'read' : 'read-external';
      },
      async execute(args: Record<string, unknown>) {
        const raw = typeof args['path'] === 'string' ? args['path'] : '';
        const caption = typeof args['caption'] === 'string' ? args['caption'] : '';
        if (raw.length === 0) return '没有给出文件路径，未发送。';
        // 检查与发送都用解析后的绝对路径：模型说的是**工作区里的**路径，而进程 cwd
        // 可以不是工作区（`noa --workspace`、或从别处起的服务）。直接把原样路径交给
        // `options.send` 还有第二个坏处——发送/上传那一侧会再按 cwd 解析一次。
        const resolved = resolveInWorkspace(options.rootDir(), raw);
        if (!existsSync(resolved.abs)) return `本地没有这个文件：${resolved.abs}（未发送）。`;
        return await options.send({ path: resolved.abs, caption });
      },
    },
    'read-external',
  );
}
