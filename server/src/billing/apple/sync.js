// Keeps our copy of an Apple subscription right. Apple is the record of what was
// paid; the `entitlements` row (source 'apple', external_id = Apple's original
// transaction id) is a copy. Every path that learns something may have changed (a
// signed transaction handed over by the app, a notification, a status check for
// someone locked out, the daily sweep) does the same thing: ask Apple's App Store
// Server API about that subscription, verify what it signed, and write what it says.
//
// A signed transaction or notification is never written from: it only says which
// subscription to ask about. Apple is never called inside a database transaction;
// work for one subscription goes one at a time through the in-process queue.
//
// This file and jws.js are the only two that read fields of an Apple payload.
import { GRACE_DAYS } from '../../access.js';
import { planForProduct } from '../plans.js';
import { appleKey, serialised } from '../queue.js';
import { AppleError } from './client.js';
import { AppleJwsError, checkTransaction, verifyAppleJws } from './jws.js';

const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LIVE = new Set(['trial', 'active', 'grace']);
// How long "Apple does not know this subscription" is taken to mean "not yet".
const NOT_YET_MS = 24 * 60 * 60 * 1000;

const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const iso = (ms) => new Date(ms).toISOString();

/**
 * What our row for this subscription should say, or null when nothing should be written.
 * `status` is Apple's number for the subscription (1 active, 2 expired, 3 billing retry,
 * 4 billing grace period, 5 revoked); `transaction` and `renewal` are verified payloads.
 *
 *   revoked (a refund)   -> revoked, ending at the refund
 *   1 with a free trial  -> trial
 *   1 otherwise          -> active
 *   4 (Apple's grace)    -> grace, dated so access ends when Apple's grace period does
 *   3 (billing retry)    -> grace, dated at the end of the paid period (so our own
 *                           GRACE_DAYS allowance is what is left)
 *   2                    -> expired
 */
export function entitlementFromApple({ status, transaction, renewal }, now = new Date(), log = console) {
  if (!transaction || typeof transaction !== 'object') return null;
  const id = transaction.originalTransactionId;
  // A copy shared through Family Sharing is not a purchase by this person. It stays off on both products.
  if (transaction.inAppOwnershipType !== 'PURCHASED') return null;

  // A product that is not one of our two plans never becomes access: a row with no plan
  // would open the whole product for something we do not sell. Nothing is written.
  const plan = planForProduct(transaction.productId);
  if (!plan) {
    log.warn(`[billing] Apple subscription ${id} is for a product that is not one of ours (${transaction.productId || 'none'}); nothing written`);
    return null;
  }
  const token = typeof transaction.appAccountToken === 'string' ? transaction.appAccountToken.toLowerCase() : '';
  const row = {
    external_id: id,
    status: null,
    plan,
    expires_at: null,
    cancel_at_period_end: false,
    trial_started_at: null,
    environment: transaction.environment,
    owner_token: UUID.test(token) ? token : null,
    note: null,
  };
  const expires = isTime(transaction.expiresDate) ? transaction.expiresDate : null;

  if (isTime(transaction.revocationDate) || status === 5) {
    return { ...row, status: 'revoked', expires_at: iso(isTime(transaction.revocationDate) ? transaction.revocationDate : now.getTime()), note: 'Refunded by Apple' };
  }
  if (status === 2) return { ...row, status: 'expired', expires_at: iso(expires ?? now.getTime()) };
  if (status !== 1 && status !== 3 && status !== 4) {
    log.warn(`[billing] Apple subscription ${id} has a status this build does not know: ${status}`);
    return null;
  }
  if (!expires) {
    // A paid row with no end date would be access for ever; better no row at all.
    log.warn(`[billing] Apple subscription ${id} has status ${status} but no expiry date; nothing written`);
    return null;
  }

  row.cancel_at_period_end = renewal?.autoRenewStatus === 0;
  if (status === 1) {
    const trial = transaction.offerType === 1 && transaction.offerDiscountType === 'FREE_TRIAL';
    return {
      ...row,
      status: trial ? 'trial' : 'active',
      expires_at: iso(expires),
      trial_started_at: trial && isTime(transaction.purchaseDate) ? iso(transaction.purchaseDate) : null,
    };
  }
  if (status === 4) {
    // access.js allows GRACE_DAYS past `expires_at`: date the row so that allowance runs
    // out exactly when Apple's grace period does, and never before the paid period ended.
    const graceEnd = isTime(renewal?.gracePeriodExpiresDate) ? renewal.gracePeriodExpiresDate : null;
    return { ...row, status: 'grace', expires_at: iso(graceEnd ? Math.max(graceEnd - GRACE_MS, expires) : expires) };
  }
  // Billing retry: Apple is still trying the card and gives no grace of its own.
  return { ...row, status: 'grace', expires_at: iso(expires) };
}

