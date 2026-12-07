// The one door to the App Store (src/billing/expo-iap-store.ts), with expo-iap replaced
// by a stand-in: what is passed to Apple, and how its answers are read.
import assert from 'node:assert/strict';
import { load, test, done } from './run-test-kit.mjs';

const TOKEN = '0b0e6c5e-93f4-4c58-9a0e-0d6f6f0a8a11';
const MONTHLY = 'com.vantrarun.app.monthly';
const ANNUAL = 'com.vantrarun.app.annual';

/** A stand-in for the expo-iap module that records calls and lets a test fire its listeners. */
function fakeIap(overrides = {}) {
  const calls = [];
  const listeners = { updated: new Set(), error: new Set() };
  const subscribe = (set) => (listener) => { set.add(listener); return { remove: () => set.delete(listener) }; };
  const iap = {
    calls,
    listeners,
    emitUpdated: (purchase) => [...listeners.updated].forEach((l) => l(purchase)),
    emitError: (error) => [...listeners.error].forEach((l) => l(error)),
    initConnection: async () => { calls.push(['initConnection']); return true; },
    fetchProducts: async (args) => { calls.push(['fetchProducts', args]); return []; },
    isEligibleForIntroOfferIOS: async (groupId) => { calls.push(['isEligibleForIntroOfferIOS', groupId]); return true; },
    getStorefront: async () => { calls.push(['getStorefront']); return 'USA'; },
    requestPurchase: async (args) => { calls.push(['requestPurchase', args]); return null; },
    getAvailablePurchases: async (args) => { calls.push(['getAvailablePurchases', args]); return []; },
    restorePurchases: async () => { calls.push(['restorePurchases']); },
    finishTransaction: async (args) => { calls.push(['finishTransaction', args]); },
    showManageSubscriptionsIOS: async () => { calls.push(['showManageSubscriptionsIOS']); return []; },
    beginRefundRequestIOS: async (sku) => { calls.push(['beginRefundRequestIOS', sku]); return 'success'; },
    purchaseUpdatedListener: subscribe(listeners.updated),
    purchaseErrorListener: subscribe(listeners.error),
    ...overrides,
  };
  return iap;
}

function makeStore(iap, { os = 'ios', options } = {}) {
  const opened = [];
  const mocks = {
    'expo-iap': iap,
    'react-native': { Platform: { OS: os }, Linking: { openURL: async (url) => { opened.push(url); } } },
  };
  const { createExpoIapStore } = load('src/billing/expo-iap-store.ts', mocks);
  return { store: createExpoIapStore(options), opened };
}

const purchaseOf = (productId, extra = {}) => ({ id: 'tx-1', productId, purchaseState: 'purchased', purchaseToken: 'aaa.bbb.ccc', ...extra });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

await test('buy passes the product and the account token to Apple', async () => {
  const iap = fakeIap();
  const { store } = makeStore(iap);
  assert.equal(store.available, true);
  await store.connect();
  await store.connect();
  assert.equal(iap.calls.filter(([name]) => name === 'initConnection').length, 1, 'connects once');
  const pending = store.buy(MONTHLY, TOKEN);
  await tick();
  const [, args] = iap.calls.find(([name]) => name === 'requestPurchase');
  assert.deepEqual(args, { request: { apple: { sku: MONTHLY, appAccountToken: TOKEN } }, type: 'subs' });
  const native = purchaseOf(MONTHLY);
  iap.emitUpdated(native);
  const result = await pending;
  assert.equal(result.kind, 'purchased');
  assert.deepEqual({ ...result.purchase, handle: null }, { jws: 'aaa.bbb.ccc', productId: MONTHLY, transactionId: 'tx-1', handle: null });
  assert.equal(result.purchase.handle, native, 'the library\'s own object is kept for finishing');
  await store.finish(result.purchase);
  assert.deepEqual(iap.calls.at(-1), ['finishTransaction', { purchase: native, isConsumable: false }]);
});

