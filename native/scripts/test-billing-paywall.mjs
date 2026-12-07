// What the phone's paywall offers and says (src/billing/paywall-model.ts): pure rules,
// no screen. Prices in these tests are made up on purpose: the app must show whatever
// Apple and the server say.
import assert from 'node:assert/strict';
import { load, test, done } from './run-test-kit.mjs';

const { paywallModel } = load('src/billing/paywall-model.ts');

const MONTHLY = 'com.vantrarun.app.monthly';
const ANNUAL = 'com.vantrarun.app.annual';
const PLANS = [
  { plan: 'annual', productId: ANNUAL, displayPrice: 'US$59.99', freeTrialDays: 7, groupId: 'g1' },
  { plan: 'monthly', productId: MONTHLY, displayPrice: 'US$5.99', freeTrialDays: 7, groupId: 'g1' },
];
const status = (change = {}) => ({
  trialAvailable: true,
  subscription: null,
  duplicate: false,
  paid: null,
  apple: { selling: true, products: { monthly: MONTHLY, annual: ANNUAL }, appAccountToken: '0b0e6c5e-93f4-4c58-9a0e-0d6f6f0a8a11', subscription: null },
  web: { selling: true, plans: { monthly: { price: 'W4.99', per: 'month' }, annual: { price: 'W49.99', per: 'year' } } },
  ...change,
});
const CLOSED = { allowed: false, subscriptions: true };
const model = (change = {}) => paywallModel({ status: status(), access: CLOSED, plans: PLANS, eligible: true, storefront: 'USA', platform: 'ios', webHost: 'vantrarun.onrender.com', ...change });
const allText = (m) => [m.heading, m.lead, m.websiteLine, ...m.choices.map((c) => `${c.title} ${c.line}`), ...['annual', 'monthly'].flatMap((p) => [m.priceLine(p), ...m.terms(p)])].join('\n');

await test("trial wording needs Apple's yes and the account's own", async () => {
  const both = model();
  assert.equal(both.trial, true);
  assert.equal(both.heading, 'Start with 7 days free');
  assert.equal(both.priceLine('monthly'), '7 days free, then US$5.99 a month.');
  assert.equal(both.priceLine('annual'), '7 days free, then US$59.99 a year.');
  assert.ok(both.terms('monthly').includes('Cancel at least a day before the trial ends and you pay nothing. We email you two days before it ends.'));

  for (const [eligible, trialAvailable] of [[true, false], [false, true], [false, false]]) {
    const m = model({ eligible, status: status({ trialAvailable }) });
    assert.equal(m.trial, false, `${eligible} ${trialAvailable}`);
    assert.equal(m.heading, 'Subscribe to VantraRun');
    assert.equal(m.priceLine('monthly'), 'US$5.99 a month, charged when you confirm.');
    assert.equal(m.priceLine('annual'), 'US$59.99 a year, charged when you confirm.');
    assert.ok(!/free|trial/i.test(allText(m)), 'no trial wording anywhere on the screen');
  }
  // Apple has no free trial set up on the product: nothing is promised
  const none = model({ plans: PLANS.map((p) => ({ ...p, freeTrialDays: null })) });
  assert.equal(none.trial, false);
  assert.ok(!/free|trial/i.test(allText(none)));
});

await test('the words are the ones agreed, for each plan', async () => {
  const m = model();
  assert.equal(m.state, 'plans');
  assert.equal(m.lead, 'VantraRun coaches each run against your own five zones, with routes, history and challenges.');
  assert.deepEqual(m.choices, [
    { plan: 'annual', title: 'Annual', line: 'US$59.99 a year' },
    { plan: 'monthly', title: 'Monthly', line: 'US$5.99 a month' },
  ]);
  assert.deepEqual(m.terms('monthly'), [
    'VantraRun Monthly. Renews automatically every month until you cancel. Cancel any time on your iPhone: Settings, your name, Subscriptions. You keep access to the end of the period you paid for.',
    'Cancel at least a day before the trial ends and you pay nothing. We email you two days before it ends.',
    'Payment is taken by Apple through your Apple account. Apple decides refunds for purchases made here.',
  ]);
  assert.deepEqual(model({ eligible: false }).terms('annual'), [
    'VantraRun Annual. Renews automatically every year until you cancel. Cancel any time on your iPhone: Settings, your name, Subscriptions. You keep access to the end of the period you paid for.',
    'Payment is taken by Apple through your Apple account. Apple decides refunds for purchases made here.',
  ]);
  assert.equal(m.websiteLine, 'W4.99 a month or W49.99 a year, plus tax where it applies. Opens vantrarun.onrender.com in your browser; come back here when you are done.');
});

