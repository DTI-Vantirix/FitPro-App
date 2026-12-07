import { accessOf, decideAccess, isLive } from '../access.js';
import { AppleError } from '../billing/apple/client.js';
import { AppleJwsError, checkTransaction, transactionMoment, verifyAppleJws } from '../billing/apple/jws.js';
import { appleRowOf, syncAppleSubscription } from '../billing/apple/sync.js';
import { APPLE_PRODUCTS, APPLE_SUBSCRIPTION_GROUP, PLANS, TRIAL_DAYS } from '../billing/plans.js';
import { StripeError } from '../billing/stripe.js';
import { accountKey, serialised } from '../billing/queue.js';
import { ensureCustomer, stripeRowOf, syncCustomer } from '../billing/sync.js';
import { recordServerError } from '../errors.js';
import { HttpError, rateLimiter } from '../lib/http.js';

// A subscription bought on the website: what the account has, and the way to
// Stripe's checkout. Open to an account without access (that is who needs it).
// Stripe is only ever reached through `stripe` (src/billing/stripe.js).
const UNAVAILABLE = 'Subscriptions are not available right now.';
const PROVIDER_DOWN = 'We could not reach the payment provider. Try again in a moment.';

const checkoutLimit = rateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: 'Too many attempts to start checkout. Try again in an hour.',
});

const iso = (value) => (value ? new Date(value).toISOString() : null);

const notOver = (row) => row.status !== 'expired' && row.status !== 'revoked';
const shownSubscription = (row) => ({
  plan: row.plan ?? null,
  status: row.status,
  expires_at: iso(row.expires_at),
  cancel_at_period_end: Boolean(row.cancel_at_period_end),
});
const planShown = ({ price, per }) => ({ price, per });

/**
 * What the screens show, on the website and on the phone. Reads our own tables only;
 * never calls Stripe or Apple. `subscription` is the Stripe one (as it always was) and
 * `apple.subscription` the one bought in the iPhone app; `paid` says which store the
 * account's live subscription is in.
 */
export async function subscriptionStatus(db, config, user) {
  const [account] = await db.query('select trial_used_at, stripe_customer_id from users where id = $1', [user.id]);
  const paidRows = await db.query(
    `select * from entitlements where user_id = $1 and source in ('stripe', 'apple') order by created_date desc, id desc`,
    [user.id]
  );
  const shown = paidRows.find((row) => row.source === 'stripe' && notOver(row));
  const appleShown = paidRows.find((row) => row.source === 'apple' && notOver(row));
  const live = paidRows.filter((row) => isLive(row));
  return {
    selling: Boolean(config.selling),
    trial_available: !account?.trial_used_at,
    customer: Boolean(account?.stripe_customer_id),
    subscription: shown ? shownSubscription(shown) : null,
    // Paid twice (two tabs, two devices, or once in each store): both are kept, and the owner refunds one.
    duplicate: live.length >= 2,
    // The store the live subscription is in. With one in each, the one the access check
    // reports (access.js: the one that lasts longest).
    paid: decideAccess({ role: 'user' }, live).source,
    apple: {
      // May the iPhone app offer Apple's purchase: the switch and the Apple keys.
      selling: Boolean(config.sellingInApp),
      products: { ...APPLE_PRODUCTS },
      group: APPLE_SUBSCRIPTION_GROUP,
      // What the app passes to Apple with a purchase, so Apple's record names this account.
      app_account_token: user.id,
      subscription: appleShown ? { ...shownSubscription(appleShown), environment: appleShown.environment ?? null } : null,
    },
    // The website's prices, so the phone hard-codes none.
    web: {
      selling: Boolean(config.selling),
      plans: { monthly: planShown(PLANS.monthly), annual: planShown(PLANS.annual) },
      plus_tax: true,
    },
  };
}