await test('a token that is not a UUID never reaches Apple', async () => {
  const iap = fakeIap();
  const { store } = makeStore(iap);
  for (const token of ['', 'user-42', 'not-a-uuid', `${TOKEN}x`, undefined]) {
    await assert.rejects(store.buy(MONTHLY, token), /could not be linked to your account/);
  }
  await assert.rejects(store.buy('com.someone.else.product', TOKEN), /not one of the two plans/);
  assert.equal(iap.calls.filter(([name]) => name === 'requestPurchase').length, 0);
});

await test('a cancelled sheet is "cancelled", not an error', async () => {
  const iap = fakeIap();
  const { store } = makeStore(iap);
  const pending = store.buy(ANNUAL, TOKEN);
  await tick();
  iap.emitError({ code: 'user-cancelled', message: 'User cancelled' });
  assert.deepEqual(await pending, { kind: 'cancelled' });
  // the same when the library rejects the request itself instead of using the listener
  const rejecting = fakeIap({ requestPurchase: async () => { throw Object.assign(new Error('cancelled'), { code: 'user-cancelled' }); } });
  assert.deepEqual(await makeStore(rejecting).store.buy(ANNUAL, TOKEN), { kind: 'cancelled' });
  // any other failure is an error with Apple's own sentence
  const failing = fakeIap();
  const failed = makeStore(failing).store.buy(ANNUAL, TOKEN);
  await tick();
  failing.emitError({ code: 'network-error', message: 'The network connection was lost.' });
  await assert.rejects(failed, /The network connection was lost\./);
});

await test('Ask to Buy is "pending"', async () => {
  const iap = fakeIap();
  const { store } = makeStore(iap);
  const byError = store.buy(MONTHLY, TOKEN);
  await tick();
  iap.emitError({ code: 'deferred-payment', message: 'Waiting for approval' });
  assert.deepEqual(await byError, { kind: 'pending' });
  const byState = store.buy(MONTHLY, TOKEN);
  await tick();
  iap.emitUpdated(purchaseOf(MONTHLY, { purchaseState: 'pending', purchaseToken: null }));
  assert.deepEqual(await byState, { kind: 'pending' });
});

await test('a buy with no word from Apple is given up, and a later one can start', async () => {
  // Apple's sheet was shown and nothing ever came back: no purchase, no error.
  const iap = fakeIap();
  const { store } = makeStore(iap, { options: { buyTimeoutMs: 40 } });
  const started = Date.now();
  await assert.rejects(store.buy(MONTHLY, TOKEN), /Apple did not answer. If you were charged, choose Restore purchases; otherwise try again./);
  assert.ok(Date.now() - started >= 35, 'it waited the whole time first');
  // the way is clear for another attempt
  const again = store.buy(MONTHLY, TOKEN);
  await tick();
  iap.emitUpdated(purchaseOf(MONTHLY, { purchaseToken: 'second.try.jws' }));
  assert.equal((await again).purchase.jws, 'second.try.jws');
  // a purchase that turns up after the buy was given up is not lost: it goes to the listener
  const late = fakeIap();
  const lateStore = makeStore(late, { options: { buyTimeoutMs: 20 } }).store;
  const seen = [];
  lateStore.onUpdate((purchase) => seen.push(purchase.jws));
  await assert.rejects(lateStore.buy(MONTHLY, TOKEN), /Apple did not answer/);
  late.emitUpdated(purchaseOf(MONTHLY, { purchaseToken: 'late.jws.sig' }));
  assert.deepEqual(seen, ['late.jws.sig']);
  // the default is five minutes, and a finished buy leaves no timer behind
  const quick = fakeIap();
  const quickStore = makeStore(quick).store;
  const done = quickStore.buy(MONTHLY, TOKEN);
  await tick();
  quick.emitUpdated(purchaseOf(MONTHLY));
  assert.equal((await done).kind, 'purchased');
  const { BUY_TIMEOUT_MS } = load('src/billing/expo-iap-store.ts', { 'expo-iap': quick, 'react-native': { Platform: { OS: 'ios' }, Linking: { openURL: async () => {} } } });
  assert.equal(BUY_TIMEOUT_MS, 5 * 60 * 1000);
});

