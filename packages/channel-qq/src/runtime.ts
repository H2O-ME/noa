import { isSafeHttpUrl } from '@noa/core';
import { AccessTokenManager, QqApi, QqGateway, type CredentialSource, type FetchLike, type QqGatewayState, type RichSend, type SocketFactory } from './protocol.js';
import { InboundHandler, type InboundHandlerOptions } from './inbound.js';
import type { RemoteAnswer } from './peers.js';
import type { ReplySink } from './reply.js';
import { defaultSocketFactory } from './socket.js';
import { withDeadline } from './deadline.js';
import type { Peer, QqBotChannelStats, TurnInput } from './types.js';

/**
 * 把协议层装配成一个完整通道：WebSocket 事件 →（去重、被动窗口缓存）→
 * brain（agent 侧回调，运行方提供）→ REST 被动回复。
 *
 * 通道**不认识宿主**：它不是插件、也不注册任何工具。谁把它装起来、回复怎么落地，
 * 都是插件那一半的事（`plugin.ts`）；这里只管一条 WebSocket 通道的
 * 装配与启停，另外把「被动窗口里的最近一条 msg_id」与「BOT 是谁」这两件读数交出去。
 */

export interface QqBotChannelOptions {
  /**
   * Credentials, as a literal or a getter.
   *
   * The getter form is what makes this channel usable from a surface that lets
   * the operator EDIT the credentials while the process runs (`nova --web`'s
   * settings page). The plugin object has to stay stable — it already sits in
   * the roster's candidate list, and rebuilding it would change roster identity —
   * so the credentials are read at request time instead of captured here.
   */
  appId: CredentialSource;
  clientSecret: CredentialSource;
  /**
   * 收到一条群/单聊消息，返回回复文本（运行方的 agent 大脑）。
   *
   * The turn carries the message TEXT plus any IMAGES the operator attached —
   * resolved to durable references by this channel before the call, so the brain
   * receives something the kernel already knows how to send to a model.
   */
  brain: (turn: TurnInput, peer: Peer) => Promise<RemoteAnswer>;
  fetchFn?: FetchLike;
  socketFactory?: SocketFactory;
  /** 默认 GET https://api.sgroup.qq.com/gateway 取 wss 地址。 */
  gatewayUrl?: () => Promise<string>;
  log?: (line: string) => void;
  /**
   * Where replies go. The caller owns this because the passive-window rule and the
   * per-`msg_id` allowance must be shared with every other outbound path (see
   * `outbox.ts`); a transport that built its own sink here would be a second copy
   * of that ledger.
   */
  reply: ReplySink;
  /**
   * 入站旁路：见 `InboundHandlerOptions.remote`。
   *
   * 存在的理由是**死锁**：一轮对话是串行的，而一轮可能停在审批上等人回答；如果那句
   * 答复也要排队，它会永远排在自己所等的那一轮后面。所以遥控指令不进队列。
   */
  remote?: InboundHandlerOptions['remote'];
  /**
   * 新消息插进在跑的那一轮：见 `InboundHandlerOptions.interject`。
   *
   * 它取代了早先的 `interrupt` 座位（新消息打断在跑的那一轮）。区别是决定性的：打断会
   * 把一轮里已经发生的副作用留在原地却不再解释它们，而插话让话进得去、活儿接着干。
   * 要停下仍然有 `/stop`。
   */
  interject?: InboundHandlerOptions['interject'];
  /**
   * 语音转写座位：入站语音附件 → 文字。缺省 = 未配置转写，语音降级为一句说明。
   * 平台自带的 `asr_refer_text` 不走这里（免费、不用下载）。
   */
  transcribe?: InboundHandlerOptions['transcribe'];
  /** 入站图片落盘所在的 home（测试用）；缺省 = 进程 home。 */
  mediaHomedir?: string;
  /**
   * The home peer resolver for cron delivery (the most recent chat). The
   * plugin supplies it from its PeerTurns pool; absent means cron entries
   * without an explicit peerId cannot fire.
   */
  homePeer?: () => string | undefined;
  /**
   * The durable inbox (see `inbox.ts`): claimed before processing, one line
   * per message, attachments downloaded on receipt. Supplied by the plugin;
   * absent = memory-only dedup (tests, embedders).
   */
  inbox?: InboundHandlerOptions['inbox'];
}