await test("the price shown is Apple's string, whatever it is", async () => {
  const euro = model({ plans: [{ ...PLANS[0], displayPrice: '€69,99' }, { ...PLANS[1], displayPrice: '€6,99' }] });
  assert.equal(euro.choices[1].line, '€6,99 a month');
  assert.equal(euro.choices[0].line, '€69,99 a year');
  assert.equal(euro.priceLine('monthly'), '7 days free, then €6,99 a month.');
  assert.ok(!allText(euro).includes('US$'));
  // a plan Apple did not return is not offered
  const one = model({ plans: [PLANS[1]] });
  assert.deepEqual(one.choices.map((c) => c.plan), ['monthly']);
});

await test('the website button is shown on the US storefront only', async () => {
  assert.equal(model({ storefront: 'USA' }).showWebsite, true);
  for (const storefront of ['CAN', 'GBR', '', null, 'usa']) {
    const m = model({ storefront });
    assert.equal(m.showWebsite, false, String(storefront));
    assert.equal(m.websiteLine, null, 'outside the US storefront the website is not mentioned at all');
    assert.equal(m.showApple, true);
  }
  // Android has no Apple storefront: the website is its way to subscribe
  assert.equal(model({ platform: 'android', storefront: null, plans: [] }).showWebsite, true);
  // the server is not selling on the website
  assert.equal(model({ status: status({ web: { selling: false, plans: null } }) }).showWebsite, false);
});

await test("a website subscriber is not offered Apple's button", async () => {
  const paid = model({ status: status({ paid: 'stripe', subscription: { plan: 'monthly', status: 'active', expiresAt: null, cancelAtPeriodEnd: false } }) });
  assert.equal(paid.showApple, false);
  // their card failed and the allowance ran out: the way back is the card, not a second subscription
  const failed = model({ status: status({ subscription: { plan: 'monthly', status: 'grace', expiresAt: '2026-11-20T00:00:00.000Z', cancelAtPeriodEnd: false } }) });
  assert.equal(failed.state, 'stripe_payment_failed');
  assert.equal(failed.showApple, false);
  assert.equal(failed.showWebsite, false);
  assert.deepEqual(failed.choices, [], 'no plan choices');
  assert.deepEqual([failed.heading, failed.lead, failed.action], ['Your last payment did not go through', 'Update your card to get back in.', 'Update payment details']);
});

await test('someone Apple is retrying is sent to manage, not to buy again', async () => {
  const m = model({ status: status({ apple: { ...status().apple, subscription: { plan: 'annual', status: 'grace', expiresAt: '2026-11-20T00:00:00.000Z', cancelAtPeriodEnd: false, environment: 'Production' } } }) });
  assert.equal(m.state, 'apple_payment_failed');
  assert.equal(m.showApple, false);
  assert.equal(m.showWebsite, false);
  assert.deepEqual(m.choices, []);
  assert.deepEqual([m.heading, m.lead, m.action], ['Apple could not take your last payment', 'Update your payment method in your Apple account to get back in.', 'Manage subscription']);
});