await test("the purchase is also read from the library's direct answer", async () => {
  // some versions resolve requestPurchase with the purchase and fire no event
  const native = purchaseOf(MONTHLY, { purchaseToken: 'direct.answer.jws' });
  const direct = fakeIap({ requestPurchase: async () => native });
  const result = await makeStore(direct).store.buy(MONTHLY, TOKEN);
  assert.deepEqual([result.kind, result.purchase.jws, result.purchase.handle === native], ['purchased', 'direct.answer.jws', true]);
  const asList = fakeIap({ requestPurchase: async () => [purchaseOf(ANNUAL, { purchaseToken: 'other.product.jws' }), native] });
  assert.equal((await makeStore(asList).store.buy(MONTHLY, TOKEN)).purchase.jws, 'direct.answer.jws');
  // both the answer and the event: settled once, and not delivered a second time through the listener
  const both = fakeIap({ requestPurchase: async () => { setTimeout(() => both.emitUpdated(native), 0); return native; } });
  const bothStore = makeStore(both).store;
  const seen = [];
  bothStore.onUpdate((purchase) => seen.push(purchase.jws));
  assert.equal((await bothStore.buy(MONTHLY, TOKEN)).kind, 'purchased');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen, [], 'the same transaction is not handed over twice');
  // an answer for a pending purchase (Ask to Buy)
  const pending = fakeIap({ requestPurchase: async () => purchaseOf(MONTHLY, { purchaseState: 'pending', purchaseToken: null }) });
  assert.deepEqual(await makeStore(pending).store.buy(MONTHLY, TOKEN), { kind: 'pending' });
});

await test('an error about another product does not fail the buy in progress', async () => {
  const iap = fakeIap();
  const { store } = makeStore(iap);
  const buying = store.buy(MONTHLY, TOKEN);
  let settled = false;
  buying.then(() => { settled = true; }, () => { settled = true; });
  await tick();
  iap.emitError({ code: 'network-error', message: 'Something else failed.', productId: ANNUAL });
  await tick();
  assert.equal(settled, false, 'an error that names another product is not this purchase');
  iap.emitUpdated(purchaseOf(MONTHLY, { purchaseToken: 'still.mine.jws' }));
  assert.equal((await buying).purchase.jws, 'still.mine.jws');
  // one that names this product, or names none (the library often does not say), ends it
  for (const productId of [MONTHLY, undefined, null]) {
    const failing = store.buy(MONTHLY, TOKEN);
    await tick();
    iap.emitError({ code: 'network-error', message: 'The network connection was lost.', ...(productId === undefined ? {} : { productId }) });
    await assert.rejects(failing, /network connection was lost/);
  }
});

await test('a purchase that arrives with no buy in progress goes to the listener, once', async () => {
  const iap = fakeIap();
  const { store } = makeStore(iap);
  const seen = [];
  const stop = store.onUpdate((purchase) => seen.push(purchase.jws));
  await store.connect();
  iap.emitUpdated(purchaseOf(MONTHLY, { purchaseToken: 'renewal.jws.one' }));
  iap.emitUpdated(purchaseOf('com.someone.else.product', { purchaseToken: 'x.y.z' }));
  iap.emitUpdated(purchaseOf(MONTHLY, { purchaseToken: null }));
  assert.deepEqual(seen, ['renewal.jws.one'], 'only our products, only with a signed transaction');
  // while a buy is in progress its own purchase resolves the buy and is not delivered twice
  const pending = store.buy(MONTHLY, TOKEN);
  await tick();
  iap.emitUpdated(purchaseOf(MONTHLY, { purchaseToken: 'bought.jws.two' }));
  assert.equal((await pending).purchase.jws, 'bought.jws.two');
  assert.deepEqual(seen, ['renewal.jws.one']);
  stop();
  iap.emitUpdated(purchaseOf(MONTHLY, { purchaseToken: 'later.jws.three' }));
  assert.deepEqual(seen, ['renewal.jws.one']);
});

