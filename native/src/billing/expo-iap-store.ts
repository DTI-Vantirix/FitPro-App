/** The real Store: StoreKit 2 through expo-iap. This is the only file in the app that
 * imports the purchase library, and it uses only the calls listed in store.ts. The
 * library's own verification service is never used: every purchase is checked by the
 * VantraRun server, which asks Apple. */
import { Linking, Platform } from 'react-native';
import type * as ExpoIap from 'expo-iap';
import { APPLE_MANAGE_URL, APPLE_PRODUCTS, PLAN_ORDER, planOf } from './products';
import { STORE_UNAVAILABLE, isUuid, type BuyResult, type Store, type StorePlan, type StorePurchase } from './store';

type Iap = typeof ExpoIap;
type NativePurchase = ExpoIap.Purchase;

/** The library, or null when this build does not contain its native module (Expo Go, an old build). */
function loadIap(): Iap | null {
  try {
    return require('expo-iap') as Iap;
  } catch {
    return null;
  }
}

const DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };

/** Reads the fields this app uses from one of the library's products. Anything unexpected is left out. */
function toPlan(product: unknown): StorePlan | null {
  const p = (product ?? {}) as Record<string, unknown>;
  const productId = typeof p.id === 'string' ? p.id : '';
  const plan = planOf(productId);
  if (!plan || typeof p.displayPrice !== 'string' || !p.displayPrice) return null;
  let freeTrialDays: number | null = null;
  if (p.introductoryPricePaymentModeIOS === 'free-trial') {
    const periods = Number(p.introductoryPriceNumberOfPeriodsIOS);
    const unit = DAYS[String(p.introductoryPriceSubscriptionPeriodIOS)];
    if (Number.isFinite(periods) && periods > 0 && unit) freeTrialDays = periods * unit;
  }
  return { plan, productId, displayPrice: p.displayPrice, freeTrialDays, groupId: typeof p.subscriptionGroupIdIOS === 'string' && p.subscriptionGroupIdIOS ? p.subscriptionGroupIdIOS : null };
}

/** One of our subscriptions with Apple's signed transaction, or null (another product, or nothing signed yet). */
function toPurchase(purchase: NativePurchase | null | undefined): StorePurchase | null {
  if (!purchase || !planOf(purchase.productId)) return null;
  const jws = typeof purchase.purchaseToken === 'string' ? purchase.purchaseToken : '';
  if (!jws) return null;
  return { jws, productId: purchase.productId, transactionId: String(purchase.id ?? ''), handle: purchase };
}

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '');
const messageOf = (error: unknown): string => {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : 'The purchase did not go through. Try again.';
};

/** How long a buy waits for any word from Apple before it is given up, so another can start. */
export const BUY_TIMEOUT_MS = 5 * 60 * 1000;
const NO_ANSWER = 'Apple did not answer. If you were charged, choose Restore purchases; otherwise try again.';

type Buying = { productId: string; settle: (result: BuyResult) => void; fail: (error: Error) => void };

