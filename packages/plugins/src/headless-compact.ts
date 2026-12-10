/**
 * Headless single-run auto-compact.
 *
 * exec-level runners have exactly ONE run for the whole task, so the boundary
 * gates (before the first request, after the turn) are useless: by the time
 * they could fire, the run is over. The gate therefore lives inside every
 * outgoing request, wrapping the composed hook chain once per assembly —
 * compacting IN PLACE (the message array is spliced, never replaced, so the run
 * keeps its alias) and reporting through the kernel notice channel, since this
 * path never goes through `AgentSession.compact()` and so emits no
 * `compaction` event.
 */
import {
  errMessage,
  wrapAutoCompact,
  type AgentHooks,
  type AgentMessage,
  type CompactedSession,
  type CompactSessionOptions,
} from '@noa/core';

export interface HeadlessCompactTarget {
  /** The session the compaction is appended to (the strategy's log target). */
  session: CompactSessionOptions['session'];
  /**
   * Commit the outcome — the SAME primitive the run-boundary gate uses (splice,
   * anchor reset, `compaction` event). Splicing here instead left the anchors
   * describing a surface that no longer existed.
   */
  commitCompaction(outcome: CompactedSession, trigger: 'auto' | 'manual'): void;
  notice(code: string, text: string): void;
}

export interface HeadlessCompactOptions {
  /**
   * The pressure threshold in prompt tokens, read LIVE (a function): the
   * window/policy resolves per session and re-resolves on `/model`, so a
   * captured number would gate against the old model's window. `undefined`
   * (no window known, no explicit limit) disables the gate — overflow
   * recovery still stands.
   */
  limit: () => number | undefined;
  /** The compaction strategy to use (the `compaction` service). */
  compact: (options: CompactSessionOptions) => Promise<CompactedSession>;
  /** Where the summarizer request goes — same provider as the loop. */
  client: CompactSessionOptions['client'];
  /** The session the compaction is appended to, re-read per request. */
  target: () => HeadlessCompactTarget | undefined;
  notice: (code: 'compact_failed' | 'compact_fused' | 'compact_alias_broken', text: string) => void;
  /** The policy's retention + summary cap, read live like `limit`. */
  policy?: () => { readonly retainTokens: number; readonly summaryMaxTokens: number } | undefined;
  /** The system prompt replayed as the summary request's warm prefix. */
  systemPrompt?: string;
  /** The live tool set replayed with the summary request. */
  tools?: () => readonly import('@noa/core').ToolDefinition[];
}

export function wrapHeadlessCompact(hooks: AgentHooks, options: HeadlessCompactOptions): void {
  wrapAutoCompact(hooks, {
    enabled: true,
    limit: options.limit,
    compact: async (messages: AgentMessage[]) => {
      const target = options.target();
      if (target === undefined) return;
      const policy = options.policy?.();
      const outcome = await options.compact({
        client: options.client,
        session: target.session,
        messages,
        trigger: 'auto',
        ...(policy === undefined
          ? {}
          : { retainTokens: policy.retainTokens, summaryMaxTokens: policy.summaryMaxTokens }),
        ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
        ...(options.tools !== undefined && options.systemPrompt !== undefined
          ? { tools: options.tools() }
          : {}),
      });
      target.commitCompaction(outcome, 'auto');
      target.notice('compacted', `已自动压缩上下文 — 保留 ${outcome.retained} 条最近用户消息`);
    },
    onError: (err) => options.notice('compact_failed', `自动压缩失败（继续运行）：${errMessage(err)}`),
    onWarn: (code, text) => options.notice(code, text),
  });
}