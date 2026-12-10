/**
 * 入站消息的处理：一条网关事件 →（去重、被动窗口记账）→ brain → 被动回复。
 *
 * 从 `runtime.ts` 拆出，因为它是另一个问题：`runtime.ts` 讲**通道怎么装配起来**
 * （凭据、网关、插件、启停生命周期），这里讲**收到一条消息之后做什么**（哪些算重复、
 * 回复窗口还在不在、串行执行、失败怎么回话）。后者全是纯逻辑 + 注入的发送函数，可以
 * 单独驱动一条假事件来测，而不必装配整个通道。
 */
import { errMessage, type ImageAttachmentRef } from '@noa/core';
import { classifyProviderFailure } from '@noa/ai';
import { parseInbound, type Peer, type QqAttachment, type QqBotChannelStats, type TurnInput } from './types.js';
import { parseInteraction } from './interact.js';
import { classifyAttachment, resolveInboundImages, resolveInboundVoice } from './media-inbound.js';
import { QqInbox, type InboxRecord } from './inbox.js';
import type { QqGatewayOptions } from './protocol.js';
import type { RemoteAnswer } from './peers.js';
import { sendReply, type ReplySink } from './reply.js';

/** 被动回复窗口（略短于官方上限，留出网络余量）：群 5 分钟、单聊 60 分钟。 */
const GROUP_WINDOW_MS = 4.5 * 60_000;
/**
 * The failure line a peer sees, from the one classifier (`@noa/ai` failure.ts):
 * quota/auth/overflow get their actionable sentence; anything unclassifiable
 * keeps the old generic line. The upstream body NEVER crosses into the chat —
 * the classifier returns fixed sentences only.
 */
function failureSentence(err: unknown): string {
  const classified = classifyProviderFailure(err);
  return classified.kind === 'unknown' ? '（处理消息时出错，请稍后重试）' : `（${classified.sentence}）`;
}
const C2C_WINDOW_MS = 55 * 60_000;
/**
 * 事件去重的 TTL 与容量上限。
 *
 * The TTL is the correction: a plain capacity-bounded Set never expired, so a
 * `msg_id` reused hours later was still treated as a duplicate and the message
 * was silently dropped. A window bounds memory AND forgets, which is what
 * "already seen" should mean.
 *
 * 但「有窗口」不等于「随便取一个窗口」。TTL 必须**至少覆盖最长的被动回复窗口**，
 * 这条是从窗口本身推出来的：一个 `msg_id` 只在它自己的窗口内有意义，平台的重复推送
 * （重连后的重放）也只会发生在那里。TTL 比窗口短，重放的那条就会被当成新消息——
 * **再跑一整轮**：重复的 token 花费，以及重复的副作用（bash 再跑一遍、文件再写一遍）。
 *
 * 原先取 5 分钟，比单聊窗口（55 分钟）短了 50 分钟，正好落在这条路上。所以现在由
 * 窗口推导，而不是各写一个数：两个数从此不可能再漂开。
 */
const DEDUPE_TTL_MS = Math.max(GROUP_WINDOW_MS, C2C_WINDOW_MS);
/**
 * 容量上限：TTL 拉长到 55 分钟后，1000 条在繁忙时段会被填满，而淘汰是**丢最旧的**——
 * 那恰好是还在自己窗口里的那批 id，等于把上面那条 TTL 又缩短回去。4096 与
 * `protocol.ts` 的 `SEQ_CAP` 同量级（同样按最长窗口保留），内存代价是几千个小字符串。
 */
const DEDUPE_CAP = 4_096;

/** 一条有附件但没有可读内容（图片下载全失败等）的消息的答复。 */
const NOTHING_READABLE_LINE = '（收到了消息，但里面没有我能读到的东西）';

/**
 * 补发寄存结论时加在前面的一行。
 *
 * 读者拿到的是一条**迟到的**答复，而它长得和及时答复一模一样——不说明的话，人只会
 * 觉得机器人突然答非所问。这一行让迟到本身成为内容的一部分。
 */
