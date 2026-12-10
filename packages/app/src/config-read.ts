/**
 * Read-side answers about the plugin tree, taken from the RAW document rather
 * than from a loaded `Config`.
 *
 * Ported from nova's `packages/cli/src/config-read.ts`: the load path runs
 * `expandDeep`, so a loaded `Config` has already replaced `{env:NAME}` with the
 * secret and can no longer answer "which variable does this row name?".
 *
 * Nothing here knows any plugin: a row is `{ id, enabled?, config? }`, and what
 * lives inside `config` is the owning plugin's business.
 */
import { docFile, plainMember, readDoc } from './config-doc.js';
import { expandConfigDocument } from './config-expand.js';
import { migrateConfigDocument } from './config-migrate.js';

/** One plugin row as stored on disk. */
export interface StoredPluginEntry {
  readonly id: string;
  readonly enabled?: boolean;
  readonly config?: unknown;
}

/**
 * The `plugins.entries` rows as stored, in file order.
 *
 * Read from the RAW document because the loaded `Config` is a boot-time snapshot
 * and this list is exactly what a running process's edit changes. It is what the
 * kernel re-rosters from, so it must be the expanded-on-load shape the config
 * itself gets.
 *
 * ## Why a broken document is NOT read as "no rows"
 *
 * The caller is a re-roster, and a re-roster that sees zero rows reports "the QQ
 * row is absent, run `noa init`" — which is the wrong next action for a file
 * somebody just broke mid-edit, and it sends them to a command that refuses to
 * run because the file exists. Swallowing the read error is what made a
 * transient syntax error indistinguishable from an uninstalled channel.
 *
 * So: a MISSING file is `[]` (the supported first-run state, and there is nothing
 * to preserve), and anything else — unparseable JSON, an unreadable file — is
 * THROWN. A re-roster that cannot read the tree must keep serving the tree it
 * already has rather than replace it with an invented empty one; the caller
 * decides that, and it can only decide it if it is told.
 * @param homedir - Override for tests; defaults to the real home.
 * @returns the rows; [] only when the file (or the list) is absent.
 */
export async function readPluginEntries(homedir?: string): Promise<StoredPluginEntry[]> {
  const doc = await readDoc(docFile(homedir)).catch((err: unknown) => {
    // Same sentinel `readDoc` uses, and the same one `config-doc.ts` treats as
    // "empty document": a first run has no config at all.
    if (err instanceof Error && err.message.startsWith('missing config')) return undefined;
    throw err;
  });
  // Deprecated row keys must be gone before the tree validates each row against
  // its plugin's strict schema — this read is what a re-roster rebuilds from.
  if (doc !== undefined) migrateConfigDocument(doc);
  // The kernel re-rosters from these rows and must receive the SAME expanded shape
  // loadConfig gives the boot seed: the on-disk writer deliberately preserves
  // literal `{env:NAME}` references (see readPluginEntry), and handing a plugin
  // fiber the raw placeholder makes an already-set secret look like an unresolved
  // variable. Plugin rows expand LENIENTLY (an unresolved reference stays literal,
  // and the owning plugin reports it via unresolvedRef); a throw from a core-section
  // reference is guarded and falls back to the raw document rather than failing the
  // live re-read (a running process's core refs were resolved at boot).
  let source: unknown = doc;
  if (doc !== undefined) {
    try {
      source = expandConfigDocument(doc).value;
    } catch {
      source = doc;
    }
  }
  const entries = plainMember(source, 'plugins')?.['entries'];
  if (!Array.isArray(entries)) return [];
  const rows: StoredPluginEntry[] = [];
  for (const raw of entries) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate['id'] !== 'string' || candidate['id'].length === 0) continue;
    rows.push({
      id: candidate['id'],
      ...(typeof candidate['enabled'] === 'boolean' ? { enabled: candidate['enabled'] } : {}),
      ...(candidate['config'] !== undefined ? { config: candidate['config'] } : {}),
    });
  }
  return rows;
}

/**
 * The skill disable list as stored (`skills.disable`).
 *
 * Read live for the same reason the plugin rows are: a running kernel re-reads
 * the document on a file change, and a boot-time copy would make a hand edit of
 * this one field the half of the config that silently did nothing. A missing
 * file is `[]` (first run); anything unreadable or unparseable is THROWN so the
 * caller can keep the list already in force instead of enabling everything.
 * @param homedir - Override for tests; defaults to the real home.
 * @returns the disabled skill names, in file order.
 */
export async function readSkillsDisable(homedir?: string): Promise<readonly string[]> {
  const doc = await readDoc(docFile(homedir)).catch((err: unknown) => {
    if (err instanceof Error && err.message.startsWith('missing config')) return undefined;
    throw err;
  });
  if (doc === undefined) return [];
  const disable = plainMember(doc, 'skills')?.['disable'];
  if (!Array.isArray(disable)) return [];
  return disable.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}