export interface QqBotChannel {
  api: QqApi;
  start(): Promise<void>;
  /**
   * Shut the channel down. TERMINAL: this instance will not dial again, because a
   * re-enabled row builds a NEW channel (see `start`).
   */
  stop(): void;
  /**
   * Whether the platform has actually accepted this connection — i.e. `READY` or
   * `RESUMED` was seen. NOT "a socket opened": a dial that returned a socket and
   * never got a HELLO cannot deliver anything, and reporting it as running is how
   * a channel looked healthy while being deaf.
   */
  readonly running: boolean;
  /** The full state, for a settings page that wants to distinguish connecting from failed. */
  readonly state: QqGatewayState;
  /**
   * 设置页的连接读数：BOT 名称 + 本次运行的计数。异步是因为名称要真的去问一次网关
   * （`GET /users/@me`）；通道没拨过号时**不问**——那会拿一份没人用的凭据去换 token。
   */
  reading(): Promise<QqBotChannelReading>;
  /**
   * 主动往一个对端发一条。
   *
   * `msgId` 是**被动回复窗口**的凭据：平台的主动外发受严格限流，所以真正的落点是
   * 「回复最近一条入站消息」，而窗口的判定只有通道知道（`lastMsgIdOf`）。缺省即不等
   * 窗口的裸发——那多半会被平台拒，工具因此总是先取窗口再传进来。
   * @param peerId - `group:<id>` / `c2c:<id>`。
   * @param content - 文本。
   * @param msgId - 被动回复的 msg_id（缺省 = 不带窗口）。
   * @returns 每片消息的平台 id（媒体/分片各占一位）。
   */
  send(peerId: string, content: string, msgId?: string, rich?: RichSend): Promise<string[]>;
  /** 该对端被动回复窗口里的最近 msg_id（过期、或通道已停即 undefined）。 */
  lastMsgIdOf(peerId: string): string | undefined;
  /** 回应一次按钮互动（`PUT /interactions/{id}`）：3 秒内，一次性。 */
  interact(interactionId: string): Promise<void>;
  /**
   * Run one cron prompt on one peer (the scheduler's door): brain + reply
   * seat + held-answer path, all inside the inbound handler. Returns whether
   * the turn ran (false = channel closed).
   */
  fireCron(prompt: string, peerId: string): Promise<boolean>;
  /** The home peer (most recent chat) for cron delivery, or undefined. */
  homePeer(): string | undefined;
  /**
   * Typing indicator (Hermes `send_typing`): C2C-only input notify debounced
   * to ~50s; needs the peer's last msg_id. Decorative — failures never throw.
   */
  typing(peerId: string): void;
}

/** 设置页要的那一份连接读数（`QqBotChannel.reading`）：计数口径是**本次运行**。 */
export interface QqBotChannelReading extends QqBotChannelStats {
  /** 网关报出的 BOT 用户名；undefined = 通道没跑（没问过），null = 问过但取不到。 */
  botName?: string | null;
}