// The prices configured at Stripe must be the ones people are shown. Checked before a
// checkout and then trusted for ten minutes, per Stripe client: a price edited in Stripe's
// dashboard while the server is running stops checkout within that time, not at the next
// restart. A mismatch is not remembered at all, so putting the price right at Stripe is
// enough to start selling again. (`now` is here so a test can move the clock.)
export const priceCheck = { everyMs: 10 * 60 * 1000, now: Date.now };
const pricesCheckedAt = new WeakMap();

function priceProblem(plan, price) {
  const expected = PLANS[plan];
  if (price?.currency !== 'usd') return `is in ${price?.currency || 'no currency'}, not usd`;
  if (price?.unit_amount !== expected.amountCents) return `is ${price?.unit_amount} cents, not ${expected.amountCents}`;
  const recurring = price?.recurring || {};
  if (recurring.interval !== expected.interval || (recurring.interval_count ?? 1) !== 1) {
    return `renews every ${recurring.interval_count ?? 1} ${recurring.interval || 'nothing'}, not every ${expected.interval}`;
  }
  return null;
}

async function pricesMatch(db, stripe, config) {
  const checkedAt = pricesCheckedAt.get(stripe);
  if (checkedAt !== undefined && priceCheck.now() - checkedAt < priceCheck.everyMs) return true;
  pricesCheckedAt.delete(stripe);
  for (const plan of Object.keys(PLANS)) {
    const priceId = config.stripe.prices[plan];
    const problem = priceProblem(plan, await stripe.retrievePrice(priceId));
    if (problem) {
      const error = new Error(`The Stripe price for the ${plan} plan (${priceId}) does not match what people are shown: it ${problem}. Nobody can subscribe until it does.`);
      console.error(`[billing] ${error.message}`);
      recordServerError(db, error, { method: 'POST', pathname: '/api/functions/subscription' });
      return false;
    }
  }
  pricesCheckedAt.set(stripe, priceCheck.now());
  return true;
}

/** Runs work that calls Stripe; any failure there is one clear message of ours, never Stripe's. */
async function withStripe(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StripeError) {
      console.error(`[billing] ${error.message}`);
      throw new HttpError(502, PROVIDER_DOWN);
    }
    throw error;
  }
}

