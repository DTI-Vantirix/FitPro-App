/** React side of subscriptions on the phone: the server's status, Apple's plans, and the
 * two actions (buy, restore). It does nothing at all while the server does not sell
 * subscriptions and the account has none: the store is not connected, the status is not
 * asked for, and the invite screen is exactly what it was. */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { useAccessGate } from '../access/access-gate';
import { useSession } from '../auth/session';
import { buildErrorReport, sendErrorReport } from '../diagnostics/error-reports';
import { claimApplePurchases, getSubscriptionStatus, type SubscriptionStatus } from './api';
import { appStore } from './expo-iap-store';
import { NOTHING_FOUND, deliver, purchase, restore as restorePurchases, type FlowDeps } from './flow';
import { PENDING } from './paywall-model';
import { productsMismatch } from './products';
import type { Plan, Store, StorePlan, StorePurchase } from './store';

type Billing = {
  store: Store;
  /** The server's status; null until it has been read (or when the server does not sell). */
  status: SubscriptionStatus | null;
  /** Apple's plans with their prices; empty until loaded. */
  plans: StorePlan[];
  /** Apple still offers this Apple account the free trial. */
  eligible: boolean;
  storefront: string | null;
  /** Apple was asked for the plans and did not answer. */
  storeFailed: boolean;
  /** What this Apple account owns, as far as the phone knows. */
  owned: StorePurchase[];
  reload: () => Promise<void>;
  buy: (plan: Plan) => Promise<void>;
  restore: () => Promise<void>;
  busy: boolean;
  /** A sentence for the person: why a purchase did not open the app, or that it is waiting. */
  message: string | null;
};

const BillingContext = createContext<Billing | null>(null);
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function BillingProvider({ children, store: given }: { children: React.ReactNode; store?: Store }) {
  const { accessToken, consentAccepted } = useSession();
  const { access, recheck } = useAccessGate();
  // Made on first need, so an invite-only app never touches StoreKit.
  const storeRef = useRef<Store | null>(given ?? null);
  const getStore = useCallback((): Store => (storeRef.current ??= appStore()), []);

  // Subscriptions concern this account when the server sells them, or when it already pays
  // (someone who pays is looked after whatever is on sale).
  const active = Boolean(accessToken && consentAccepted) && (access?.subscriptions === true || access?.source === 'apple' || access?.source === 'stripe');
  const [status, setStatus] = useState<SubscriptionStatus | null>(null);
  const [plans, setPlans] = useState<StorePlan[]>([]);
  const [eligible, setEligible] = useState(false);
  const [storefront, setStorefront] = useState<string | null>(null);
  const [storeFailed, setStoreFailed] = useState(false);
  const [owned, setOwned] = useState<StorePurchase[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const turn = useRef(0);
  const reported = useRef(false);

  const deps = useCallback((token: string): FlowDeps => ({ api: { claim: claimApplePurchases }, store: getStore(), token }), [getStore]);

  const reload = useCallback(async () => {
    if (!accessToken || !active) return;
    const token = accessToken;
    const mine = ++turn.current;
    const stale = () => turn.current !== mine;
    let next: SubscriptionStatus;
    try {
      next = await getSubscriptionStatus(token);
    } catch {
      return; // the screens keep what they had; the paywall offers the invite code meanwhile
    }
    if (stale()) return;
    setStatus(next);
    const mismatch = productsMismatch(next.apple.products);
    if (mismatch && !reported.current) {
      reported.current = true;
      void sendErrorReport(token, buildErrorReport(new Error(mismatch), { platform: Platform.OS, context: 'billing' }));
    }
    const store = getStore();
    if (Platform.OS !== 'ios' || !store.available) return;
    // Apple is asked only where it is of use: the app may sell, or the account pays through Apple.
    if (!next.apple.selling && !next.apple.subscription) return;
    try {
      const loaded = await store.loadPlans();
      const group = loaded.find((plan) => plan.groupId)?.groupId ?? null;
      const [canTry, front, has] = await Promise.all([
        group ? store.trialEligible(group).catch(() => false) : Promise.resolve(false),
        store.storefront(),
        store.current().catch(() => [] as StorePurchase[]),
      ]);
      if (stale()) return;
      setPlans(loaded);
      setEligible(canTry);
      setStorefront(front);
      setOwned(has);
      setStoreFailed(loaded.length === 0);
    } catch {
      if (stale()) return;
      setPlans([]);
      setStoreFailed(true);
    }
  }, [accessToken, active, getStore]);

  useEffect(() => {
    if (!active) {
      turn.current += 1;
      setStatus(null);
      setPlans([]);
      setEligible(false);
      setStorefront(null);
      setStoreFailed(false);
      setOwned([]);
      setMessage(null);
      return;
    }
    void reload();
  }, [active, reload]);

  // Purchases that arrive outside a buy (a renewal, an approved Ask to Buy, one interrupted
  // by a crash) are handed to the server the same way, and the gate looks again.
  useEffect(() => {
    if (!accessToken || !active || Platform.OS !== 'ios') return;
    const store = getStore();
    if (!store.available) return;
    const token = accessToken;
    const stop = store.onUpdate((arrived) => {
      void deliver(deps(token), [arrived])
        .then(async (answer) => {
          if (answer.allowed) setMessage(null);
          await recheck();
          await reload();
        })
        .catch(() => { /* Apple keeps it and hands it over again next time */ });
    });
    void store.connect().catch(() => {});
    return stop;
  }, [accessToken, active, deps, getStore, recheck, reload]);

  const act = useCallback(async (work: (token: string) => Promise<string | null>) => {
    if (!accessToken) return;
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await work(accessToken));
    } catch (cause) {
      setMessage(errorText(cause));
    } finally {
      setBusy(false);
    }
  }, [accessToken]);

  const buy = useCallback((plan: Plan) => act(async (token) => {
    const chosen = plans.find((entry) => entry.plan === plan);
    const accountToken = status?.apple.appAccountToken;
    if (!chosen || !accountToken || !status?.apple.selling) throw new Error('Subscribing is not available right now. Try again in a moment.');
    const result = await purchase(deps(token), chosen.productId, accountToken);
    if (result === 'cancelled') return null;
    if (result === 'pending') return PENDING;
    await recheck();
    await reload();
    return result === 'opened' ? null : result.refused;
  }), [act, deps, plans, recheck, reload, status]);

  const restore = useCallback(() => act(async (token) => {
    const result = await restorePurchases(deps(token));
    await recheck();
    await reload();
    if (result === 'opened') return null;
    return result === 'nothing' ? NOTHING_FOUND : result.refused;
  }), [act, deps, recheck, reload]);

  const value = useMemo<Billing>(() => ({
    get store() { return getStore(); },
    status, plans, eligible, storefront, storeFailed, owned, reload, buy, restore, busy, message,
  }), [getStore, status, plans, eligible, storefront, storeFailed, owned, reload, buy, restore, busy, message]);
  return <BillingContext.Provider value={value}>{children}</BillingContext.Provider>;
}

export function useBilling(): Billing {
  const value = useContext(BillingContext);
  if (!value) throw new Error('useBilling requires BillingProvider');
  return value;
}
