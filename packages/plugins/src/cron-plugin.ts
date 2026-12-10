/**
 * The `cron` tool + `/cron` command: scheduled prompts, Hermes-shaped.
 *
 * The scheduler (`cron-scheduler.ts`) owns the timer and the durable store;
 * this file owns the two doors a person and the model use:
 *
 *  - the `cron` TOOL (model-facing): add/list/remove — the model can be asked
 *    "提醒我每天九点…" and it records the schedule itself. Permission is
 *    `execute`: a schedule is a future turn that will spend tokens and run
 *    tools unattended, so it sits behind the approval gate like any other
 *    unattended action would.
 *  - the `/cron` COMMAND (human-facing): add/list/remove/fire/run — the chat
 *    peer manages schedules the same way, without the model in between.
 *
 * Both write the SAME store, so `cron list` in chat and the tool agree.
 */
import { cronPath, errMessage, parseCronExpression, type Plugin } from '@noa/core';
import { commands as commandsKey, cron as cronKey, cronFire as cronFireKey, registerTool } from '@noa/core';
import { registerCommand } from './toolbox.js';
import { CronScheduler } from './cron-scheduler.js';

const CRON_DESCRIPTION = [
  'Schedule a prompt to run later, unattended (cron).',
  'Use action="add" with a 5-field cron expression (minute hour day-of-month month day-of-week, e.g. "0 9 * * *" for daily 09:00, "*/30 * * * *" every 30 minutes) and the prompt to run then.',
  'action="list" shows every schedule. action="remove" takes an id from that list.',
  'The answer is delivered to the conversation\'s home chat like a normal reply.',
].join(' ');

const CRON_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['add', 'list', 'remove'],
      description: 'add a schedule, list them, or remove one by id.',
    },
    expr: {
      type: 'string',
      description: 'For add: 5-field cron (minute hour dom month dow). Supports *, lists, ranges and steps.',
    },
    prompt: { type: 'string', description: 'For add: the instruction to run when it fires.' },
    id: { type: 'string', description: 'For remove: the schedule id (from list).' },
    label: { type: 'string', description: 'Optional short label for lists.' },
  },
  required: ['action'],
  additionalProperties: false,
} as const;

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function describeRow(e: { id: string; expr: string; prompt: string; label?: string; enabled?: boolean; nextRunAt?: number; lastRunAt?: number; peerId?: string }): string {
  const when = e.enabled === false
    ? '（已停用）'
    : e.nextRunAt !== undefined
      ? `下次 ${new Date(e.nextRunAt).toLocaleString('zh-CN')}`
      : '（无下次）';
  const last = e.lastRunAt !== undefined ? ` · 上次 ${new Date(e.lastRunAt).toLocaleString('zh-CN')}` : '';
  return `- ${e.id} [${e.expr}] ${e.label ?? e.prompt}${e.peerId !== undefined ? ` → ${e.peerId}` : ''} · ${when}${last}`;
}

export interface CronPluginOptions {
  /** The store file; defaults to `~/.noa/cron.json`. Fires reach peers through the `cronFire` container service. */
  file?: string;
}

/**
 * The cron plugin: a `core`-tier capability row (always present in the tree)
 * whose fiber owns the scheduler timer. `apply` starts the clock; teardown
 * stops it — so switching the row off stops the fires, which is the honest
 * meaning of "off".
 */
