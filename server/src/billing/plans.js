// The two plans and what they cost. The one place on the server that knows the
// prices people are shown (the website's copy is web/src/lib/plans.js). The
// amounts are checked against the prices configured at Stripe before anyone is
// sent to checkout (src/functions/subscription.js).
export const PLANS = {
  monthly: { amountCents: 499, interval: 'month', price: '$4.99', per: 'month' },
  annual: { amountCents: 4999, interval: 'year', price: '$49.99', per: 'year' },
};

// The same two plans as sold by Apple in the iPhone app. The product ids are typed into
// App Store Connect by the owner and can never be reused, so they live here and nowhere
// else on the server. Apple's prices are not here: the app shows what Apple returns.
export const APPLE_PRODUCTS = { monthly: 'com.vantrarun.app.monthly', annual: 'com.vantrarun.app.annual' };
// The subscription group's reference name in App Store Connect.
export const APPLE_SUBSCRIPTION_GROUP = 'VantraRun';

/** Which plan an Apple product id is, or null when it is neither of ours. */
export function planForProduct(productId) {
  if (productId === APPLE_PRODUCTS.monthly) return 'monthly';
  if (productId === APPLE_PRODUCTS.annual) return 'annual';
  return null;
}

// One free trial per account, on either plan.
export const TRIAL_DAYS = 7;

/** Which plan a Stripe price id is, or null when it is neither of the two configured. */
export function planForPrice(config, priceId) {
  if (!priceId) return null;
  const prices = config?.stripe?.prices || {};
  if (priceId === prices.monthly) return 'monthly';
  if (priceId === prices.annual) return 'annual';
  return null;
}
