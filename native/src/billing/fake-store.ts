/** A Store for tests: no StoreKit, no purchase library, everything in memory. */
import type { BuyResult, Store, StorePlan, StorePurchase } from './store';
import { STORE_UNAVAILABLE } from './store';

export type FakeStore = Store & {
  /** Every call made, in order, as [name, ...arguments]. */
  calls: unknown[][];
  /** What the next `buy` answers. With nothing queued a buy is "cancelled" (the sheet was closed). */
  nextBuy(result: BuyResult | Error): void;
  /** A purchase arriving outside a buy (a renewal, an approved Ask to Buy): fires `onUpdate`. */
  deliver(purchase: StorePurchase): void;
  /** What this Apple account owns; `current()` returns it. */
  owned: StorePurchase[];
  finished: StorePurchase[];
  /** What `syncWithApple` adds to `owned`, as Apple's record catching up would. */
  onSync: StorePurchase[];
};

export function createFakeStore({ plans, eligible = true, storefront = 'USA', available = true }: {
  plans: StorePlan[];
  eligible?: boolean;
  storefront?: string | null;
  available?: boolean;
}): FakeStore {
  const calls: unknown[][] = [];
  const queued: (BuyResult | Error)[] = [];
  const listeners = new Set<(purchase: StorePurchase) => void>();
  const need = () => {
    if (!available) throw new Error(STORE_UNAVAILABLE);
  };
  const store: FakeStore = {
    available,
    calls,
    owned: [],
    finished: [],
    onSync: [],
    nextBuy(result) { queued.push(result); },
    deliver(purchase) { listeners.forEach((listener) => listener(purchase)); },

    async connect() { need(); },
    async loadPlans() { calls.push(['loadPlans']); need(); return plans; },
    async trialEligible(groupId) { calls.push(['trialEligible', groupId]); return eligible; },
    async storefront() { calls.push(['storefront']); return storefront; },
    async buy(productId, appAccountToken) {
      calls.push(['buy', productId, appAccountToken]);
      need();
      const next = queued.shift() ?? { kind: 'cancelled' as const };
      if (next instanceof Error) throw next;
      if (next.kind === 'purchased') store.owned.push(next.purchase);
      return next;
    },
    async current() { calls.push(['current']); need(); return [...store.owned]; },
    async syncWithApple() {
      calls.push(['syncWithApple']);
      need();
      store.owned.push(...store.onSync.splice(0));
    },
    async finish(purchase) { calls.push(['finish', purchase.transactionId]); need(); store.finished.push(purchase); },
    onUpdate(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async manage() { calls.push(['manage']); },
    async requestRefund(productId) { calls.push(['requestRefund', productId]); },
  };
  return store;
}
