// What a subscription costs and its terms, as the website words them. The one place
// in the web app that knows the prices (the server's copy is server/src/billing/plans.js,
// which also checks them against the prices set up at Stripe).
export const PLANS = [
  { id: 'annual', name: 'Annual', price: '$49.99', per: 'year' },
  { id: 'monthly', name: 'Monthly', price: '$4.99', per: 'month' },
];

export const planById = (id) => PLANS.find((plan) => plan.id === id) || null;

// Twelve months at $4.99 is $59.88; the annual plan is $49.99.
export const ANNUAL_SAVING = '$9.89';
// Stripe (as Link) is the seller and adds sales tax at checkout, so no price is final here.
export const PLUS_TAX = 'plus tax where it applies';
export const TRIAL_DAYS = 7;
// An annual payment is refunded in full on request within this many days of the charge.
export const REFUND_DAYS = 14;
export const SUPPORT_EMAIL = 'info@dtisys.com';

// "December 4, 2026", in the reader's own language and time zone.
export const longDate = (value) =>
  value ? new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';

// A subscription bought in the iPhone app is billed by Apple and managed there: no
// button on the website can change it. These are the two ways there that we can name.
export const APPLE_MANAGE_URL = 'https://apps.apple.com/account/subscriptions';
export const APPLE_MANAGE_STEPS = 'On your iPhone: Settings, your name, Subscriptions.';
// Said before an account with an iPhone subscription is deleted, and once afterwards.
export const APPLE_DELETE_WARNING =
  'Your subscription was bought in the iPhone app. Deleting your account does not cancel it: Apple keeps charging until you cancel it on your iPhone, in Settings, your name, Subscriptions.';
// Set when a deleted account still had an iPhone subscription; the sign-in page reads it once.
export const APPLE_STILL_BILLED_KEY = 'vantrarun:apple-still-billed';