export function createExpoIapStore({ buyTimeoutMs = BUY_TIMEOUT_MS }: { buyTimeoutMs?: number } = {}): Store {
  const iap = Platform.OS === 'ios' ? loadIap() : null;
  const listeners = new Set<(purchase: StorePurchase) => void>();
  // The buy in progress, if any: its own purchase settles it instead of going to the listeners.
  let buying: Buying | null = null;
  // The transaction a buy was just settled with: the library may report it twice (its
  // direct answer and its event), and it must be handed to the server once.
  let settledWith: string | null = null;
  let connecting: Promise<void> | null = null;

  const need = (): Iap => {
    if (!iap) throw new Error(STORE_UNAVAILABLE);
    return iap;
  };

  function settleFromError(error: unknown): void {
    const pending = buying;
    if (!pending) return;
    // An error that names another product is not about this purchase. One that names none
    // is taken to be (the library does not always say which product an error is for).
    const about = (error as { productId?: unknown } | null)?.productId;
    if (typeof about === 'string' && about && about !== pending.productId) return;
    buying = null;
    const code = codeOf(error);
    if (code === 'user-cancelled') pending.settle({ kind: 'cancelled' });
    // Ask to Buy, or a payment that needs a step outside the app: it arrives later through onUpdate.
    else if (code === 'deferred-payment' || code === 'pending') pending.settle({ kind: 'pending' });
    else pending.fail(new Error(messageOf(error)));
  }

  function onPurchase(native: NativePurchase): void {
    const pending = buying;
    if (pending && native?.productId === pending.productId) {
      buying = null;
      if (native.purchaseState === 'pending') return pending.settle({ kind: 'pending' });
      const purchase = toPurchase(native);
      if (!purchase) return pending.fail(new Error('Apple did not return a signed transaction for this purchase. Try Restore purchases.'));
      settledWith = purchase.jws;
      return pending.settle({ kind: 'purchased', purchase });
    }
    if (native?.purchaseState === 'pending') return;
    const purchase = toPurchase(native);
    if (!purchase || purchase.jws === settledWith) return;
    listeners.forEach((listener) => listener(purchase));
  }

  function connect(): Promise<void> {
    const lib = need();
    connecting ??= (async () => {
      await lib.initConnection();
      lib.purchaseUpdatedListener(onPurchase);
      lib.purchaseErrorListener(settleFromError);
    })().catch((error) => {
      connecting = null;
      throw error;
    });
    return connecting;
  }

  return {
    available: iap !== null,

    async connect() {
      await connect();
    },

    async loadPlans() {
      await connect();
      const products = await need().fetchProducts({ skus: PLAN_ORDER.map((plan) => APPLE_PRODUCTS[plan]), type: 'subs' });
      const plans = (Array.isArray(products) ? products : []).map(toPlan).filter((plan): plan is StorePlan => plan !== null);
      return PLAN_ORDER.flatMap((name) => plans.filter((plan) => plan.plan === name).slice(0, 1));
    },

    async trialEligible(groupId) {
      await connect();
      return (await need().isEligibleForIntroOfferIOS(groupId)) === true;
    },

    async storefront() {
      if (!iap) return null;
      try {
        await connect();
        const code = await iap.getStorefront();
        return typeof code === 'string' && code ? code : null;
      } catch {
        return null;
      }
    },

    async buy(productId, appAccountToken) {
      const lib = need();
      if (!planOf(productId)) throw new Error('That is not one of the two plans.');
      // Checked here because Apple (and the library) would drop a token that is not a UUID
      // without a word, and the purchase could then not be matched to the account.
      if (!isUuid(appAccountToken)) throw new Error('This purchase could not be linked to your account. Sign out, sign in again and try once more.');
      await connect();
      if (buying) throw new Error('A purchase is already in progress.');
      return new Promise<BuyResult>((resolve, reject) => {
        // Given up after a long wait with no word at all (no purchase, no error), so the
        // person is not left with a button that can never be pressed again. A purchase that
        // turns up later still reaches the server through the listeners.
        const timer = setTimeout(() => {
          if (buying !== mine) return;
          buying = null;
          reject(new Error(NO_ANSWER));
        }, buyTimeoutMs);
        const mine: Buying = {
          productId,
          settle: (result) => { clearTimeout(timer); resolve(result); },
          fail: (error) => { clearTimeout(timer); reject(error); },
        };
        buying = mine;
        Promise.resolve()
          .then(() => lib.requestPurchase({ request: { apple: { sku: productId, appAccountToken } }, type: 'subs' }))
          .then((answer) => {
            // The library may hand the purchase back here as well as, or instead of, firing its event.
            if (buying !== mine) return;
            const answered = (Array.isArray(answer) ? answer : answer ? [answer] : []).find((entry) => entry?.productId === productId);
            if (answered) onPurchase(answered);
          })
          .catch((error) => { if (buying === mine) settleFromError(error); });
      });
    },

    async current() {
      await connect();
      const owned = await need().getAvailablePurchases({ onlyIncludeActiveItemsIOS: true });
      return (Array.isArray(owned) ? owned : []).map(toPurchase).filter((purchase): purchase is StorePurchase => purchase !== null);
    },

    async syncWithApple() {
      await connect();
      await need().restorePurchases();
    },

    async finish(purchase) {
      await connect();
      await need().finishTransaction({ purchase: purchase.handle as NativePurchase, isConsumable: false });
    },

    onUpdate(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    async manage() {
      try {
        await connect();
        await need().showManageSubscriptionsIOS();
      } catch {
        await Linking.openURL(APPLE_MANAGE_URL);
      }
    },

    async requestRefund(productId) {
      await connect();
      await need().beginRefundRequestIOS(productId);
    },
  };
}

let shared: Store | null = null;
/** The app's one store. Made on first use, so nothing touches StoreKit until a screen needs it. */
export function appStore(): Store {
  shared ??= createExpoIapStore();
  return shared;
}