export function createQqBotChannel(options: QqBotChannelOptions): QqBotChannel {
  const fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const log = options.log ?? (() => undefined);
  const token = new AccessTokenManager(options.appId, options.clientSecret, fetchFn);
  const api = new QqApi(token, fetchFn, 'https://api.sgroup.qq.com', log);

  const resolveGatewayUrl =
    options.gatewayUrl ??
    (async (): Promise<string> => {
      const accessToken = await token.get();
      const body = await withDeadline(async (signal) => {
        const res = await fetchFn('https://api.sgroup.qq.com/gateway', {
          headers: { Authorization: `QQBot ${accessToken}` },
          signal,
        });
        // Inside the deadline, and without assuming JSON: a 200 with a non-JSON
        // body used to throw a parse error that read as a network failure.
        const parsed = (await res.json().catch(() => undefined)) as { url?: unknown } | undefined;
        return { status: res.status, ok: res.ok, parsed };
      }, 'gateway lookup');
      if (!body.ok || typeof body.parsed?.url !== 'string') {
        throw new Error(`qqbot: gateway lookup failed (${body.status})`);
      }
      return body.parsed.url;
    });

  /** Last typing-notify per peer (50s debounce, Hermes shape). */
  const typingSentAt = new Map<string, number>();
  /**
   * THE typing seat — one implementation shared by the inbound handler option
   * and the channel's public `typing()` (they used to be two copies of the
   * same debounce; a fix to one silently missed the other). Reads the last
   * msg_id through `inbound`, which is constructed below; the closure only
   * runs after construction, so the forward reference is safe.
   */
  const typingFor = (peerId: string): void => {
    if (!peerId.startsWith('c2c:')) return;
    const msgId = inbound.msgIdOf(peerId);
    if (msgId === undefined) return;
    const now = Date.now();
    if (now - (typingSentAt.get(peerId) ?? 0) < 50_000) return;
    typingSentAt.set(peerId, now);
    void api.sendTyping(peerId.slice(4), msgId).catch(() => undefined);
  };
  const inbound = new InboundHandler({
    brain: options.brain,
    // The caller supplies the outbound seam, because the window rule and the
    // per-message allowance are shared with every other outbound path.
    reply: options.reply,
    log,
    // Authenticated media fetch for inbound images: the QQ CDN returns non-200
    // without the `QQBot <token>` header, and an unsafe URL is refused before a
    // byte leaves the machine.
    fetchMedia: async (url) => {
      if (!isSafeHttpUrl(url)) {
        throw new Error(`qqbot: refusing media from an unsafe URL (${url.slice(0, 80)})`);
      }
      const accessToken = await token.get();
      return await withDeadline(async (signal) => {
        const res = await fetchFn(url, { headers: { Authorization: `QQBot ${accessToken}` }, signal });
        if (!res.ok) throw new Error(`media download failed (${res.status})`);
        if (res.bytes === undefined) throw new Error('media download unsupported by this transport');
        return await res.bytes();
      }, 'media download');
    },
    ...(options.remote !== undefined ? { remote: options.remote } : {}),
    interact: (interactionId) => api.respondInteraction(interactionId),
    ...(options.interject !== undefined ? { interject: options.interject } : {}),
    ...(options.transcribe !== undefined ? { transcribe: options.transcribe } : {}),
    ...(options.mediaHomedir !== undefined ? { mediaHomedir: options.mediaHomedir } : {}),
    ...(options.inbox !== undefined ? { inbox: options.inbox } : {}),
    // Typing indicator (Hermes `send_typing`): the handler calls it on receipt
    // and on turn start via the observer; one shared implementation
    // (`typingFor` above), failures swallowed by design.
    typing: typingFor,
  });

  const send = async (peerId: string, content: string, msgId?: string, rich?: RichSend): Promise<string[]> => {
    const sep = peerId.indexOf(':');
    const kind = peerId.slice(0, sep) === 'group' ? 'group' : 'c2c';
    const openid = peerId.slice(sep + 1);
    // 媒体先换 file_info（与场景绑定：单聊/群聊两套上传接口，见 `QqApi`），再走
    // 同一条发送分发。URL 媒体失败时降级为纯文本链接（Hermes：caption-as-text
    // 兜底）——正文不丢；本地文件失败没有链接可降级，语音先降级成文件再上抛。
    let effectiveRich = rich;
    if (rich?.file !== undefined) {
      try {
        const fileInfo = await api.uploadMedia(kind, openid, { fileType: rich.file.fileType, url: rich.file.url });
        effectiveRich = { fileInfo };
      } catch (err) {
        log(`qqbot: media upload failed for ${peerId}, sending the link as text: ${String(err)}`);
        const link = rich.file.url.length > 0 ? `[文件](${rich.file.url})` : '';
        const text = content.length > 0 ? `${content}\n${link}` : link;
        effectiveRich = undefined;
        const sentFallback = await sendDispatch(kind, openid, text, msgId, undefined);
        return sentFallback.map((m) => m.id);
      }
    }
    if (effectiveRich?.localFile !== undefined) {
      const local = effectiveRich.localFile;
      let fileInfo: string;
      try {
        fileInfo = await api.uploadLocal(kind, openid, { fileType: local.fileType, path: local.path });
      } catch (err) {
        // A voice upload can be refused for a container the platform will not
        // take as a bubble (Fish Audio's ogg is the live case). The audio is
        // still worth delivering, and a file attachment is the honest
        // degradation — throwing here would lose it entirely, and a text link
        // to a server-local path is useless to the person on the phone.
        if (local.fileType !== 3) throw err;
        log(`qqbot: voice upload failed for ${peerId}, retrying as a file: ${String(err)}`);
        fileInfo = await api.uploadLocal(kind, openid, { fileType: 4, path: local.path });
      }
      effectiveRich = { fileInfo };
    }
    const sent = await sendDispatch(kind, openid, content, msgId, effectiveRich);
    return sent.map((m) => m.id);
  };

  /** ONE send dispatch (c2c/group differ only by endpoint — see `QqApi`). */
  const sendDispatch = async (
    kind: 'c2c' | 'group',
    openid: string,
    content: string,
    msgId: string | undefined,
    rich: RichSend | undefined,
  ): Promise<Array<{ id: string }>> =>
    kind === 'group'
      ? await api.sendGroupMessage(openid, { content, ...(msgId !== undefined ? { msgId } : {}), ...(rich !== undefined ? { rich } : {}) })
      : await api.sendC2CMessage(openid, { content, ...(msgId !== undefined ? { msgId } : {}), ...(rich !== undefined ? { rich } : {}) });

  const interact = async (interactionId: string): Promise<void> => {
    await api.respondInteraction(interactionId);
  };

  const gateway = new QqGateway({
    appId: options.appId,
    token,
    resolveGatewayUrl,
    socketFactory: options.socketFactory ?? defaultSocketFactory,
    onDispatch: inbound.onDispatch,
    onLog: log,
  });

  // 幂等：设置页每保存一次凭据就会要求启动一次，而网关每次 `connect()` 都会新开一条
  // WebSocket。没有这道闸门，重复保存会叠出多条并行连接，同一条消息被投递多次。
  let started = false;
  /** Terminal latch: `stop()` ends this instance for good (see `start`). */
  let stopped = false;

  return {
    api,
    send,
    lastMsgIdOf: (peerId) => inbound.msgIdOf(peerId),
    interact,
    fireCron: (prompt, peerId) => inbound.fireCron(prompt, peerId),
    homePeer: () => options.homePeer?.(),
    typing: typingFor,
    reading: async () => ({ ...inbound.stats(), ...(started ? { botName: await api.botName() } : {}) }),
    start: async () => {
      // The gateway is terminal by design, so a "restart" here would report a
      // running channel with no connection. Refusing is the honest answer; the
      // plugin builds a NEW channel when its row is switched back on.
      if (stopped) {
        throw new Error('qqbot: this channel was stopped and cannot be restarted (a re-enabled row builds a new one)');
      }
      if (started) return;
      started = true;
      // `begin()` 而不是 `connect()`：首次拨号失败不是「启动失败」，而是交给网关
      // 自己的退避重连继续拨。否则一次瞬时的 DNS/TLS 抖动就会让通道永久静默。
      await gateway.begin();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      started = false;
      // Cancel queued work BEFORE the socket goes: a message that already reached
      // the queue must not start a turn afterwards.
      inbound.close();
      gateway.close();
    },
    get running() {
      return gateway.currentState === 'ready';
    },
    get state() {
      return stopped ? 'closed' : gateway.currentState;
    },
  };
}


