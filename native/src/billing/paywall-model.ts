/** What the paywall offers and says, as plain rules with no screen: which buttons may be
 * shown to this person, on this phone, in this storefront, and the exact wording that
 * goes with them. Every price is one that was handed in: Apple's own string for a plan
 * in the app, the server's for the website. Nothing here knows a price. */
import type { InviteAccessResult } from '../access/invite-api';
import type { SubscriptionStatus } from './api';
import type { Plan, StorePlan, StorePurchase } from './store';

export type PaywallState = 'plans' | 'stripe_payment_failed' | 'apple_payment_failed' | 'invite_only';

export type PaywallInput = {
  /** The server's subscription status; null while it is loading or when it could not be read. */
  status: SubscriptionStatus | null;
  /** The access gate's last answer (`subscriptions`: does the server sell at all). */
  access: InviteAccessResult | null;
  /** The plans Apple returned; empty until they have loaded. */
  plans: StorePlan[];
  /** Apple still offers this Apple account the free trial. */
  eligible: boolean;
  /** Apple's storefront for this Apple account ('USA'), or null when it cannot be read. */
  storefront: string | null;
  platform: string;
  /** The website's host, for the sentence under its button. */
  webHost: string;
  /** Apple was asked for the plans and did not answer. */
  storeFailed?: boolean;
};

export type PlanChoice = { plan: Plan; title: string; line: string };

export type Paywall = {
  state: PaywallState;
  heading: string;
  lead: string;
  /** Apple's purchase button and the plan choices. */
  showApple: boolean;
  /** "Subscribe on the website": the US storefront only (and Android, which has no storefront). */
  showWebsite: boolean;
  websiteLine: string | null;
  /** Both Apple and the account allow the free trial; otherwise no trial wording appears anywhere. */
  trial: boolean;
  /** Annual first. Empty unless `showApple`. */
  choices: PlanChoice[];
  /** The sentence directly above the Subscribe button, for the selected plan. */
  priceLine(plan: Plan): string;
  /** The terms shown under it, for the selected plan. */
  terms(plan: Plan): string[];
  /** The one button of a payment-failed state. */
  action: string | null;
  /** Apple could not be reached for the plans: "Try again" is offered. */
  storeDown: boolean;
  /** "Restore purchases": on an iPhone, in every closed state where the server sells subscriptions. */
  showRestore: boolean;
};

const NAMES: Record<Plan, { title: string; per: string }> = {
  annual: { title: 'Annual', per: 'year' },
  monthly: { title: 'Monthly', per: 'month' },
};
const ORDER: Plan[] = ['annual', 'monthly'];

export const LEAD = 'VantraRun coaches each run against your own five zones, with routes, history and challenges.';
export const STORE_DOWN = 'The App Store could not be reached. Try again.';
export const PENDING = 'Waiting for approval. VantraRun opens as soon as the purchase is approved.';

const nothing = { showApple: false, showWebsite: false, websiteLine: null, trial: false, choices: [] as PlanChoice[], priceLine: () => '', terms: () => [] as string[], action: null, storeDown: false, showRestore: false };