const HELD_ANSWER_PREFIX = '（上一轮的结论，当时没发出去）';

/**
 * 每个对端最多寄存几条结论。
 *
 * 实际上到不了 2：平台只允许回复**最近一条**入站消息，所以下一条消息一到，窗口就是新
 * 的，寄存的那条立刻被补发掉。上限只是防「补发本身也失败」时的无界增长——那时新的会
 * 挤掉最旧的，并且记一行日志，而不是安静地吃掉一条。
 */
const HELD_ANSWER_CAP = 4;

/**
 * 一次要跑的入站轮次：文本 + 原始附件。
 *
 * Attachments stay RAW here on purpose: resolving an image is a network round trip,
 * and this type is built on the synchronous gateway callback path. `deliver`
 * resolves them once the message is off that path.
 */
interface PendingTurn {
  readonly text: string;
  readonly attachments?: readonly QqAttachment[];
}


export interface InboundHandlerOptions {
  /** 回复文本的生产者（运行方的 agent 大脑）；富样式随回答一起走。 */
  brain: (turn: TurnInput, peer: Peer) => Promise<RemoteAnswer>;
  /** 回复的落地方式。 */
  reply: ReplySink;
  log: (line: string) => void;
  /**
   * 取一件入站媒体的字节（QQ CDN 需要 `QQBot <token>` 鉴权头，所以由通道注入）。
   * 缺省 = 本通道不处理入站图片：有附件时只当纯文本消息走。
   */
  fetchMedia?: (url: string) => Promise<Uint8Array>;
  /**
   * 入站图片落盘所在的 home（默认进程 home）。存在的理由是测试要把它指到临时目录，
   * 免得往操作者真实的 `~/.noa/cache/images` 里写东西。
   */
  mediaHomedir?: string;
  /**
   * 语音转写：把一段音频字节变成文字。缺省 = 未配置转写，语音消息降级为
   * 「收到一条语音，未配置转写」。平台自带的 `asr_refer_text` 不需要它。
   */
  transcribe?: (bytes: Uint8Array, hints: { mediaType?: string; filename?: string }) => Promise<string>;
  /**
   * 抢先一步的入站旁路：`claim` 同步判定「这行是遥控指令」，`handle` 异步执行并
   * 返回要发回去的文本。
   *
   * **必须在串行队列之外**，这是它存在的全部理由：一轮 QQ 对话是串行的，而一轮可能
   * 停在审批上等人回答——如果「答复」也要排队，它会永远排在自己等的那一轮后面，
   * 形成死锁。所以遥控指令走旁路，不进队列。
   *
   * `claim` 刻意**同步**：判定「是不是指令」是纯解析，若让它变成异步，两条紧挨着的
   * 普通消息会因为 IO 抖动而改变先后顺序。
   */
  remote?: {
    claim: (text: string, peer: Peer) => boolean;
    handle: (text: string, peer: Peer) => Promise<RemoteAnswer | string | undefined>;
  };
  /**
   * 回应一次按钮互动（`PUT /interactions/{id}`）。缺省不回应：按钮一直在转圈的
   * 体验比报错更糟，所以通道装配时必须给上（`api.respondInteraction`）。
   */
  interact?: (interactionId: string) => Promise<void>;
  /**
   * 把这条消息**插进正在跑的那一轮**（有则返回 true）。
   *
   * 一条新消息是**新的意图**，而它不该等上一轮跑完：排队等于让人对着手机等一个自己
   * 已经改主意的问题。但它也不该把上一轮**打断**——一轮里可能已经跑过 bash、写过
   * 文件，打断等于把已经发生的副作用留在原地却不再解释它们。插话是第三条路，也是唯一
   * 一个既不失礼也不丢工作的：话进得去，活儿接着干。真要立刻停下，`/stop` 是点名的
   * 那条路。
   *
   * **必须是同步的**：判定「有没有在跑」和把消息放进模型下一次一定读到的地方，中间
   * 不能有挂起点（理由见 `AgentSession.interject`）。所以这个座位只做一件事，附件
   * 解析在它之前就做完了。
   */
  interject?: (turn: TurnInput, peer: Peer) => boolean;
  /**
   * Deliver one cron answer to a peer (the scheduler's sink).
   *
   * Runs the prompt through `brain` (the same door a chat message uses) and
   * sends the result through the reply seat with this peer's live passive
   * window; when the window is closed the answer is HELD for the peer's next
   * message, exactly like a long chat turn's conclusion. Returns whether the
   * turn ran at all (false = the channel is closed / no peer).
   *
   * Exposed on the handler (not the channel) because the hold/flush
   * machinery lives here — a cron sink that bypassed it would drop answers
   * the window had already closed on.
   */
  cronFire?: (prompt: string, peerId: string) => Promise<boolean>;
  /**
   * The durable inbox: every inbound message is claimed (persisted dedup
   * watermark) and appended to `inbox.jsonl` BEFORE processing, and every
   * attachment byte is downloaded immediately (the CDN URL expires) with
   * its local path recorded. Absent = memory-only dedup (tests, embedders).
   */
  inbox?: QqInbox;
  /**
   * Typing indicator seat (Hermes `send_typing`): a C2C input-notify that
   * shows "对方正在输入…" for 60s, debounced to ~50s. The channel supplies
   * it because it owns the token and the last msg_id; absent = no typing.
   */
  typing?: (peerId: string) => void;
}

