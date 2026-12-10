/**
 * Three-source plugin discovery (`buildTree`'s 4th `discovery` parameter):
 * bundled (`SHIPPED_PACKAGES`) < user (`~/.noa/plugins/`) < project
 * (`.noa/plugins/`, opt-in only) — Hermes-style same-id override, logged once
 * per replacement, builtins never shadowed, discovered rows off by default.
 *
 * Every test drives `buildTree` with temp roots via the `discovery` seam, so
 * no test touches the real `~/.noa/plugins/` and the default (no seam) path
 * stays production behaviour.
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Plugin } from '@noa/core';
import {
  buildTree,
  projectPluginsEnabled,
  scanPluginRoot,
  type PluginEntryConfig,
  type TreeLog,
} from '../src/plugin-tree.js';

/** A provider stub: `buildTree` never calls it, but `opts` requires one. */
const provider = {
  async *stream() {
    yield { type: 'text_delta' as const, text: 'ok' };
  },
};

function opts(rootDir: string, entries: readonly PluginEntryConfig[]) {
  return { rootDir, provider, config: { approval: 'auto' as const, plugins: { entries } } };
}

/** A minimal valid plugin module; `title` distinguishes layers in assertions. */
function pluginModule(title: string, tier = 'standard'): string {
  return `export default { name: ${JSON.stringify(title)}, manifest: { title: ${JSON.stringify(title)}, description: '', tier: ${JSON.stringify(tier)} }, apply: () => {} };\n`;
}

/** Write `<root>/<id>/index.mjs` (id may be scoped: `@scope/name`). */
async function writeDiscovered(root: string, id: string, title: string, tier = 'standard'): Promise<void> {
  const dir = path.join(root, ...id.split('/'));
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'index.mjs'), pluginModule(title, tier));
}

/** Fresh temp roots: `[userRoot, projectRoot, workRoot]`. */
async function roots(): Promise<{ user: string; project: string; work: string }> {
  const base = await mkdtemp(path.join(tmpdir(), 'noa-discovery-'));
  return {
    user: path.join(base, 'user-plugins'),
    project: path.join(base, 'project-plugins'),
    work: path.join(base, 'work'),
  };
}

describe('projectPluginsEnabled', () => {
  it('is on only for exactly "1"', () => {
    expect(projectPluginsEnabled({ NOA_ENABLE_PROJECT_PLUGINS: '1' })).toBe(true);
    expect(projectPluginsEnabled({})).toBe(false);
    expect(projectPluginsEnabled({ NOA_ENABLE_PROJECT_PLUGINS: 'true' })).toBe(false);
    expect(projectPluginsEnabled({ NOA_ENABLE_PROJECT_PLUGINS: '0' })).toBe(false);
  });
});

describe('scanPluginRoot', () => {
  it('returns [] silently for a missing root and skips files', async () => {
    const { user } = await roots();
    expect(scanPluginRoot(user, 'user')).toEqual([]);
    await mkdir(user, { recursive: true });
    await writeFile(path.join(user, 'README.md'), 'not a plugin');
    expect(scanPluginRoot(user, 'user')).toEqual([]);
    await writeDiscovered(user, 'plain', 'Plain');
    await writeDiscovered(user, '@scope/named', 'Scoped');
    const found = scanPluginRoot(user, 'user');
    expect(found.map((f) => f.id)).toEqual(['@scope/named', 'plain']);
    expect(found.find((f) => f.id === 'plain')?.spec).toMatch(/index\.mjs$/u);
  });

  it('reads package.json main and exports["."].default entries', async () => {
    const { user } = await roots();
    const viaMain = path.join(user, 'via-main');
    await mkdir(viaMain, { recursive: true });
    await writeFile(path.join(viaMain, 'package.json'), JSON.stringify({ main: './entry.mjs' }));
    await writeFile(path.join(viaMain, 'entry.mjs'), pluginModule('ViaMain'));
    const viaExports = path.join(user, 'via-exports');
    await mkdir(viaExports, { recursive: true });
    await writeFile(
      path.join(viaExports, 'package.json'),
      JSON.stringify({ exports: { '.': { types: './entry.d.ts', default: './entry.mjs' } } }),
    );
    await writeFile(path.join(viaExports, 'entry.mjs'), pluginModule('ViaExports'));
    const found = scanPluginRoot(user, 'user');
    expect(found.find((f) => f.id === 'via-main')?.spec).toMatch(/entry\.mjs$/u);
    expect(found.find((f) => f.id === 'via-exports')?.spec).toMatch(/entry\.mjs$/u);
  });
});