await test("loadPlans keeps Apple's own price string and reads a free trial as days", async () => {
  const iap = fakeIap({
    fetchProducts: async (args) => {
      iap.calls.push(['fetchProducts', args]);
      return [
        { id: MONTHLY, displayPrice: '€6,99', introductoryPricePaymentModeIOS: 'free-trial', introductoryPriceNumberOfPeriodsIOS: '1', introductoryPriceSubscriptionPeriodIOS: 'week', subscriptionGroupIdIOS: '21500001' },
        { id: ANNUAL, displayPrice: '$59.99', introductoryPricePaymentModeIOS: 'empty', subscriptionGroupIdIOS: '21500001' },
        { id: 'com.someone.else.product', displayPrice: '$1.00', introductoryPricePaymentModeIOS: 'empty' },
      ];
    },
  });
  const { store } = makeStore(iap);
  const plans = await store.loadPlans();
  assert.deepEqual(iap.calls.find(([name]) => name === 'fetchProducts')[1], { skus: [ANNUAL, MONTHLY], type: 'subs' });
  assert.deepEqual(plans, [
    { plan: 'annual', productId: ANNUAL, displayPrice: '$59.99', freeTrialDays: null, groupId: '21500001' },
    { plan: 'monthly', productId: MONTHLY, displayPrice: '€6,99', freeTrialDays: 7, groupId: '21500001' },
  ]);
  // three days, a pay-as-you-go offer, and a product Apple did not return
  const other = fakeIap({
    fetchProducts: async () => [
      { id: MONTHLY, displayPrice: '$5.99', introductoryPricePaymentModeIOS: 'free-trial', introductoryPriceNumberOfPeriodsIOS: '3', introductoryPriceSubscriptionPeriodIOS: 'day' },
    ],
  });
  assert.deepEqual(await makeStore(other).store.loadPlans(), [{ plan: 'monthly', productId: MONTHLY, displayPrice: '$5.99', freeTrialDays: 3, groupId: null }]);
  const paid = fakeIap({ fetchProducts: async () => [{ id: MONTHLY, displayPrice: '$5.99', introductoryPricePaymentModeIOS: 'pay-as-you-go', introductoryPriceNumberOfPeriodsIOS: '1', introductoryPriceSubscriptionPeriodIOS: 'month' }] });
  assert.equal((await makeStore(paid).store.loadPlans())[0].freeTrialDays, null);
  assert.deepEqual(await makeStore(fakeIap({ fetchProducts: async () => null })).store.loadPlans(), []);
});

await test('storefront failure is null', async () => {
  assert.equal(await makeStore(fakeIap()).store.storefront(), 'USA');
  assert.equal(await makeStore(fakeIap({ getStorefront: async () => { throw new Error('no storefront'); } })).store.storefront(), null);
  assert.equal(await makeStore(fakeIap({ getStorefront: async () => '' })).store.storefront(), null);
});

await test('what is owned, restoring, managing and the trial question go to the right calls', async () => {
  const iap = fakeIap({
    getAvailablePurchases: async (args) => {
      iap.calls.push(['getAvailablePurchases', args]);
      return [purchaseOf(ANNUAL, { id: 'tx-9', purchaseToken: 'owned.jws.nine' }), purchaseOf('com.someone.else.product'), purchaseOf(MONTHLY, { purchaseToken: null })];
    },
  });
  const { store, opened } = makeStore(iap);
  const owned = await store.current();
  assert.deepEqual(owned.map((p) => [p.productId, p.jws, p.transactionId]), [[ANNUAL, 'owned.jws.nine', 'tx-9']]);
  assert.deepEqual(iap.calls.find(([name]) => name === 'getAvailablePurchases')[1], { onlyIncludeActiveItemsIOS: true });
  await store.syncWithApple();
  assert.deepEqual(iap.calls.at(-1), ['restorePurchases']);
  assert.equal(await store.trialEligible('21500001'), true);
  assert.deepEqual(iap.calls.at(-1), ['isEligibleForIntroOfferIOS', '21500001']);
  await store.manage();
  assert.deepEqual(iap.calls.at(-1), ['showManageSubscriptionsIOS']);
  assert.deepEqual(opened, []);
  // Apple's sheet cannot be shown: the subscriptions page is opened in the browser instead
  const broken = makeStore(fakeIap({ showManageSubscriptionsIOS: async () => { throw new Error('no sheet'); } }));
  await broken.store.manage();
  assert.deepEqual(broken.opened, ['https://apps.apple.com/account/subscriptions']);
  await store.requestRefund(MONTHLY);
  assert.deepEqual(iap.calls.at(-1), ['beginRefundRequestIOS', MONTHLY]);
});

