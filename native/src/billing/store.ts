/** The one door to the App Store. Everything the app asks of StoreKit goes through this
 * interface: one real implementation (expo-iap-store.ts, the only file that imports the
 * purchase library) and one fake (fake-store.ts) for tests. Nothing here decides access:
 * a purchase is handed to the VantraRun server, which asks Apple (flow.ts). */

export type Plan = 'monthly' | 'annual';

/** A product as Apple describes it for this person's storefront. */
export type StorePlan = {
  plan: Plan;
  productId: string;
  /** Apple's own localized price string, shown as it is. */
  displayPrice: string;
  /** Length of the free trial Apple has set up for the product, or null when there is none. */
  freeTrialDays: number | null;
  groupId: string | null;
};

/** A purchase Apple reports. `jws` is Apple's signed transaction, the thing the server checks. */
export type StorePurchase = { jws: string; productId: string; transactionId: string; handle: unknown };

export type BuyResult = { kind: 'purchased'; purchase: StorePurchase } | { kind: 'cancelled' } | { kind: 'pending' };

export interface Store {
  /** iOS, and the native module is in this build. */
  readonly available: boolean;
  connect(): Promise<void>;
  /** The two plans with Apple's localized prices. */
  loadPlans(): Promise<StorePlan[]>;
  /** Does Apple still offer this Apple account the free trial in that subscription group? */
  trialEligible(groupId: string): Promise<boolean>;
  /** 'USA', or null when it cannot be read. */
  storefront(): Promise<string | null>;
  buy(productId: string, appAccountToken: string): Promise<BuyResult>;
  /** What this Apple account owns now (active subscriptions only). */
  current(): Promise<StorePurchase[]>;
  /** Asks Apple to bring this phone's record up to date; Apple may ask for the Apple account password. */
  syncWithApple(): Promise<void>;
  /** Tells Apple the purchase was delivered. Only after the server has answered for it. */
  finish(purchase: StorePurchase): Promise<void>;
  /** Purchases that arrive outside a buy: a renewal, an approved Ask to Buy, one interrupted by a crash. */
  onUpdate(listener: (purchase: StorePurchase) => void): () => void;
  /** Apple's own sheet for managing subscriptions, or its web page when the sheet cannot be shown. */
  manage(): Promise<void>;
  /** Apple's refund sheet. Only the developer screen in a development build calls it. */
  requestRefund?(productId: string): Promise<void>;
}

export const STORE_UNAVAILABLE = 'The App Store is not available on this device.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Apple accepts only a UUID as the account token, and drops anything else without a word. */
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