async function checkout({ db, user, body, config, stripe, apple }) {
  if (!config.selling) throw new HttpError(503, UNAVAILABLE);
  checkoutLimit(`checkout:${user.id}`);
  // One subscription per account: someone who pays through Apple is not sold a second
  // one here. Before anything is asked of Stripe, so no customer is made for them.
  // "Pays through Apple" means the Apple subscription still opens the account, or Apple is
  // retrying its payment. Any other Apple row on record is a stale copy (its period ran
  // out and nothing was heard): Apple is asked before anything is sold, and nothing is
  // sold on a guess when it cannot be asked.
  const viaApple = () => new HttpError(409, 'You already have a subscription through the iPhone app. Manage it on your iPhone: Settings, your name, Subscriptions.');
  const stillApples = (row) => Boolean(row) && (row.status === 'grace' || isLive(row));
  let appleRow = await appleRowOf(db, user.id);
  if (stillApples(appleRow)) throw viaApple();
  if (appleRow && config.apple?.ready) {
    try {
      await syncAppleSubscription(db, apple, config, { originalTransactionId: appleRow.external_id, environment: appleRow.environment });
    } catch (error) {
      if (!(error instanceof AppleError)) throw error;
      console.error(`[billing] ${error.message}`);
      throw new HttpError(502, PROVIDER_DOWN);
    }
    appleRow = await appleRowOf(db, user.id);
    if (stillApples(appleRow)) throw viaApple();
  }
  if (!(await withStripe(() => pricesMatch(db, stripe, config)))) throw new HttpError(503, UNAVAILABLE);

  const plan = typeof body.plan === 'string' && Object.prototype.hasOwnProperty.call(PLANS, body.plan) ? body.plan : null;
  if (!plan) throw new HttpError(400, 'Choose the monthly or the annual plan.');

  // A tester, a free pass or an admin is never asked for a card.
  const access = await accessOf(db, user);
  if (access.allowed && access.reason !== 'trial' && access.reason !== 'subscription') {
    throw new HttpError(409, 'You already have access, so there is nothing to pay.');
  }
  const subscribed = () => new HttpError(409, 'You already have a subscription. Manage it in Settings.');
  if (await stripeRowOf(db, user.id)) throw subscribed();

  // One at a time per account (in this process), so two tabs share one customer and leave
  // one open session. No transaction is open and no row is held while Stripe is called:
  // each read and write below is its own short statement. A Stripe failure after the
  // customer was made keeps the customer id, so the next try uses the same customer.
  return serialised(accountKey(user.id), () =>
    withStripe(async () => {
      const known = await ownCustomer(db, user);
      const customerId = known || (await ensureCustomer(db, stripe, user));

      // The person may have paid a moment ago in another tab, with the webhook still on its
      // way: ask Stripe before selling a second subscription. This also lets them in.
      // (A customer made a moment ago has nothing to ask about.)
      if (known) {
        await syncCustomer(db, stripe, config, customerId);
        if (await stripeRowOf(db, user.id)) throw subscribed();
      }

      for (const open of await stripe.listOpenCheckoutSessions(customerId)) {
        await stripe.expireCheckoutSession(open.id);
      }
      const [account] = await db.query('select trial_used_at from users where id = $1', [user.id]);
      const session = await stripe.createCheckoutSession({
        customerId,
        userId: user.id,
        priceId: config.stripe.prices[plan],
        trialDays: account?.trial_used_at ? 0 : TRIAL_DAYS,
        successUrl: `${config.appUrl}/?checkout=success`,
        cancelUrl: `${config.appUrl}/?checkout=cancelled`,
      });
      return { url: session.url };
    })
  );
}

const ownCustomer = async (db, user) =>
  (await db.query('select stripe_customer_id from users where id = $1', [user.id]))[0]?.stripe_customer_id || null;

const refreshLimit = rateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many checks. Wait a few minutes and try again.',
});

/**
 * Asks Stripe about the account's own customer and answers with what it said. Nothing
 * in the request names a customer, a session or a subscription: an account can only
 * ever refresh itself. This is what lets a payer in when the webhook is late or lost.
 */
async function refresh({ db, user, config, stripe }) {
  refreshLimit(`refresh:${user.id}`);
  const customerId = await ownCustomer(db, user);
  if (customerId) await withStripe(() => syncCustomer(db, stripe, config, customerId));
  return { ...(await subscriptionStatus(db, config, user)), allowed: (await accessOf(db, user)).allowed };
}

/** A link to Stripe's own pages for the card, invoices and cancelling. */
async function portal({ db, user, body, config, stripe }) {
  const customerId = await ownCustomer(db, user);
  if (!customerId) throw new HttpError(404, 'You do not have a subscription to manage.');
  const row = body.flow === 'cancel' ? await stripeRowOf(db, user.id) : null;
  const session = await withStripe(() =>
    stripe.createPortalSession({
      customerId,
      returnUrl: `${config.appUrl}/settings?billing=updated`,
      ...(row?.external_id ? { cancelSubscriptionId: row.external_id } : {}),
    })
  );
  return { url: session.url };
}

/** Undoes "cancel at the end of the period" while that period is still running. */
async function resume({ db, user, config, stripe }) {
  const row = await stripeRowOf(db, user.id);
  if (!row || !row.cancel_at_period_end) {
    throw new HttpError(400, 'Your subscription is not set to end, so there is nothing to resume.');
  }
  await withStripe(async () => {
    await stripe.setCancelAtPeriodEnd(row.external_id, false);
    await syncCustomer(db, stripe, config, await ownCustomer(db, user));
  });
  return subscriptionStatus(db, config, user);
}