await test('payment-failed wording is only for a payment that failed', async () => {
  // An Apple subscription on record that is not in a payment retry, on a closed account: a
  // stale copy (Apple could not be asked). Nothing says a payment failed.
  for (const state of ['active', 'trial']) {
    const m = model({ status: status({ apple: { ...status().apple, subscription: { plan: 'annual', status: state, expiresAt: '2026-11-20T00:00:00.000Z', cancelAtPeriodEnd: false, environment: 'Production' } } }) });
    assert.equal(m.state, 'plans', state);
    assert.ok(!/could not take|did not go through/i.test([m.heading, m.lead].join(' ')), state);
    assert.equal(m.action, null);
    assert.equal(m.showApple, true);
  }
  // the same for a website subscription that is not in a payment retry
  const web = model({ status: status({ subscription: { plan: 'monthly', status: 'active', expiresAt: '2026-11-20T00:00:00.000Z', cancelAtPeriodEnd: false } }) });
  assert.equal(web.state, 'plans');
});

await test('Restore purchases is offered in every closed state on an iPhone', async () => {
  const appleSub = (state) => ({ ...status().apple, subscription: { plan: 'annual', status: state, expiresAt: '2026-11-20T00:00:00.000Z', cancelAtPeriodEnd: false, environment: 'Production' } });
  const closedStates = {
    plans: model(),
    'plans, stale Apple row': model({ status: status({ apple: appleSub('active') }) }),
    apple_payment_failed: model({ status: status({ apple: appleSub('grace') }) }),
    stripe_payment_failed: model({ status: status({ subscription: { plan: 'monthly', status: 'grace', expiresAt: '2026-11-20T00:00:00.000Z', cancelAtPeriodEnd: false } }) }),
    'website subscriber': model({ status: status({ paid: 'stripe' }) }),
    'App Store unreachable': model({ plans: [], storeFailed: true }),
    'nothing to sell here': model({ status: status({ apple: { ...status().apple, selling: false } }), storefront: 'CAN' }),
    'status not loaded': model({ status: null }),
  };
  for (const [name, m] of Object.entries(closedStates)) assert.equal(m.showRestore, true, name);
  // not on Android (there is no Apple account to restore from), and not on the old invite screen
  assert.equal(model({ platform: 'android', storefront: null }).showRestore, false);
  assert.equal(model({ access: { allowed: false, subscriptions: false } }).showRestore, false);
  assert.equal(model({ access: null }).showRestore, false);
});

await test('with the switch off the old invite screen is used', async () => {
  for (const access of [{ allowed: false, subscriptions: false }, { allowed: false }, null]) {
    const m = model({ access });
    assert.equal(m.state, 'invite_only');
    assert.equal(m.showApple, false, 'no purchase is possible');
    assert.equal(m.showWebsite, false);
    assert.deepEqual(m.choices, []);
  }
  // the status could not be loaded: nothing is offered either
  assert.equal(model({ status: null }).state, 'invite_only');
  // the switch is on but nothing can be sold here (no Apple keys, not the US): the code is the way in
  const nothing = model({ status: status({ apple: { ...status().apple, selling: false } }), storefront: 'CAN' });
  assert.deepEqual([nothing.state, nothing.lead], ['invite_only', 'Subscribing is not available here yet.']);
});

await test("Android never shows Apple's button", async () => {
  const m = model({ platform: 'android', storefront: null });
  assert.equal(m.showApple, false);
  assert.deepEqual(m.choices, []);
  assert.equal(m.state, 'plans', 'the website button is there');
  assert.equal(m.heading, 'Subscribe to VantraRun');
  assert.ok(!/free|trial|Apple|iPhone/i.test([m.heading, m.lead, m.websiteLine].join(' ')));
});

await test('nothing can be bought until the plans have loaded', async () => {
  const loading = model({ plans: [] });
  assert.equal(loading.showApple, false);
  assert.deepEqual(loading.choices, []);
  assert.equal(loading.storeDown, false, 'still loading is not a failure');
  assert.equal(loading.showWebsite, true, 'the website button stays usable');
  const down = model({ plans: [], storeFailed: true });
  assert.equal(down.storeDown, true);
  assert.equal(down.showApple, false);
  // on a storefront with no website button the invite code is all there is until Apple answers
  assert.equal(model({ plans: [], storeFailed: true, storefront: 'CAN' }).state, 'invite_only');
});

done('billing paywall');
