import { randomUUID } from 'node:crypto';

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

/**
 * A session id is a single safe path segment: the generated `sess_<hex>`, and the
 * same value is used to name the log file and derived spill directories. Reject
 * anything containing separators, a drive colon, a leading dot (`.` / `..`), or
 * over-long content so an id read back from a tampered/corrupt log header cannot
 * traverse out of the sessions or cache roots. Alphanumerics, underscore, dash and
 * an internal dot are all real-id / UUID shapes; everything else is not.
 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function isSafeSessionId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_SESSION_ID_RE.test(id);
}
