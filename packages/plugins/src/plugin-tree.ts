/**
 * The plugin TREE: how the shipped plugins, the optional packages and the
 * operator's own entries become one ordered list of rows.
 *
 * This module replaces two things that made "add a plugin" a source change:
 *
 *  - the tier/label TABLES keyed by plugin name (`CORE_PLUGINS`,
 *    `ADVANCED_PLUGINS`, `PLUGIN_LABELS`, `enabledByTier`), which meant the host
 *    had to know every plugin by name to draw its row or decide its default;
 *  - the per-name factory `switch` in `extensions.ts`, which meant every new
 *    optional package needed a new `case`.
 *
 * Now a row comes from the plugin itself: its `name` is the id, its `manifest`
 * supplies the operator-facing title/description/tier, and its tier supplies the
 * default enabled state (`core`/`standard` on, `advanced` off). The only list
 * the product still ships is WHICH package specifiers exist — a composition
 * fact, not a per-plugin behaviour branch.
 *
 * ## Identity
 *
 * An entry's `id` is either a built-in plugin's `name` (`bash`, `fs-read`) or a
 * module specifier (`./my-plugin.mjs`, `@noa/plugin-ptc`). Resolution is
 * deliberately ordered: every in-process built-in is placed first, so a spec can
 * never shadow a shipped row by accident; every remaining id is treated as a
 * module spec and resolved by the ONE spec rule (`module-spec.ts`).
 *
 * ## Importing is not activating
 *
 * A spec module is imported even when its row is off, because its manifest is
 * what draws the row. No `apply` runs and no fiber is created for a disabled
 * row, so a disabled plugin starts nothing — the rule the QQ channel violated
 * when the host dialed it from a candidate object it had kept around. A plugin
 * module must therefore stay import-side-effect-free.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  APP_DIR,
  errMessage,
  manifestOf,
  pluginName,
  rowEnabled,
  userPluginsDir,
  type AnyPlugin,
  type PluginEntryOptions,
  type PluginManifest,
} from '@noa/core';
import { resolveModuleSpec } from './module-spec.js';
import type { CreateKernelOptions, PluginOrigin } from './runtime-types.js';

/**
 * The optional packages this product ships as part of its own distribution.
 *
 * These three are the product's OWN extension packages (`plugin-*`): kernel-
 * adjacent code that the product builds and lists so an operator can discover
 * and switch on a feature they have not opted into yet. Their specifiers live
 * here because the kernel must be able to name what it ships; a manifest decides
 * whether each is on (`advanced` = off), so adding one is a distribution
 * statement and needs no `case` anywhere in behaviour code.
 *
 * NOT here: the QQ channel package, and deliberately. It is the THIRD-PARTY
 * authoring example (see AGENTS.md §4) — it depends on this package, not the
 * other way round, and its credentials and settings live in its own config row,
 * so an operator who wants a QQ channel writes a row either way. Listing it here
 * would make the kernel name a downstream package: a declared cycle, a gate
 * exception, and a privilege no third-party plugin gets.
 *
 * Order is load order, and it is load-bearing for at least one pair: a PTC-mode
 * SDK projection is generated against a registry that already contains the
 * subagent tool.
 */
export const SHIPPED_PACKAGES: readonly string[] = [
  '@noa/plugin-subagent',
  '@noa/plugin-ptc',
  '@noa/plugin-memory',
  '@noa/plugin-fish-audio',
];