/** 入站事件的处理器：网关把每条 dispatch 交给它。 */
export class InboundHandler {
  /** 每个对端最近一条入站 msg_id 与落库时间（被动窗口）。 */
  private readonly passive = new Map<string, { msgId: string; at: number }>();
  /** msg_id → 首次见到的时间戳（TTL 去重；见 `DEDUPE_TTL_MS`）。 */
  private readonly dedupe = new Map<string, number>();
  /**
   * 发不出去的**结论**，按对端寄存，等这个对端下一条消息把被动窗口带回来再补发。
   *
   * 这是「长任务在群里答不出来」的正面解法。平台的规则是硬约束：外发只能回复**最近一条**
   * 入站消息，而那个窗口有期限（群 4.5 分钟、单聊 55 分钟）。一轮跑得比窗口长，结论就
   * 没有任何合法的出口——原先的结局是**丢掉**，只在服务器日志里留一行「not sent」，而
   * 那个握着手机的人以为机器人死了。
   *
   * 寄存把「丢掉」换成「迟到」：下一条消息（哪怕只是一句「还在吗」）一到，窗口就是新的，
   * 结论随它一起发出去，再回答这条新消息。代价是读者会看到一条带说明的迟到答复，而那比
   * 永远收不到好。
   */
  private readonly held = new Map<string, RemoteAnswer[]>();
  /** 本次运行的收发计数（口径见 `QqBotChannelStats`）：进程内存，重启归零。 */
  private received = 0;
  private replied = 0;
  private lastReceivedAt: number | undefined;
  /** 全局串行：低流量场景下避免并发 brain 调用竞争共享 client 会话亲和。 */
  private queue: Promise<void> = Promise.resolve();
  /**
   * Terminal shutdown latch.
   *
   * A channel that has been switched off must stop doing things: no new message
   * may start a turn, and nothing already queued may go on to reach the model or
   * the platform. Without this the serial queue kept draining after `stop()` — a
   * released turn still answered, and the message behind it ran a whole fresh
   * turn — so the row that was switched off kept operating the machine.
   *
   * Work already INSIDE `brain` is not killed here: cancelling that belongs to
   * whoever owns the session (`PeerTurns.dispose` aborts its peers), and the
   * channel must not pretend to a cancellation it cannot perform.
   */
  private closed = false;

  constructor(private readonly options: InboundHandlerOptions) {}

