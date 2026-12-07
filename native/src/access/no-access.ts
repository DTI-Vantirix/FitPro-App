/** How the phone learns it has lost access while it is open. The server refuses every
 * product call from an account without access with 403 and `code: 'no_access'`
 * (docs/native-contract.md). Each API module tells this file when a reply is one; the
 * access gate listens and asks the server for the account's status again, so the screens
 * show the way back in instead of a row of failed requests.
 *
 * Plain TypeScript, no imports: it sits under every API module. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Is this reply the server saying "this account has no access"? Any other 403 (admins only, an unconfirmed email) is not. */
export function isNoAccess(status: number, data: unknown): boolean {
  return status === 403 && isRecord(data) && data.code === 'no_access';
}

const listeners = new Set<() => void>();

export function onNoAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tells whoever is listening that the server has just refused for lack of access. Never throws. */
export function reportNoAccess(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // a listener's trouble is not the caller's
    }
  }
}

/** For an API module: call with every reply's status and parsed body. */
export function noteReply(status: number, data: unknown): void {
  if (isNoAccess(status, data)) reportNoAccess();
}

/** With access, the status is asked for again on coming to the foreground at most this often. */
export const RECHECK_AFTER_MS = 60000;

/**
 * Should the access status be asked for again now that the app has come to the foreground?
 * Without access: always (the person may be back from paying on the website). With
 * access: when the last answer is over a minute old. After a failed check: yes.
 */
export function shouldRecheck(status: 'blocked' | 'checking' | 'allowed' | 'needs_invite' | 'error', lastCheckedAt: number | null, now: number): boolean {
  if (status === 'needs_invite' || status === 'error') return true;
  if (status === 'allowed') return lastCheckedAt === null || now - lastCheckedAt > RECHECK_AFTER_MS;
  return false;
}
