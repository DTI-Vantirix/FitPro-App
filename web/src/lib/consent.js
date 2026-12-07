// Raised when the privacy policy changes in a way people should agree to again.
// 2026-11-27: the policy names Stripe and Apple as payment providers. (2026-12-04, before
// that version was ever live: Link, a Stripe service, named as the seller of record.
// 2026-12-06, also before it was live: what Apple receives for a purchase in the iPhone
// app, and that deleting an account does not cancel a subscription bought there.)
export const CONSENT_VERSION = '2026-11-27';
export const POLICY_UPDATED = 'December 6, 2026';
export const TERMS_UPDATED = 'December 6, 2026';

export const hasConsented = (user) => Boolean(user) && user.consent_version === CONSENT_VERSION;