  /** Whether this handler has been shut down (terminal). */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Shut down for good: refuse new work, drop the queues and the passive windows,
   * and make every in-flight continuation stop before its next side effect.
   *
   * The windows are cleared because they are the CREDENTIALS to send on this
   * channel's behalf: a stopped channel must not be able to hand anybody a
   * still-valid `msg_id`. Queued text is dropped rather than run — the turn it
   * would have started has no channel to answer on, and running it anyway would
   * execute tools on behalf of a channel that is supposed to be gone.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.passive.clear();
    this.dedupe.clear();
    // 寄存的结论也丢掉：一个已经关掉的通道没有任何窗口可以补发，而留着它们只是让一个
    // 没有 fiber 的对象继续持有内容。
    this.held.clear();
    this.queue = Promise.resolve();
  }

  /** 本次运行的收发计数（重启归零，不是历史累计）。 */
  stats(): QqBotChannelStats {
    const { received, replied, lastReceivedAt } = this;
    return { received, replied, ...(lastReceivedAt !== undefined ? { lastReceivedAt } : {}) };
  }

  /**
   * 该对端的被动回复窗口是否还开着，开着就给出可用的 msg_id。
   *
   * 平台只允许「回复最近一条入站消息」这种主动外发；窗口过期后发送只能
   * 老实失败，而不是发一条注定被拒的请求。
   * @param peerId - `group:<id>` / `c2c:<id>`。
   * @returns 可用的 msg_id，或 undefined。
   */
  msgIdOf(peerId: string): string | undefined {
    if (this.closed) return undefined;
    const hit = this.passive.get(peerId);
    if (hit === undefined) return undefined;
    const window = peerId.startsWith('group:') ? GROUP_WINDOW_MS : C2C_WINDOW_MS;
    if (Date.now() - hit.at > window) return undefined;
    return hit.msgId;
  }

  /** 网关 dispatch 的入口（与 `QqGatewayOptions.onDispatch` 同形）。 */
  readonly onDispatch: QqGatewayOptions['onDispatch'] = (event) => {
    if (this.closed) return;
    // 按钮互动先于消息事件：指令按钮平台会另发一条消息，回调按钮只在这里出现。
    const interaction = parseInteraction(event.t, event.d);
    if (interaction !== undefined) {
      void this.runInteraction(interaction);
      return;
    }
    const inbound = parseInbound(event.t, event.d);
    if (inbound === undefined) return;
    const { peer, message } = inbound;
    // 原子认领在一切处理之前（Hermes 的持久去重）：平台会重复推送同一 msg_id
    // （Resume 重放、重连重推），进程重启后内存去重表是空的——先以持久水位
    // 认领，再处理。认领失败 = 这条已处理过，直接丢弃，绝不跑第二轮。
    // 没有 inbox 时退回进程内 TTL 去重（测试/嵌入装配的形状不变）。
    const inbox = this.options.inbox;
    if (inbox !== undefined) {
      if (!inbox.claim(message.id)) return;
    } else if (this.isDuplicate(message.id)) {
      return;
    }
    this.passive.set(peer.peerId, { msgId: message.id, at: Date.now() });
    // 计数放在这里：一条去重后的入站消息（无论后面走旁路还是队列）都是「收到」。
    this.received += 1;
    this.lastReceivedAt = Date.now();
    try { this.options.typing?.(peer.peerId); } catch { /* typing is decorative */ }
    const text = message.content.trim();
    const hasAttachments = (message.attachments?.length ?? 0) > 0;
    // 纯文本空且没有附件才是「空消息」；一张没配文字的图是有内容的。
    if (text.length === 0 && !hasAttachments) return;
    // 收件落盘 + 附件即时下载（URL 会过期）：在任何处理之前完成，记录里带
    // 本地路径。失败只记在记录里，不挡这一轮。
    if (inbox !== undefined) void this.recordInbound(inbox, peer, message);
    // 遥控指令走队列**之外**的旁路：见 `InboundHandlerOptions.remote` —— 排队会让
    // 一条审批答复永远堵在它自己所等的那一轮后面。带附件的消息不是指令。
    if (!hasAttachments && this.options.remote?.claim(text, peer) === true) {
      void this.runRemote(text, peer);
      return;
    }
    // 新消息 = 新的意图，三条去路见 `deliver`：插进正在跑的那一轮、排在队列后面，
    // 或自己开一轮。旁路指令不在此列——它们本来就不排队（`/stop` 是那条用来停下的路）。
    void this.deliver(
      { text: message.content, ...(message.attachments !== undefined ? { attachments: message.attachments } : {}) },
      peer,
    ).catch((err: unknown) => {
      // flushHeld + attachment resolution run BEFORE the serial queue's own
      // `.catch` (see deliver): an unexpected throw there was a bare unhandled
      // rejection — Node's default policy can terminate the unattended process —
      // while the message id was already deduped, so the turn vanished with no
      // reply and no application log. Log it and give the peer an honest line.
      this.options.log(`deliver failed for ${peer.peerId}: ${errMessage(err)}`);
      if (this.closed) return;
      void sendReply(
        this.options.reply,
        this.options.log,
        peer,
        { text: failureSentence(err) },
        'replied',
      ).catch(() => undefined);
    });
  };

  /**
   * 一条普通消息的去路：插话、排队，或自己开一轮。
   *
   * 顺序是有意的，而且是这里唯一微妙的地方。先把这一轮解析出来（下载附件，异步），
   * **再**做插话判定（同步）。反过来——先判定、再解析、再插话——会给出一个假答案：
   * 判定时说「正在跑」，而真正把消息放进数组时那一轮已经结束了，消息于是进了一个没有
   * 人会再读的轮次，一声不响地消失。先解析则没有这个窗口：判定与落地在同一个同步块
   * 里，要么整件事成立，要么整件事不成立。
   *
   * 代价是解析期间那一轮可能结束，插话于是落空。那不是错误，那正是「晚了一步」的正确
   * 读法——这条消息改走队列，自己开一轮。
   *
   * 解析也从队列里搬到了这里：队列是串行的，而插话必须在轮次还在跑的时候就完成判定，
   * 排队等它等于永远等不到。附件本身与顺序无关（内容寻址、不可变），并发解析不会互相
   * 干扰。
   * @param pending - the raw inbound turn (text plus attachments).
   * @param peer - who sent it.
   */
  /**
   * Record one inbound message to the inbox: download every attachment NOW
   * (the CDN URL expires) and append the line. Fire-and-forget from the
   * dispatch path — a slow download must not gate the turn — but the claim
   * already landed synchronously, so a crash here still leaves the message
   * marked handled rather than replayed.
   */
  private async recordInbound(
    inbox: QqInbox,
    peer: Peer,
    message: {
      id: string;
      content: string;
      author?: { user_openid?: string; member_openid?: string };
      attachments?: readonly QqAttachment[];
    },
  ): Promise<void> {
    const atts: import('./inbox.js').InboxAttachment[] = [];
    const fetchMedia = this.options.fetchMedia;
    for (const att of message.attachments ?? []) {
      const kind = classifyAttachment(att);
      if (fetchMedia !== undefined && att.url !== undefined) {
        atts.push(await inbox.downloadAttachment(att, kind, fetchMedia));
      } else {
        atts.push({
          kind,
          ...(att.content_type !== undefined ? { contentType: att.content_type } : {}),
          ...(att.filename !== undefined ? { filename: att.filename } : {}),
          ...(att.asr_refer_text !== undefined ? { asrReferText: att.asr_refer_text } : {}),
          ...(att.voice_wav_url !== undefined ? { voiceWavUrl: att.voice_wav_url } : {}),
          downloadError: fetchMedia === undefined ? '本通道没有媒体下载能力' : 'no url',
        });
      }
    }
    const record: InboxRecord = {
      id: message.id,
      peerId: peer.peerId,
      kind: peer.kind,
      actorId: peer.actorId,
      content: message.content,
      receivedAt: Date.now(),
      attachments: atts,
      claimedAt: Date.now(),
    };
    await inbox.append(record);
  }

  private async deliver(pending: PendingTurn, peer: Peer): Promise<void> {
    if (this.closed) return;
    // 先补发寄存的结论：这一条消息刚落账，被动窗口是新的，而寄存的那条正是缺一个窗口。
    // 放在插话/排队判定**之前**，因为补发只依赖窗口，不依赖这一轮怎么走。
    await this.flushHeld(peer);
    if (this.closed) return;
    const turn = await this.turnOf(pending, peer);
    if (this.closed) return;
    if (turn !== undefined && this.options.interject?.(turn, peer) === true) return;
    // 没插成（没有在跑的轮次，或插话判定为假）：照旧排队，由它自己开一轮。
    this.queue = this.queue
      .then(() => (turn === undefined ? this.answerUnreadable(peer) : this.replyOnce(turn, peer)))
      .catch(() => undefined);
  }

  /**
   * 把寄存的结论补发出去（有则发，发不出去就原样放回）。
   *
   * 逐条发、遇到失败就停下并把**剩下的全部**放回队列：只放回失败的那条会让后面的悄悄
   * 消失，而它们同样还没送到。顺序保持不变，读者看到的是当初该有的先后。
   */
  private async flushHeld(peer: Peer): Promise<void> {
    const queue = this.held.get(peer.peerId);
    if (queue === undefined || queue.length === 0) return;
    this.held.delete(peer.peerId);
    for (let i = 0; i < queue.length; i += 1) {
      // `close()` may land while a send is in flight. A channel that has been
      // switched off must not send: the remaining entries are dropped, not
      // re-held — `close()` already means "nothing here is owed to anyone".
      if (this.closed) return;
      const answer = queue[i]!;
      const marked: RemoteAnswer = { ...answer, text: `${HELD_ANSWER_PREFIX}\n\n${answer.text}` };
      const outcome = await sendReply(this.options.reply, this.options.log, peer, marked, 'held');
      if (outcome.ok) continue;
      this.options.log(`qqbot: held answer for ${peer.peerId} still could not be delivered: ${outcome.reason ?? 'unknown'}`);
      for (const rest of queue.slice(i)) this.hold(peer, rest);
      return;
    }
  }

  /** 寄存一条发不出去的结论（按对端、有上限、满了丢最旧并记日志）。 */
  private hold(peer: Peer, answer: RemoteAnswer): void {
    const queue = this.held.get(peer.peerId) ?? [];
    queue.push(answer);
    while (queue.length > HELD_ANSWER_CAP) {
      const dropped = queue.shift();
      this.options.log(`qqbot: held-answer buffer for ${peer.peerId} is full; dropping the oldest (${dropped?.text.length ?? 0} chars)`);
    }
    this.held.set(peer.peerId, queue);
  }

  /**
   * 这个 msg_id 在 TTL 窗口内是不是已经见过；顺手把它记下并维护容量上限。
   *
   * 过期即视为新消息（先删再记），容量超限时先清过期项、仍超则丢最旧的——这样长时间
   * 运行也不会因为一条老 id 把新消息当重复丢掉。
   * @param msgId - the platform's message id.
   * @returns true when this id was seen within the window.
   */
  private isDuplicate(msgId: string): boolean {
    const now = Date.now();
    const seenAt = this.dedupe.get(msgId);
    if (seenAt !== undefined) {
      if (now - seenAt < DEDUPE_TTL_MS) return true;
      this.dedupe.delete(msgId);
    }
    this.dedupe.set(msgId, now);
    if (this.dedupe.size > DEDUPE_CAP) this.evictDedupe(now);
    return false;
  }

  /** 容量维护：先清过期项，仍超上限就按插入顺序丢最旧的。 */
  private evictDedupe(now: number): void {
    const cutoff = now - DEDUPE_TTL_MS;
    for (const [id, at] of this.dedupe) {
      if (at <= cutoff) this.dedupe.delete(id);
    }
    while (this.dedupe.size > DEDUPE_CAP) {
      const oldest = this.dedupe.keys().next().value;
      if (oldest === undefined) break;
      this.dedupe.delete(oldest);
    }
  }

  /**
   * 一次按钮点击：应答互动（3 秒内），然后按钮的数据按一条消息走同一条管线。
   *
   * 回调按钮的 `button_data` 约定为一条指令文本，所以它进与 `/status` 相同的旁路/
   * 队列判定——按钮和键盘输入殊途同归，不存在第二套执行语义。互动事件自带一个
   * 被动窗口（`msg_id`），先落账，回复才有得挂。
   */
  private async runInteraction(interaction: { interactionId: string; text: string; peer: Peer; msgId?: string }): Promise<void> {
    const { interact, log } = this.options;
    if (interaction.msgId !== undefined) {
      this.passive.set(interaction.peer.peerId, { msgId: interaction.msgId, at: Date.now() });
    }
    if (interact !== undefined) {
      // 应答是让 QQ 客户端停止转圈的一次握手，失败只记日志——按钮数据照常执行。
      await interact(interaction.interactionId).catch((err: unknown) => {
        log(`interaction ack failed for ${interaction.peer.peerId}: ${errMessage(err)}`);
      });
    }
    if (this.closed) return;
    if (this.options.remote?.claim(interaction.text, interaction.peer) === true) {
      await this.runRemote(interaction.text, interaction.peer);
      return;
    }
    this.queue = this.queue.then(() => this.replyOnce({ text: interaction.text }, interaction.peer)).catch(() => undefined);
  }

  /** 旁路执行一条遥控指令，并把它的答复按被动窗口发回去。 */
  private async runRemote(text: string, peer: Peer): Promise<void> {
    const { remote, reply, log } = this.options;
    if (remote === undefined) return;
    // 遥控指令也可能是一句「刚才那个跑完了吗」——它同样是这个对端带来新窗口的机会，
    // 所以补发也挂在这里（`deliver` 那条路走的是另一个入口）。
    await this.flushHeld(peer);
    // A shutdown during the flush wins over the command: running it would execute
    // tools on behalf of a channel that is supposed to be gone.
    if (this.closed) return;
    try {
      const raw = await remote.handle(text, peer);
      // A shutdown that landed while the command ran wins: its answer describes a
      // channel that is no longer there.
      if (this.closed) return;
      // `undefined` = 这条指令没有立即答复（例如它已经自己发过消息了）。
      if (raw === undefined) return;
      const answer: RemoteAnswer = typeof raw === 'string' ? { text: raw } : raw;
      if ((await sendReply(reply, log, peer, answer, 'remote')).ok) this.replied += 1;
    } catch (err) {
      log(`remote failed for ${peer.peerId}: ${errMessage(err)}`);
    }
  }

  private async replyOnce(turn: TurnInput, peer: Peer): Promise<void> {
    // Queued behind an earlier turn — the channel may have been switched off in
    // the meantime, in which case this message must not reach the model at all.
    if (this.closed) return;
    const { brain, reply, log } = this.options;
    let answer: RemoteAnswer;
    try {
      answer = await brain(turn, peer);
    } catch (err) {
      log(`brain failed for ${peer.peerId}: ${errMessage(err)}`);
      answer = { text: failureSentence(err) };
    }
    if (this.closed) return;
    const outcome = await sendReply(reply, log, peer, answer, 'replied');
    if (outcome.ok) {
      this.replied += 1;
      return;
    }
    // 结论发不出去：寄存，等这个对端下一条消息把窗口带回来。只有**这一轮的工作成果**
    // 走这条路——遥控指令的答复（`/status` 之类）不寄存，它们一条命令就能重新问一次，
    // 而一条跑了十分钟的结论没有第二次机会。
    //
    // 空答复不寄存：那是「无话可说」，不是丢失（打断的那一轮正是这种）。
    if (answer.text.trim().length === 0) return;
    log(`qqbot: holding the answer for ${peer.peerId} until its next message (${outcome.reason ?? 'unknown'})`);
    this.hold(peer, answer);
  }

  /**
   * One cron fire: run the prompt through `brain`, deliver through the reply
   * seat, hold when the window is closed (the `replyOnce` contract, minus the
   * inbound queue — a cron turn must not wait behind a chat turn, and a chat
   * turn must not wait behind it; `promptOnce` itself serializes per session).
   * @returns whether the turn ran.
   */
  async fireCron(prompt: string, peerId: string): Promise<boolean> {
    if (this.closed) return false;
    const { brain, log } = this.options;
    const peer: Peer = {
      kind: peerId.startsWith('group:') ? 'group' : 'c2c',
      openid: peerId.slice(peerId.indexOf(':') + 1),
      peerId,
      actorId: peerId.startsWith('c2c:') ? peerId.slice(4) : '',
    };
    let answer: RemoteAnswer;
    try {
      answer = await brain({ text: prompt }, peer);
    } catch (err) {
      log(`cron brain failed for ${peerId}: ${errMessage(err)}`);
      answer = { text: failureSentence(err) };
    }
    if (this.closed) return false;
    const outcome = await sendReply(this.options.reply, log, peer, answer, 'cron');
    if (outcome.ok) {
      this.replied += 1;
      return true;
    }
    if (answer.text.trim().length === 0) return true;
    log(`qqbot: holding the cron answer for ${peerId} until its next message (${outcome.reason ?? 'unknown'})`);
    this.hold(peer, answer);
    return true;
  }

  /** 一条有附件但没有可读内容的消息：如实回一句，不开空轮次。 */
  private async answerUnreadable(peer: Peer): Promise<void> {
    if (this.closed) return;
    const { reply, log } = this.options;
    if ((await sendReply(reply, log, peer, { text: NOTHING_READABLE_LINE }, 'replied')).ok) this.replied += 1;
  }

  /**
   * 把一条待跑的入站消息变成 brain 的输入：文本 + 图片引用。
   *
   * 下载在这里（异步），不在 `onDispatch` 里——网关回调是同步的，而一次下载是一次
   * 网络往返。图片与语音逐件独立，失败的只记日志、不拖垮整条消息。
   * @param pending - the text and attachments.
   * @param peer - who sent it (for the log line).
   * @returns the turn, or undefined when there is nothing readable in it.
   */
  private async turnOf(pending: PendingTurn, peer: Peer): Promise<TurnInput | undefined> {
    const text = pending.text.trim();
    const attachments = pending.attachments ?? [];
    const fetchMedia = this.options.fetchMedia;
    let images: readonly ImageAttachmentRef[] | undefined;
    const parts: string[] = text.length > 0 ? [text] : [];
    if (attachments.length > 0) {
      // 收件归档的即时下载已经把每个附件落了地（见 recordInbound）；Turn 的
      // 图片引用仍走内核的内容寻址管线（admitImage 的嗅探+上限），不重复造。
      // 下载失败的附件在收件记录里有 downloadError，这里只记日志。
      // 语音可以先靠平台自带的 `asr_refer_text` 满足，不需要下载能力；图片必须下载。
      const fetch = fetchMedia ?? (async (): Promise<Uint8Array> => {
        throw new Error('本通道没有媒体下载能力');
      });
      if (fetchMedia !== undefined) {
        const resolved = await resolveInboundImages(attachments, fetch, this.options.mediaHomedir);
        for (const failure of resolved.failures) this.options.log(`image refused for ${peer.peerId}: ${failure}`);
        if (resolved.images.length > 0) images = resolved.images;
      }
      const voice = await resolveInboundVoice(attachments, fetch, this.options.transcribe);
      parts.push(...voice.blocks);
    }
    const composed = parts.join('\n');
    if (composed.length === 0 && images === undefined) return undefined;
    return { text: composed, ...(images !== undefined ? { images } : {}) };
  }
}