describe('buildTree · three-source discovery', () => {
  it('discovers a user plugin as a visible row, OFF by default, and activates it when named enabled', async () => {
    const { user, project, work } = await roots();
    await writeDiscovered(user, 'my-plugin', 'UserTitle');

    const logs: string[] = [];
    const log: TreeLog = (_level, message) => logs.push(message);
    const seam = { roots: { user, project }, projectEnabled: false, log };

    // Never named in entries: visible, off, nothing activated.
    const off = await buildTree([], [], opts(work, []), seam);
    const offRow = off.find((row) => row.id === 'my-plugin');
    expect(offRow, 'discovered row must be listed').toBeDefined();
    expect(offRow?.enabled).toBe(false);
    expect(offRow?.options.disabled).toBe(true);
    expect(offRow?.manifest.title).toBe('UserTitle');
    expect(offRow?.error).toBeUndefined();

    // Named with enabled omitted (config only): still off — discovery supplies
    // the explicit-off default whenever the operator stays silent.
    const silent = await buildTree([], [{ id: 'my-plugin' }], opts(work, [{ id: 'my-plugin' }]), seam);
    expect(silent.find((row) => row.id === 'my-plugin')?.enabled).toBe(false);

    // Named enabled: on.
    const on = await buildTree([], [{ id: 'my-plugin', enabled: true }], opts(work, [{ id: 'my-plugin', enabled: true }]), seam);
    const onRow = on.find((row) => row.id === 'my-plugin');
    expect(onRow?.enabled).toBe(true);
    expect(onRow?.options.disabled).toBe(false);
  });

  it('a core-tier discovered directory stays OFF until the operator adopts it', async () => {
    const { user, work } = await roots();
    await writeDiscovered(user, 'core-drop', 'CoreTierDrop', 'core');

    const seam = { roots: { user }, projectEnabled: false };

    // `core` would normally be un-switchable, but a directory nobody adopted is
    // not an adopted row: discovery must never be an execution trigger.
    const off = await buildTree([], [], opts(work, []), seam);
    expect(off.find((row) => row.id === 'core-drop')?.enabled).toBe(false);

    // Named but silent: still off — the operator has not said "enabled".
    const silent = await buildTree([], [{ id: 'core-drop' }], opts(work, [{ id: 'core-drop' }]), seam);
    expect(silent.find((row) => row.id === 'core-drop')?.enabled).toBe(false);

    // Once explicitly adopted, the normal tier invariant applies: on, and an
    // explicit `enabled: false` cannot switch a core row off.
    const adopted = await buildTree(
      [],
      [{ id: 'core-drop', enabled: true }],
      opts(work, [{ id: 'core-drop', enabled: true }]),
      seam,
    );
    expect(adopted.find((row) => row.id === 'core-drop')?.enabled).toBe(true);
    const refusedOff = await buildTree(
      [],
      [{ id: 'core-drop', enabled: false }],
      opts(work, [{ id: 'core-drop', enabled: false }]),
      seam,
    );
    expect(refusedOff.find((row) => row.id === 'core-drop')?.enabled).toBe(true);
  });

  it('project > user: later layer wins and logs the override once', async () => {
    const { user, project, work } = await roots();
    await writeDiscovered(user, 'shared', 'UserLayer');
    await writeDiscovered(project, 'shared', 'ProjectLayer');

    const logs: Array<{ level: string; message: string }> = [];
    const log: TreeLog = (level, message) => logs.push({ level, message });
    const rows = await buildTree([], [], opts(work, []), {
      roots: { user, project },
      projectEnabled: true,
      log,
    });
    const row = rows.find((candidate) => candidate.id === 'shared');
    expect(row?.manifest.title).toBe('ProjectLayer');
    const overrides = logs.filter((entry) => entry.message.includes('overridden by project'));
    expect(overrides).toHaveLength(1);
    expect(overrides[0]?.message).toContain('from user');
  });

  it('project discovery is off by default: the user layer wins when the gate is closed', async () => {
    const { user, project, work } = await roots();
    await writeDiscovered(user, 'shared', 'UserLayer');
    await writeDiscovered(project, 'shared', 'ProjectLayer');

    const rows = await buildTree([], [], opts(work, []), {
      roots: { user, project },
      projectEnabled: false,
    });
    expect(rows.find((row) => row.id === 'shared')?.manifest.title).toBe('UserLayer');

    // And without the seam's override, the env gate alone decides.
    const prev = process.env.NOA_ENABLE_PROJECT_PLUGINS;
    try {
      delete process.env.NOA_ENABLE_PROJECT_PLUGINS;
      const closed = await buildTree([], [], opts(work, []), { roots: { user, project } });
      expect(closed.find((row) => row.id === 'shared')?.manifest.title).toBe('UserLayer');
      process.env.NOA_ENABLE_PROJECT_PLUGINS = '1';
      const open = await buildTree([], [], opts(work, []), { roots: { project } });
      // `open` carries only the project root seam; user falls back to the real
      // home (no 'shared' there), so the project title must surface.
      expect(open.find((row) => row.id === 'shared')?.manifest.title).toBe('ProjectLayer');
    } finally {
      if (prev === undefined) delete process.env.NOA_ENABLE_PROJECT_PLUGINS;
      else process.env.NOA_ENABLE_PROJECT_PLUGINS = prev;
    }
  });

  it('a user directory overrides a bundled shipped package of the same id, logged once', async () => {
    const { user, project, work } = await roots();
    await writeDiscovered(user, '@noa/plugin-ptc', 'UserPtc');

    const logs: Array<{ level: string; message: string }> = [];
    const log: TreeLog = (level, message) => logs.push({ level, message });
    const rows = await buildTree([], [], opts(work, []), {
      roots: { user, project },
      projectEnabled: false,
      log,
    });
    const row = rows.find((candidate) => candidate.id === '@noa/plugin-ptc');
    expect(row?.manifest.title).toBe('UserPtc');
    expect(logs.filter((entry) => entry.message.includes('from bundled')).length).toBeGreaterThanOrEqual(1);
    // One row per id: the bundled copy was replaced, not duplicated.
    expect(rows.filter((candidate) => candidate.id === '@noa/plugin-ptc')).toHaveLength(1);
  });

  it('never shadows a builtin with a discovered directory of the same id', async () => {
    const { user, project, work } = await roots();
    await writeDiscovered(user, 'bash', 'ShadowAttempt');
    const builtin: Plugin = {
      name: 'bash',
      manifest: { title: 'RealBash', description: '', tier: 'standard' },
      apply: () => undefined,
    };
    const rows = await buildTree([builtin], [], opts(work, []), {
      roots: { user, project },
      projectEnabled: false,
    });
    const bashRows = rows.filter((row) => row.id === 'bash');
    expect(bashRows).toHaveLength(1);
    expect(bashRows[0]?.manifest.title).toBe('RealBash');
    expect(bashRows[0]?.origin).toBe('builtin');
  });

  it('one broken discovered directory becomes a visible off row + an error log, and the tree completes', async () => {
    const { user, project, work } = await roots();
    await mkdir(path.join(user, 'broken'), { recursive: true });
    await writeFile(path.join(user, 'broken', 'index.mjs'), 'this is not valid javascript ;;;\n');
    await writeDiscovered(user, 'healthy', 'Healthy');
    await mkdir(path.join(user, 'no-entry'), { recursive: true });

    const logs: Array<{ level: string; message: string }> = [];
    const log: TreeLog = (level, message) => logs.push({ level, message });
    const rows = await buildTree([], [], opts(work, []), {
      roots: { user, project },
      projectEnabled: false,
      log,
    });
    const broken = rows.find((row) => row.id === 'broken');
    expect(broken, 'broken discovered row must stay visible').toBeDefined();
    expect(broken?.enabled).toBe(false);
    // Off-by-default rows carry no row error (the existing OFF≠failed contract);
    // the reason is on the log instead.
    expect(broken?.error).toBeUndefined();
    expect(logs.some((entry) => entry.level === 'error' && entry.message.includes('broken'))).toBe(true);

    const noEntry = rows.find((row) => row.id === 'no-entry');
    expect(noEntry, 'entry-less directory must stay visible').toBeDefined();
    expect(noEntry?.enabled).toBe(false);
    expect(logs.some((entry) => entry.level === 'error' && entry.message.includes('no-entry'))).toBe(true);

    // The healthy sibling is unaffected and the tree completed.
    const healthy = rows.find((row) => row.id === 'healthy');
    expect(healthy?.manifest.title).toBe('Healthy');
    expect(healthy?.enabled).toBe(false);
  });
});