/**
 * Where a discovered plugin directory can live, in override order (lowest
 * first): the shipped set (`SHIPPED_PACKAGES`, loaded by bare spec), then the
 * user plugin root (`~/.noa/plugins/`), then — only when the operator has opted
 * in — the project root (`.noa/plugins/` under the kernel's `rootDir`).
 *
 * This is the Hermes-style `bundled → user → project` layering applied to the
 * spec sources: a later source REPLACES an earlier one under the same plugin
 * id, and the replacement is logged (see `buildTree`). Built-in rows are never
 * part of this layering — they are placed first and keep the `seen` guard, so
 * no discovered directory or spec can shadow them.
 *
 * Discovery is deliberately narrow and lazy:
 *
 *  - it runs ONLY inside `buildTree`, never at import time;
 *  - a missing root is skipped silently (most installs have neither
 *    directory);
 *  - only DIRECT child directories of a root count (a scoped child
 *    `@scope/name` counts as its two segments, one id), the directory name IS
 *    the plugin id, and a child must name an entry point (`index.mjs`, or a
 *    `package.json` whose resolution names one) to become a row at all;
 *  - the project root is scanned ONLY when `NOA_ENABLE_PROJECT_PLUGINS=1`
 *    (see `projectPluginsEnabled`) — a cloned repository must not gain code
 *    execution by merely being opened.
 *
 * A directory that names no loadable entry is not skipped silently either: it
 * becomes a visible row carrying its reason (the existing failed-row contract),
 * so the panel can say why that folder produced nothing.
 */
export type DiscoverySource = 'bundled' | 'user' | 'project';

/** One plugin found by scanning a discovery root. */
export interface DiscoveredPlugin {
  /** Directory name — the plugin id, matched against `plugins.entries`. */
  readonly id: string;
  /** Which layer found it (override order: bundled < user < project). */
  readonly source: DiscoverySource;
  /** The module specifier the tree loads it by (a file URL for a directory). */
  readonly spec: string;
  /** Absolute directory the plugin was found in (for diagnostics). */
  readonly dir: string;
}

/** `NOA_ENABLE_PROJECT_PLUGINS=1` opts the project root into discovery. */
export const PROJECT_PLUGINS_ENV = 'NOA_ENABLE_PROJECT_PLUGINS';

/** Whether project discovery is on: exactly `1`, unset/anything else is off. */
export function projectPluginsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PROJECT_PLUGINS_ENV] === '1';
}

/**
 * The entry point of one discovered plugin directory, or `undefined` when the
 * directory names none.
 *
 * `index.mjs` wins when present (the zero-config drop-in the convention asks
 * for). Otherwise the directory's `package.json` is consulted with Node's own
 * rules (`main`, then the `exports["."]` `default` arm) — the same precedence
 * `module-spec.ts` relies on for installed packages, reduced to the one entry
 * a directory plugin needs. An `import`-only export arm is NOT honoured here:
 * there is no resolver that can prove it from this directory, and guessing a
 * path the package never offered would load code its author did not name.
 * @param dir - the plugin directory.
 * @returns the entry file, or `undefined` when the directory names none.
 */
