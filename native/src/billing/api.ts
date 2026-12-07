/** What the phone asks the VantraRun server about subscriptions (docs/native-contract.md):
 * the account's status, the hand-over of an Apple purchase, the link to the website's
 * payment pages, and whether the server sells at all. Nothing here talks to Apple or to
 * any other host, and no price is written here: the website's prices come in the status. */
import { APP_AUTH_URL, FUNCTIONS_URL } from '../config';
import { ApiError, record, request } from '../run/api';
import type { ClaimAnswer, ClaimOutcome, ClaimResult } from './flow';
import type { Plan } from './store';

export type { ClaimAnswer, ClaimOutcome, ClaimResult };

export type PaidSubscription = {
  plan: Plan | null;
  /** 'trial', 'active' or 'grace' (a payment is being retried). */
  status: string;
  expiresAt: string | null;
  cancelAtPeriodEnd: boolean;
};

export type WebPrice = { price: string; per: string };

export type SubscriptionStatus = {
  /** The account has not had its one free trial yet. */
  trialAvailable: boolean;
  /** The subscription bought on the website, if any. */
  subscription: PaidSubscription | null;
  /** Two live subscriptions on one account. */
  duplicate: boolean;
  /** Which store the live subscription is in. */
  paid: 'stripe' | 'apple' | null;
  apple: {
    /** May this app offer Apple's purchase? */
    selling: boolean;
    products: { monthly: string; annual: string } | null;
    /** What is passed to Apple with a purchase so its record names this account. */
    appAccountToken: string | null;
    subscription: (PaidSubscription & { environment: string | null }) | null;
  };
  web: {
    selling: boolean;
    plans: { monthly: WebPrice; annual: WebPrice } | null;
  };
};

const SUBSCRIPTION_URL = `${FUNCTIONS_URL}/subscription`;
const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const plan = (value: unknown): Plan | null => (value === 'monthly' || value === 'annual' ? value : null);

function subscription(value: unknown): PaidSubscription | null {
  const row = record(value);
  const status = text(row.status);
  if (!status) return null;
  return { plan: plan(row.plan), status, expiresAt: text(row.expires_at), cancelAtPeriodEnd: row.cancel_at_period_end === true };
}

function webPrice(value: unknown): WebPrice | null {
  const row = record(value);
  const price = text(row.price);
  const per = text(row.per);
  return price && per ? { price, per } : null;
}

/** Reads a status answer. A reply without the `apple` block (an older server) means the app may not sell. */
export function readStatus(data: unknown): SubscriptionStatus {
  const root = record(data);
  const apple = record(root.apple);
  const products = record(apple.products);
  const web = record(root.web);
  const plans = record(web.plans);
  const monthly = webPrice(plans.monthly);
  const annual = webPrice(plans.annual);
  const appleSubscription = subscription(apple.subscription);
  return {
    trialAvailable: root.trial_available === true,
    subscription: subscription(root.subscription),
    duplicate: root.duplicate === true,
    paid: root.paid === 'stripe' || root.paid === 'apple' ? root.paid : null,
    apple: {
      selling: apple.selling === true,
      products: text(products.monthly) && text(products.annual) ? { monthly: String(products.monthly), annual: String(products.annual) } : null,
      appAccountToken: text(apple.app_account_token),
      subscription: appleSubscription ? { ...appleSubscription, environment: text(record(apple.subscription).environment) } : null,
    },
    web: { selling: web.selling === true, plans: monthly && annual ? { monthly, annual } : null },
  };
}

export async function getSubscriptionStatus(token: string): Promise<SubscriptionStatus> {
  return readStatus(await request('POST', SUBSCRIPTION_URL, { token, body: { action: 'status' } }));
}

const OUTCOMES: ClaimOutcome[] = ['claimed', 'yours', 'other_account', 'sandbox_refused', 'invalid'];

/** Hands Apple's signed transactions to the server (a new purchase, or Restore purchases). */
export async function claimApplePurchases(token: string, jws: string[]): Promise<SubscriptionStatus & ClaimAnswer> {
  const data = record(await request('POST', SUBSCRIPTION_URL, { token, body: { action: 'apple_claim', transactions: jws }, timeoutMs: 30000 }));
  if (typeof data.allowed !== 'boolean' || !Array.isArray(data.results)) throw new ApiError('The server reply was not understood.', 0);
  const results: ClaimResult[] = data.results.map((entry) => {
    const row = record(entry);
    // An outcome this build does not know is treated as the safest one: not usable.
    return { originalTransactionId: text(row.original_transaction_id), outcome: OUTCOMES.includes(row.outcome as ClaimOutcome) ? (row.outcome as ClaimOutcome) : 'invalid' };
  });
  return { ...readStatus(data), allowed: data.allowed, results };
}

/** The address of the website's payment pages (Stripe's portal) for a subscription bought there. */
export async function getPortalUrl(token: string): Promise<string> {
  const url = text(record(await request('POST', SUBSCRIPTION_URL, { token, body: { action: 'portal' } })).url);
  if (!url || !/^https:\/\//.test(url)) throw new ApiError('The server did not return the payment page.', 0);
  return url;
}

/** Does the server sell subscriptions (so sign-up needs no invite code)? If it cannot be asked: no, as before. */
export async function getAuthOptions(): Promise<{ subscriptions: boolean }> {
  try {
    return { subscriptions: record(await request('GET', `${APP_AUTH_URL}/options`)).subscriptions === true };
  } catch {
    return { subscriptions: false };
  }
}
