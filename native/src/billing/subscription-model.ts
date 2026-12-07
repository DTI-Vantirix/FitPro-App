/** What the Subscription panel in Settings says: plain rules, no screen. Shown only to
 * someone who has a subscription; an admin, an invite code or a free pass sees no panel.
 * A subscription is managed where it was bought: Apple's own screen for one bought in
 * the app, the website's payment pages for one bought there. */
import type { PaidSubscription, SubscriptionStatus } from './api';
import type { Plan, StorePlan } from './store';

export type SubscriptionPanelModel = {
  planLine: string;
  dateLine: string;
  note: string;
  /** What "Manage subscription" opens; null when there is no button. */
  action: 'apple' | 'portal' | null;
  /** Said when the account has two live subscriptions. */
  duplicate: string | null;
};

const NAMES: Record<Plan, { title: string; per: string }> = {
  annual: { title: 'Annual', per: 'year' },
  monthly: { title: 'Monthly', per: 'month' },
};

/** "December 11, 2026", in the reader's own language and time zone. */
export function longDate(value: string | null | undefined): string {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
}

function dateLine(subscription: PaidSubscription, graceLine: string): string {
  const date = longDate(subscription.expiresAt);
  if (subscription.status === 'grace') return graceLine;
  if (subscription.cancelAtPeriodEnd) return `Ends on ${date}.`;
  if (subscription.status === 'trial') return `Free trial. Ends on ${date}.`;
  return `Renews on ${date}.`;
}

const DUPLICATE = 'You have two subscriptions, one on the website and one in this app. Email info@dtisys.com and we will refund the website one.';

export function subscriptionModel({ status, plans, platform }: { status: SubscriptionStatus | null; plans: StorePlan[]; platform: string }): SubscriptionPanelModel | null {
  if (!status) return null;
  const apple = status.apple.subscription;
  const web = status.subscription;
  // The one the account is open through; with only one on record, that one.
  const shown = status.paid === 'apple' && apple ? 'apple' : status.paid === 'stripe' && web ? 'stripe' : apple ? 'apple' : web ? 'stripe' : null;
  if (!shown) return null;
  const duplicate = status.duplicate ? DUPLICATE : null;

  if (shown === 'apple' && apple) {
    const name = apple.plan ? NAMES[apple.plan] : null;
    // Apple's own price for the plan, when the store has answered. Never a price of ours.
    const price = apple.plan ? plans.find((plan) => plan.plan === apple.plan)?.displayPrice : undefined;
    const onIphone = platform === 'ios';
    return {
      planLine: name ? (price ? `${name.title} plan, ${price} a ${name.per}` : `${name.title} plan`) : 'VantraRun subscription',
      dateLine: dateLine(apple, 'Apple could not take your last payment. Update your payment method to keep access.'),
      note: onIphone ? 'Apple bills this subscription.' : 'Bought in the iPhone app. Manage it on your iPhone: Settings, your name, Subscriptions.',
      action: onIphone ? 'apple' : null,
      duplicate,
    };
  }
  if (!web) return null;
  return {
    planLine: web.plan ? `${NAMES[web.plan].title} plan` : 'VantraRun subscription',
    dateLine: dateLine(web, 'Your last payment did not go through. Update your card to keep access.'),
    note: 'Bought on the website.',
    action: 'portal',
    duplicate,
  };
}