export function paywallModel({ status, access, plans, eligible, storefront, platform, webHost, storeFailed = false }: PaywallInput): Paywall {
  // The server does not sell: the invite code is the only way in, on the screen as it always was.
  if (access?.subscriptions !== true) return { ...nothing, state: 'invite_only', heading: '', lead: '' };
  const ios = platform === 'ios';
  // Someone who paid Apple and is shut out (a lost notice, a reinstall, another phone) must
  // always be able to say so: Restore purchases is there in every closed state on an iPhone.
  const showRestore = ios;
  // The status could not be read: nothing can be offered for sale yet.
  if (!status) return { ...nothing, state: 'invite_only', heading: '', lead: '', showRestore };

  // A payment that failed and ran out of allowance is put right where it was made, never by
  // a second subscription. Only a payment that failed (`grace`) is described that way: any
  // other subscription on record for a closed account is a stale copy, and gets the
  // ordinary paywall.
  if (status.subscription?.status === 'grace') {
    return { ...nothing, state: 'stripe_payment_failed', heading: 'Your last payment did not go through', lead: 'Update your card to get back in.', action: 'Update payment details', showRestore };
  }
  if (status.apple.subscription?.status === 'grace') {
    return { ...nothing, state: 'apple_payment_failed', heading: 'Apple could not take your last payment', lead: 'Update your payment method in your Apple account to get back in.', action: 'Manage subscription', showRestore };
  }

  const offered = ORDER.flatMap((name) => plans.filter((plan) => plan.plan === name).slice(0, 1));
  const showApple = ios && status.apple.selling && offered.length > 0 && status.paid !== 'stripe';
  const web = status.web.selling ? status.web.plans : null;
  // Apple allows a link to another way to pay on the United States storefront only. An
  // unknown storefront hides it. Android has no Apple storefront.
  const showWebsite = Boolean(web) && (platform === 'android' || (ios && storefront === 'USA'));
  const trialDays = (plan: Plan) => offered.find((entry) => entry.plan === plan)?.freeTrialDays ?? null;
  const trial = showApple && eligible && status.trialAvailable && offered.some((plan) => plan.freeTrialDays !== null);
  const firstTrial = offered.find((plan) => plan.freeTrialDays !== null)?.freeTrialDays ?? null;
  const priceOf = (plan: Plan) => offered.find((entry) => entry.plan === plan)?.displayPrice ?? '';

  const storeDown = ios && status.apple.selling && offered.length === 0 && storeFailed;
  if (!showApple && !showWebsite) {
    return { ...nothing, state: 'invite_only', heading: 'Subscribe to VantraRun', lead: 'Subscribing is not available here yet.', storeDown, showRestore };
  }

  return {
    state: 'plans',
    heading: trial && firstTrial ? `Start with ${firstTrial} days free` : 'Subscribe to VantraRun',
    lead: LEAD,
    showApple,
    showWebsite,
    websiteLine: showWebsite && web
      ? `${web.monthly.price} a month or ${web.annual.price} a year, plus tax where it applies. Opens ${webHost} in your browser; come back here when you are done.`
      : null,
    trial,
    choices: showApple ? offered.map((plan) => ({ plan: plan.plan, title: NAMES[plan.plan].title, line: `${plan.displayPrice} a ${NAMES[plan.plan].per}` })) : [],
    priceLine(plan) {
      if (!showApple) return '';
      const days = trialDays(plan);
      return trial && days
        ? `${days} days free, then ${priceOf(plan)} a ${NAMES[plan].per}.`
        : `${priceOf(plan)} a ${NAMES[plan].per}, charged when you confirm.`;
    },
    terms(plan) {
      if (!showApple) return [];
      return [
        `VantraRun ${NAMES[plan].title}. Renews automatically every ${NAMES[plan].per} until you cancel. Cancel any time on your iPhone: Settings, your name, Subscriptions. You keep access to the end of the period you paid for.`,
        ...(trial && trialDays(plan) ? ['Cancel at least a day before the trial ends and you pay nothing. We email you two days before it ends.'] : []),
        'Payment is taken by Apple through your Apple account. Apple decides refunds for purchases made here.',
      ];
    },
    action: null,
    storeDown,
    showRestore,
  };
}

const RUNNING = ['trial', 'active', 'grace'];

/**
 * Is this account still billed by Apple? Asked before an account is deleted: deleting it
 * does not, and cannot, cancel a subscription bought in the app. True when the server
 * knows of a running Apple subscription, or the phone's Apple account owns one.
 */
export function appleStillBilled({ status, owned }: { status: SubscriptionStatus | null; owned: StorePurchase[] }): boolean {
  return owned.length > 0 || RUNNING.includes(status?.apple.subscription?.status ?? '');
}

export const DELETE_WARNING = 'Your subscription was bought in this app. Deleting your account does not cancel it: Apple keeps charging until you cancel it in your Apple account.';
export const DELETED_STILL_BILLED = 'Your account is deleted. Your subscription is still active with Apple: cancel it in Settings, your name, Subscriptions.';
