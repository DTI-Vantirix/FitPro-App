// From Apple's purchase to an open account (src/billing/flow.ts): what is handed to the
// server, when a purchase is finished, and how long a phone with no signal stays open.
import assert from 'node:assert/strict';
import { load, test, done } from './run-test-kit.mjs';

const flow = load('src/billing/flow.ts');
const { createFakeStore } = load('src/billing/fake-store.ts');

const MONTHLY = 'com.vantrarun.app.monthly';
const TOKEN = '0b0e6c5e-93f4-4c58-9a0e-0d6f6f0a8a11';
const PLANS = [{ plan: 'monthly', productId: MONTHLY, displayPrice: '$5.99', freeTrialDays: 7, groupId: 'g1' }];
const purchase = (id, jws = `${id}.jws.sig`) => ({ jws, productId: MONTHLY, transactionId: id, handle: { id } });
const OTHER_ACCOUNT = 'This Apple subscription is already linked to another VantraRun account. Sign in to that account, or delete it and then choose Restore purchases here.';
const NOT_USABLE = 'This purchase could not be used on this account. If you were charged, email info@dtisys.com.';

/** A server that answers each claim from a queue (an Error is a failed call) and remembers what it was sent. */
function fakeApi(...answers) {
  const claims = [];
  return {
    claims,
    async claim(token, jws) {
      claims.push({ token, jws });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      const outcomes = next?.outcomes ?? jws.map(() => 'claimed');
      return { allowed: next?.allowed ?? true, results: jws.map((_, i) => ({ originalTransactionId: `otx-${i}`, outcome: outcomes[i] })) };
    },
  };
}
const deps = (api, store) => ({ api, store, token: 'session-token' });

