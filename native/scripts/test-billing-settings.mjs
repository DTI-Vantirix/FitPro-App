// The Subscription panel in the phone's Settings (src/billing/subscription-model.ts) and
// the warning shown before an account with an Apple subscription is deleted.
import assert from 'node:assert/strict';
import { load, test, done } from './run-test-kit.mjs';

const { subscriptionModel, longDate } = load('src/billing/subscription-model.ts');
const { appleStillBilled, DELETE_WARNING, DELETED_STILL_BILLED } = load('src/billing/paywall-model.ts');

const MONTHLY = 'com.vantrarun.app.monthly';
const ANNUAL = 'com.vantrarun.app.annual';
const PLANS = [
  { plan: 'annual', productId: ANNUAL, displayPrice: 'A59.99', freeTrialDays: 7, groupId: 'g1' },
  { plan: 'monthly', productId: MONTHLY, displayPrice: 'A5.99', freeTrialDays: 7, groupId: 'g1' },
];
const END = '2026-12-11T10:00:00.000Z';
const DAY = longDate(END);
const sub = (change = {}) => ({ plan: 'monthly', status: 'active', expiresAt: END, cancelAtPeriodEnd: false, ...change });
const status = (change = {}) => ({
  trialAvailable: false, subscription: null, duplicate: false, paid: null,
  apple: { selling: true, products: { monthly: MONTHLY, annual: ANNUAL }, appAccountToken: 'u', subscription: null },
  web: { selling: true, plans: null },
  ...change,
});
const viaApple = (change = {}, extra = {}) => status({ paid: 'apple', apple: { ...status().apple, subscription: { ...sub(change), environment: 'Production' } }, ...extra });
const viaStripe = (change = {}, extra = {}) => status({ paid: 'stripe', subscription: sub(change), ...extra });
const model = (s, change = {}) => subscriptionModel({ status: s, plans: PLANS, platform: 'ios', ...change });

await test('the date is written out in the reader\'s own language', async () => {
  assert.equal(DAY, new Date(END).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }));
  assert.ok(DAY.length > 6);
  assert.equal(longDate(null), '');
  assert.equal(longDate('not a date'), '');
});

await test('a subscription bought in the app: Apple\'s price, the date, and Apple\'s own screen to manage it', async () => {
  assert.deepEqual(model(viaApple()), {
    planLine: 'Monthly plan, A5.99 a month', dateLine: `Renews on ${DAY}.`, note: 'Apple bills this subscription.', action: 'apple', duplicate: null,
  });
  assert.equal(model(viaApple({ plan: 'annual' })).planLine, 'Annual plan, A59.99 a year');
  // the store's prices have not loaded (or Apple did not answer): the plan, with no price
  assert.equal(model(viaApple(), { plans: [] }).planLine, 'Monthly plan');
  assert.equal(model(viaApple({ plan: null })).planLine, 'VantraRun subscription');
  // each state of it
  assert.equal(model(viaApple({ status: 'trial' })).dateLine, `Free trial. Ends on ${DAY}.`);
  assert.equal(model(viaApple({ cancelAtPeriodEnd: true })).dateLine, `Ends on ${DAY}.`);
  assert.equal(model(viaApple({ status: 'trial', cancelAtPeriodEnd: true })).dateLine, `Ends on ${DAY}.`);
  assert.equal(model(viaApple({ status: 'grace' })).dateLine, 'Apple could not take your last payment. Update your payment method to keep access.');
});

await test('on Android an iPhone subscription is shown, with no button', async () => {
  assert.deepEqual(model(viaApple(), { platform: 'android', plans: [] }), {
    planLine: 'Monthly plan', dateLine: `Renews on ${DAY}.`,
    note: 'Bought in the iPhone app. Manage it on your iPhone: Settings, your name, Subscriptions.', action: null, duplicate: null,
  });
});

await test('a subscription bought on the website: no price, and the website\'s payment pages to manage it', async () => {
  assert.deepEqual(model(viaStripe()), { planLine: 'Monthly plan', dateLine: `Renews on ${DAY}.`, note: 'Bought on the website.', action: 'portal', duplicate: null });
  assert.equal(model(viaStripe({ plan: 'annual' })).planLine, 'Annual plan');
  assert.equal(model(viaStripe({ status: 'trial' })).dateLine, `Free trial. Ends on ${DAY}.`);
  assert.equal(model(viaStripe({ cancelAtPeriodEnd: true })).dateLine, `Ends on ${DAY}.`);
  assert.equal(model(viaStripe({ status: 'grace' })).dateLine, 'Your last payment did not go through. Update your card to keep access.');
  assert.equal(model(viaStripe(), { platform: 'android' }).action, 'portal');
  assert.ok(!JSON.stringify(model(viaStripe())).includes('A5.99'), "Apple's price is never shown for a website subscription");
});

await test('two subscriptions are said plainly', async () => {
  const both = status({ paid: 'apple', duplicate: true, subscription: sub(), apple: { ...status().apple, subscription: { ...sub({ plan: 'annual' }), environment: 'Production' } } });
  const m = model(both);
  assert.equal(m.duplicate, 'You have two subscriptions, one on the website and one in this app. Email info@dtisys.com and we will refund the website one.');
  assert.equal(m.action, 'apple', 'the one the account is open through is the one shown');
  assert.equal(m.planLine, 'Annual plan, A59.99 a year');
});

await test('a free pass shows no panel', async () => {
  assert.equal(model(status()), null, 'an invite code, a free pass or an admin: nothing to manage');
  assert.equal(model(null), null, 'the status is not known (or the server does not sell)');
  assert.equal(subscriptionModel({ status: status(), plans: [], platform: 'android' }), null);
  // a subscription that is over is not listed by the server at all, so there is no panel either
  assert.equal(model(status({ paid: null, subscription: null })), null);
  // a payment being retried past the allowance: the account is closed, and the panel would still say why
  const retrying = status({ paid: null, apple: { ...status().apple, subscription: { ...sub({ status: 'grace' }), environment: 'Production' } } });
  assert.equal(model(retrying).action, 'apple');
});

await test('the delete screen names the Apple subscription before the password is asked for', async () => {
  // the server knows of a running Apple subscription
  for (const state of ['trial', 'active', 'grace']) {
    assert.equal(appleStillBilled({ status: viaApple({ status: state }), owned: [] }), true, state);
  }
  // the server does not (the notice was lost, or it is on another VantraRun account), but this Apple account owns one
  assert.equal(appleStillBilled({ status: status(), owned: [{ jws: 'a.b.c', productId: MONTHLY, transactionId: 't1', handle: null }] }), true);
  assert.equal(appleStillBilled({ status: null, owned: [{ jws: 'a.b.c', productId: MONTHLY, transactionId: 't1', handle: null }] }), true);
  // nothing from Apple: no warning, and a website subscription is cancelled by the server itself
  assert.equal(appleStillBilled({ status: status(), owned: [] }), false);
  assert.equal(appleStillBilled({ status: viaStripe(), owned: [] }), false);
  assert.equal(appleStillBilled({ status: null, owned: [] }), false);
  assert.equal(DELETE_WARNING, 'Your subscription was bought in this app. Deleting your account does not cancel it: Apple keeps charging until you cancel it in your Apple account.');
  assert.equal(DELETED_STILL_BILLED, 'Your account is deleted. Your subscription is still active with Apple: cancel it in Settings, your name, Subscriptions.');
});

done('billing settings');
