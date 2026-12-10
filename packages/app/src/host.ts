/**
 * The resident host: boot, say what happened, and stay up serving the channel.
 *
 * This is what `nova qqbot` used to be in nova, with the surface registry left
 * behind: there is ONE way to run this product, so there is no argv-to-surface
 * resolution — only a config load, a boot, a status report and a wait.
 *
 * The status report is the point of the file. A headless channel that fails to
 * come up has four distinct causes (row absent / row off / row failed to load /
 * credentials missing), and each one has a different next action. Merging them
 * into a single "please enable it" is the defect this shape exists to prevent.
 */
import os from 'node:os';
import process from 'node:process';
import { probeQqBotConnection, qqBotCredentialProblem, runningQqBotChannel } from '@noa/channel-qq';
import { errMessage, type ChatProvider } from '@noa/core';
import { skillRoots, skillsSignature, type Kernel } from '@noa/plugins';
import { bootKernel } from './boot.js';
import { configPathOf, dataDirOf, CHANNEL_ROW_ID } from './channel-row.js';
import { diagnosticText, loadConfigWithDiagnostics, type Config } from './config.js';
import { docFile, healConfigFile } from './config-doc.js';
import { fileSignature, watchConfigChanges } from './config-watch.js';
import { bannerLines, CHANNEL_LIVE, CONFIG_HEALED, CONFIG_RELOADED, channelRefusal, credentialRefusal } from './copy.js';
import { failedPluginLines, pluginRowState } from './plugin-report.js';
import { VERSION } from './version.js';

/** How long the boot waits for the gateway's READY before it says "still connecting". */
const READY_WAIT_MS = 10_000;

/** ~12 days: long enough that the keep-alive never actually fires. */
const KEEP_ALIVE_MS = 2 ** 30;

export interface HostOptions {
  /** `--workspace`, or the config's `workspace`, or the process's cwd. */
  workspace?: string;
  /** Boot, report, tear down and return an exit code (`--check`). */
  check?: boolean;
  /** `--json` shapes the report for a service manager. */
  json?: boolean;
  /** Test seam: the home directory every path resolves under. */
  homedir?: string;
  /** Test seam: a fake provider, so a test never dials an endpoint. */
  provider?: ChatProvider;
  /** Test seam: skip the config file entirely. */
  config?: Config;
}

/**
 * Run the product once. Returns the process exit code — no `process.exit` here,
 * so a test can call this and inspect what happened.
 * @param options - overrides for the three test seams and the CLI flags.
 * @returns 0 when the channel is up (or `check` found it up), 1 otherwise.
 */
export async function runHost(options: HostOptions = {}): Promise<number> {
  const homedir = options.homedir;
  const loaded =
    options.config !== undefined
      ? { config: options.config, diagnostics: [] as const, warnings: [] as const }
      : await loadConfigWithDiagnostics(homedir ?? os.homedir());
  const config = loaded.config;
  const workspace = options.workspace ?? config.workspace ?? process.cwd();

  for (const diagnostic of loaded.diagnostics) {
    console.warn(`警告：${diagnosticText(diagnostic)}`);
  }
  // Deprecated keys rewritten on load: say so, since the next save will write the
  // migrated form and the operator should not be surprised by the difference.
  for (const warning of loaded.warnings) {
    console.warn(`提示：${warning}`);
  }
  // …and then actually do it, when this is a real boot. Nothing patches the file
  // during normal operation any more (the settings page is gone), so without this
  // the notes above would be re-printed on every single start forever. `--check`
  // stays read-only: a check that edits the file it is checking is not a check.
  if (options.check !== true && loaded.warnings.length > 0) {
    try {
      await healConfigFile(homedir);
      console.warn(CONFIG_HEALED);
    } catch (err) {
      // A home the process cannot write is not a reason to refuse to start: the
      // config it already loaded IS the migrated one, so this only means the notes
      // will come back next time.
      console.warn(`提示：${errMessage(err)}`);
    }
  }

  const kernel = await bootKernel({
    rootDir: workspace,
    config,
    ...(options.homedir !== undefined ? { homedir: options.homedir } : {}),
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
  });

  try {
    const roster = kernel.roster();
    const state = pluginRowState(roster, CHANNEL_ROW_ID);
    const channel = state.kind === 'active' ? runningQqBotChannel() : undefined;

    printBanner(options.json === true, {
      version: VERSION,
      dataDir: dataDirOf(homedir),
      configPath: configPathOf(homedir),
      workspace,
      model: kernel.llm.model,
      approval: config.approval ?? 'auto',
    });
    // A failed row never stops the boot; it is a line the operator may need.
    for (const line of failedPluginLines(roster)) console.warn(`警告：${line}`);

    if (options.check) {
      await kernel.dispose();
      return await reportCheck(state, channel !== undefined, options.json === true, config);
    }

    if (state.kind !== 'active') {
      console.error(channelRefusal(state));
      await kernel.dispose();
      return 1;
    }

    if (channel === undefined) {
      console.error(credentialRefusal());
      await kernel.dispose();
      return 1;
    }

    // The approval policy is left at the default (`ask`): in the `auto` tier a
    // dangerous call is classified by the reviewer model first, and only when it
    // is unsure does the question reach this peer's chat window. `full` never
    // asks. Nothing here pins `never` — that would silence the escalation path
    // the whole design rests on.
    //
    // Gated on `json` for the same reason the banner is: one plain-text line after
    // the JSON document is enough to break a consumer that parses stdout.
    if (!options.json) console.log(CHANNEL_LIVE);

    // The hand-edit door: from here on, a change to the config document or to a
    // skill file converges the live kernel without a restart. Started before the
    // READY wait so an edit during that window is not lost.
    const stopWatch = await startConfigWatch(kernel, workspace, homedir, options.json === true);
    await waitForReady(() => channel.running);
    await stayUp(kernel, stopWatch);
    return 0;
  } catch (err) {
    await kernel.dispose();
    throw err;
  }
}

