/** The two subscriptions sold in the app. This is the only file on the phone that names a
 * product id: they are typed into App Store Connect by the owner, can never be reused, and
 * the server's status answer is compared with them (a mismatch is reported, see
 * use-billing.tsx). No price is here or anywhere else in the app: Apple's price is
 * whatever Apple returns for the product. */
import type { Plan } from './store';

export const APPLE_PRODUCTS = {
  monthly: 'com.vantrarun.app.monthly',
  annual: 'com.vantrarun.app.annual',
} as const;

/** Apple's own page for a person's subscriptions, for when the in-app sheet cannot be shown. */
export const APPLE_MANAGE_URL = 'https://apps.apple.com/account/subscriptions';

/** Annual first, as the paywall lists them. */
export const PLAN_ORDER: Plan[] = ['annual', 'monthly'];

export function planOf(productId: string | null | undefined): Plan | null {
  if (productId === APPLE_PRODUCTS.monthly) return 'monthly';
  if (productId === APPLE_PRODUCTS.annual) return 'annual';
  return null;
}

/** Null when the server names the same two products as this build; otherwise a sentence for the error report. */
export function productsMismatch(server: { monthly?: unknown; annual?: unknown } | null | undefined): string | null {
  if (!server) return null;
  if (server.monthly === APPLE_PRODUCTS.monthly && server.annual === APPLE_PRODUCTS.annual) return null;
  return `The server names other Apple products (${String(server.monthly)}, ${String(server.annual)}) than this build of the app.`;
}