/** May this VantraRun account use sandbox (test) purchases on this server? */
export function sandboxAllowed(config, email) {
  const apple = config?.apple;
  if (!apple) return false;
  if (apple.sandboxEveryone) return true;
  return Boolean(email) && (apple.sandboxEmails || []).includes(String(email).toLowerCase());
}

/**
 * The account's Apple row to show and to act on: the newest one that has not ended
 * (so a `grace` row past its allowance still counts, and the paywall can say why).
 */
export async function appleRowOf(db, userId) {
  const [row] = await db.query(
    `select * from entitlements
      where user_id = $1 and source = 'apple' and status not in ('expired', 'revoked')
      order by created_date desc, id desc
      limit 1`,
    [userId]
  );
  return row || null;
}

const same = (a, b) => (a === null || a === undefined ? b === null || b === undefined : b !== null && b !== undefined && new Date(a).getTime() === new Date(b).getTime());

/**
 * Writes what Apple said about one subscription, in one short transaction. Nothing here
 * calls Apple. Who owns the subscription, in order:
 *   1. the account Apple's latest transaction names (appAccountToken), if it exists.
 *      Always: a row that sits on another account moves;
 *   2. otherwise the account the row is already on; with no row, the signed-in account
 *      that presented a valid transaction for it (`presentedBy`);
 *   3. otherwise nobody, and nothing is written.
 * One row per subscription (the table refuses a second), so one Apple subscription
 * opens one account at a time.
 */
async function writeSubscription(db, config, next, presentedBy) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await writeOnce(db, config, next, presentedBy);
    if (result) return result;
    // The row moved to another account between the look and the lock: look again.
  }
  throw new AppleError(409, 'The subscription kept changing while it was being written.');
}

/**
 * One try. Locks are taken in the order account deletion takes them (the account's row,
 * then its entitlements), so the two can wait for each other but never deadlock: every
 * account that could own the subscription is locked first, in id order, and only then
 * the subscription's row. Returns null when the row changed hands in between.
 */
function writeOnce(db, config, next, presentedBy) {
  return db.tx(async (tx) => {
    const [seen] = await tx.query(`select user_id from entitlements where source = 'apple' and external_id = $1`, [next.external_id]);
    const candidates = [...new Set([next.owner_token, seen?.user_id, presentedBy].filter(Boolean))].sort();
    const accounts = candidates.length
      ? await tx.query('select id, email from users where id = any($1::uuid[]) order by id for no key update', [candidates])
      : [];
    const [existing] = await tx.query(`select * from entitlements where source = 'apple' and external_id = $1 for update`, [next.external_id]);
    if ((existing?.user_id ?? null) !== (seen?.user_id ?? null)) return null;
    const account = (id) => accounts.find((entry) => entry.id === id) || null;

    const was = existing?.user_id ?? null;
    let owner = next.owner_token ? account(next.owner_token) : null;
    if (!owner && existing) owner = account(existing.user_id);
    if (!owner && !existing && presentedBy) owner = account(presentedBy);
    if (!owner) return { outcome: 'no_owner', userId: null, row: existing || null, was };

    const others = presentedBy && owner.id !== presentedBy;

    if (next.environment === 'Sandbox' && !sandboxAllowed(config, owner.email)) {
      // A test purchase on a server that does not take them from this account: no row is
      // made, and one made while the account was on the list stops counting.
      let row = existing || null;
      if (existing && LIVE.has(existing.status)) {
        [row] = await tx.query(
          `update entitlements set status = 'expired', cancel_at_period_end = false, updated_date = now() where id = $1 returning *`,
          [existing.id]
        );
      }
      return { outcome: others ? 'other_account' : 'sandbox_refused', userId: owner.id, row, was };
    }

    const plan = next.plan;
    const unchanged =
      existing &&
      existing.user_id === owner.id &&
      existing.status === next.status &&
      (existing.plan ?? null) === plan &&
      same(existing.expires_at, next.expires_at) &&
      Boolean(existing.cancel_at_period_end) === next.cancel_at_period_end &&
      existing.environment === next.environment &&
      (existing.note ?? null) === next.note;

    let row = existing;
    if (!unchanged) {
      [row] = await tx.query(
        `insert into entitlements (user_id, source, status, plan, expires_at, cancel_at_period_end, external_id, environment, note)
         values ($1, 'apple', $2, $3, $4, $5, $6, $7, $8)
         on conflict (source, external_id) where external_id is not null
         do update set
           user_id = excluded.user_id,
           status = excluded.status,
           plan = excluded.plan,
           expires_at = excluded.expires_at,
           cancel_at_period_end = excluded.cancel_at_period_end,
           environment = excluded.environment,
           note = excluded.note,
           updated_date = now()
         returning *`,
        [owner.id, next.status, plan, next.expires_at, next.cancel_at_period_end, next.external_id, next.environment, next.note]
      );
    }
    // The account's one free trial is used up by a trial in either store.
    if (next.trial_started_at) {
      await tx.query('update users set trial_used_at = $2 where id = $1 and trial_used_at is null returning id', [owner.id, next.trial_started_at]);
    }
    return { outcome: others ? 'other_account' : unchanged ? 'unchanged' : 'written', userId: owner.id, row, was };
  });
}