/**
 * The startup banner — printed only when stdout is meant for a person.
 *
 * `--json` is a promise about the SHAPE of stdout: a consumer parses the stream,
 * so one plain-text sentence anywhere in it breaks the whole read. Pulled out of
 * `runHost` because the flag has to be honoured by EVERY human-facing line, and
 * two call sites deciding that separately is how the banner got gated while the
 * "channel is live" line did not.
 * @param json - whether `--json` was requested.
 * @param info - the facts the banner prints.
 */
function printBanner(json: boolean, info: Parameters<typeof bannerLines>[0]): void {
  if (json) return;
  for (const line of bannerLines(info)) console.log(line);
}

/**
 * The `--check` report: one line a service manager or a person can read.
 *
 * An `active` row without a live channel is NOT "unknown" — it is the one cause
 * the row cannot show: the credentials are missing, which the channel itself is
 * the only thing that can decide (it declines to dial without them).
 *
 * With credentials present the row IS live, so the remaining question is whether
 * the credentials actually WORK — a wrong AppSecret produces a live object whose
 * socket never comes up. That is answered by the same probe the (removed)
 * settings page's "test connection" button used, so `--check` verifies rather
 * than merely confirms that two fields are non-empty.
 * @param state - the channel row's resolved state.
 * @param live - whether a channel object exists at all.
 * @param json - shape the report for a service manager.
 * @param config - the loaded config, for the row's credentials.
 * @returns the process exit code.
 */
async function reportCheck(
  state: ReturnType<typeof pluginRowState>,
  live: boolean,
  json: boolean,
  config: Config,
): Promise<number> {
  const credentials = qqCredentials(config);
  if (!live || credentials === undefined) {
    if (json) console.log(JSON.stringify({ channel: state.kind, live }, null, 2));
    else console.log(state.kind === 'active' ? credentialRefusal() : channelRefusal(state));
    return 1;
  }
  try {
    const gateway = await probeQqBotConnection(credentials);
    if (json) console.log(JSON.stringify({ channel: state.kind, live: true, credentials: 'ok' }, null, 2));
    else console.log(`检查结果：通道可用（凭据有效，网关 ${gateway}）。`);
    return 0;
  } catch (err) {
    if (json) {
      console.log(JSON.stringify({ channel: state.kind, live: true, credentials: 'invalid', error: errMessage(err) }, null, 2));
    } else {
      console.error(`检查结果：凭据无效（${errMessage(err)}）。`);
    }
    return 1;
  }
}

/**
 * The QQ row's credentials, read from the config document.
 *
 * The row's `config` is `unknown` to the host (a plugin's settings are its own
 * business), so this reads the two string fields defensively and returns
 * undefined when either is missing.
 *
 * The verdict itself is the CHANNEL's (`qqBotCredentialProblem`), not a local
 * `trim().length > 0` check: only the channel knows that an UNEXPANDED
 * `{env:NAME}` means "this deployment has not configured it" rather than "the
 * operator typed a wrong secret". Asking the same function the plugin asks is
 * what keeps `--check` from reporting "credentials invalid" — and then spending
 * a gateway probe — for a row that would never have dialed at all.
 * @param config - the loaded config.
 * @returns the credentials, or undefined when the row has none to dial with.
 */
