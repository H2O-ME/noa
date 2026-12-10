import os from 'node:os';
import path from 'node:path';

/** The on-disk layout: `~/.noa/` (the ONE data root) plus `~/.agents/`. */
export const APP_DIR = '.noa';

/** This product's home: `~/.noa/`. Overridable homedir for tests. */
export function appHome(homedir: string = os.homedir()): string {
  return path.join(homedir, APP_DIR);
}

/** `~/.agents/` — the cross-tool agent data directory other tools share. */
export function agentsHome(homedir: string = os.homedir()): string {
  return path.join(homedir, '.agents');
}

export function userConfigPath(homedir: string = os.homedir()): string {
  return path.join(appHome(homedir), 'config.json');
}

/** Sessions root (codex-style date buckets): `~/.noa/sessions/YYYY/MM/DD/`. */
export function sessionsRoot(homedir: string = os.homedir()): string {
  return path.join(appHome(homedir), 'sessions');
}

/**
 * `~/.noa/plugins/` — the USER plugin root: a plain package directory (its own
 * `package.json`, its own `node_modules/`) where a user installs third-party
 * plugins without touching wherever the product itself lives — `nova plugin
 * add <pkg>`, or `pnpm add` run in this directory.
 *
 * Bare specifiers in `plugins.entries` / `surfaces` are looked up here as a
 * FALLBACK (see `plugins/src/module-spec.ts`): a name the product can already
 * resolve keeps resolving where it did, so installing here never shadows a
 * bundled package by accident.
 */
export function userPluginsDir(homedir: string = os.homedir()): string {
  return path.join(appHome(homedir), 'plugins');
}

/**
 * `<base>/.agents/skills` — the standard skills root and the ONLY definition of
 * the `.agents` layout. `base` is a home for the user level, a project root for
 * the project level; both levels read the same convention.
 */
export function agentsSkillsRoot(base: string = os.homedir()): string {
  return path.join(agentsHome(base), 'skills');
}

/** Local-timezone YYYY/MM/DD parts (the context fragment's `today` and the date bucket share this source). */
export function localDateKey(now: Date = new Date()): [string, string, string] {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return [yyyy, mm, dd];
}

/** The date bucket a new session lands in (cross-day runs switch buckets). */
export function sessionDateBucket(now: Date = new Date()): string {
  return localDateKey(now).join('/');
}

/** Directory new sessions are created in (startup assembly and /new share it). */
export function newSessionDir(): string {
  return path.join(sessionsRoot(), sessionDateBucket());
}

/** Cache root: `~/.noa/cache/` (model catalog etc. live alongside the spill). */
export function cacheRoot(homedir: string = os.homedir()): string {
  return path.join(appHome(homedir), 'cache');
}

/**
 * `~/.noa/memory/` — the agent's durable notes and the vector index derived
 * from them.
 *
 * Inside the app home, NOT the workspace: memory belongs to the AGENT, not to
 * whichever project it is pointed at. A workspace switch must not lose it, and
 * a note must never land in the operator's repository (which is also why this
 * cannot be a `write` under the workspace root).
 *
 * Homedir is resolved at CALL time, never cached: the test harness redirects
 * `HOME`/`USERPROFILE` per suite, so a module-level constant would write into
 * the real home from every test.
 */
export function memoryDir(homedir: string = os.homedir()): string {
  return path.join(appHome(homedir), 'memory');
}

/** `~/.noa/cron.json` — the durable schedule store (see `cron.ts`). */
export function cronPath(homedir: string = os.homedir()): string {
  return path.join(appHome(homedir), 'cron.json');
}

/**
 * Tool-output spill root — `~/.noa/cache/tool-outputs/` (the trusted read
 * root exemption) or, with `sessionId`, that session's own group dir.
 */
export function toolOutputsDir(sessionId?: string, homedir: string = os.homedir()): string {
  const root = path.join(cacheRoot(homedir), 'tool-outputs');
  return sessionId === undefined ? root : path.join(root, sessionId);
}

/*
 * There is no `uploadsDir`. It named `~/.noa/cache/uploads/`, where a dropped
 * file's bytes were copied so `read_file` could reach them — but a local file
 * already has a path, the model end is pure text, and nothing here reads images
 * or video. The copy therefore fed the model nothing while duplicating the
 * user's bytes in a directory that only ever grew. A prompt references the
 * original path instead, so no such root is needed.
 */