export function discoveryEntry(dir: string): string | undefined {
  const direct = join(dir, 'index.mjs');
  if (existsSync(direct)) return direct;
  const manifestPath = join(dir, 'package.json');
  if (!existsSync(manifestPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const entry = (parsed as { main?: unknown; exports?: unknown }).main;
  if (typeof entry === 'string' && entry.length > 0) return resolve(dir, entry);
  const dot = (parsed as { exports?: { '.': unknown } }).exports?.['.'];
  if (typeof dot === 'string' && dot.length > 0) return resolve(dir, dot);
  if (typeof dot === 'object' && dot !== null) {
    const fallback = (dot as { default?: unknown }).default;
    if (typeof fallback === 'string' && fallback.length > 0) return resolve(dir, fallback);
  }
  return undefined;
}

/**
 * Scan one discovery root's DIRECT child directories (lazy: callers invoke
 * this only from `buildTree`).
 *
 * A missing root returns `[]` silently. A child that is not a directory, or
 * names no entry point, yields a record with an empty `spec` — the caller
 * turns it into a visible failed row rather than dropping it, and no child
 * can stop the scan of its siblings.
 * @param rootDir - the root whose children are plugin directories.
 * @param source - which layer this root is.
 * @returns one record per child directory, sorted by directory name.
 */
export function scanPluginRoot(rootDir: string, source: DiscoverySource): DiscoveredPlugin[] {
  let names: string[];
  try {
    names = readdirSync(rootDir);
  } catch {
    return [];
  }
  const found: DiscoveredPlugin[] = [];
  const pushDir = (id: string, dir: string): void => {
    try {
      if (!statSync(dir).isDirectory()) return;
    } catch {
      return;
    }
    const entry = discoveryEntry(dir);
    found.push({ id, source, spec: entry === undefined ? '' : pathToFileURL(entry).href, dir });
  };
  for (const name of names.sort()) {
    const dir = join(rootDir, name);
    // A scoped child (`@noa/plugin-ptc`) is TWO path segments but ONE id: the
    // scope directory itself is never a plugin, its children are.
    if (name.startsWith('@')) {
      let scoped: string[];
      try {
        scoped = readdirSync(dir);
      } catch {
        continue;
      }
      for (const child of scoped.sort()) pushDir(`${name}/${child}`, join(dir, child));
      continue;
    }
    pushDir(name, dir);
  }
  return found;
}

/** The user discovery root (`~/.noa/plugins/`); `homedir` is a test seam. */
export function userDiscoveryRoot(homedir?: string): string {
  return userPluginsDir(homedir);
}

/** The project discovery root (`<rootDir>/.noa/plugins/`). */
export function projectDiscoveryRoot(rootDir: string): string {
  return join(rootDir, APP_DIR, 'plugins');
}

/**
 * One row of the operator's plugin config (`plugins.entries[]`).
 */
export interface PluginEntryConfig {
  /** A built-in plugin's name, or a module specifier. */
  readonly id: string;
  /** Off rows keep their place on the panel but never activate. */
  readonly enabled?: boolean;
  /** Raw config, validated by the plugin's own `Config` schema. */
  readonly config?: unknown;
}

/** One resolved row: the plugin plus everything the panel needs to draw it. */
export interface PluginRow {
  readonly id: string;
  readonly plugin: AnyPlugin;
  readonly enabled: boolean;
  readonly config: unknown;
  readonly origin: PluginOrigin;
  readonly manifest: PluginManifest;
  /** Why a row cannot load (a package that could not be imported). */
  readonly error?: string;
  /**
   * The row as the loader takes it, carrying whatever the contributor supplied
   * beyond a plugin: `isolate`. The tree does not interpret that — a plugin's
   * own extension of the tree is its business.
   */
  readonly options: PluginEntryOptions;
}

/**
 * Import one module spec and unwrap its plugin export.
 *
 * ONE rule for every spec-loaded plugin — a `default` (or `plugin`) export
 * satisfying the core protocol. No name is consulted, so no new package needs a
 * new branch here.
 * @param spec - the module specifier from config or `SHIPPED_PACKAGES`.
 * @param appModulesUrl - the host application's own module URL, the anchor bare
 *   names resolve against (`module-spec.ts`); omitted means library-level.
 * @returns the exported plugin.
 */
export async function loadPluginModule(spec: string, appModulesUrl?: string): Promise<AnyPlugin> {
  const target = resolveModuleSpec(spec, process.cwd(), undefined, appModulesUrl);
  let module: Record<string, unknown>;
  try {
    module = (await import(target)) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`cannot load plugin "${spec}": ${errMessage(err)}`);
  }
  const candidate = module['default'] ?? module['plugin'];
  if (!isPluginExport(candidate)) {
    throw new Error(
      `plugin "${spec}" does not export a plugin (default or "plugin") — expected `
        + '{ name, inject?, manifest?, Config?, apply(ctx, config) }',
    );
  }
  return candidate;
}

/**
 * The plugin shape a module must export.
 *
 * A module still written against the removed `{ name, activate(ctx) }` facade is
 * rejected with its own message rather than silently registering nothing.
 */
export function isPluginExport(value: unknown): value is AnyPlugin {
  if (typeof value === 'function') return true;
  if (typeof value !== 'object' || value === null) return false;
  const shape = value as { apply?: unknown; activate?: unknown };
  if (typeof shape.activate === 'function' && typeof shape.apply !== 'function') {
    throw new Error(
      'this module uses the removed { name, activate(ctx) } plugin API — '
        + 'rewrite it as { name, manifest?, Config?, apply(ctx, config) }',
    );
  }
  return typeof shape.apply === 'function';
}

/** A plugin row that carries no behaviour: the placeholder for an unloadable row. */
function placeholder(id: string): AnyPlugin {
  return { name: id, apply: () => undefined };
}

/**
 * The log seam `buildTree` reports discovery through.
 *
 * The roster passes its root context log (`env.root.log`), so an override or a
 * broken discovered directory lands on the same stderr the rest of assembly
 * uses — no second logging system. `buildTree` called without one (tests,
 * embedders) simply stays silent; the rows still carry what the panel needs.
 */
export type TreeLog = (level: 'warn' | 'error' | 'info', message: string) => void;

/**
 * The default for a row discovery found but the operator never named.
 *
 * A discovered directory is code the operator has not vouched for, so
 * discovery alone must never activate it: the row is drawn OFF (the panel can
 * reopen it, exactly like an `advanced` row) whatever tier the plugin
 * declares — INCLUDING `core`. A `core` tier declares that a row cannot be
 * switched off ONCE THE OPERATOR HAS ADOPTED IT; it is not a licence for a
 * directory someone dropped into `~/.noa/plugins/` to execute on boot. Going
 * through `rowEnabled` here would let `isRequiredTier` force such a row ON,
 * which is why the silent-override case returns `false` directly instead.
 * When the operator HAS named the row, `rowEnabled` stays the single decision
 * (so an explicit `enabled: false` still cannot switch an adopted `core` row
 * off — the normal tier invariant, unchanged).
 * @param manifest - the discovered plugin's manifest.
 * @param override - the operator row for this id, if any.
 * @returns whether the row loads.
 */
function discoveredEnabled(_manifest: PluginManifest, override?: PluginEntryConfig): boolean {
  if (override?.enabled !== undefined) return rowEnabled(_manifest, override);
  return false;
}

/**
 * `buildTree`'s discovery seam, kept OFF `CreateKernelOptions` so the public
 * assembly input gains no test-only knob in production wiring: the roster
 * passes its `env.root.log` (the one log the boot already prints to) and,
 * in tests, the temp roots to scan. Production scans the real user root and,
 * when `NOA_ENABLE_PROJECT_PLUGINS=1`, `<rootDir>/.noa/plugins/`.
 */
export interface TreeDiscoveryOptions {
  /** Reports overrides and broken discovered directories (default: silent). */
  readonly log?: TreeLog;
  /** Discovery roots by source; a test supplies temp roots here. */
  readonly roots?: Partial<Record<DiscoverySource, string>>;
  /** Whether the project root is scanned (default: `NOA_ENABLE_PROJECT_PLUGINS=1`). */
  readonly projectEnabled?: boolean;
}

/**
 * Resolve the desired tree.
 *
 * Sources, in load order: the in-process built-ins, the surface's own
 * contributions, the shipped optional packages, then every spec the operator
 * added. `entries` is applied LAST and by id, so it only ever overrides — it
 * never reorders the shipped tree, and an id matching nothing becomes a visible
 * marked row instead of a silent no-op.
 *
 * ## Three-source discovery (`bundled → user → project`)
 *
 * On top of that order, the spec sources are layered Hermes-style: after the
 * built-ins and surface contributions (which no discovery can shadow — `seen`
 * still wins for them), a shipped package, a user directory and a project
 * directory that share an id resolve project > user > bundled, later wins, and
 * each replacement is logged one line through the caller's log (`opts.log`,
 * wired to `env.root.log` by the roster). Operator `entries` specs are NOT a
 * discovery layer: they keep their existing place after the shipped packages,
 * and a directory id an entry also names is the same row — the entry's switch
 * and config decide it, discovery only supplies a module when the bare spec
 * would not resolve.
 *
 * Scanning is lazy (only here), a missing root is silent, and one broken
 * directory becomes one failed row — never a thrown tree. A discovered row the
 * operator never named defaults OFF (`discoveredEnabled`): discovery makes a
 * plugin VISIBLE, it does not activate it.
 *
 * `entries` is a PARAMETER rather than a read of `opts.config`: the caller holds
 * the live list, which a config write refreshes (see `reroster`). Reaching for
 * the assembly snapshot here is what made a settings flip re-roster the tree it
 * had before the flip.
 *
 * @param builtins - this build's in-process plugins, already option-bound.
 * @param entries - the operator's `plugins.entries`, currently in force.
 * @param opts - the assembly options (surface contributions are read from here).
 * @param discovery - the discovery seam (log + scan roots); production omits
 *   it and the tree scans the real roots with project discovery gated by
 *   `NOA_ENABLE_PROJECT_PLUGINS=1`.
 * @returns the rows, in activation order, including off and unloadable ones.
 */
export async function buildTree(
  builtins: readonly AnyPlugin[],
  entries: readonly PluginEntryConfig[],
  opts: CreateKernelOptions,
  discovery: TreeDiscoveryOptions = {},
): Promise<PluginRow[]> {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const rows: PluginRow[] = [];
  const seen = new Set<string>();

  const place = (
    id: string,
    plugin: AnyPlugin,
    origin: PluginOrigin,
    extra: Omit<PluginEntryOptions, 'id' | 'plugin' | 'config' | 'disabled'> = {},
    error?: string,
    discovered = false,
  ): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const override = byId.get(id);
    const manifest = manifestOf(plugin);
    // Whether a row is ON is ONE rule, shared with every other reader of that
    // question (core's `rowEnabled`): `core` rows cannot be switched off, and
    // every other row follows the operator's override — which a contributor's
    // intent can seed into `byId` above — else its tier's default.
    const enabled = discovered ? discoveredEnabled(manifest, override) : rowEnabled(manifest, override);
    const config = override?.config;
    rows.push({
      id,
      plugin,
      enabled,
      config,
      origin,
      manifest,
      ...(error !== undefined ? { error } : {}),
      options: {
        id,
        plugin,
        ...(config !== undefined ? { config } : {}),
        disabled: !enabled,
        ...extra,
      },
    });
  };

  for (const plugin of builtins) place(pluginName(plugin, 'anonymous'), plugin, 'builtin');
  for (const contribution of opts.extraPlugins ?? []) {
    const { id, plugin, config, disabled, ...rest } = contribution;
    // A contributed row must carry its own PLUGIN, and one that does not is refused
    // loudly rather than dropped. The loader has no group-subtree concept, so a
    // row with no plugin names itself on the way out.
    if (plugin === undefined) {
      throw new Error(
        `plugin row "${id}" carries no plugin — a contributed row must carry one`,
      );
    }
    const before = rows.length;
    place(
      id,
      plugin,
      'surface',
      {
        ...rest,
        ...(config !== undefined ? { config } : {}),
      },
    );
    const row = rows[before];
    /**
     * A contributor's `disabled` is a row-level DEFAULT, not a second switch.
     *
     * Dropping it (destructuring it and never reading it, as this loop used to)
     * breached the public `PluginEntryOptions.disabled`: the contributor said
     * "do not activate this row" and the row activated anyway. Honoured, it means
     * for a contributed row exactly what it means for the operator's own — the row
     * STAYS (the panel must be able to reopen it), no fiber is created and `apply`
     * never runs.
     *
     * Priority: the OPERATOR outvotes the contributor. `plugins.entries` is the
     * final intent (`enabled` is the only switch), so a contribution can never pin
     * a feature against the config document — `disabled` fills only the operator's
     * SILENCE (a row they never named, or named without `enabled`). Under both
     * sits the plugin's own tier default. The decision is not re-derived here: it
     * goes to the same ONE rule `place` calls (`rowEnabled`), with the
     * contributor's intent as the override, so a `core` row still cannot be
     * switched off.
     *
     * `place` skips a duplicate id without pushing a row, which is how the absent
     * `row` reports "this call placed nothing".
     */
    const silent = byId.get(id)?.enabled === undefined;
    if (row === undefined || disabled === undefined || !silent) continue;
    const enabled = rowEnabled(row.manifest, { enabled: !disabled });
    rows[before] = { ...row, enabled, options: { ...row.options, disabled: !enabled } };
  }

  // ---- spec rows and three-source discovery --------------------------------
  //
  // The spec loop below places rows in the historical order (shipped, then
  // operator entries). Discovery is resolved BEFORE it, as one candidate per
  // id: bundled (the shipped specs themselves) < user < project, later wins
  // and logs the override. Built-ins and surface contributions placed above
  // keep `seen`, so no discovered id can shadow them — the guard never moved.
  const log: TreeLog = discovery.log ?? (() => undefined);
  const projectOn = discovery.projectEnabled ?? projectPluginsEnabled();
  const userRoot = discovery.roots?.user ?? userDiscoveryRoot();
  const projectRoot = discovery.roots?.project ?? projectDiscoveryRoot(opts.rootDir);
  const discoveredById = new Map<string, DiscoveredPlugin>();
  for (const found of [...scanPluginRoot(userRoot, 'user'), ...(projectOn ? scanPluginRoot(projectRoot, 'project') : [])]) {
    const prior = discoveredById.get(found.id);
    if (prior !== undefined) {
      log('warn', `plugin "${found.id}" from ${prior.source} (${prior.dir}) overridden by ${found.source} (${found.dir})`);
    }
    discoveredById.set(found.id, found);
  }
  // A shipped spec is the bundled layer of the same id space: a user/project
  // directory named `@noa/plugin-ptc` overrides the bundled package.
  for (const spec of SHIPPED_PACKAGES) {
    const found = discoveredById.get(spec);
    if (found !== undefined) {
      log('warn', `plugin "${spec}" from bundled (${spec}) overridden by ${found.source} (${found.dir})`);
    }
  }

  /**
   * Place (or fail) one spec row — the ONE failure contract for every
   * spec-loaded row. `discovered` marks a row that came from a scanned
   * directory: it defaults OFF when the operator never named it, and a broken
   * discovered directory is news even then (the operator may not know the
   * folder is being scanned at all).
   */
  const placeSpec = async (
    spec: string,
    loadSpec: string,
    found: DiscoveredPlugin | undefined,
    isShipped: boolean,
  ): Promise<void> => {
    const override = byId.get(spec);
    try {
      place(spec, await loadPluginModule(loadSpec, opts.appModulesUrl), 'extra', {}, undefined, found !== undefined);
    } catch (err) {
      // A shipped package that is simply absent must not paint an error on a
      // panel nobody touched. Anything the operator NAMED, and anything this
      // build claims to ship, has to say why it is not there. A discovered
      // directory the operator never named also stays visible, with its
      // reason on the log (below) rather than the row — it is OFF by default.
      if (override === undefined && !isShipped && found === undefined) {
        // Still claim the id: a later discovery layer for it must not retry.
        seen.add(spec);
        return;
      }
      seen.add(spec);
      if (found !== undefined) {
        log('error', `discovered plugin "${spec}" (${found.source}: ${found.dir}) failed to load: ${errMessage(err)}`);
      }
      /**
       * OPERATOR intent decides whether this row is OFF or BROKEN, and the two
       * must not be conflated: `describePlugins` reads a reasonless, fiberless
       * row as `disabled`, so carrying an error here is what painted a red 失败
       * on a row nobody was ever going to load.
       *
       * "Is this row OFF?" is ONE question with ONE rule, and it is NOT
       * re-derived here. The module is what failed, so its `manifest` is exactly
       * what is unavailable: the tier therefore comes from `failedRowTier` (a
       * fact of this build, stated once at the bottom of this file), and the
       * decision itself is handed to the very same `rowEnabled` the activation
       * path calls (`place` above, same `byId` override). That is what makes the
       * three ways a row can be off agree by construction instead of by
       * coincidence: an explicit `enabled: false`, a tier whose default is off
       * (`advanced`, which is what a shipped extension package is), and a row the
       * operator never wrote at all.
       *
       * The consequence is the contract: an OFF row carries NO reason — it is not
       * meant to load, so its load failure is not news — while an OPEN row keeps
       * it, which is where the reason can be acted on. The panel draws it, the
       * startup banner prints it, and re-opening a closed row rebuilds this row
       * with the intent to load, bringing the reason back with it.
       */
      const manifest: PluginManifest = { title: spec, description: '', tier: failedRowTier(spec) };
      const open = found !== undefined ? discoveredEnabled(manifest, override) : rowEnabled(manifest, override);
      rows.push({
        id: spec,
        plugin: placeholder(spec),
        // `false` is the FACT (no module, so nothing is loaded and no fiber
        // exists); `open` above is the operator's intent, and only the intent
        // decides whether the reason is this row's news.
        enabled: false,
        config: override?.config,
        origin: 'extra',
        manifest,
        ...(open ? { error: errMessage(err) } : {}),
        // A row that could not be imported has nothing to activate; it exists so
        // the panel can say why. `manifests` still draws it.
        options: { id: spec, plugin: placeholder(spec), disabled: true },
      });
    }
  };

  // 1) Shipped packages (bundled), overridden by a same-id discovery when one
  //    exists: the discovered module loads INSTEAD of the bundled spec, never
  //    in addition — one row per id, the later layer wins.
  for (const spec of SHIPPED_PACKAGES) {
    if (seen.has(spec)) continue;
    const found = discoveredById.get(spec);
    if (found !== undefined && found.spec === '') {
      await placeSpec(spec, found.dir, found, true);
      continue;
    }
    await placeSpec(spec, found?.spec ?? spec, found, true);
  }
  // 2) Discovered directories no shipped spec claims: visible rows, off by
  //    default when the operator never named them. An id a builtin or surface
  //    row already claimed is not shadowed (the `seen` guard in `place`).
  for (const found of discoveredById.values()) {
    if (seen.has(found.id) || SHIPPED_PACKAGES.includes(found.id)) continue;
    await placeSpec(found.id, found.spec === '' ? found.dir : found.spec, found, false);
  }
  // 3) Operator entry specs, exactly as before. An entry whose id discovery
  //    already placed is the same row (its switch/config already applied);
  //    a bare entry spec keeps resolving by `resolveModuleSpec`'s three
  //    branches untouched.
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    await placeSpec(entry.id, entry.id, undefined, false);
  }

  return rows;
}