await test('on Android nothing is available', async () => {
  const iap = fakeIap();
  const { store } = makeStore(iap, { os: 'android' });
  assert.equal(store.available, false);
  const refused = /The App Store is not available on this device\./;
  await assert.rejects(store.connect(), refused);
  await assert.rejects(store.loadPlans(), refused);
  await assert.rejects(store.buy(MONTHLY, TOKEN), refused);
  await assert.rejects(store.current(), refused);
  await assert.rejects(store.syncWithApple(), refused);
  await assert.rejects(store.trialEligible('g'), refused);
  await assert.rejects(store.finish({ jws: 'a.b.c', productId: MONTHLY, transactionId: 't', handle: null }), refused);
  assert.equal(await store.storefront(), null);
  assert.equal(iap.calls.length, 0, 'the library is never called');
  // the same on an iPhone build that does not contain the native module
  const { createExpoIapStore } = load('src/billing/expo-iap-store.ts', {
    get 'expo-iap'() { throw new Error("Cannot find native module 'ExpoIap'"); },
    'react-native': { Platform: { OS: 'ios' }, Linking: { openURL: async () => {} } },
  });
  const missing = createExpoIapStore();
  assert.equal(missing.available, false);
  await assert.rejects(missing.loadPlans(), refused);
});

await test('the fake store behaves as the interface says', async () => {
  const { createFakeStore } = load('src/billing/fake-store.ts');
  const plans = [{ plan: 'monthly', productId: MONTHLY, displayPrice: '$5.99', freeTrialDays: 7, groupId: 'g1' }];
  const store = createFakeStore({ plans });
  assert.equal(store.available, true);
  assert.deepEqual(await store.loadPlans(), plans);
  assert.equal(await store.trialEligible('g1'), true);
  assert.equal(await store.storefront(), 'USA');
  assert.deepEqual(await store.buy(MONTHLY, TOKEN), { kind: 'cancelled' }, 'nothing queued: the sheet was closed');
  const bought = { jws: 'a.b.c', productId: MONTHLY, transactionId: 't1', handle: null };
  store.nextBuy({ kind: 'purchased', purchase: bought });
  assert.deepEqual(await store.buy(MONTHLY, TOKEN), { kind: 'purchased', purchase: bought });
  assert.deepEqual(store.owned, [bought]);
  assert.deepEqual(await store.current(), [bought]);
  await store.finish(bought);
  const seen = [];
  const stop = store.onUpdate((purchase) => seen.push(purchase.transactionId));
  store.deliver({ ...bought, transactionId: 't2' });
  stop();
  store.deliver({ ...bought, transactionId: 't3' });
  assert.deepEqual(seen, ['t2']);
  assert.deepEqual(store.calls.map(([name]) => name), ['loadPlans', 'trialEligible', 'storefront', 'buy', 'buy', 'current', 'finish']);
  const none = createFakeStore({ plans: [], eligible: false, storefront: null, available: false });
  assert.equal(none.available, false);
  assert.equal(await none.trialEligible('g'), false);
  assert.equal(await none.storefront(), null);
});

done('billing store');
