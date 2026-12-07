/** From a purchase at Apple to an open account. Plain TypeScript: no React, no network
 * of its own, no purchase library. The store and the server call are handed in.
 *
 * The rule that matters most: a purchase is finished (Apple is told it was delivered)
 * only after the VantraRun server has answered for it. If the call fails, Apple keeps
 * the purchase as undelivered and hands it over again the next time the app opens, so a
 * person who paid is never left outside because one request was lost. */
import type { Store, StorePurchase } from './store';

export type ClaimOutcome = 'claimed' | 'yours' | 'other_account' | 'sandbox_refused' | 'invalid';
export type ClaimResult = { originalTransactionId: string | null; outcome: ClaimOutcome };
export type ClaimAnswer = { allowed: boolean; results: ClaimResult[] };

export type FlowDeps = {
  /** The server's `apple_claim` (billing/api.ts). Rejects on a network error or any refusal. */
  api: { claim(token: string, jws: string[]): Promise<ClaimAnswer> };
  store: Store;
  token: string;
};

export const OTHER_ACCOUNT = 'This Apple subscription is already linked to another VantraRun account. Sign in to that account, or delete it and then choose Restore purchases here.';
export const NOT_USABLE = 'This purchase could not be used on this account. If you were charged, email info@dtisys.com.';
export const NOTHING_FOUND = 'No subscription was found for this Apple account.';

/** The server takes at most this many signed transactions in one call. */
const PER_CALL = 10;
/** Past a paid period that is cancelled or whose payment failed: the server's own allowance. */
const GRACE_DAYS = 3;
/** Past a paid period that is set to renew (see allowedUntil). */
const RENEWING_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Hands purchases to the server, then finishes each one the server gave an outcome for,
 * whatever the outcome: one it refused for good must not be offered again for ever. On a
 * network error or a server error nothing is finished and the error is thrown.
 */
export async function deliver({ api, store, token }: FlowDeps, purchases: StorePurchase[]): Promise<ClaimAnswer> {
  let allowed = false;
  const results: ClaimResult[] = [];
  for (let start = 0; start < purchases.length; start += PER_CALL) {
    const batch = purchases.slice(start, start + PER_CALL);
    const answer = await api.claim(token, batch.map((purchase) => purchase.jws));
    allowed = answer.allowed;
    for (let i = 0; i < batch.length; i++) {
      const result = answer.results[i];
      if (!result) continue;
      results.push(result);
      // Apple refusing to finish changes nothing for the account; it offers the purchase again later.
      await store.finish(batch[i]).catch(() => {});
    }
  }
  return { allowed, results };
}

function refusal(results: ClaimResult[]): string {
  return results.some((result) => result.outcome === 'other_account') ? OTHER_ACCOUNT : NOT_USABLE;
}

/** Apple's purchase sheet for one product, then the hand-over to the server. */
export async function purchase(deps: FlowDeps, productId: string, appAccountToken: string): Promise<'opened' | 'cancelled' | 'pending' | { refused: string }> {
  const bought = await deps.store.buy(productId, appAccountToken);
  if (bought.kind !== 'purchased') return bought.kind;
  const answer = await deliver(deps, [bought.purchase]);
  return answer.allowed ? 'opened' : { refused: refusal(answer.results) };
}

/**
 * "Restore purchases": what this Apple account owns is handed to the server. Apple is
 * asked to bring the phone's record up to date (which may ask for the Apple account
 * password) only when the phone knows of nothing.
 */
export async function restore(deps: FlowDeps): Promise<'opened' | 'nothing' | { refused: string }> {
  let owned = await deps.store.current();
  if (!owned.length) {
    await deps.store.syncWithApple();
    owned = await deps.store.current();
  }
  if (!owned.length) return 'nothing';
  const answer = await deliver(deps, owned);
  if (answer.allowed) return 'opened';
  // This account's own subscription, and it has ended: there is nothing to restore.
  if (answer.results.length > 0 && answer.results.every((result) => result.outcome === 'claimed' || result.outcome === 'yours')) return 'nothing';
  return { refused: refusal(answer.results) };
}

/**
 * Until when a phone with no signal may still start a run, worked out from an allowed
 * answer. Null means no limit.
 *  - A free pass (an invite code, access granted by the owner) or an admin: no limit.
 *    Also when a free pass stands behind a subscription (`free_pass`): the account's
 *    access does not end with the paid period.
 *  - A subscription set to renew (`renews`: a trial or a paid period, not cancelled, no
 *    payment being retried): thirty days past the paid period. The renewal has almost
 *    certainly been paid by then, and the phone simply has not heard: a runner at a
 *    trailhead the morning after a renewal must not be locked out of a product they are
 *    paying for. The server still checks every upload.
 *  - A subscription that is cancelled, in a failed-payment retry, or reported by a server
 *    that does not say: three days past the paid period, the server's own allowance.
 */
export function allowedUntil(access: { expires_at?: string | null; cancel_at_period_end?: boolean; renews?: boolean; free_pass?: boolean }): string | null {
  if (access.free_pass === true) return null;
  const end = typeof access.expires_at === 'string' ? Date.parse(access.expires_at) : NaN;
  if (!Number.isFinite(end)) return null;
  const days = access.renews === true && access.cancel_at_period_end !== true ? RENEWING_DAYS : GRACE_DAYS;
  return new Date(end + days * DAY_MS).toISOString();
}

/**
 * May a phone that cannot reach the server still be used? `cache` is what was remembered
 * after the last allowed answer. With nothing remembered the answer is yes: that is a
 * sign-in which passed the check before this rule existed (the caller has already
 * required that it passed once on this phone). A phone clock set back is an accepted leak.
 */
export function offlineAllowed(cache: { allowedUntil: string | null } | null, now: number): boolean {
  if (!cache) return true;
  if (cache.allowedUntil === null) return true;
  const until = Date.parse(cache.allowedUntil);
  return Number.isFinite(until) && now <= until;
}