/**
 * The tier to draw a row under when its module could NOT be imported.
 *
 * ## Why this exists at all
 *
 * Reaching the `catch` above means `import()` failed, and a plugin's manifest
 * lives INSIDE the module that failed — there is no `manifestOf(plugin)` to ask.
 * The row used to be hardcoded `standard`, which is a declaration contradicting
 * the product's own knowledge in two ways at once: it decided whether the row was
 * OFF (it cannot — `standard` is ON by default) and it drew the row in the
 * `standard` group, for an `advanced` package the product knows ships OFF. So the
 * one row this failure path exists to describe was described wrongly, in both of
 * the fields that decide what the operator sees.
 *
 * ## Why this source (option B, chosen over "report every unreadable row")
 *
 * The specifiers in `SHIPPED_PACKAGES` are built by THIS repository and listed
 * here on purpose, so their tier is a fact of the build — statable without the
 * module, exactly as their manifests state it. Every one of them is an extension
 * package, and every extension package ships `advanced` (default off); the
 * fallback is stated rather than listed per-name so this stays ONE list that
 * cannot drift from itself. The conservative alternative (report a failure for
 * every row whose manifest cannot be read) would leave the reported defect in
 * place: a missing shipped package would keep printing a failure line, on every
 * start, for a row the operator never opened.
 *
 * A THIRD-PARTY spec gets `standard` — the same fail-open default core gives a
 * manifest-less plugin (`manifestOf`). That is safe here precisely because it is
 * fail-open in the LOUD direction: `standard` is ON by default, so a third-party
 * row the operator named still reports its load failure. Silencing a real failure
 * would take an id this build claims to ship.
 *
 * The copy is not left to rot: `test/plugin-tree.test.ts` compares this answer
 * with the tier the package itself declares.
 * @param spec - the module specifier that failed to import.
 * @returns the tier to draw the row under, and the default its switch follows.
 */
function failedRowTier(spec: string): PluginManifest['tier'] {
  return SHIPPED_PACKAGES.includes(spec) ? 'advanced' : 'standard';
}
