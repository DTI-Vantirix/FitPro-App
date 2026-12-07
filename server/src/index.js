import http from 'node:http';
import { syncInviteEntitlements } from './access.js';
import { createApp } from './app.js';
import { bootstrapAdmin } from './auth/bootstrap.js';
import { createApple } from './billing/apple/client.js';
import { startBillingSweeps } from './billing/reminders.js';
import { createStripe } from './billing/stripe.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { trustedProxyHops } from './lib/http.js';
import { loadRegistry } from './entities/registry.js';
import { migrate } from './migrate.js';

const config = loadConfig();
const db = createDb(config.databaseUrl);

if (process.env.MIGRATE_ON_START !== 'false') await migrate(db);
// Invite codes redeemed while an older build was serving (see access.js).
const carried = await syncInviteEntitlements(db);
if (carried) console.log(`[access] gave ${carried} redeemed invite code(s) their entitlement`);
await bootstrapAdmin(db, process.env, console.log);
const registry = await loadRegistry(db);

if (config.production && !config.mail.resendApiKey) {
  console.warn('[mail] RESEND_API_KEY is not set: sign-up codes and password-reset links cannot be emailed, so nobody new can sign up.');
}

if ((process.env.ANDROID_CERT_SHA256 || '').trim() && !config.appLinks.androidCertSha256.length) {
  console.warn('[links] ANDROID_CERT_SHA256 is set but holds no SHA-256 fingerprint (64 hex digits, colons optional): invite links will not open the Android app.');
}

if (process.env.TRUST_PROXY === 'true') {
  const hops = trustedProxyHops();
  if (hops === null) console.warn('[proxy] TRUSTED_PROXY_HOPS is not set: rate limits count the first X-Forwarded-For entry, which a client can forge if the proxy appends to that header. Set it before SUBSCRIPTIONS is turned on; docs/launch-checklist.md (step 9) says how to find the value.');
  else if (hops === 0) console.warn('[proxy] TRUSTED_PROXY_HOPS is not a whole number of 1 or more: X-Forwarded-For is ignored and every request is counted against the proxy address.');
}

// Payments are never a reason not to start: a missing setting is said once, here.
if (config.stripe.ready) {
  const mode = config.stripe.secretKey.startsWith('sk_live_') ? 'LIVE' : config.stripe.secretKey.startsWith('sk_test_') ? 'TEST' : null;
  console.log(mode ? `[billing] Stripe keys are for ${mode} mode.` : '[billing] Stripe keys are set (the secret key is neither sk_test_ nor sk_live_).');
} else if (config.subscriptions) {
  console.warn('[billing] SUBSCRIPTIONS is on but a Stripe setting is missing (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_MONTHLY, STRIPE_PRICE_ANNUAL): nobody can subscribe and the gate shows the invite code only.');
}
if (config.apple.ready) {
  const who = config.apple.sandboxEveryone ? 'every account (this is not production)' : `${config.apple.sandboxEmails.length} account(s)`;
  console.log(`[billing] Apple in-app purchase keys are set for ${config.apple.bundleId}. Sandbox purchases are accepted for ${who}.`);
} else if (config.subscriptions) {
  console.warn('[billing] SUBSCRIPTIONS is on but an Apple setting is missing or unreadable (APPLE_IAP_ISSUER_ID, APPLE_IAP_KEY_ID, APPLE_IAP_PRIVATE_KEY): the iPhone app offers the website and the invite code only.');
}
if (config.production && String(process.env.APPLE_SANDBOX_EMAILS || '').split(',').some((entry) => entry.trim() === '*')) {
  console.warn('[billing] APPLE_SANDBOX_EMAILS contains "*", which is ignored in production: list the VantraRun account emails that may use test purchases.');
}

// Nothing a single request does may stop the process: a failure that escapes the
// request handler is logged and answered, and a stray rejection is only logged.
const stripe = createStripe(config);
// Making the client calls nobody: Apple is only reached when a request or a sweep needs it.
const apple = createApple(config);
const handle = createApp({ db, config, registry, stripe, apple });
const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error('[error] unhandled in request', error);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(res.writableEnded ? undefined : '{"error":"Something went wrong on our side."}');
  });
});
process.on('unhandledRejection', (reason) => console.error('[error] unhandled rejection', reason));
server.listen(config.port, () => {
  console.log(`VantraRun API listening on http://localhost:${config.port} (${config.production ? 'production' : 'development'})`);
  console.log(`[uploads] stored ${config.storage.s3 ? `in the bucket "${config.storage.s3.bucket}"` : `on disk at ${config.uploadDir}`}`);
});

// Billing's background jobs: the "your trial ends in two days" email every hour, and a
// daily check of subscriptions whose period has passed without word from Stripe or Apple
// (and of the notices Apple could not deliver). Only where one of the two is set up.
if (config.stripe.ready || config.apple.ready) startBillingSweeps({ db, config, stripe, apple });

const shutdown = () => {
  server.close(() => db.close().then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