function qqCredentials(config: Config): { appId: string; clientSecret: string } | undefined {
  const row = config.plugins?.entries?.find((entry) => entry.id === CHANNEL_ROW_ID);
  const raw = row?.config;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const appId = (raw as Record<string, unknown>)['appId'];
  const clientSecret = (raw as Record<string, unknown>)['clientSecret'];
  if (typeof appId !== 'string' || typeof clientSecret !== 'string') return undefined;
  // `qqBotCredentialProblem` answers "can this be dialed with"; anything but
  // undefined is the reason it cannot, and the reason is already printed by the
  // channel's own startup line — here it only has to decide the verdict.
  if (qqBotCredentialProblem({ appId, clientSecret }) !== undefined) return undefined;
  return { appId, clientSecret };
}

/**
 * Give the gateway a bounded chance to answer, then say which of the two it is.
 * Silence would leave an operator guessing whether a quiet bot is broken.
 * @param running - the channel's own READY reading.
 */
async function waitForReady(running: () => boolean): Promise<void> {
  const deadline = Date.now() + READY_WAIT_MS;
  while (!running() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  console.log(running() ? '网关已就绪（READY）。' : `网关尚未就绪（等待 ${READY_WAIT_MS / 1000}s 未收到 READY，继续在后台重试）。`);
}

/**
 * Follow the two things a live reload can change: the config document and the
 * skill files the index is built from.
 *
 * The config half is a signature of the FILE, not of the parsed document: the
 * kernel re-reads the document itself (`reloadConfig`), and a signature that
 * parsed it here would make this module a second, divergent reader.
 *
 * A missing config file is `undefined` — no signal. That is the one dangerous
 * transition to get wrong: the plugin reader treats a missing document as "no
 * rows", so a watcher that reported the deletion would tear down the running
 * channel over an editor's temp-file rename.
 * @param kernel - the live kernel.
 * @param workspace - the root the skill roots are resolved against.
 * @param homedir - the host's home seam.
 * @param quiet - suppress the human line (`--json` owns stdout).
 * @returns the stop function for shutdown.
 */
async function startConfigWatch(
  kernel: Kernel,
  workspace: string,
  homedir: string | undefined,
  quiet: boolean,
): Promise<() => void> {
  const configFile = docFile(homedir);
  const watcher = await watchConfigChanges({
    signature: async () => {
      const config = await fileSignature(configFile);
      if (config === undefined) return undefined;
      return `${config}|${await skillsSignature(skillRoots(workspace, homedir))}`;
    },
    onChange: async () => {
      await kernel.reloadConfig();
      // The row can be switched off (or its credentials removed) by the very
      // edit that triggered this reload. The process stays resident by design —
      // it is the operator's to stop — but a silent bot with no socket is the
      // failure mode this line exists to prevent.
      if (runningQqBotChannel() === undefined) {
        console.warn('警告：QQ 通道已停止（配置里这一行被关闭，或凭据被移除）。改回后会自动重连；Ctrl+C 退出。');
      } else if (!quiet) {
        console.log(CONFIG_RELOADED);
      }
    },
    onError: (err) => console.warn(`警告：配置热更新失败（保留当前运行态）：${errMessage(err)}`),
  });
  return () => watcher.stop();
}

/**
 * Stay resident until a signal arrives.
 *
 * Shutdown goes through the kernel's own teardown: disposing the container
 * unwinds the plugin fibers, and the channel closes its socket on the way out —
 * no second stop() path that could drift from that one. The watcher is stopped
 * first: a reload landing on a half-disposed container would be a second teardown
 * path, which is exactly what this ordering avoids.
 *
 * The interval is load-bearing, not decoration. A pending promise does NOT hold
 * Node's event loop open, and neither do signal listeners: with nothing else
 * pending — a channel whose dial failed before it armed a retry — the loop
 * drained and the process exited 0, so a resident bot vanished with a clean exit
 * code and no bot behind it. A live timer handle is what makes "resident" true.
 * @param kernel - the live kernel.
 * @param onShutdown - stop anything that would otherwise outlive the kernel.
 */
async function stayUp(kernel: { dispose(): Promise<void> }, onShutdown?: () => void): Promise<void> {
  // Repeat signals must not start a second teardown. `systemd` sends SIGTERM,
  // waits `TimeoutStopSec`, then SIGKILLs — and an operator at a terminal hits
  // Ctrl+C twice out of habit. Two concurrent `dispose()` calls would unwind the
  // container's fibers twice (the second one finding them half-disposed) while
  // both paths race to `process.exit`. First signal wins; the rest are ignored.
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    onShutdown?.();
    void kernel.dispose().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  setInterval(() => undefined, KEEP_ALIVE_MS);
  // Unreachable by design: the loop above keeps this process alive until a signal
  // runs `shutdown`, which exits.
  await new Promise<never>(() => undefined);
}