// What Apple's API returned is verified like anything else Apple signs. A failure here is
// not the caller's doing: it is treated as Apple being unreachable, and nothing is written.
function verified(jws, config, what) {
  try {
    return verifyAppleJws(jws, { roots: config.apple.roots });
  } catch (error) {
    if (error instanceof AppleJwsError) throw new AppleError(502, `Apple's answer could not be verified (${what}: ${error.reason}).`);
    throw error;
  }
}

/**
 * Asks Apple about one subscription and writes what it says.
 *
 * Returns `{ outcome, userId, row, was }`:
 *   written          the row was made or changed
 *   unchanged        the row already said the same (`updated_date` included, it is left alone)
 *   other_account    `presentedBy` is not the account that owns it (the row was still
 *                    brought up to date for its real owner)
 *   sandbox_refused  a sandbox purchase, and its owner is not on the sandbox list
 *   not_found        Apple does not know the subscription in that environment, or it is
 *                    not one this server takes (a family-shared copy, an unknown status,
 *                    a product that is not ours)
 *   not_yet          Apple does not know it, but what was presented (`presentedAt`, the
 *                    purchase date of a signed transaction) is under a day old: Apple's
 *                    own servers can lag a purchase, so the caller must ask again later
 *                    and must not treat it as settled
 *   no_owner         no account to give it to; nothing written
 * `userId` is the owner, `was` the account the row was on before.
 *
 * Apple is asked with no transaction open and no row held. Never call this from inside a
 * transaction, or from inside other work queued under the same subscription.
 * Throws AppleError when Apple cannot be reached; nothing is written then.
 */
export function syncAppleSubscription(db, apple, config, { originalTransactionId, environment, presentedBy = null, presentedAt = null }) {
  const id = String(originalTransactionId);
  return serialised(appleKey(id), async () => {
    const answer = await apple.getSubscriptionStatuses(id, environment);
    const item = (answer?.items || []).find((entry) => entry.originalTransactionId === id);
    const nothing = { outcome: 'not_found', userId: null, row: null, was: null };
    if (!item || typeof item.signedTransactionInfo !== 'string') {
      // Apple signed a transaction for this a moment ago and its API does not have it yet.
      const fresh = typeof presentedAt === 'number' && Date.now() - presentedAt < NOT_YET_MS;
      return fresh ? { ...nothing, outcome: 'not_yet' } : nothing;
    }

    const transaction = verified(item.signedTransactionInfo, config, 'transaction');
    let checked;
    try {
      checked = checkTransaction(transaction, config);
    } catch {
      return nothing;
    }
    // Apple answered about something other than what was asked: not ours to write.
    if (checked.originalTransactionId !== id || checked.environment !== environment) return nothing;
    const renewal = typeof item.signedRenewalInfo === 'string' ? verified(item.signedRenewalInfo, config, 'renewal information') : null;

    const next = entitlementFromApple({ status: item.status, transaction, renewal });
    if (!next) {
      // The subscription is now on a product that is not one of ours. A row written while
      // it was must not keep the account open on the strength of that older answer: it is
      // ended (kept, not deleted, so a later answer about a product of ours revives it).
      if (!planForProduct(transaction.productId)) {
        await db.query(
          `update entitlements set status = 'expired', cancel_at_period_end = false, updated_date = now()
            where source = 'apple' and external_id = $1 and status in ('trial', 'active', 'grace') returning id`,
          [id]
        );
      }
      return nothing;
    }
    return writeSubscription(db, config, next, presentedBy);
  });
}

/**
 * The daily safety net for Apple rows: subscriptions our table says are running but
 * whose period has passed. Either a renewal notice was lost or an ending was. Apple is
 * asked about each, one at a time, at most `limit` per run, the most recently lapsed
 * first: a renewal whose notice was lost yesterday (someone who paid and may be locked
 * out in two days) comes before a payment Apple has been retrying for weeks, which stays
 * overdue for as long as the retrying lasts. One failure does not stop the others.
 */
export async function syncOverdueApple({ db, apple, config, limit = 50, now = new Date() }) {
  if (!config?.apple?.ready) return { checked: 0, failed: 0 };
  const due = await db.query(
    `select external_id, environment from entitlements
      where source = 'apple' and status in ('trial', 'active', 'grace') and expires_at < $1
      order by expires_at desc, id
      limit $2::int`,
    [now.toISOString(), limit]
  );
  let checked = 0;
  let failed = 0;
  for (const row of due) {
    try {
      await syncAppleSubscription(db, apple, config, { originalTransactionId: row.external_id, environment: row.environment });
      checked += 1;
    } catch (error) {
      failed += 1;
      console.error(`[billing] daily sweep could not check Apple subscription ${row.external_id}: ${error?.message || error}`);
    }
  }
  return { checked, failed };
}
