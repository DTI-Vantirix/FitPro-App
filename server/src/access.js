// The one place that answers "may this account use the product, and why".
// Every source of access writes a row to `entitlements` (migration 005): an
// invite code, a free pass from the owner, and later Stripe and Apple. Admins
// pass by role and need no row.
import { requireUser } from './auth/users.js';
import { HttpError } from './lib/http.js';

// A paid period that has just ended still counts for this long, so a renewal
// notice that arrives late never locks out someone who paid.
export const GRACE_DAYS = 3;
const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;

const LIVE_STATUSES = new Set(['trial', 'active', 'grace']);
const PAID_SOURCES = new Set(['stripe', 'apple']);
const FREE_SOURCES = new Set(['invite', 'admin']);

/**
 * Is this entitlement row good at `now`? Only a free pass may have no end date. A paid
 * row without one is never good: it would be access for ever from one missing value.
 * (The table refuses such a row too; this is the same rule where the decision is made.)
 */
export function isLive(row, now = new Date()) {
  if (!row || !LIVE_STATUSES.has(row.status)) return false;
  if (row.expires_at === null || row.expires_at === undefined) return FREE_SOURCES.has(row.source);
  const end = new Date(row.expires_at).getTime();
  if (Number.isNaN(end)) return false;
  return now.getTime() <= end + GRACE_MS;
}

const endOf = (row) => (row.expires_at ? new Date(row.expires_at).getTime() : Infinity);

// Paid before free; among paid, the one that lasts longest; an invite before a hand grant.
function better(a, b) {
  const paid = Number(PAID_SOURCES.has(b.source)) - Number(PAID_SOURCES.has(a.source));
  if (paid) return paid;
  if (endOf(a) !== endOf(b)) return endOf(b) > endOf(a) ? 1 : -1;
  return a.source < b.source ? 1 : a.source > b.source ? -1 : 0;
}

function reasonFor(row) {
  if (PAID_SOURCES.has(row.source)) return row.status === 'trial' ? 'trial' : 'subscription';
  return row.source === 'invite' ? 'invite' : 'granted';
}

const NO_ACCESS = { allowed: false, admin: false, reason: null, source: null, plan: null, expires_at: null, cancel_at_period_end: false };

/** Works out an account's access from its role and its entitlement rows. */
export function decideAccess(user, rows, now = new Date()) {
  if (user?.role === 'admin') return { ...NO_ACCESS, allowed: true, admin: true, reason: 'admin' };
  const best = rows.filter((row) => isLive(row, now)).sort(better)[0];
  if (!best) return { ...NO_ACCESS };
  return {
    allowed: true,
    admin: false,
    reason: reasonFor(best),
    source: best.source,
    plan: best.plan ?? null,
    expires_at: best.expires_at ? new Date(best.expires_at).toISOString() : null,
    cancel_at_period_end: Boolean(best.cancel_at_period_end),
  };
}

export async function accessOf(db, user) {
  if (user?.role === 'admin') return decideAccess(user, []);
  if (!user?.id) return { ...NO_ACCESS };
  const rows = await db.query('select * from entitlements where user_id = $1', [user.id]);
  return decideAccess(user, rows);
}

/**
 * The same answer with two things the phone needs to decide how long it may be used
 * with no signal (docs/native-contract.md):
 *  - `renews`: the subscription the answer reports is running and set to renew (a trial
 *    or a paid period, not cancelled, no payment being retried);
 *  - `free_pass`: the account also holds a live invite code or free pass, so its access
 *    does not end with any paid period.
 * Kept out of decideAccess: the admin list spreads that answer into each person.
 */
export async function accessForDevice(db, user) {
  if (user?.role === 'admin' || !user?.id) return { ...(await accessOf(db, user)), renews: false, free_pass: false };
  const rows = await db.query('select * from entitlements where user_id = $1', [user.id]);
  const found = decideAccess(user, rows);
  const live = rows.filter((row) => isLive(row));
  const reported = live.sort(better)[0];
  return {
    ...found,
    renews: Boolean(reported && PAID_SOURCES.has(reported.source) && (reported.status === 'trial' || reported.status === 'active') && !reported.cancel_at_period_end),
    free_pass: live.some((row) => FREE_SOURCES.has(row.source)),
  };
}

export const hasAccess = async (db, user) => (await accessOf(db, user)).allowed;

// What an account without access is told. It names only what is on offer: while
// SUBSCRIPTIONS is off nothing is for sale, so the way in is an invite code.
export const NO_ACCESS_CODE = 'no_access';

export const noAccessMessage = (config) =>
  config?.subscriptions
    ? 'Subscribe or enter an invite code to use VantraRun.'
    : 'Enter an invite code to use VantraRun.';

/**
 * For every route that is part of the product: the signed-in user, or 401 when
 * nobody is signed in, or 403 when the account has no access. Routes a person
 * without access still needs (account, invite codes, access status) use
 * requireUser instead.
 */
export async function requireAccess(ctx) {
  const user = requireUser(ctx);
  // `code` lets a screen tell this refusal from any other 403 (admins only, an unverified
  // email) and show the way in. The phone sorts by status alone and is not affected.
  if (!(await hasAccess(ctx.db, user))) throw new HttpError(403, noAccessMessage(ctx.config), { code: NO_ACCESS_CODE });
  return user;
}

/**
 * Gives every redeemed invite code (a row in `access_grants`) its `invite` entitlement
 * when it has none. Migration 005 did this once; this repeats it at every start, because
 * the previous build may serve traffic after that migration has run (a rollback, or the
 * old instance during a deploy) and it writes `access_grants` only. Without this, people
 * who redeemed a code in that window would be locked out by this build.
 * A row that already exists is never touched, so a revoked pass stays revoked.
 * Returns how many rows were added.
 */
export async function syncInviteEntitlements(db) {
  const added = await db.query(
    `insert into entitlements (user_id, source, status, granted_by, created_date)
     select g.user_id, 'invite', 'active', g.code, coalesce(g.granted_at, g.created_date)
       from access_grants g
      where not exists (select 1 from entitlements e where e.user_id = g.user_id and e.source = 'invite')
     on conflict (user_id, source) where source in ('invite', 'admin') do nothing
     returning id`,
    []
  );
  return added.length;
}

/**
 * Gives an account a free pass: `invite` (a redeemed code) or `admin` (granted by
 * hand). One row per account and source. Granting again leaves a pass that is
 * still good as it is, and brings back one that was revoked (forgetting who revoked it).
 * Call inside a transaction.
 */
export async function grantFree(tx, { userId, source, grantedBy = null, note = null }) {
  if (!FREE_SOURCES.has(source)) throw new Error(`grantFree is for free passes only, not "${source}"`);
  const [row] = await tx.query(
    `insert into entitlements (user_id, source, status, granted_by, note)
     values ($1, $2, 'active', $3, $4)
     on conflict (user_id, source) where source in ('invite', 'admin')
     do update set
       granted_by = case when entitlements.status = 'active' then entitlements.granted_by else excluded.granted_by end,
       note = case when entitlements.status = 'active' then entitlements.note else excluded.note end,
       status = 'active',
       revoked_by = null,
       revoked_at = null,
       expires_at = null,
       updated_date = now()
     returning *`,
    [userId, source, grantedBy, note]
  );
  return row;
}
