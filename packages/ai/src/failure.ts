/**
 * The provider-failure taxonomy for USER-FACING copy.
 *
 * Split from `client.ts` because these are pure decisions about what a
 * failure MEANS — the same reason `retry.ts` exists. The wire client is a
 * state machine about bytes; this module is a dictionary about sentences.
 *
 * The rule that shapes it (ZCode's classifier + Hermes's error_surface):
 * an upstream error reaches a human only as a FIXED, classified sentence.
 * The raw provider body is untrusted text — it can carry a key fragment, a
 * gateway's HTML, or a prompt-injected instruction — so it never crosses
 * into the chat. The one exception is data WE generated, like our own
 * empty-completion error, whose text is authored by this codebase.
 *
 * `actionableFor` returns the sentence a chat peer should see next to the
 * classification. A sentence that says "try again later" for a terminal
 * credential failure is a lie that costs the operator a restart to learn;
 * each kind gets the verb that actually fixes it.
 */
import { HttpError, ProviderProtocolError } from './retry.js';
import { errMessage } from './retry.js';

/** The classified failure kinds a surface can render copy for. */
export type ProviderFailureKind =
  | 'quota'
  | 'rate_limit'
  | 'context_overflow'
  | 'auth'
  | 'model_not_found'
  | 'network'
  | 'timeout'
  | 'protocol'
  | 'empty_completion'
  | 'unknown';

/** One classified failure: the kind, whether retrying can help, the sentence. */
export interface ClassifiedFailure {
  readonly kind: ProviderFailureKind;
  /** Whether an immediate retry of the same request could succeed. */
  readonly retryable: boolean;
  /** The fixed sentence for the chat (never upstream text). */
  readonly sentence: string;
}

/**
 * Provider markers that say "the request is too big for the window" in their
 * own vocabulary. ZCode collects the same set (`context_length_exceeded`,
 * `prompt_too_long`, …); matching is on a lowercased, bounded slice of the
 * message, because the only thing being read is a category word we already
 * know the endpoint produces — never echoed back.
 */
const OVERFLOW_MARKERS = [
  'context_length_exceeded',
  'context_window_exceeded',
  'context length exceeded',
  'context window',
  'model_context_window_exceeded',
  'prompt_too_long',
  'prompt is too long',
  'maximum context length',
  'max context length',
  'too many tokens',
  'exceeds the maximum',
  'request_too_large',
  'input_too_long',
] as const;

const QUOTA_MARKERS = [
  'insufficient_quota',
  'insufficient quota',
  'credit_balance_exhausted',
  'balance exhausted',
  'billing',
  'quota exhausted',
  'quota exceeded',
  'spend limit',
  'payment required',
] as const;

const SENTENCES: Record<Exclude<ProviderFailureKind, 'unknown'>, string> = {
  quota: '端点的额度用完了（配额/余额不足）。请给端点 key 充值或换一个带额度的 key，然后重发。',
  rate_limit: '端点限流了（请求太密）。等一会儿再重发，或换个端点。',
  context_overflow: '这段对话太长，超过了模型能一次读的量。已经自动压缩过一次仍不够——请先 /compact，或开一段新对话。',
  auth: '端点拒绝了凭据（key 失效或没权限）。请在配置里换一个有效的 key 后重发。',
  model_not_found: '端点上没有这个模型（404）。请确认 provider.model 填的是端点真实发布的 id。',
  network: '连不上模型端点（网络/域名问题）。请检查服务是否在线、baseURL 是否正确。',
  timeout: '模型端点长时间没回（超时）。请稍后重发；如果一直这样，检查端点负载。',
  protocol: '端点回的内容解码不了（协议错乱）。请稍后重发；如果一直这样，端点可能不兼容。',
  empty_completion: '模型连着几次都没回话（空响应）。请稍后再发一次。',
};

function containsAny(text: string, markers: readonly string[]): boolean {
  const haystack = text.toLowerCase();
  return markers.some((m) => haystack.includes(m));
}

/**
 * Classify one provider-side failure into a kind + sentence.
 *
 * Order matters and is deliberate: overflow and quota are named in the body
 * by every major gateway, so they are checked before the status-only kinds
 * (a 400 overflow must not read as "bad request", a 402 quota must not read
 * as "auth"). Status then splits the remainder. Everything unclassifiable
 * falls to `unknown` with the generic sentence — a wrong specific sentence
 * is worse than an honest generic one.
 * @param err - the thrown failure (HttpError or anything else).
 * @returns the classification; never throws.
 */
export function classifyProviderFailure(err: unknown): ClassifiedFailure {
  const message = errMessage(err);
  const lower = message.toLowerCase();

  // Our own empty-completion error is authored here; its text is trusted.
  if (message.startsWith('model returned an empty completion')) {
    return { kind: 'empty_completion', retryable: true, sentence: SENTENCES.empty_completion };
  }
  if (err instanceof ProviderProtocolError) {
    return { kind: 'protocol', retryable: true, sentence: SENTENCES.protocol };
  }
  if (containsAny(lower, OVERFLOW_MARKERS)) {
    return { kind: 'context_overflow', retryable: false, sentence: SENTENCES.context_overflow };
  }
  if (containsAny(lower, QUOTA_MARKERS)) {
    return { kind: 'quota', retryable: false, sentence: SENTENCES.quota };
  }

  if (err instanceof HttpError) {
    const status = err.status;
    if (status === 401 || status === 403) {
      return { kind: 'auth', retryable: false, sentence: SENTENCES.auth };
    }
    if (status === 402) return { kind: 'quota', retryable: false, sentence: SENTENCES.quota };
    if (status === 404) {
      return { kind: 'model_not_found', retryable: false, sentence: SENTENCES.model_not_found };
    }
    if (status === 408 || status === 504) {
      return { kind: 'timeout', retryable: true, sentence: SENTENCES.timeout };
    }
    if (status === 429) {
      return { kind: 'rate_limit', retryable: true, sentence: SENTENCES.rate_limit };
    }
    if (status >= 500 && status <= 599) {
      return { kind: 'network', retryable: true, sentence: SENTENCES.network };
    }
    return { kind: 'unknown', retryable: false, sentence: '处理消息时出错，请稍后重试。' };
  }

  if (err instanceof Error && (err.name === 'TimeoutError' || /timed out|timeout|idle/i.test(err.name + ' ' + message))) {
    return { kind: 'timeout', retryable: true, sentence: SENTENCES.timeout };
  }
  // Transport-shape failures (fetch rejected before any HTTP status).
  if (err instanceof TypeError || /fetch|network|econn|enotfound|socket|dns/i.test(message)) {
    return { kind: 'network', retryable: true, sentence: SENTENCES.network };
  }
  return { kind: 'unknown', retryable: false, sentence: '处理消息时出错，请稍后重试。' };
}

/**
 * Whether this failure is the provider saying the request exceeds the
 * context window — the overflow-recovery trigger (DSH: bypass the threshold,
 * compact maximally, retry once). Kept as its own predicate so the session
 * never has to re-derive it from prose.
 */
export function isContextOverflow(err: unknown): boolean {
  return classifyProviderFailure(err).kind === 'context_overflow';
}