await test('a purchase is not finished until the server has answered', async () => {
  const store = createFakeStore({ plans: PLANS });
  const bought = purchase('t1');
  store.nextBuy({ kind: 'purchased', purchase: bought });
  // the app's call to the server fails: no connection
  const offline = Object.assign(new Error("Can't reach VantraRun."), { status: 0 });
  const api = fakeApi(offline, Object.assign(new Error('Something went wrong on our side.'), { status: 500 }), { allowed: true });
  await assert.rejects(flow.purchase(deps(api, store), MONTHLY, TOKEN), /Can't reach VantraRun/);
  assert.deepEqual(store.finished, [], 'Apple still holds the purchase as undelivered');
  assert.deepEqual(api.claims[0], { token: 'session-token', jws: ['t1.jws.sig'] });
  // a server error is the same: nothing finished
  await assert.rejects(flow.deliver(deps(api, store), [bought]), /went wrong/);
  assert.deepEqual(store.finished, []);
  // a later delivery (the app opens again, the listener fires) finishes it
  assert.deepEqual(await flow.deliver(deps(api, store), [bought]), { allowed: true, results: [{ originalTransactionId: 'otx-0', outcome: 'claimed' }] });
  assert.deepEqual(store.finished, [bought]);
});

await test('a purchase the server refused for good is finished, so it is not offered for ever', async () => {
  for (const outcome of ['other_account', 'sandbox_refused', 'invalid', 'yours']) {
    const store = createFakeStore({ plans: PLANS });
    const bought = purchase('t2');
    const api = fakeApi({ allowed: outcome === 'yours', outcomes: [outcome] });
    await flow.deliver(deps(api, store), [bought]);
    assert.deepEqual(store.finished, [bought], outcome);
  }
  // a purchase the server said nothing about is left alone
  const store = createFakeStore({ plans: PLANS });
  const api = { claim: async () => ({ allowed: true, results: [{ originalTransactionId: 'otx-0', outcome: 'claimed' }] }) };
  await flow.deliver(deps(api, store), [purchase('a'), purchase('b')]);
  assert.deepEqual(store.finished.map((p) => p.transactionId), ['a']);
  // Apple refusing to finish does not undo an open account
  const stubborn = createFakeStore({ plans: PLANS });
  stubborn.finish = async () => { throw new Error('StoreKit is busy'); };
  assert.equal((await flow.deliver(deps(fakeApi({ allowed: true }), stubborn), [purchase('c')])).allowed, true);
  // nothing to deliver: the server is not called
  const idle = fakeApi();
  assert.deepEqual(await flow.deliver(deps(idle, createFakeStore({ plans: PLANS })), []), { allowed: false, results: [] });
  assert.equal(idle.claims.length, 0);
});

await test('a purchase Apple has not confirmed yet is kept, not finished', async () => {
  // The server answers 503 while Apple's own API does not know a purchase made minutes ago.
  const notYet = Object.assign(new Error('Apple has not confirmed this purchase yet. Try again in a moment.'), { status: 503 });
  const store = createFakeStore({ plans: PLANS });
  const bought = purchase('t-notyet');
  store.nextBuy({ kind: 'purchased', purchase: bought });
  const api = fakeApi(notYet, notYet, { allowed: true });
  await assert.rejects(flow.purchase(deps(api, store), MONTHLY, TOKEN), /has not confirmed this purchase yet/);
  assert.deepEqual(store.finished, [], 'Apple still holds it as undelivered and hands it over again');
  // Restore purchases a moment later: still not yet, still kept
  await assert.rejects(flow.restore(deps(api, store)), /has not confirmed/);
  assert.deepEqual(store.finished, []);
  // and then Apple knows it
  assert.equal(await flow.restore(deps(api, store)), 'opened');
  assert.deepEqual(store.finished, [bought]);
});

await test('buying opens the account, or says why not', async () => {
  const store = createFakeStore({ plans: PLANS });
  store.nextBuy({ kind: 'purchased', purchase: purchase('t3') });
  assert.equal(await flow.purchase(deps(fakeApi({ allowed: true }), store), MONTHLY, TOKEN), 'opened');
  assert.deepEqual(store.calls.find(([name]) => name === 'buy'), ['buy', MONTHLY, TOKEN]);

  for (const [outcome, sentence] of [['other_account', OTHER_ACCOUNT], ['sandbox_refused', NOT_USABLE], ['invalid', NOT_USABLE]]) {
    const refusedStore = createFakeStore({ plans: PLANS });
    refusedStore.nextBuy({ kind: 'purchased', purchase: purchase('t4') });
    assert.deepEqual(await flow.purchase(deps(fakeApi({ allowed: false, outcomes: [outcome] }), refusedStore), MONTHLY, TOKEN), { refused: sentence });
  }
});

await test('a cancelled sheet claims nothing', async () => {
  const store = createFakeStore({ plans: PLANS });
  const api = fakeApi();
  store.nextBuy({ kind: 'cancelled' });
  assert.equal(await flow.purchase(deps(api, store), MONTHLY, TOKEN), 'cancelled');
  store.nextBuy({ kind: 'pending' });
  assert.equal(await flow.purchase(deps(api, store), MONTHLY, TOKEN), 'pending');
  assert.equal(api.claims.length, 0);
  assert.deepEqual(store.finished, []);
  // Apple's own failure is passed on as it is
  store.nextBuy(new Error('The network connection was lost.'));
  await assert.rejects(flow.purchase(deps(api, store), MONTHLY, TOKEN), /network connection was lost/);
});

await test('restore with nothing owned asks Apple once and says "nothing"', async () => {
  const store = createFakeStore({ plans: PLANS });
  const api = fakeApi();
  assert.equal(await flow.restore(deps(api, store)), 'nothing');
  assert.deepEqual(store.calls.map(([name]) => name), ['current', 'syncWithApple', 'current']);
  assert.equal(api.claims.length, 0);

  // Apple's record catches up when asked: the purchase is found and opens the account
  const behind = createFakeStore({ plans: PLANS });
  behind.onSync.push(purchase('t5'));
  assert.equal(await flow.restore(deps(fakeApi({ allowed: true }), behind)), 'opened');
  assert.deepEqual(behind.finished.map((p) => p.transactionId), ['t5']);

  // already on this phone: Apple is not asked (no password prompt)
  const here = createFakeStore({ plans: PLANS });
  here.owned.push(purchase('t6'));
  assert.equal(await flow.restore(deps(fakeApi({ allowed: true }), here)), 'opened');
  assert.deepEqual(here.calls.map(([name]) => name), ['current', 'finish']);

  // a subscription that is this account's but has ended opens nothing
  const ended = createFakeStore({ plans: PLANS });
  ended.owned.push(purchase('t7'));
  assert.equal(await flow.restore(deps(fakeApi({ allowed: false, outcomes: ['yours'] }), ended)), 'nothing');
});

await test("restore that Apple links to another account returns the server's sentence", async () => {
  const store = createFakeStore({ plans: PLANS });
  store.owned.push(purchase('t8'));
  assert.deepEqual(await flow.restore(deps(fakeApi({ allowed: false, outcomes: ['other_account'] }), store)), { refused: OTHER_ACCOUNT });
  const test = createFakeStore({ plans: PLANS });
  test.owned.push(purchase('t9'));
  assert.deepEqual(await flow.restore(deps(fakeApi({ allowed: false, outcomes: ['sandbox_refused'] }), test)), { refused: NOT_USABLE });
  assert.equal(flow.NOTHING_FOUND, 'No subscription was found for this Apple account.');
});

await test('a transaction that arrives through the listener is delivered the same way', async () => {
  const store = createFakeStore({ plans: PLANS });
  const api = fakeApi({ allowed: true });
  const opened = [];
  const stop = store.onUpdate((arrived) => {
    void flow.deliver(deps(api, store), [arrived]).then((result) => opened.push(result.allowed));
  });
  store.deliver(purchase('renewal'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  stop();
  assert.deepEqual(api.claims, [{ token: 'session-token', jws: ['renewal.jws.sig'] }]);
  assert.deepEqual(store.finished.map((p) => p.transactionId), ['renewal']);
  assert.deepEqual(opened, [true]);
});

await test('at most ten transactions go in one call', async () => {
  const store = createFakeStore({ plans: PLANS });
  const api = fakeApi({ allowed: false }, { allowed: true }, { allowed: true });
  const many = Array.from({ length: 23 }, (_, i) => purchase(`m${i}`));
  const result = await flow.deliver(deps(api, store), many);
  assert.deepEqual(api.claims.map((c) => c.jws.length), [10, 10, 3]);
  assert.equal(result.allowed, true, 'what the last answer said');
  assert.equal(result.results.length, 23);
  assert.equal(store.finished.length, 23);
});

await test('offline access: thirty days past a period that renews, three past one that does not, no limit with a free pass', async () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;
  const iso = (ms) => new Date(ms).toISOString();
  const end = now + 10 * DAY;

  // what is remembered after an allowed answer
  // set to renew: Apple or Stripe will very likely have taken the next payment by the time the period ends
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'subscription', expires_at: iso(end), cancel_at_period_end: false, renews: true }), iso(end + 30 * DAY));
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'trial', expires_at: iso(end), renews: true }), iso(end + 30 * DAY));
  // cancelled, or a payment being retried: the server's own three days and no more
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'subscription', expires_at: iso(end), cancel_at_period_end: true, renews: false }), iso(end + 3 * DAY));
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'subscription', expires_at: iso(end), renews: false }), iso(end + 3 * DAY));
  // a server that does not say (older than this rule): the cautious three days
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'subscription', expires_at: iso(end) }), iso(end + 3 * DAY));
  // `renews` never overrides a cancellation the same answer reports
  assert.equal(flow.allowedUntil({ allowed: true, expires_at: iso(end), cancel_at_period_end: true, renews: true }), iso(end + 3 * DAY));
  // a free pass behind the subscription: no limit at all, whatever the paid period says
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'subscription', source: 'apple', expires_at: iso(end), renews: false, free_pass: true }), null);
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'invite', expires_at: null, free_pass: true }), null);
  // a free pass or an admin on its own has no end date
  assert.equal(flow.allowedUntil({ allowed: true, reason: 'invite', expires_at: null }), null);
  assert.equal(flow.allowedUntil({ allowed: true, admin: true }), null);
  assert.equal(flow.allowedUntil({ allowed: true, expires_at: 'not a date' }), null);

  // a runner at a trailhead, no signal, the day after a monthly renewal the phone never heard about
  const renewedYesterday = now - 1 * DAY;
  const renewing = { allowedUntil: flow.allowedUntil({ allowed: true, expires_at: iso(renewedYesterday), renews: true }) };
  assert.equal(flow.offlineAllowed(renewing, now), true);
  assert.equal(flow.offlineAllowed(renewing, renewedYesterday + 4 * DAY), true, 'past the three days: still open');
  assert.equal(flow.offlineAllowed(renewing, renewedYesterday + 30 * DAY - 1000), true);
  assert.equal(flow.offlineAllowed(renewing, renewedYesterday + 30 * DAY + 1000), false, 'thirty days with no word from the server: closed until it is asked');

  // cancelled: three days after the paid period and no longer
  const paidUntil = now - 2 * DAY;
  const cache = { allowedUntil: flow.allowedUntil({ allowed: true, expires_at: iso(paidUntil), cancel_at_period_end: true, renews: false }) };
  assert.equal(flow.offlineAllowed(cache, now), true, 'two days after the paid period: still open');
  assert.equal(flow.offlineAllowed(cache, paidUntil + 3 * DAY - 1000), true);
  assert.equal(flow.offlineAllowed(cache, paidUntil + 3 * DAY + 1000), false, 'three days after: closed until the server says otherwise');
  // no limit
  assert.equal(flow.offlineAllowed({ allowedUntil: null }, now + 3650 * DAY), true);
  // nothing remembered: a sign-in that passed the check before this rule existed
  assert.equal(flow.offlineAllowed(null, now), true);
  assert.equal(flow.offlineAllowed({ allowedUntil: 'garbage' }, now), false);
});

done('billing flow');
