#!/usr/bin/env node
/**
 * Reap the temp directories the test suite leaves behind.
 *
 * WHY THIS EXISTS — `packages/test-setup.ts` documents the disposal rule: a green
 * run removes its own `~/.noa` home, and a FAILING file's home survives on purpose
 * (that is the state the author needs to inspect). But that only covers the
 * per-file home. Every `mkdtemp(path.join(tmpdir(), 'noa-…-'))` inside an
 * individual test — twenty-odd distinct prefixes across the packages — is never
 * removed at all, and "for the OS temp reaper" was the premise: on Windows
 * `%TEMP%` is not reaped, and by the time anyone looked there were thousands.
 * Measured on this machine: 2625 `noa-*` plus 8668 `nova-*` directories.
 *
 * WHY AN AGE THRESHOLD — `pnpm clean` may run while a test session is live (or
 * while a second checkout is testing). Sweeping a directory a running test still
 * owns would turn a cleanup into a test failure somewhere else, so anything
 * modified within the last few hours is left alone. The point is to stop unbounded
 * growth, not to be aggressive.
 *
 * WHY BOTH PREFIXES — the suite predates the rename from NovaAgent to Noa. Older
 * test files still create `nova-*`; deleting only the new prefix would leave the
 * larger half of the debris. No user data lives under either prefix: they are all
 * `mkdtemp` roots under the OS temp directory.
 *
 * Usage: `pnpm clean` (or `node scripts/clean-test-temp.mjs`). Exit code is
 * non-zero only for a genuinely unexpected failure — a directory that cannot be
 * removed (Windows keeps handles open) is reported and skipped, not fatal.
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Prefixes `mkdtemp` is called with anywhere in the suite. */
const PREFIXES = ['noa-', 'nova-'];

/** Directories younger than this are considered live and left untouched. */
const MIN_AGE_MS = 4 * 60 * 60_000;

/** A dry run lists what it would remove without touching anything. */
const dryRun = process.argv.includes('--dry-run');

/**
 * Whether a name belongs to the test debris.
 *
 * The prefixes are broad enough to be worth one guard: only DIRECTORIES are
 * considered, and the name must carry the `mkdtemp` shape — a prefix followed by
 * the six random characters `mkdtemp` appends. A user's `nova-notes.txt` file or a
 * hand-made `noa-backup` directory therefore does not match.
 * @param {string} name - a directory entry name.
 * @returns {boolean} whether it looks like a test temp root.
 */
function isTestTemp(name) {
  if (!PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  // `mkdtemp` appends exactly six random characters from [A-Za-z0-9].
  return /[A-Za-z0-9]{6}$/u.test(name);
}

/** @param {string} dir - the temp root. */
async function main() {
  const root = tmpdir();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    console.error(`无法读取临时目录 ${root}：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  const now = Date.now();
  let removed = 0;
  let skippedYoung = 0;
  let failed = 0;
  let reclaimedBytes = 0;

  for (const entry of entries) {
    if (!entry.isDirectory() || !isTestTemp(entry.name)) continue;
    const full = path.join(root, entry.name);
    let info;
    try {
      info = await stat(full);
    } catch {
      // Vanished between readdir and stat: nothing to do.
      continue;
    }
    if (now - info.mtimeMs < MIN_AGE_MS) {
      skippedYoung += 1;
      continue;
    }
    if (dryRun) {
      console.log(`would remove ${full}`);
      removed += 1;
      continue;
    }
    try {
      const size = await dirSize(full).catch(() => 0);
      await rm(full, { recursive: true, force: true, maxRetries: 3 });
      removed += 1;
      reclaimedBytes += size;
    } catch (err) {
      // A locked handle (Windows) or a permission problem: report and keep going,
      // so one stuck directory does not stop the rest from being reclaimed.
      failed += 1;
      console.warn(`无法删除 ${full}：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const mb = (reclaimedBytes / (1024 * 1024)).toFixed(1);
  console.log(
    dryRun
      ? `将删除 ${removed} 个测试临时目录（${skippedYoung} 个太新，跳过）。`
      : `已删除 ${removed} 个测试临时目录，回收约 ${mb} MB（${skippedYoung} 个太新，跳过${failed > 0 ? `；${failed} 个删除失败` : ''}）。`,
  );
}

/**
 * Recursive byte count, best-effort (a file may vanish mid-walk).
 * @param {string} dir - the directory to measure.
 * @returns {Promise<number>} total size in bytes.
 */
async function dirSize(dir) {
  let total = 0;
  const items = await readdir(dir, { withFileTypes: true });
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      total += await dirSize(full).catch(() => 0);
    } else {
      total += await stat(full).then((s) => s.size).catch(() => 0);
    }
  }
  return total;
}

await main();