export function cronPlugin(opts: CronPluginOptions = {}): Plugin {
  let scheduler: CronScheduler | undefined;
  return {
    name: 'cron',
    description: 'Scheduled prompts (cron): durable schedules that fire unattended into a chat.',
    manifest: {
      title: '定时任务',
      description: '按 cron 表达式在指定时间自动运行提示词，结果发回对话。',
      tier: 'core',
    },
    inject: [commandsKey],
    apply: (ctx) => {
      // The fire sink is a CONTAINER SERVICE (`cron-fire`), published by the
      // assembly from the surface — the same conditional-publish discipline as
      // `embeddings`/`transcription`. Reading it here (not through a factory
      // option) is what keeps "how fires reach a peer" out of this plugin:
      // absent = no clock (headless), and the scheduler simply never starts.
      const sink = ctx.get(cronFireKey);
      if (sink !== undefined) {
        scheduler = new CronScheduler(sink, {
          ...(opts.file !== undefined ? { file: opts.file } : {}),
          log: (line) => ctx.log('warn', line),
        });
        ctx.provide(cronKey, scheduler);
        void scheduler.start().catch((err: unknown) => ctx.log('warn', `cron: start failed: ${errMessage(err)}`));
        ctx.effect(() => () => scheduler?.stop(), 'cron scheduler');
      }

      const requireScheduler = (): CronScheduler | undefined => scheduler;

      registerTool(
        ctx,
        {
          name: 'cron',
          description: CRON_DESCRIPTION,
          parameters: CRON_PARAMETERS,
          async execute(args) {
            const sched = requireScheduler();
            if (sched === undefined) return '定时任务在这个进程里不可用（没有时钟座位）。';
            const action = str(args, 'action') ?? 'list';
            if (action === 'list') {
              const rows = sched.list();
              if (rows.length === 0) return '（还没有定时任务。用 /cron add 或 cron 工具添加。）';
              return rows.map(describeRow).join('\n');
            }
            if (action === 'remove') {
              const id = str(args, 'id') ?? '';
              if (id.length === 0) return 'Error: id is required for remove';
              const removed = await sched.remove(id);
              return removed ? `已删除定时任务 ${id}。` : `没有这个定时任务：${id}`;
            }
            // add
            const expr = str(args, 'expr') ?? '';
            const prompt = str(args, 'prompt') ?? '';
            if (expr.length === 0 || prompt.length === 0) return 'Error: expr and prompt are required for add';
            try {
              parseCronExpression(expr);
            } catch (err) {
              return `Error: ${errMessage(err)}`;
            }
            const row = await sched.add({
              expr,
              prompt,
              ...(str(args, 'label') !== undefined ? { label: str(args, 'label') } : {}),
            });
            const when = row.nextRunAt !== undefined ? new Date(row.nextRunAt).toLocaleString('zh-CN') : '（算不出下次）';
            return `已排定时任务 ${row.id}：[${expr}] 下次 ${when}。`;
          },
        },
        'execute',
      );

      registerCommand(ctx, {
        name: 'cron',
        description: '定时任务：/cron list | add "<expr>" "<prompt>" | remove <id> | fire <id>',
        async run(args, out) {
          const sched = requireScheduler();
          if (sched === undefined) {
            out.log('（这个进程没有时钟座位，定时任务不可用。）');
            return;
          }
          const trimmed = args.trim();
          const [verb, ...rest] = trimmed.split(/\s+/u).filter((s) => s.length > 0);
          if (verb === undefined || verb === 'list') {
            const rows = sched.list();
            if (rows.length === 0) out.log('（还没有定时任务。用法：/cron add "0 9 * * *" "每天要做的事"）');
            else for (const row of rows) out.log(describeRow(row));
            return;
          }
          if (verb === 'add') {
            // /cron add "<expr>" "<prompt>" — both quoted, expr first.
            const match = trimmed.match(/^add\s+"([^"]+)"\s+"([\s\S]+)"\s*$/u);
            if (match === null) {
              out.log('用法：/cron add "分 时 日 月 周" "要跑的提示词"，例如 /cron add "0 9 * * *" "汇总昨夜的告警"');
              return;
            }
            const expr = match[1]!;
            const prompt = match[2]!;
            try {
              parseCronExpression(expr);
            } catch (err) {
              out.log(`表达式不对：${errMessage(err)}`);
              return;
            }
            const row = await sched.add({ expr, prompt });
            out.log(`已排定时任务 ${row.id}：[${expr}] 下次 ${row.nextRunAt !== undefined ? new Date(row.nextRunAt).toLocaleString('zh-CN') : '（算不出下次）'}。`);
            return;
          }
          if (verb === 'remove') {
            const id = rest[0] ?? '';
            if (id.length === 0) {
              out.log('用法：/cron remove <id>（先 /cron list 看 id）');
              return;
            }
            out.log(await sched.remove(id) ? `已删除定时任务 ${id}。` : `没有这个定时任务：${id}`);
            return;
          }
          if (verb === 'fire') {
            const id = rest[0] ?? '';
            if (id.length === 0) {
              out.log('用法：/cron fire <id>（立刻跑一次）');
              return;
            }
            try {
              await sched.fire(id);
              out.log(`已触发 ${id}（结果发回对话）。`);
            } catch (err) {
              out.log(`触发失败：${errMessage(err)}`);
            }
            return;
          }
          out.log('用法：/cron list | add "<表达式>" "<提示词>" | remove <id> | fire <id>');
        },
      });
    },
  };
}

export { cronPath };