const claimLimit = rateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many attempts. Wait a few minutes and try again.',
});
const MAX_TRANSACTIONS = 10;
const MAX_TRANSACTION_BYTES = 32768;

/**
 * The iPhone app hands over signed transactions: a purchase just made, or what "Restore
 * purchases" found. Each is checked to be Apple's and ours, and is then used for one
 * thing only: which subscription to ask Apple about (sync.js decides who owns it and
 * writes what Apple says). Nothing in a transaction is written, stored or logged.
 *
 * Answers with the status plus, per transaction, in the order sent:
 *   claimed          it now opens this account, and did not before
 *   yours            it already did
 *   other_account    it belongs to another VantraRun account
 *   sandbox_refused  a test purchase, and this account may not use those here
 *   invalid          anything else, with no reason given
 * A purchase under a day old that Apple's own API does not know yet is none of these: the
 * call answers 503 and the app sends it again.
 */
async function appleClaim({ db, user, body, config, apple }) {
  // The keys, not the switch: a purchase already made is looked after whatever is on sale.
  if (!config.apple?.ready) throw new HttpError(503, UNAVAILABLE);
  const sent = body.transactions;
  if (!Array.isArray(sent) || sent.length < 1 || sent.length > MAX_TRANSACTIONS || !sent.every((jws) => typeof jws === 'string')) {
    throw new HttpError(400, 'Send between one and ten transactions.');
  }
  claimLimit(`apple-claim:${user.id}`);

  const results = [];
  for (const jws of sent) {
    let checked;
    let presentedAt;
    try {
      const payload = verifyAppleJws(jws, { roots: config.apple.roots, maxBytes: MAX_TRANSACTION_BYTES });
      checked = checkTransaction(payload, config);
      presentedAt = transactionMoment(payload);
    } catch (error) {
      if (!(error instanceof AppleJwsError)) throw error;
      results.push({ original_transaction_id: null, outcome: 'invalid' });
      continue;
    }
    let synced;
    try {
      synced = await syncAppleSubscription(db, apple, config, { ...checked, presentedBy: user.id, presentedAt });
    } catch (error) {
      if (!(error instanceof AppleError)) throw error;
      console.error(`[billing] ${error.message}`);
      // The app keeps the transaction and sends it again.
      throw new HttpError(502, PROVIDER_DOWN);
    }
    // Bought minutes ago and Apple's API does not have it yet: not an answer. The whole
    // call fails with an error the app retries, so it finishes nothing and sends it again.
    if (synced.outcome === 'not_yet') throw new HttpError(503, 'Apple has not confirmed this purchase yet. Try again in a moment.');
    let outcome = 'invalid';
    if (synced.outcome === 'other_account' || synced.outcome === 'sandbox_refused') outcome = synced.outcome;
    else if ((synced.outcome === 'written' || synced.outcome === 'unchanged') && synced.userId === user.id) outcome = synced.was === user.id ? 'yours' : 'claimed';
    results.push({ original_transaction_id: checked.originalTransactionId, outcome });
  }
  return { ...(await subscriptionStatus(db, config, user)), allowed: (await accessOf(db, user)).allowed, results };
}

export default async function subscription({ db, user, body, config, stripe, apple }) {
  const action = body?.action || 'status';
  if (action === 'status') return subscriptionStatus(db, config, user);
  if (action === 'checkout') return checkout({ db, user, body, config, stripe, apple });
  if (action === 'apple_claim') return appleClaim({ db, user, body, config, apple });
  // The rest look after a subscription that already exists. They need the keys but not
  // the switch: turning SUBSCRIPTIONS off stops new sales, never the care of a payer.
  const upkeep = { refresh, portal, resume }[action];
  if (!upkeep) throw new HttpError(400, 'Unknown action');
  if (!config.stripe?.ready) throw new HttpError(503, UNAVAILABLE);
  return upkeep({ db, user, body, config, stripe });
}
