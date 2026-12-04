# Subscriptions stage 3: Apple in-app purchase and the phone paywall: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person without access can subscribe inside the iPhone app through Apple (monthly or annual, 7 days free when Apple and the account both allow it), is let in within seconds on the phone and the website, can restore the purchase after a reinstall, and sees one "You're subscribed" with the right manage link whichever store they paid in. The phone's "invite only" screen becomes the paywall, sign-up on the phone no longer needs a code when the server says so, and an Apple subscription can never open an account it does not belong to.

**Architecture:** Apple is the record of what was paid; our `entitlements` row (source `apple`, `external_id` = Apple's original transaction id) is a copy of it. Everything that may mean a change (a signed transaction sent by the app, an App Store Server Notification, a status check for someone locked out, the daily sweep) does the same step: verify Apple's signature, read only the original transaction id from it, ask Apple's App Store Server API for that subscription and write what it says. All calls to Apple go through one module that tests replace with a fake that signs with its own certificate chain. On the phone, StoreKit is reached through one small interface (`Store`) with one real implementation (`expo-iap`) and one fake.

**Tech stack:** plain `node:http` server, `pg`, `fetch` to Apple's HTTPS API, `node:crypto` (`X509Certificate`, ES256 sign and verify), numbered SQL migrations, `node --test`; React website; Playwright; Expo SDK 58 / React Native 0.88 with `expo-iap` 6.7.2 (StoreKit 2), built by EAS.

**Spec:** `docs/superpowers/specs/2026-11-27-subscriptions-design.md`

Stages 1 and 2 are merged. This stage ships behind the same switch: with `SUBSCRIPTIONS` off, or with no Apple settings, nothing a tester sees changes, on the phone or the website.

## Decisions taken in this plan

- **Library: `expo-iap`, pinned to exactly `6.7.2`.** Its Expo setup page names SDK 58 / React Native 0.88 as the validated baseline, it has a config plugin (no Xcode), Expo's own in-app-purchase guide lists it, and it exposes everything needed (table in "Checked against current documentation"). Runner-up: none that fits. `react-native-iap` (17.6.2) says Expo support ended in v15 and sends Expo users to `expo-iap`; the only other library Expo's guide lists is RevenueCat's, which the design rejects. Expo SDK 58 ships no first-party module. The plugin is added as the bare string `"expo-iap"`: its optional `iapkitApiKey` (a third-party verification service) is never set, and a check enforces that.
- **No Apple package on the server; `node:crypto` is enough.** Verifying a JWS needs three `X509Certificate` objects, two `verify(publicKey)` calls, date checks and one `crypto.verify` with `dsaEncoding: 'ieee-p1363'`; signing the API token is one `crypto.sign`. What it costs: about 250 lines we own, and no online revocation (OCSP) check. Apple's `@apple/app-store-server-library` (3.1.0, MIT, 1.79 MB) would bring `jsrsasign`, `jsonwebtoken`, `node-fetch` and `base64url` into a server that has one dependency, and its OCSP check is optional and off unless asked for. The missing revocation check is covered by the rule below: a signature only earns a question to Apple over TLS, never a write.
- **Ask Apple, do not trust the notice (or the app).** A verified transaction or notification is read for its original transaction id, environment and bundle id only. State (status, dates, product, renewal, owner token) comes from `GET /inApps/v1/subscriptions/{id}`, whose signed parts are verified again. Apple is never called inside a database transaction; work for one subscription goes through the existing in-process queue (`queue.js`) under a new key.
- **Who owns an Apple subscription.** Every purchase made in the app carries `appAccountToken` = the account's own id (`users.id`, already a random UUID). The rule, in order:
  1. If the token on Apple's latest transaction for the subscription names an existing account, that account owns it. Always: if our row sits on another account (the Apple ID resubscribed while signed in to a different VantraRun account), the row moves.
  2. Otherwise (no token: bought outside the app; or the token names an account that has been deleted), an existing row stays with the account it is on; if there is no row, the first signed-in account that presents a valid Apple-signed transaction for it gets it.
  3. "Restore purchases" from account B for a subscription that rule 1 or 2 gives to account A is refused: `This Apple subscription is already linked to another VantraRun account. Sign in to that account, or delete it and then choose Restore purchases here.` One Apple subscription opens one account at a time.
  A notification alone creates a row only under rule 1. Family-shared copies (`inAppOwnershipType` other than `PURCHASED`) are refused; Family Sharing stays off on both products.
- **Sandbox purchases do not open accounts on a production server, except for named test accounts.** `APPLE_SANDBOX_EMAILS` lists VantraRun account emails (not Apple IDs) whose Sandbox-environment transactions are honoured. Empty (the default) refuses all. `*` (everyone) is honoured only when `NODE_ENV` is not `production`. The reason this is a list and not a flat "no": every TestFlight build talks to the hosted site, and Apple's reviewers buy in the sandbox against the production server; both need a way in (see "Open risks").
- **An Apple row is always a whole copy of Apple's answer, `revoked` included.** Unlike a Stripe row, a revoked Apple row can come back, but only because Apple says so: Apple keeps one original transaction id when a person resubscribes after a refund, and Apple can reverse a refund. Order is kept by the queue and by always re-reading.
- **Selling needs the switch and the keys; looking after payers needs only the keys** (as stage 2). The app offers Apple purchase only when `SUBSCRIPTIONS=on` and the three Apple settings are present. Claiming a purchase already made, notifications, the sweep and status work whenever the keys are present.
- **Apple's Billing Grace Period and our 3 days.** Mapping is written so access ends when Apple says the grace period ends, or 3 days (`GRACE_DAYS`) after the paid period when Apple gives none. Recommended setting in App Store Connect: on, 3 days, so the two agree (owner decision).
- **Deleting an account does not, and cannot, cancel an Apple subscription.** The server deletes the account and its rows at once and says so in the answer; the app and the website tell the person before and after to cancel with Apple. No Apple row survives the account; later notices for it are accepted and ignored. The same Apple ID can later restore onto a new account (rule 2), on purpose: they are still paying.
- **Prices: the app shows what Apple returns.** No in-app price appears in code. The website prices shown beside "Subscribe on the website" come from the server's `subscription` status. Product ids live in one constant per side.

## Global constraints

- `SUBSCRIPTIONS` stays off by default. The server starts cleanly with no Apple settings and never calls Apple at start-up.
- New numbered migration only (`008_apple.sql`); never edit an applied migration. A column and its entity property change together (there is no `Entitlement` entity file, so none changes here; the builder confirms `server/entities/` still has none).
- Access-rule changes need tests in `server/test/api.test.js` in the same commit.
- Never commit `server/.env`, a `.p8` file or any key. `.env.example` and `render.yaml` list every new setting. Apple's public root certificate is not a secret and is committed.
- No third-party analytics or SDKs, web or native. The only new package is `expo-iap` (native). Nothing is sent to anyone but Apple and our server.
- Tests run with no network. Apple is reached only through `server/src/billing/apple/client.js`; tests pass a fake to `createApp`. The trusted root can be replaced only through the config object a test passes, never through an environment variable.
- Nothing about a payment is stored beyond Apple's original transaction id, the environment and notification ids. No signed transaction is stored or logged.
- A tester or anyone with a free pass is never shown a purchase button: the paywall is shown only to an account without access.
- The phone contract holds: `inviteAccess` keeps its shape (fields may be added), refusals keep status 403 and `code: 'no_access'`, the `subscription` function's existing actions and fields are unchanged.
- Nothing is registered or changed at Apple by the builder. Everything in App Store Connect is in "Owner setup".
- Checks before done: `npm test`, `npm run lint`, `npm run build`, `npm run e2e` (whole suite) from the repo root; `npm run check` in `native/`.

## Review focus

The five failures most likely to hurt a real person. Each has a named test in the task that owns it.

1. **Someone else's, a forged or a replayed transaction opens an account.** Owned by Task 2 (`a transaction not signed under Apple's root is refused`, `a changed payload is refused`) and Task 5 (`a valid transaction for another account's subscription does not open mine`, `the same transaction sent twice changes nothing`).
2. **A person paid Apple and is not let in** because the app's call failed, the notice was lost, or Apple was slow. Owned by Task 6 (`a purchase whose claim never reached the server is opened by Apple's notice`), Task 7 (`a lost renewal is repaired when the phone asks for its status`, `the daily sweep puts an overdue Apple subscription right`) and Task 12 (`a purchase is not finished until the server has answered`).
3. **One Apple subscription on two accounts, or stuck on the wrong one.** Owned by Task 5 (`restore on a second account is refused while the first account has it`, `resubscribing while signed in to another account moves the subscription`, `one subscription never opens two accounts`).
4. **Paying in both stores.** Owned by Task 5 (`website checkout is refused for an iPhone subscriber`, `a second purchase in the other store is kept and reported as two subscriptions`) and Task 13 (`a website subscriber is not offered Apple's button`).
5. **Deleting an account while Apple keeps charging.** Owned by Task 9 (`deleting an account with an Apple subscription says it is still being billed`, `a notice for a deleted account's subscription writes nothing`, `a new account can restore a deleted account's subscription`) and Task 15 (`the delete screen names the Apple subscription before the password is asked for`).

Also tested, hurting the owner more than a person: a sandbox purchase on production (Task 5), a refund not ending access (Task 6), and an expired subscription kept open by staying offline (Task 12).

---

### Task 1: migration, settings, product ids

**Files:**
- Create: `server/migrations/008_apple.sql`, `server/src/billing/apple/AppleRootCA-G3.pem`
- Modify: `server/src/config.js`, `server/src/billing/plans.js`, `server/src/index.js` (log lines), `.env.example`
- Test: `server/test/apple.test.js` (new, pure tests)

**Interfaces:**
- Migration `008_apple.sql` (everything this stage adds):
  - `entitlements.environment text check (environment in ('Production', 'Sandbox'))`, and `check (source <> 'apple' or environment is not null)`.
  - `apple_notifications (id text primary key, type text not null, subtype text, environment text, received_at timestamptz not null default now())` with an index on `received_at`. `id` is Apple's `notificationUUID`.
- `plans.js`: `APPLE_PRODUCTS = { monthly: 'com.vantrarun.app.monthly', annual: 'com.vantrarun.app.annual' }`, `APPLE_SUBSCRIPTION_GROUP = 'VantraRun'` (the reference name the owner types), `planForProduct(productId) -> 'monthly'|'annual'|null`.
- `config.apple = { issuerId, keyId, privateKey, bundleId, appAppleId, sandboxEmails: string[], sandboxEveryone: boolean, roots: string[], ready }` from `APPLE_IAP_ISSUER_ID`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_PRIVATE_KEY` (the whole `.p8` text; literal `\n` is turned into line breaks), `APPLE_BUNDLE_ID` (default `com.vantrarun.app`), `APPLE_APP_ID` (default `6840079015`), `APPLE_SANDBOX_EMAILS` (comma separated, lower-cased; `*` sets `sandboxEveryone`, ignored with a warning in production). `roots` is always the committed PEM. `ready` is true when issuer, key id and a private key that `crypto.createPrivateKey` accepts as P-256 are all present. `config.sellingInApp = config.subscriptions && config.apple.ready`. `config.selling` is unchanged.
- `AppleRootCA-G3.pem`: Apple Root CA - G3, converted from `https://www.apple.com/certificateauthority/AppleRootCA-G3.cer`. Its SHA-256 fingerprint must be `63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79` (Apple's trust-store list); the constant `APPLE_ROOT_G3_SHA256` is in `config.js` and a test compares.
- Start-up log (never a throw): keys present: `[billing] Apple in-app purchase keys are set for com.vantrarun.app. Sandbox purchases are accepted for <n> account(s).`; switch on and a setting missing: `[billing] SUBSCRIPTIONS is on but an Apple setting is missing or unreadable (APPLE_IAP_ISSUER_ID, APPLE_IAP_KEY_ID, APPLE_IAP_PRIVATE_KEY): the iPhone app offers the website and the invite code only.`

- [ ] **Step 1: Failing tests** in `server/test/apple.test.js`
  - `loadConfig`: no Apple settings gives `apple.ready === false`, `sellingInApp === false`, no throw, in production too; two of three is not ready; a private key that is not a P-256 key is not ready; all three with the switch on gives `sellingInApp === true`; `APPLE_SANDBOX_EMAILS=' A@x.com, b@x.com '` gives `['a@x.com', 'b@x.com']`; `*` gives `sandboxEveryone` outside production and `false` in production.
  - `the committed root is Apple Root CA - G3`: `new X509Certificate(pem).fingerprint256` equals the constant; subject contains `Apple Root CA - G3`.
  - `planForProduct` maps the two ids and returns `null` for any other.
  - In `api.test.js`: `migration 008 refuses an apple row with no environment`.
- [ ] **Step 2: Run `npm test`; confirm they fail** (module and column missing).
- [ ] **Step 3: Implement.** Add the six settings to `.env.example`, one comment line each, empty (defaults stated).
- [ ] **Step 4: `npm test` passes, every existing test included.**
- [ ] **Step 5: Commit** `feat(server): Apple settings, product ids and migration 008`.

### Task 2: verifying what Apple signs, and a fake Apple for tests

**Files:**
- Create: `server/src/billing/apple/jws.js`, `server/test/apple-fake.js`
- Test: `server/test/apple.test.js`

**Interfaces:**
- `jws.js`:
  - `class AppleJwsError extends Error { reason }` (`reason` one of `malformed`, `algorithm`, `chain`, `expired`, `signature`).
  - `verifyAppleJws(jws: string, { roots: string[], maxBytes = 32768 } = {}) -> object` (the decoded payload). Steps, all required: three dot-separated parts; header `alg` exactly `ES256`; `x5c` an array of exactly 3 base64 DER certificates; the third must equal one of `roots` byte for byte (the token's own root is never trusted otherwise); `intermediate.verify(root.publicKey)` and `leaf.verify(intermediate.publicKey)`; `intermediate.ca === true`; Apple's marker extensions present, found by searching `cert.raw` for the DER-encoded OID (leaf `1.2.840.113635.100.6.11.1` = bytes `06 0A 2A 86 48 86 F7 63 64 06 0B 01`, intermediate `1.2.840.113635.100.6.2.1` = `06 0A 2A 86 48 86 F7 63 64 06 02 01`); leaf and intermediate valid at the payload's `signedDate` (60 s tolerance; a payload with no `signedDate` uses now); signature over `` `${header}.${payload}` `` checked with `crypto.verify('sha256', data, { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, signature)`, signature exactly 64 bytes.
  - `checkTransaction(payload, config) -> { originalTransactionId, environment }`: `bundleId === config.apple.bundleId`; `environment` is `Production` or `Sandbox`; `type === 'Auto-Renewable Subscription'`; `originalTransactionId` a string of digits (at most 32). Throws `AppleJwsError('malformed')` otherwise.
  - `checkNotification(payload, config) -> { id, type, subtype, environment, signedTransactionInfo|null }`: `data.bundleId` matches when `data` is present; in `Production`, `data.appAppleId` equals `config.apple.appAppleId`.
  - Why the raw-bytes search: `X509Certificate.extensions` exists only from Node 26.14 and the Docker image runs Node 22.
- `apple-fake.js`, built the way `stripe-fake.js` is (same methods as the real client, state in memory, `calls`, `failNext`):
  - At load it makes its own P-256 root, intermediate and leaf with `crypto.generateKeyPairSync` and a small DER writer (about 100 lines: `TBSCertificate` with serial, issuer, validity, subject, SPKI from `publicKey.export({ type: 'spki', format: 'der' })`, `basicConstraints`, and the two Apple marker extensions; signed with `crypto.sign`). `node:crypto` cannot issue certificates, so this writer is test code we own; `new X509Certificate(der)` parsing each result is its own test.
  - `TEST_APPLE = { issuerId, keyId, privateKey (a throwaway P-256 key), bundleId: 'com.vantrarun.app', appAppleId: '6840079015', sandboxEmails: [], sandboxEveryone: false, roots: [fakeRootPem], ready: true }`.
  - `createFakeApple() -> { getSubscriptionStatuses, getNotificationHistory, requestTestNotification, calls, state: { subscriptions }, failNext(method), buy({ token, plan = 'monthly', trial = true, environment = 'Production', ownership = 'PURCHASED' }) -> { originalTransactionId, jws }, set(originalTransactionId, patch), renew(id), refund(id), signedTransaction(id), notification(type, subtype, id, { uuid } = {}) -> { body: string }, signWith({ chain: 'ok'|'other-root'|'expired-leaf'|'no-marker'|'leaf-not-from-intermediate', alg = 'ES256' }, payload) -> string }`.
  - Objects have the field names of Apple's `JWSTransactionDecodedPayload` and `JWSRenewalInfoDecodedPayload` where our code reads them.

- [ ] **Step 1: Failing tests**
  - `a transaction signed under the trusted root is accepted and its payload returned`.
  - `a transaction not signed under Apple's root is refused` (`other-root`: reason `chain`); also a token carrying the right root but a leaf issued by another intermediate.
  - `a changed payload is refused` (one character of the payload part altered: `signature`).
  - `alg none, HS256 and RS256 are refused` (`algorithm`); `two certificates, or four, are refused`; `a token over 32 KB is refused before it is parsed`.
  - `a leaf that had expired when the payload was signed is refused` (`expired`); `a leaf without Apple's marker is refused` (`chain`); `an intermediate that is not a CA is refused`.
  - `checkTransaction`: another app's bundle id, a consumable, a missing or non-numeric original transaction id are each refused.
  - `checkNotification`: wrong bundle id refused; in production a wrong `appAppleId` refused; a `TEST` notification (no `data`) accepted.
  - `the fake's certificates parse and chain` (guards the DER writer).
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` passes.**
- [ ] **Step 5: Commit** `feat(server): verify Apple's signed transactions and notices`.

### Task 3: the App Store Server API client

**Files:**
- Create: `server/src/billing/apple/client.js`
- Modify: `server/src/app.js` (`createApp({ db, config, registry, stripe, apple = createApple(config) })`, `apple` put on `ctx`), `server/src/index.js`, `server/src/functions/index.js` (pass `apple` to functions)
- Test: `server/test/apple.test.js`

**Interfaces:**
- `class AppleError extends Error { status, code }`; `APPLE_HOSTS = { Production: 'https://api.storekit.apple.com', Sandbox: 'https://api.storekit-sandbox.apple.com' }`.
- `apiToken(config, now = Date.now()) -> string`: ES256 JWT, header `{ alg: 'ES256', kid: keyId, typ: 'JWT' }`, payload `{ iss: issuerId, iat, exp: iat + 300, aud: 'appstoreconnect-v1', bid: bundleId }`, signed with `crypto.sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' })`. Reused for 4 minutes.
- `createApple(config, { fetch = globalThis.fetch } = {})` returning, each a `Promise`:
  - `getSubscriptionStatuses(transactionId, environment) -> { environment, bundleId, items: [{ originalTransactionId, status, signedTransactionInfo, signedRenewalInfo }] }` (`GET /inApps/v1/subscriptions/{id}`, the `data[].lastTransactions[]` flattened). Apple's error `4040010` (transaction id not found) returns `{ items: [] }`.
  - `getNotificationHistory({ environment, startDate, endDate, paginationToken? }) -> { signedPayloads: string[], next: string|null }` (`POST /inApps/v1/notifications/history`).
  - `requestTestNotification(environment) -> { token }` (`POST /inApps/v1/notifications/test`).
  Every call: `Authorization: Bearer <apiToken>`, 10 second timeout, non-2xx throws `AppleError` with Apple's `errorCode`; `429` carries `retryAfterMs`. Calling any method when `config.apple.ready` is false throws `AppleError(503)`. The private key never appears in a message.

- [ ] **Step 1: Failing tests** (stub `fetch`)
  - `apiToken` verifies against the key's public half, has the five claims, `exp - iat === 300`, and is reused within 4 minutes.
  - `getSubscriptionStatuses` calls the sandbox host for `Sandbox` and the production host for `Production`, with the bearer token; flattens two groups; `4040010` gives `items: []`; a 500 throws `AppleError`; a 401 throws with status 401 and no key material in the message.
  - `the client refuses to call without keys`.
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` passes.**
- [ ] **Step 5: Commit** `feat(server): App Store Server API client`.

### Task 4: from Apple's answer to an entitlement row

**Files:**
- Create: `server/src/billing/apple/sync.js`
- Modify: `server/src/billing/queue.js` (`appleKey = (originalTransactionId) => \`apple-subscription:${originalTransactionId}\``)
- Test: `server/test/apple.test.js` (mapper), `server/test/api.test.js` (new `describe('Apple subscriptions: keeping the copy right')`; `startApp(overrides, { stripe, apple } = {})`)

**Interfaces:**
- `entitlementFromApple({ status, transaction, renewal }, now = new Date(), log = console) -> { external_id, status, plan, expires_at, cancel_at_period_end, trial_started_at, environment, owner_token, note } | null`. `transaction` and `renewal` are verified payloads.

  | Apple says | Our row |
  | --- | --- |
  | `transaction.revocationDate` set, or status `5` | `revoked`, `expires_at` = revocation date (or now), `note 'Refunded by Apple'` |
  | status `1`, `offerType === 1` and `offerDiscountType === 'FREE_TRIAL'` | `trial`, `expires_at` = `expiresDate`, `trial_started_at` = `purchaseDate` |
  | status `1` otherwise | `active`, `expires_at` = `expiresDate` |
  | status `4` (Apple's Billing Grace Period) | `grace`, `expires_at` = `gracePeriodExpiresDate` minus `GRACE_DAYS`, never earlier than `expiresDate` |
  | status `3` (billing retry) | `grace`, `expires_at` = `expiresDate` (so access ends `GRACE_DAYS` after the paid period) |
  | status `2` | `expired`, `expires_at` = `expiresDate` (or now) |
  | any other status, or no `expiresDate` on a live status | `null`, with a warning; nothing written |

  `cancel_at_period_end` = live and `renewal.autoRenewStatus === 0`. `plan` = `planForProduct(transaction.productId)`; an unknown product gives `plan: null` and a warning. `owner_token` = `transaction.appAccountToken` lower-cased, or `null`. `transaction.inAppOwnershipType !== 'PURCHASED'` gives `null`.
- `sandboxAllowed(config, email) -> boolean`.
- `syncAppleSubscription(db, apple, config, { originalTransactionId, environment, presentedBy = null }) -> Promise<{ outcome: 'written'|'unchanged'|'other_account'|'sandbox_refused'|'not_found'|'no_owner', userId: string|null, row: object|null }>`. Queued under `appleKey`. Asks `getSubscriptionStatuses`, picks the item with that original transaction id, verifies both signed parts (`verifyAppleJws` + `checkTransaction`), maps, then in one short transaction decides the owner by the rule in "Decisions taken" and upserts on `(source, external_id)`:
  - owner = account whose `id` equals `owner_token`, if one exists; else the existing row's `user_id`; else `presentedBy`; else none (`no_owner`, nothing written).
  - `presentedBy` set and owner is someone else: `other_account`, and the row is still brought up to date for its real owner.
  - `Sandbox` and the owner's email is not allowed: `sandbox_refused`; an existing row is set `expired`, none is created.
  - a row that already says the same is left alone, `updated_date` included.
  - `users.trial_used_at = coalesce(trial_used_at, trial_started_at)` for the owner when the mapped row has a trial start.
  Throws `AppleError` when Apple cannot be reached; nothing is written then.
- `appleRowOf(db, userId) -> row|null`: the account's newest `apple` row that is not `expired` or `revoked`.

- [ ] **Step 1: Failing tests**
  - Mapper (pure): one case per table row; a trial is recognised only with both offer fields; cancelled trial keeps `trial` with `cancel_at_period_end: true`; grace with Apple's 16-day period ends exactly at `gracePeriodExpiresDate` once `GRACE_DAYS` is added; billing retry with no Apple grace ends 3 days after `expiresDate`; a family-shared transaction gives `null`; an unknown product gives `plan: null`.
  - `a purchase carrying the account's token opens that account` (row `trial`, `plan 'monthly'`, `environment 'Production'`, `trial_used_at` set; entity calls succeed; `inviteAccess` status says `reason 'trial'`, `source 'apple'`).
  - `renewal moves the end date`, `cancelling keeps access to the end and sets the flag`, `expiry ends access`.
  - `a refund ends access at once, and resubscribing later reopens it` (the row goes `revoked` then, after `fake.set` back to status 1 with a later `expiresDate`, `active`).
  - `a failed renewal keeps access for three days and no longer` (status 3; allowed 2 days after, refused after 4, as the Stripe test does with dates).
  - `syncing twice changes nothing` (`updated_date` unchanged, outcome `unchanged`).
  - `nothing is written when Apple cannot be reached` (`failNext('getSubscriptionStatuses')`).
  - `nothing waits on Apple with a database connection in hand` (same technique as the existing Stripe `describe` of that name: hold the fake's method and show other requests for the same user complete).
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.** This file and `jws.js` are the only two that read fields of an Apple payload.
- [ ] **Step 4: `npm test` passes.**
- [ ] **Step 5: Commit** `feat(server): copy an Apple subscription into an entitlement`.

### Task 5: the app hands over a purchase; status says where the person paid

**Files:**
- Modify: `server/src/functions/subscription.js`
- Test: `server/test/api.test.js` (new `describe('subscribing in the iPhone app')`)

**Interfaces:**
- `subscription` `status` gains fields (nothing removed; `subscription` stays the Stripe row):
  - `apple: { selling: boolean, products: { monthly, annual }, group: 'VantraRun', app_account_token: <the account's id>, subscription: { plan, status, expires_at, cancel_at_period_end, environment } | null }`
  - `paid: 'stripe'|'apple'|null` (the source of the account's live paid row; with both, the one `decideAccess` reports)
  - `web: { selling: boolean, plans: { monthly: { price, per }, annual: { price, per } }, plus_tax: true }` (from `plans.js`, so the phone hard-codes no website price)
  - `duplicate` becomes true with two or more live paid rows from either source.
  Still makes no call to Stripe or Apple.
- New action `{ action: 'apple_claim', transactions: string[] }` (1 to 10 signed transactions, each at most 32 KB) -> the `status` answer plus `allowed: boolean` and `results: [{ original_transaction_id: string|null, outcome: 'claimed'|'yours'|'other_account'|'sandbox_refused'|'invalid' }]`. Used for a new purchase and for "Restore purchases" alike. For each: `verifyAppleJws`, `checkTransaction` (`invalid` on any failure; nothing is said about why), then `syncAppleSubscription(..., { presentedBy: user.id })`. `claimed` when the row is now this account's and was not before; `yours` when it already was; `not_found` and `no_owner` are reported as `invalid`.
  - Needs `config.apple.ready` (not the switch): `503 Subscriptions are not available right now.`
  - `400 Send between one and ten transactions.`
  - `502 We could not reach the payment provider. Try again in a moment.` on `AppleError` (the app then keeps the transaction and tries again).
  - Rate limit: 20 per 15 minutes per account (`Too many attempts. Wait a few minutes and try again.`).
- `checkout` (Stripe) gains one refusal, before a customer is made: `409 You already have a subscription through the iPhone app. Manage it on your iPhone: Settings, your name, Subscriptions.` when `appleRowOf` finds a row.

- [ ] **Step 1: Failing tests** (apps started with `startApp({ subscriptions: true, apple: TEST_APPLE, sellingInApp: true }, { apple: fake })`)
  - `status says whether the app may sell, and which products`: default app `apple.selling: false`; switch without keys `false`; both `true`; `app_account_token` is the caller's id; `web.plans.monthly.price === '$4.99'`.
  - `a purchase made in the app opens the account at once`: `fake.buy({ token: user.id })`, `apple_claim`; `allowed: true`, outcome `claimed`, `paid 'apple'`, entity calls succeed.
  - `the same transaction sent twice changes nothing`: second outcome `yours`, `updated_date` unchanged.
  - `a valid transaction for another account's subscription does not open mine`: A buys; B sends A's signed transaction; outcome `other_account`, B's entity calls still 403, A unaffected.
  - `restore on a second account is refused while the first account has it`: bought with no token and claimed by A; B claims: `other_account`.
  - `resubscribing while signed in to another account moves the subscription`: A's row `expired`; `fake.set` to a new active transaction with `appAccountToken` = B's id; B claims: `claimed`; the single row has `user_id` B; A stays closed.
  - `one subscription never opens two accounts`: after every case above, exactly one row exists for that original transaction id.
  - `a purchase made outside the app goes to the first account that presents it` (no token, no row).
  - `a forged transaction is refused and Apple is never asked`: `fake.signWith({ chain: 'other-root' }, ...)`; outcome `invalid`; `fake.calls` is empty.
  - `a transaction for another app is refused`.
  - `a sandbox purchase does not open an account on a production-set server` (`sandbox_refused`, no row), `...but does for an account on the sandbox list`, `a star in the list is ignored in production`.
  - `a family-shared copy is refused`.
  - `claiming works with the switch off once the keys are present; without keys it is 503`.
  - `Apple being down is a 502 and nothing is written`.
  - `website checkout is refused for an iPhone subscriber` (409 and the message; the Stripe fake saw no call).
  - `a second purchase in the other store is kept and reported as two subscriptions`: live Stripe row, then an Apple claim: both rows live, `duplicate: true`.
  - `an Apple trial uses up the account's one trial`: after the claim, `trial_available: false`, and a Stripe checkout made after the Apple row has ended has no trial.
  - `no signed transaction is stored`: after a full flow no column of `users`, `entitlements` or `apple_notifications` contains a string with two dots longer than 200 characters.
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` passes.**
- [ ] **Step 5: Commit** `feat(server): claim an Apple purchase and report where a person paid`.

### Task 6: App Store Server Notifications

**Files:**
- Create: `server/src/billing/apple/notifications.js`
- Modify: `server/src/app.js` (register the route next to `registerBillingRoutes`)
- Test: `server/test/api.test.js` (new `describe('Apple notifications')`)

**Interfaces:**
- `POST /api/apple/notifications`, no sign-in, raw body read with `readBody(req, 1 MB)`; body `{ "signedPayload": "<JWS>" }`.
  - `404 Not found` when `config.apple.ready` is false.
  - `400 Invalid signature.` when the body is not JSON with a string `signedPayload`, or `verifyAppleJws` / `checkNotification` fails. Nothing else is read first.
  - `200 { received: true }`; `200 { received: true, duplicate: true }` for a `notificationUUID` already in `apple_notifications`.
  - A failure while handling (Apple unreachable, database error) answers 500 and records nothing, so Apple sends it again (production: up to five more times over about six days; the sandbox never retries, which Task 7 covers).
- `handleAppleNotification(db, apple, config, payload) -> Promise<'handled'|'ignored'|'duplicate'>`: queued under `apple-notice:<uuid>`; when `data.signedTransactionInfo` is present it is verified (`verifyAppleJws`, `checkTransaction`) and `syncAppleSubscription` runs for its original transaction id and environment, with no `presentedBy`. The notification's type, subtype and `data.status` decide nothing. Types with no transaction (`TEST`, summaries) are recorded and `ignored`. The id is recorded after the work. Rows older than 30 days are deleted as new ones arrive.
- A notice whose subscription has no row and whose token names no account: `ignored`, 200, nothing written.

- [ ] **Step 1: Failing tests.** Each sets the state in the fake, then posts `fake.notification(...)`.
  - `an unsigned or wrongly signed notice is refused and changes nothing` (400; no row; no `apple_notifications` row); also a valid signature under another root, and a valid notice for another bundle id.
  - `the endpoint is not there without the keys` (404).
  - `a purchase whose claim never reached the server is opened by Apple's notice`: `fake.buy({ token: user.id })`, no `apple_claim`, then `SUBSCRIBED`; the account is allowed.
  - `renewal, failure to renew, expiry and a change of renewal setting each bring the row up to date` (`DID_RENEW`, `DID_FAIL_TO_RENEW` with and without `GRACE_PERIOD`, `GRACE_PERIOD_EXPIRED`, `EXPIRED`, `DID_CHANGE_RENEWAL_STATUS`): the row equals what the fake says, whatever the notice claims.
  - `a refund notice ends access at once` (`REFUND`: row `revoked`, entity calls 403 although the period had weeks left), `a revoke notice does the same` (`REVOKE`), `a reversed refund reopens it` (`REFUND_REVERSED`).
  - `a refund ends the Apple row and leaves a free pass standing`.
  - `a notice that lies about the state changes nothing`: the fake says active; a signed `EXPIRED` notice arrives; the row stays `active`.
  - `a repeated notice changes nothing` (`duplicate: true`; one call to Apple).
  - `an old notice arriving after expiry does not reopen access`.
  - `a notice is asked for again when Apple cannot be reached` (500, nothing recorded; sent again, handled).
  - `a notice for a subscription nobody here owns is accepted and ignored`.
  - `a sandbox notice writes nothing for an account that is not on the sandbox list`.
  - `a test notice is recorded` (`TEST`: a row in `apple_notifications`, nothing else).
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` passes.**
- [ ] **Step 5: Commit** `feat(server): App Store Server Notifications, verified and safe to repeat`.

### Task 7: when a notice is late or lost; the trial reminder for Apple trials

**Files:**
- Modify: `server/src/functions/inviteAccess.js`, `server/src/billing/apple/sync.js`, `server/src/billing/reminders.js`, `server/src/index.js` (start the sweeps when `config.stripe.ready || config.apple.ready`)
- Test: `server/test/api.test.js` (new `describe('when Apple's notice is late')`, extend `describe('trial reminder')`)

**Interfaces:**
- `inviteAccess` `status`: when the account is about to be told "no" and has an Apple row that is not `revoked`, and the keys are present, `syncAppleSubscription` runs once for it (the existing 5-minute per-account limit covers Stripe and Apple together). A failure is swallowed; the stored answer stands. Shape unchanged.
- `syncOverdueApple({ db, apple, config, limit = 50, now = new Date() }) -> Promise<{ checked, failed }>`: `apple` rows that are `trial`, `active` or `grace` with `expires_at < now`, random order, one at a time, one failure not stopping the rest. Run by the existing daily sweep.
- `replayAppleNotifications({ db, apple, config, now = new Date(), days = 3 }) -> Promise<number>`: asks `getNotificationHistory` for the last three days (Production; Sandbox too when the sandbox list is not empty), follows `next`, and passes each payload not already in `apple_notifications` through `handleAppleNotification`. Daily. This is what finds a refund whose notice never arrived: a refunded row is not overdue, so the sweep above would not look at it.
- `sendTrialReminders` also picks `apple` rows (same window, same claim columns), runs `syncAppleSubscription` first, and sends:
  - Subject: `Your VantraRun free trial ends on <Month D, YYYY>`
  - Body: `Your VantraRun free trial ends on <Month D, YYYY>. On that day Apple will charge your Apple account for the <monthly|annual> plan, at the price shown in the app, and it renews every <month|year> until you cancel.` / blank line / `To cancel before you are charged, open Settings on your iPhone, tap your name, then Subscriptions, and cancel VantraRun at least a day before the trial ends. You keep access until the trial ends and pay nothing.` / blank line / `Questions: info@dtisys.com`

- [ ] **Step 1: Failing tests**
  - `a lost renewal is repaired when the phone asks for its status`: row expired 5 days ago, the fake says active; `inviteAccess` status answers allowed with the new end date; a second call within 5 minutes makes no call to Apple.
  - `the status check still answers when Apple is down` (200, `allowed: false`).
  - `the daily sweep puts an overdue Apple subscription right`, `one failure does not stop the sweep`, `a row that is not overdue is not asked about`.
  - `a refund whose notice was lost is found in Apple's history`: the fake holds a `REFUND` in its history, nothing was posted; after `replayAppleNotifications` the row is `revoked`; running it again handles nothing.
  - `an Apple trial ending within two days gets one reminder that names Apple, not a card`; `none for an Apple trial already cancelled`; `the reminder asks Apple first` (cancelled at Apple a minute ago, notice not arrived: no email).
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.** The builder confirms the request body of Get Notification History (`startDate`, `endDate` in milliseconds, optional `onlyFailures`) against Apple's page before writing the client call; if `onlyFailures` exists it is sent as `true`.
- [ ] **Step 4: `npm test` passes.**
- [ ] **Step 5: Commit** `feat(server): repair late and lost Apple notices; remind before an Apple trial ends`.

### Task 8: the owner sees Apple subscriptions, and can test the connection

**Files:**
- Modify: `server/src/functions/adminAccess.js`, `web/src/components/admin/AccessCard.jsx`
- Test: `server/test/api.test.js` (extend `describe('the owner sees and controls access')`), `e2e/05-subscribe.spec.mjs` (Task 10)

**Interfaces:**
- `adminAccess` `list`: an `apple` row also carries `environment`. The answer gains `apple: { ready: boolean, last_test_notice_at: <ISO>|null }`.
- New action `{ action: 'apple_check', environment?: 'Production'|'Sandbox' }` (admins only; default `Sandbox`) -> `{ ok: true, token }` after `requestTestNotification`; `502 Apple did not accept the request: <Apple's error code>.` on failure (the code only, which tells the owner which setting is wrong: 401 = key, issuer or bundle; 404 = no notification address set). Apple then posts a `TEST` notice to the address set in App Store Connect; the card shows when the last one arrived. This is the one check of the keys, the address and the signature verification against Apple's real certificates that needs no phone.
- `AccessCard.jsx` labels: `Subscribed (monthly), iPhone app` / `Trial (annual), iPhone app` and the same date lines as Stripe rows; `revoked`: `Refunded by Apple <date>`; a `Sandbox` row adds the tag `Test purchase`; the id shown is Apple's original transaction id. Two live paid rows from different stores: `Two subscriptions (website and iPhone app): refund the website one in Stripe`. Under the list, when `apple.ready`: button `Send a test notice from Apple` and the line `Last test notice received <date and time>` or `No test notice received yet`. The sentence `Paid subscriptions are cancelled with the payment provider.` stays; no button changes a paid row.

- [ ] **Step 1: Failing tests**: `the list shows an Apple row with its environment and transaction id`; `revoke refuses an Apple row` (400, the existing message); `apple_check is for admins only`, `apple_check reports Apple's error code and nothing else`, `the list says when the last test notice arrived`.
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test`, `npm run lint`, `npm run build` pass.**
- [ ] **Step 5: Commit** `feat: Apple subscriptions in the admin access list, and a connection test`.

### Task 9: deleting an account that has an Apple subscription

**Files:**
- Modify: `server/src/auth/routes.js` (`DELETE /api/auth/me`), `server/src/billing/account.js`
- Test: `server/test/api.test.js` (extend `describe('your data: an account with a subscription')`)

**Interfaces:**
- `DELETE /api/auth/me` answer becomes `{ ok: true, deleted: true, apple_subscription: boolean }`: true when the account had an `apple` row that was `trial`, `active` or `grace` at the moment it was deleted (read inside `deleteAccount`, before the row goes). Apple is not called and cannot fail the deletion. The Stripe rules are unchanged.
- The account's rows go with it (`on delete cascade`, migration 005). Nothing else refers to the original transaction id.

- [ ] **Step 1: Failing tests**
  - `deleting an account with an Apple subscription says it is still being billed` (`apple_subscription: true`; the user and its entitlements are gone; the fake saw no call).
  - `an account with no Apple subscription answers false`.
  - `a notice for a deleted account's subscription writes nothing` (`DID_RENEW` after deletion: 200, no row, no user).
  - `a new account can restore a deleted account's subscription`: a second account claims the same signed transaction: `claimed`.
  - `a new account that never presents the transaction gets nothing from it` (sign up with the same email; `inviteAccess` status is closed).
  - `Apple being down does not stop a deletion`.
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm test` passes.**
- [ ] **Step 5: Commit** `feat(server): say when a deleted account is still billed by Apple`.

### Task 10: the website for someone who pays through Apple

**Files:**
- Modify: `web/src/components/access/Paywall.jsx`, `web/src/components/settings/SubscriptionCard.jsx`, `web/src/components/privacy/DeleteAccountDialog.jsx`, `web/src/lib/plans.js`, `e2e/start-server.mjs`, `e2e/05-subscribe.spec.mjs`
- Test: `e2e/05-subscribe.spec.mjs`

**Interfaces:**
- `plans.js`: `APPLE_MANAGE_URL = 'https://apps.apple.com/account/subscriptions'`, `APPLE_MANAGE_STEPS = 'On your iPhone: Settings, your name, Subscriptions.'`
- `SubscriptionCard.jsx`, when `status.paid === 'apple'` or (no Stripe subscription and `status.apple.subscription`): title `Subscription`; `Monthly plan, bought in the iPhone app` / `Annual plan, bought in the iPhone app` (no price: Apple sets and shows it); the same date lines as today (`Free trial. Ends on <date>.`, `Renews on <date>.`, `Ends on <date>`, `Apple could not take your last payment. Update your payment method in your Apple account to keep access.`); then `Apple bills this subscription. Manage or cancel it on your iPhone: Settings, your name, Subscriptions.` with the link `Open Apple's subscriptions page`. No `Manage subscription`, `Cancel subscription` or `Resume` buttons and no refund sentence. With `duplicate`: `You have two subscriptions, one on the website and one in the iPhone app. Email info@dtisys.com and we will refund the website one.`
- `Paywall.jsx`, when `status.apple.subscription` exists and the account is not allowed (Apple is retrying a payment past the allowance): heading `Apple could not take your last payment`, text `Update your payment method in your Apple account to get back in. On your iPhone: Settings, your name, Subscriptions.`, the link, and no plan choices or `Subscribe` button (the server refuses checkout too, Task 5). The invite code, sign out and delete account stay.
- `DeleteAccountDialog.jsx`, when `status.apple.subscription` is live: one more sentence above the password field, `Your subscription was bought in the iPhone app. Deleting your account does not cancel it: Apple keeps charging until you cancel it on your iPhone, in Settings, your name, Subscriptions.` After a deletion answered with `apple_subscription: true` the sign-in page shows the same sentence once.
- `e2e/start-server.mjs` (subscriptions mode): also passes `createFakeApple()` and `TEST_APPLE`, and answers `POST /__apple/control` (`{ email, do: 'buy'|'set'|'refund', ... }`), which changes the fake and posts the matching signed notice to the app. No production file learns about it.

- [ ] **Step 1: Write the specs (they fail)**
  - `an iPhone subscriber sees "bought in the iPhone app" in Settings and no Stripe buttons`.
  - `the owner sees the subscriber as "Subscribed (annual), iPhone app"`.
  - `a refund by Apple in the middle of a session sends the person to the paywall`.
  - `someone Apple is retrying is told to fix it with Apple and is not offered checkout`.
  - `deleting an account with an iPhone subscription says to cancel with Apple`.
- [ ] **Step 2: Run `npm run e2e`; confirm the new specs fail for the right reason.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm run lint`, `npm run build`, `npm run e2e` (both servers, all specs) pass.**
- [ ] **Step 5: Commit** `feat(web): Settings, paywall and account deletion for an iPhone subscriber`.

### Task 11: the phone gets the library and one door to the store

**Files:**
- Modify: `native/package.json`, `native/app.json`, `native/scripts/check-boundaries.mjs`, `native/app/spike.tsx` (the sandbox refund button, development builds only)
- Create: `native/src/billing/products.ts`, `native/src/billing/store.ts`, `native/src/billing/expo-iap-store.ts`, `native/src/billing/fake-store.ts`, `native/scripts/test-billing-store.mjs`

**Interfaces:**
- `package.json`: `"expo-iap": "6.7.2"` (exact). `app.json` plugins: the bare string `"expo-iap"`; `expo-build-properties` gains `"ios": { "deploymentTarget": "16.4" }` only if SDK 58's default is lower (the builder checks; the library needs iOS 16.4).
- `products.ts`: `APPLE_PRODUCTS = { monthly: 'com.vantrarun.app.monthly', annual: 'com.vantrarun.app.annual' } as const`; `APPLE_MANAGE_URL`. The only file on the phone that names a product id; the server's status answer is compared with it and a mismatch is reported through the existing error reports.
- `store.ts`:
  ```ts
  export type Plan = 'monthly' | 'annual';
  export type StorePlan = { plan: Plan; productId: string; displayPrice: string; freeTrialDays: number | null; groupId: string | null };
  export type StorePurchase = { jws: string; productId: string; transactionId: string; handle: unknown };
  export type BuyResult = { kind: 'purchased'; purchase: StorePurchase } | { kind: 'cancelled' } | { kind: 'pending' };
  export interface Store {
    readonly available: boolean;                       // iOS, and the native module is in this build
    connect(): Promise<void>;
    loadPlans(): Promise<StorePlan[]>;                 // fetchProducts; displayPrice is Apple's localized string
    trialEligible(groupId: string): Promise<boolean>;  // isEligibleForIntroOfferIOS
    storefront(): Promise<string | null>;              // 'USA', or null when it cannot be read
    buy(productId: string, appAccountToken: string): Promise<BuyResult>;
    current(): Promise<StorePurchase[]>;               // getAvailablePurchases, active only
    syncWithApple(): Promise<void>;                    // restorePurchases; Apple may ask for the Apple ID password
    finish(purchase: StorePurchase): Promise<void>;
    onUpdate(listener: (purchase: StorePurchase) => void): () => void;
    manage(): Promise<void>;                           // showManageSubscriptionsIOS, else opens APPLE_MANAGE_URL
    requestRefund?(productId: string): Promise<void>;  // Apple's refund sheet; only the developer screen in a development build calls it
  }
  ```
- `expo-iap-store.ts`: the only file that imports `expo-iap`. `buy` calls `requestPurchase({ request: { apple: { sku, appAccountToken } }, type: 'subs' })` and resolves from the purchase and error listeners (`user-cancelled` -> `cancelled`; a deferred or pending purchase -> `pending`); the signed transaction is `purchase.purchaseToken`. A token that is not a UUID is refused before Apple is called (the library would drop it silently). On Android, or when the module is missing, `available` is false and every method rejects with `The App Store is not available on this device.`
- `fake-store.ts`: `createFakeStore({ plans, eligible = true, storefront = 'USA', available = true })` with `calls`, `nextBuy(result)`, `deliver(purchase)` (fires `onUpdate`), `owned: StorePurchase[]`.
- `check-boundaries.mjs` gains: `expo-iap` is pinned to `6.7.2`; the plugin entry is the bare string (no options, so no third-party key can be configured); only `src/billing/expo-iap-store.ts` imports `expo-iap`; `src/billing/products.ts` is the only file under `app/` and `src/` containing `com.vantrarun.app.monthly`; no file under `app/` or `src/billing/` contains a dollar amount (`/\$\d/`).

- [ ] **Step 1: Failing test** `scripts/test-billing-store.mjs` (loads `expo-iap-store.ts` through `run-test-kit.mjs` with a mock `expo-iap`): `buy passes the product and the account token to Apple`; `a token that is not a UUID never reaches Apple`; `a cancelled sheet is "cancelled", not an error`; `Ask to Buy is "pending"`; `loadPlans keeps Apple's own price string and reads a free trial as days`; `storefront failure is null`; `on Android nothing is available`.
- [ ] **Step 2: `npm run check` in `native/`; confirm the new test and the new boundary checks fail.**
- [ ] **Step 3: Implement.** Install with `npx expo install expo-iap` then set the exact version; check the installed 6.7.2 typings for each name in "Checked against current documentation" before relying on it, and record any difference in `docs/decisions.md`.
- [ ] **Step 4: `npm run check` passes** (typecheck included).
- [ ] **Step 5: Commit** `feat(native): expo-iap behind one Store interface`.

### Task 12: the phone knows why it is closed, and looks again

**Files:**
- Create: `native/src/billing/api.ts`, `native/src/billing/flow.ts`, `native/src/access/no-access.ts`, `native/scripts/test-billing-flow.mjs`, `native/scripts/test-access-gate.mjs`
- Modify: `native/src/access/invite-api.ts`, `native/src/access/access-gate.tsx`, `native/src/run/api.ts`, `native/src/run/use-run.tsx`, every other module that calls `fetch` (`src/social/api.ts`, `src/ingestion/ingest-api.ts`, `src/social/upload-file.ts`; the builder greps for `fetch(`), `native/scripts/test-invite-api.mjs`, `native/scripts/check-boundaries.mjs`

**Interfaces:**
- `invite-api.ts`: `InviteAccessResult` gains the fields the server already sends: `reason`, `source`, `plan`, `expires_at`, `cancel_at_period_end`, `subscriptions` (each optional; unknown values become `null`).
- `billing/api.ts`: `getSubscriptionStatus(token) -> SubscriptionStatus`, `claimApplePurchases(token, jws: string[]) -> SubscriptionStatus & { allowed: boolean; results: ClaimResult[] }`, `getPortalUrl(token) -> string`, `getAuthOptions() -> { subscriptions: boolean }`. A reply that lacks the `apple` block (an older server) is read as `apple.selling: false`.
- `no-access.ts`: `isNoAccess(status: number, data: unknown): boolean` (403 and `code === 'no_access'`), `onNoAccess(listener) -> unsubscribe`, `reportNoAccess()`. Every API module calls `reportNoAccess()` when a reply is one; the run queue keeps treating it as "try again later" (`classifyResponse` is unchanged), so a run recorded after a subscription lapsed stays on the phone and is sent once access is back.
- `access-gate.tsx`: the status names stay (`needs_invite` now means "no access"; many screens and `check-boundaries.mjs` depend on the names). The context gains `access: InviteAccessResult | null` and `recheck(): Promise<void>` (asks again without showing "checking"). The provider: listens to `onNoAccess` and rechecks; listens to `AppState` and, on `active`, rechecks when the status is `needs_invite`, or `allowed` and the last check is over 60 seconds old; stores `{ token hash, allowedUntil }` in the device cache after each allowed answer, where `allowedUntil` = `expires_at` plus 3 days, or `null` for a free pass or an admin.
- `use-run.tsx`: `offlineAccess` (today: true for ever once this sign-in has passed the check on this phone) also needs `offlineAllowed(cache, Date.now())`: true when `allowedUntil` is `null` or still ahead. A phone clock set back is an accepted leak.
- `flow.ts` (pure, no React): 
  - `deliver({ api, store, token }, purchases: StorePurchase[]) -> Promise<{ allowed: boolean; results: ClaimResult[] }>`: claims on the server, then finishes each purchase the server gave any outcome for; on a network error or a 5xx nothing is finished and the error is thrown.
  - `purchase(deps, productId, appAccountToken) -> Promise<'opened'|'cancelled'|'pending'|{ refused: string }>`.
  - `restore(deps) -> Promise<'opened'|'nothing'|{ refused: string }>`: `store.current()`; when empty, `store.syncWithApple()` then `current()` again; then `deliver`.
  - `offlineAllowed(cache, now)`.

- [ ] **Step 1: Failing tests**
  - `test-billing-flow.mjs`: `a purchase is not finished until the server has answered` (the server call rejects: `store.finish` not called; a later `deliver` finishes it); `a purchase the server refused for good is finished, so it is not offered for ever`; `a cancelled sheet claims nothing`; `restore with nothing owned asks Apple once and says "nothing"`; `restore that Apple links to another account returns the server's sentence`; `a transaction that arrives through the listener is delivered the same way`; `offline access ends three days after the paid period, and never for a free pass`.
  - `test-access-gate.mjs` (the provider's pure helpers): `a 403 with code no_access asks for the status again; "Admins only" does not`; `coming to the foreground rechecks when closed, and at most once a minute when open`.
  - `test-invite-api.mjs`: the new fields are read; a reply without them still works.
- [ ] **Step 2: `npm run check`; confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm run check` passes.**
- [ ] **Step 5: Commit** `feat(native): react to a lost subscription, recheck on return, bound offline access`.

### Task 13: the phone paywall

**Files:**
- Create: `native/src/billing/paywall-model.ts`, `native/src/billing/ui/Paywall.tsx`, `native/src/billing/use-billing.tsx`, `native/src/account/DeleteAccount.tsx`, `native/scripts/test-billing-paywall.mjs`
- Modify: `native/app/invite.tsx` (the route and file name stay; it renders `<Paywall>` when the server says `subscriptions`, and today's screen, unchanged, when it does not), `native/app/_layout.tsx` (`<BillingProvider>` inside `<AccessGateProvider>`), `native/app/settings.tsx` (uses `DeleteAccount`), `native/scripts/check-boundaries.mjs` (the deletion assertion points at the new file)

**Interfaces:**
- `BillingProvider` (`use-billing.tsx`): once signed in and consented it connects the store, subscribes `store.onUpdate` to `deliver` (so a renewal, an approved Ask to Buy or a purchase interrupted by a crash is handed to the server and the gate rechecked), and offers `useBilling() -> { store, status, plans, eligible, storefront, reload(), buy(plan), restore(), busy, message }`. It uses the real store unless a test passes another.
- `paywallModel({ status, access, plans, eligible, storefront, platform }) -> { heading, showApple, showWebsite, websiteLine, trial, terms(plan), state }` (pure):
  - `showApple`: `platform === 'ios'` and `status.apple.selling` and plans loaded and `status.paid !== 'stripe'` and no Stripe or Apple subscription in `grace`.
  - `trial`: `eligible && status.trial_available` (both; either one false means no trial wording anywhere on the screen).
  - `showWebsite`: `status.web.selling` and (`platform === 'android'`, or `storefront === 'USA'`). An unknown storefront hides it. Outside the US storefront the screen does not mention the website at all.
  - `state`: `'plans' | 'stripe_payment_failed' | 'apple_payment_failed' | 'invite_only'` (`invite_only` when neither button can be shown; then only the invite code, sign out and delete account appear, with `Subscribing is not available here yet.`).
- Copy, exactly (prices are always `StorePlan.displayPrice`; website prices are `status.web.plans`):
  - Heading: `Start with 7 days free` (trial) or `Subscribe to VantraRun`.
  - Under it: `VantraRun coaches each run against your own five zones, with routes, history and challenges.`
  - Plan choices (annual first): `Annual` / `<price> a year`; `Monthly` / `<price> a month`. No saving badge (the billed amount is the only price shown).
  - Directly above the button, for the selected plan: `7 days free, then <price> a month.` / `7 days free, then <price> a year.`; without a trial: `<price> a month, charged when you confirm.` / `<price> a year, charged when you confirm.`
  - `VantraRun <Monthly|Annual>. Renews automatically every <month|year> until you cancel. Cancel any time on your iPhone: Settings, your name, Subscriptions. You keep access to the end of the period you paid for.`
  - With a trial: `Cancel at least a day before the trial ends and you pay nothing. We email you two days before it ends.`
  - `Payment is taken by Apple through your Apple account. Apple decides refunds for purchases made here.`
  - Button: `Subscribe` (busy: `Opening the App Store…`). Then `Restore purchases`.
  - When `showWebsite`: button `Subscribe on the website` and under it `<web monthly> a month or <web annual> a year, plus tax where it applies. Opens vantrarun.onrender.com in your browser; come back here when you are done.` It opens `WEB_URL` with `Linking.openURL` (the system browser, never a web view); on return the gate's foreground recheck opens the app.
  - `By subscribing you agree to the Terms of use and the Privacy policy.` (links open `WEB_URL/terms` and `WEB_URL/privacy` in the browser).
  - `I have an invite code` opens today's code field and `Redeem invite and continue`.
  - Footer: the account's email, `Sign out`, `Delete account`.
  - `pending`: `Waiting for approval. VantraRun opens as soon as the purchase is approved.`
  - Store unreachable or no products: `The App Store could not be reached. Try again.` with `Try again`; the invite code, the website button (where allowed), sign out and delete account stay usable.
  - `stripe_payment_failed`: `Your last payment did not go through` / `Update your card to get back in.` / `Update payment details` (opens `getPortalUrl`). No plan choices.
  - `apple_payment_failed`: `Apple could not take your last payment` / `Update your payment method in your Apple account to get back in.` / `Manage subscription` (`store.manage()`). No plan choices.
  - Restore found nothing: `No subscription was found for this Apple account.`
  - The server answered `sandbox_refused` or `invalid`: `This purchase could not be used on this account. If you were charged, email info@dtisys.com.`
- `DeleteAccount.tsx`: the password field, `Type "DELETE" to confirm`, and the clean-up now in `settings.tsx`, lifted out unchanged, with two additions: the owner id comes from `fetchMe` when the run account is not loaded (someone without access), and when `status.apple.subscription` is live or `store.current()` is not empty it shows, before the password is asked for, `Your subscription was bought in this app. Deleting your account does not cancel it: Apple keeps charging until you cancel it in your Apple account.` with `Manage subscription`. After a deletion answered `apple_subscription: true` the sign-in screen shows once: `Your account is deleted. Your subscription is still active with Apple: cancel it in Settings, your name, Subscriptions.` with `Open subscriptions`.

- [ ] **Step 1: Failing tests** in `test-billing-paywall.mjs` (pure model)
  - `trial wording needs Apple's yes and the account's own`: four combinations; only both true says `7 days free`.
  - `the price shown is Apple's string, whatever it is` (a plan priced `€6,99` appears verbatim).
  - `the website button is shown on the US storefront only`: `USA` shown; `CAN`, `null` hidden; Android shown.
  - `a website subscriber is not offered Apple's button` (`paid: 'stripe'`, and Stripe `grace`).
  - `someone Apple is retrying is sent to manage, not to buy again`.
  - `with the switch off the old invite screen is used` (`subscriptions: false` -> `invite_only` and no purchase call possible).
  - `Android never shows Apple's button`.
  - `nothing can be bought until the plans have loaded`.
- [ ] **Step 2: `npm run check`; confirm they fail.**
- [ ] **Step 3: Implement the model, then the screen.** With the switch off `app/invite.tsx` must render exactly as today.
- [ ] **Step 4: `npm run check` passes.**
- [ ] **Step 5: Commit** `feat(native): the paywall, with Apple purchase, restore and the US website button`.

### Task 14: sign-up on the phone without a code

**Files:**
- Modify: `native/app/signup.tsx`, `native/app/index.tsx`, `native/src/run/api.ts` (`register` sends `invite_code` only when one was typed)
- Test: `native/scripts/test-run-api.mjs` (extend), `server/test/api.test.js` is unchanged (the server rule is already tested)

**Interfaces:**
- Both screens ask `getAuthOptions()` once. If it cannot be reached they behave as today (code required).
- `subscriptions: true`: sign-up subtitle `Create your account. You choose a plan, or enter an invite code, after you confirm your email.`; the field label becomes `Invite code (optional)`; `Create account` no longer needs it; the note reads `We email you a 6-digit code to confirm the address.`; under the form `By creating an account you agree to the Terms of use and the Privacy policy.` (links as on the paywall). Sign-in: the button reads `Create an account` and the "invite-only for now" note is not shown.
- `subscriptions: false`: every word as today.

- [ ] **Step 1: Failing test**: `register leaves invite_code out when none was typed, and sends it upper-cased when one was`; `getAuthOptions reads subscriptions and treats a failure as false`.
- [ ] **Step 2: `npm run check`; confirm it fails.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm run check` passes.**
- [ ] **Step 5: Commit** `feat(native): sign up without an invite code when the server allows it`.

### Task 15: the Subscription card in the phone's Settings

**Files:**
- Create: `native/src/billing/ui/SubscriptionPanel.tsx`, `native/src/billing/subscription-model.ts`, `native/scripts/test-billing-settings.mjs`
- Modify: `native/app/settings.tsx` (the panel sits above `Sign out`)

**Interfaces:**
- `subscriptionModel({ status, plans, platform }) -> null | { planLine, dateLine, note, action: 'apple'|'portal'|null, duplicate }`. `null` for an admin, an invite code or a free pass with no subscription (the panel is not shown).
- Copy: heading `Subscription`.
  - `paid === 'apple'`: `Monthly plan, <price> a month` (the store's price when loaded, else `Monthly plan`); `Free trial. Ends on <date>.` / `Renews on <date>.` / `Ends on <date>.` (cancelled) / `Apple could not take your last payment. Update your payment method to keep access.`; `Apple bills this subscription.`; button `Manage subscription` (`store.manage()`). On Android: no button, and `Bought in the iPhone app. Manage it on your iPhone: Settings, your name, Subscriptions.`
  - `paid === 'stripe'`: `Monthly plan` / `Annual plan` and the same date lines; `Bought on the website.`; button `Manage subscription` (opens `getPortalUrl` in the browser; cancelling and the card are on Stripe's page).
  - `duplicate`: `You have two subscriptions, one on the website and one in this app. Email info@dtisys.com and we will refund the website one.`
- Dates use `toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })`.

- [ ] **Step 1: Failing tests**: one case per line above; `a free pass shows no panel`; `the delete screen names the Apple subscription before the password is asked for` (the `DeleteAccount` model from Task 13, given a live Apple subscription).
- [ ] **Step 2: `npm run check`; confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `npm run check` passes.**
- [ ] **Step 5: Commit** `feat(native): Subscription panel in Settings`.

### Task 16: documents and hosting settings

**Files:**
- Modify: `docs/architecture.md`, `docs/decisions.md`, `docs/native-contract.md`, `docs/launch-checklist.md`, `render.yaml`, `.env.example` (check Task 1's entries read well), `web/src/pages/Terms.jsx`, `web/src/pages/Privacy.jsx`, `web/src/lib/consent.js` (dates, only if a page's meaning changes), `native/README.md` (how to make a development build for purchase testing)

- [ ] **Step 1: Update; no behaviour change.**
  - `architecture.md`: `src/billing/apple/` (the four files), `POST /api/apple/notifications` (open to everyone, accepts only what Apple signed), the `apple` row marked "in use when the Apple settings are present", the status mapping table, the ownership rule in the three sentences from "Decisions taken", the sandbox list, and the diagram gains Apple.
  - `decisions.md`: a dated entry for each item under "Decisions taken in this plan"; the documentation record at the end of this plan; what is not handled.
  - `native-contract.md`: the new `subscription` fields and the `apple_claim` action; `inviteAccess` may now also ask Apple; `DELETE /api/auth/me` answers `apple_subscription`; nothing removed.
  - `render.yaml`: `APPLE_IAP_ISSUER_ID`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_PRIVATE_KEY`, `APPLE_SANDBOX_EMAILS`, each `sync: false`. `APPLE_BUNDLE_ID` and `APPLE_APP_ID` are left to their defaults.
  - `launch-checklist.md`: a new step after step 9, "Payments in the iPhone app (Apple)", holding "Owner setup" and "Sandbox test list" from this plan word for word; "Decisions still yours" gains the items under "Decisions still the owner's"; "what to check" gains: the log line `[billing] Apple in-app purchase keys are set…`, and `Send a test notice from Apple` in Settings showing a time.
  - `Terms.jsx`, "Purchases made in the iPhone app": the existing sentence still matches. Add: `A free trial in the iPhone app is offered once per Apple account, as Apple decides.` and `A subscription bought in the iPhone app is linked to the VantraRun account that was signed in when it was bought.` "Subscription and free trial" says a payment card is needed for the trial; add `, or your Apple account in the iPhone app`. Both additions need the owner's legal review with the rest of the page.
  - `Privacy.jsx`: "What we collect" already names "the reference numbers the payment provider gives us"; add `For purchases in the iPhone app, Apple receives an identifier for your VantraRun account (a random number, not your name or email) so the purchase can be matched to it.` The deletion paragraph already says Apple keeps its own records; add `A subscription bought in the iPhone app is not cancelled by deleting your account.`
- [ ] **Step 2: `npm run lint`, `npm run build`, `npm run e2e` pass.**
- [ ] **Step 3: Commit** `docs: Apple in-app purchase, owner's set-up steps and hosting settings`.

### Task 17: the sandbox test list (owner and builder, on real phones)

Nothing here can be run from Windows without an iPhone. Recommended set-up, and why:

- **Day-to-day (builder with the owner's phone): a development build against the local server.** `npx eas-cli build --platform ios --profile development` (the profile exists; the phone must be registered with `npx eas-cli device:create`). The app loads its code and `EXPO_PUBLIC_API_URL` from the computer, so it talks to `server/` on the local network with `SUBSCRIPTIONS=on`, the Apple keys and `APPLE_SANDBOX_EMAILS=*` in `server/.env`. Purchases use a Sandbox Apple Account. Notifications need a public https address: a temporary tunnel to port 4000, entered as the **Sandbox Server URL** only. Most of the list works even when the tunnel is down, because the app hands the purchase over itself and the status check asks Apple.
- **Acceptance (owner): a TestFlight build against the hosted site.** This is the recommended final test, because a TestFlight build has `https://vantrarun.onrender.com` built in, the address is stable so Apple's notification URLs are entered once, and it is the exact path App Review will take. It needs stage 3 merged to `main`, the Apple settings in Render, the test accounts in `APPLE_SANDBOX_EMAILS`, and `SUBSCRIPTIONS=on` on the hosted site for the test window (which also opens sign-up to anyone who finds the site: owner decision; the alternative is a second Render service).

- [ ] Run each on the development build first, then on TestFlight. Record the result of each in `docs/decisions.md` ("Tried against Apple's sandbox on <date>").
  1. `Send a test notice from Apple` in the website's Settings shows a time (no phone needed).
  2. Sign up in the app with no invite code; the paywall shows both plans with Apple's prices and `7 days free`.
  3. Subscribe monthly with the trial; the app opens within seconds; the website opens for the same account; the admin list shows `Trial (monthly), iPhone app`, `Test purchase`.
  4. Wait for the renewal (sandbox: minutes; TestFlight: a day); the row becomes `Subscribed`, the date moves, and the notice is in the server log.
  5. Cancel in the sandbox subscription settings; Settings shows `Ends on <date>`; after that date the app shows the paywall.
  6. Resubscribe; the heading no longer offers a trial; the app opens.
  7. Failed payment: on the phone, Settings, Developer, Sandbox Apple Account, turn off "Allow Purchases & Renewals"; after the next renewal the admin list shows `Payment failed, access until <date>`; access ends on that date; turning renewals back on restores it.
  8. Refund: ask for a refund through Apple's refund sheet in the sandbox. Task 11 adds `Store.requestRefund` and a `Request a refund (sandbox)` button on the developer screen (`app/spike.tsx`), shown only when `__DEV__` is true. The library's name for the call (`beginRefundRequestIOS` in earlier versions) is not confirmed for 6.7.2; if it is missing, this item is left untried and recorded as such. Access ends at once on phone and website.
  9. Delete the app, reinstall, sign in to the same account: it opens without Restore. Sign out, make a second account, tap `Restore purchases`: refused with the "another VantraRun account" sentence.
  10. In the second account tap `Subscribe`: Apple says the Apple ID is already subscribed; the account stays closed.
  11. Both stores: an account subscribed on the website (Stripe test mode) shows no Apple button in the app and `Bought on the website.` in Settings; an account subscribed in the app is refused website checkout.
  12. Delete an account that has an Apple subscription: the warning appears before the password; afterwards the sign-in screen says to cancel with Apple; the admin list no longer has the account; a new account can restore it.
  13. Ask to Buy, if a Sandbox Test Family is set up: `Waiting for approval`, then the app opens.
  14. Put the phone in aeroplane mode with an expired subscription cached: the app is closed once three days have passed since the paid period.
  15. On TestFlight only: a tester whose account is not in `APPLE_SANDBOX_EMAILS` buys and is told the purchase could not be used, and has no access.

---

## Owner setup

Everything here is done by the owner at [App Store Connect](https://appstoreconnect.apple.com). Nothing is created or changed at Apple by the builder. Secrets go straight into Render (the service, Environment) and, for local testing, `server/.env`; never into the repository or a chat.

1. **Agreements, tax and banking.** Business: accept the Paid Apps agreement, add the bank account and complete the tax forms. Wait until the agreement shows as active; products may not load in the app before then. Nothing to copy.
2. **Small Business Program** (see "Decisions still the owner's"). Enrol at developer.apple.com/app-store/small-business-program as the Account Holder. Nothing to copy.
3. **Subscription group.** Apps, VantraRun, Subscriptions, create a group with the reference name `VantraRun`; add its English (U.S.) display name `VantraRun`.
4. **Two subscriptions in that group**, both at the same level. Reference name `Monthly`, product ID `com.vantrarun.app.monthly`, duration 1 month; reference name `Annual`, product ID `com.vantrarun.app.annual`, duration 1 year. For each: the price you decide (proposed $5.99 and $59.99), availability United States only, Family Sharing off, an English display name (`VantraRun Monthly`, `VantraRun Annual`) and a one-line description. A product ID can never be reused once created, so type them exactly. Nothing to copy: the ids are already in the code.
5. **Free trial.** On each subscription: Subscription Prices, Introductory Offer, type Free, duration 1 week, United States, new subscribers.
6. **The key the server uses to ask Apple.** Users and Access, Integrations, In-App Purchase, generate a key named `VantraRun server`. Download the `.p8` file (it can be downloaded once). Then: the **Key ID** goes in `APPLE_IAP_KEY_ID`; the **Issuer ID** at the top of that page goes in `APPLE_IAP_ISSUER_ID`; the whole text of the `.p8` file, including its first and last lines, goes in `APPLE_IAP_PRIVATE_KEY`. Keep the file somewhere safe and delete it from Downloads.
7. **Where Apple sends notices.** Apps, VantraRun, App Information, App Store Server Notifications: Production Server URL `https://vantrarun.onrender.com/api/apple/notifications`, Sandbox Server URL the same address, Version 2 for both. (During local testing the builder gives you a temporary address for the sandbox one.)
8. **Billing Grace Period** (decision below). Apps, VantraRun, Subscriptions, Billing Grace Period: 3 days, All Renewals, Production and Sandbox.
9. **A sandbox Apple account for testing.** Users and Access, Sandbox, Test Accounts: add one with an email address that is not already an Apple ID, country United States. On the test iPhone: Settings, Developer, Sandbox Apple Account, sign in with it.
10. **Which VantraRun accounts may use test purchases.** `APPLE_SANDBOX_EMAILS` in Render: the email addresses of the VantraRun accounts you test with, comma separated (these are VantraRun sign-in emails, not the sandbox Apple account from step 9). Leave it empty when testing is over.
11. **Check the connection.** After the next deploy the log shows `[billing] Apple in-app purchase keys are set…`. On the website: Settings, Who has access, `Send a test notice from Apple`; within a minute it shows the time one arrived.
12. **Build and test.** Launch-checklist step 6 (`eas build`, `eas submit`), then the sandbox test list.
13. **Before the public submission.** In App Store Connect: put the Terms link (`https://vantrarun.onrender.com/terms`) in the app description or the licence agreement field and the privacy link in its field; add a review screenshot to each subscription and submit both with the app version (a first subscription must go in with a new version); update App Privacy to declare purchase information linked to the account; give App Review a demo account, add its email to `APPLE_SANDBOX_EMAILS`, and say in the review notes that purchases should be tried signed in to that account.

## Decisions still the owner's

- **In-app prices.** Proposed $5.99 a month and $59.99 a year (website: $4.99 and $49.99). They exist only in App Store Connect; the app shows whatever Apple returns, so changing them later needs no build.
- **Small Business Program.** 15% instead of 30% for developers under USD 1 million a year; it starts 15 days after the end of the fiscal month of approval.
- **Apple's Billing Grace Period.** Recommended on, at 3 days, so Apple's rule and ours agree. Off: a failed renewal still gets our 3 days. 16 or 28 days: access follows Apple's longer period.
- **Android.** The design leaves Android in-app billing out. In this plan the Android app shows the website button and the invite code. That is right for a build shared as a file; before any Google Play listing, Play's own payment rules must be read and the button may have to go. Say if Android should stay invite-only instead.
- **Where the acceptance test runs.** The hosted site with `SUBSCRIPTIONS=on` for the test window (opens sign-up), or a second Render service used only for testing (about $13 a month).
- **App Review and sandbox purchases.** Recommended: reviewers use the demo account, which is on the sandbox list. If a reviewer makes their own account their purchase will not open it; the alternative is to accept every sandbox purchase on the live site during review, which also lets any TestFlight tester in for free for that time.
- **Legal review** of the two added Terms sentences and the added privacy sentences, with the rest of those pages.

## Not in stage 3, on purpose

- Android in-app billing (Google Play Billing).
- Promotional offers, offer codes, win-back offers, price-increase consent screens, upgrade and downgrade screens (switching plan in Apple's own sheet works and is copied).
- Calling Apple's Set App Account Token to rewrite the owner token at Apple; our row is the binding.
- Online certificate revocation (OCSP) checks.
- A refund button; `CONSUMPTION_REQUEST` answers to Apple.
- Storefronts other than the United States (the products are sold there only).
- Showing the Apple price on the website or in emails.
- Automatic handling of two subscriptions on one account; the owner refunds the website one.

## Open risks

- **`expo-iap` has not been built by us on SDK 58.** Its prebuild adds a Swift package fetched from GitHub during the EAS build, and its docs mention a UIScene requirement for Xcode 27 projects. The first EAS build may need a config change. Task 11 is first on the phone for that reason.
- **The verifier has never seen a real Apple signature** until Owner setup step 11. If the marker-OID search or the chain order is wrong, every notice is refused; the test notice shows it before any phone is involved.
- **App Review buys in the sandbox against the live server.** See the decision above. A rejection for "purchase did not unlock" is possible if the reviewer ignores the demo account.
- **Whether Apple keeps `appAccountToken` on every renewal, on a resubscribe from Settings and on a promoted purchase is not stated in Apple's pages**, and developer-forum threads report it missing at times. The rule is written so a missing token never moves or strands a subscription (rule 2).
- **Link-outs.** No commission, entitlement or disclosure sheet applies to a US-storefront link today, but the courts have left room for Apple to charge one and the Supreme Court hears the case on 11 January 2027. Re-read guideline 3.1.1(a) before each submission.
- **A second trial.** A person who had a website trial can still get Apple's (Apple's sheet offers it whatever our screen says), and the reverse is blocked. Accepted in the design.
- **One process.** The per-subscription queue is in memory, as in stage 2; with two API instances order across them is not guaranteed, though each write is a whole copy of Apple's answer.
- **A person signed in to someone else's Apple ID** (a family phone) buys for their VantraRun account with that Apple ID's money. Nothing we can see or prevent.

## What could not be verified without a device

- That `expo-iap` 6.7.2 builds on EAS for SDK 58 and that products load (they need the Paid Apps agreement active and both products complete).
- Every `expo-iap` name and field in the table below, against the installed typings and a running app; in particular how Ask to Buy surfaces, and that `purchaseToken` is the JWS.
- That `getStorefront()` returns `USA` on the owner's phone and in TestFlight (an open issue reports a wrong storefront in TestFlight for one country).
- That a real Apple JWS passes `verifyAppleJws` (chain order, marker OIDs, the 64-byte signature form).
- That `showManageSubscriptionsIOS` shows sandbox subscriptions in a TestFlight build.
- Apple's refund sheet in the sandbox, and whether it works with a normal Apple ID in TestFlight.
- Notification timing (how long after a purchase the first notice arrives).

## Checked against current documentation (read 4 December 2026)

Pages were read through a summarising fetch tool; exact wording is to be re-read before it is quoted anywhere public.

**Library.** Confirmed: Expo SDK 58 is React Native 0.88, released 15 October 2026, with no first-party in-app-purchase module (`https://expo.dev/changelog/sdk-58.md`); Expo's guide lists `expo-iap` and RevenueCat only and says a development build is needed, not Expo Go (`https://docs.expo.dev/guides/in-app-purchases/`); `expo-iap` latest is 6.7.2 with `app.plugin.js`, no Nitro peer dependency (`https://registry.npmjs.org/expo-iap/latest`); its setup page names SDK 58 / RN 0.88 as validated, iOS 16.4+, Node 22.13+ (`https://openiap.dev/docs/setup/expo`); `react-native-iap` 17.6.2 ended Expo support in v15 (`https://openiap.dev/docs/setup/react-native`).

| Need | `expo-iap` name | Page |
| --- | --- | --- |
| Connect | `initConnection()`, `endConnection()` | `https://openiap.dev/llms.txt` |
| Products with localized price | `fetchProducts({ skus, type: 'subs' })`; `displayPrice`, `introductoryPricePaymentModeIOS`, `introductoryPriceNumberOfPeriodsIOS`, `subscriptionGroupIdIOS` | `https://openiap.dev/docs/types/subscription-product` |
| Trial eligibility | `isEligibleForIntroOfferIOS(groupId)` | `https://openiap.dev/docs/apis/ios/is-eligible-for-intro-offer-ios` |
| Buy with the account token | `requestPurchase({ request: { apple: { sku, appAccountToken } }, type: 'subs' })`, result through listeners | `https://openiap.dev/docs/types/request-purchase-props` |
| Signed transaction | `purchase.purchaseToken` | `https://openiap.dev/docs/types/purchase` |
| Current entitlements, restore | `getAvailablePurchases({ onlyIncludeActiveItemsIOS })`, `restorePurchases()` | `https://openiap.dev/docs/apis/get-available-purchases` |
| Finish | `finishTransaction({ purchase, isConsumable })` | `https://openiap.dev/llms.txt` |
| Updates | `purchaseUpdatedListener`, `purchaseErrorListener` | `https://openiap.dev/llms.txt` |
| Storefront | `getStorefront()` -> `"USA"` | `https://openiap.dev/docs/apis/get-storefront` |
| Manage sheet | `showManageSubscriptionsIOS()`, `deepLinkToSubscriptions()` | `https://openiap.dev/docs/apis` |
| Cancelled | error code `user-cancelled` | `https://openiap.dev/docs/errors` |

Not confirmed: the exact `app.json` block (paraphrased by the tool); the wire value for a deferred purchase; any Jest or mocking guidance (ours mocks the module in `run-test-kit.mjs`); New Architecture is not mentioned; the release date of 6.7.2 (the releases page shows "1 Dec" with no year); the two Amazon packages listed as peer dependencies (check at install that nothing Amazon is pulled into the iOS build).

**Apple's server side.** Confirmed on Apple's documentation (JSON form under `https://developer.apple.com/tutorials/data/documentation/appstoreserverapi/` and `.../appstoreservernotifications/`): hosts `api.storekit.apple.com` and `api.storekit-sandbox.apple.com`; `GET /inApps/v1/subscriptions/{id}` (`get-all-subscription-statuses`), `GET /inApps/v1/transactions/{id}`, `POST /inApps/v1/notifications/test`, `POST /inApps/v1/notifications/history`, `PUT /inApps/v1/transactions/{originalTransactionId}/appAccountToken`; the status response shape and status values 1 active, 2 expired, 3 billing retry, 4 billing grace period, 5 revoked (`status`); error `4040010` for an id in the wrong environment; the token (`ES256`, `kid`, `typ JWT`; `iss`, `iat`, `exp` at most 60 minutes, `aud appstoreconnect-v1`, `bid`) and that the key is an In-App Purchase key made under Users and Access, Integrations (`generating-json-web-tokens-for-api-requests`, `creating-api-keys-to-authorize-api-requests`); notification body `{ signedPayload }`, the decoded fields, 24 notification types including those this plan names plus `REFUND_DECLINED`, `REFUND_REVERSED`, `RENEWAL_EXTENDED`, `ONE_TIME_CHARGE`, `RESCIND_CONSENT` and others (`notificationtype`); success is HTTP 200 to 206, production retries five times at 1, 12, 24, 48 and 72 hours, the sandbox does not retry (`responding-to-app-store-server-notifications`); the URLs are set under App Information, and Apple sends from 17.0.0.0/8 (`enabling-app-store-server-notifications`); `x5c` is leaf, intermediate, root, and Apple's own library requires exactly three, checks the two marker OIDs, and treats OCSP as optional (`https://raw.githubusercontent.com/apple/app-store-server-library-node/main/jws_verification.ts`); every transaction and renewal field this plan maps exists (`jwstransactiondecodedpayload`, `jwsrenewalinfodecodedpayload`), with `offerType` 1 = introductory and `offerDiscountType` `FREE_TRIAL`; `appAccountToken` is a UUID returned in transaction and renewal info and absent for purchases made outside the app (`appaccounttoken`); sandbox renewals: one month every 5 minutes by default, up to 12 renewals; TestFlight: every duration renews daily, up to 6 times in a week; refunds can be tested through the refund sheet in the sandbox (`https://developer.apple.com/tutorials/data/documentation/storekit/testing-refund-requests.json`); Billing Grace Period is set per app at 3, 16 or 28 days, for the sandbox only or both (`https://developer.apple.com/help/app-store-connect/manage-subscriptions/enable-billing-grace-period-for-auto-renewable-subscriptions`). The root's fingerprint is from Apple's trust-store list (`https://support.apple.com/en-ie/121728`, through a search summary; Task 1 recomputes it). Node: `X509Certificate.verify`, `ca`, `raw`, `fingerprint256`; `extensions` only from v26.14 (`https://nodejs.org/api/crypto.html`).

Not confirmed: that the JWS algorithm is stated as ES256 on Apple's page (we pin it ourselves); the raw 64-byte signature form (from the tool's summary); letter case of `appAccountToken` (compared lower-cased); the request body of notification history and of Set App Account Token; that the token persists on every renewal or after a resubscribe from Settings; an Apple page saying TestFlight purchases are free (the sandbox overview says no charges); that `expiresDate` is in the past during billing retry (assumed by the mapping, and safe if not).

**App Review** (`https://developer.apple.com/app-store/review/guidelines/`, page dated 16 October 2026). Confirmed: 3.1.1 requires a restore mechanism; 3.1.1(a) and 3.1.3 allow buttons and links to other ways to pay on the United States storefront with no entitlement, and nowhere else without one; 3.1.2 and Schedule 2 section 3.8(b) require the subscription's name, length and price, what the person gets, and Terms and privacy links in the app and in the store listing, with the billed amount the most prominent price (`https://developer.apple.com/app-store/subscriptions/`); 3.1.3(b) allows a subscription bought on the web to be used in the app when it is also sold in the app; 5.1.1(v) requires deletion to start in the app, and Apple's deletion page says to tell subscribers that billing continues through Apple and to give them a way to manage it (`https://developer.apple.com/support/offering-account-deletion-in-your-app/`); 2.1 requires a demo account and working purchases for review; internal TestFlight testing (up to 100 people) needs no review and uses the sandbox; a first subscription is submitted with a new app version; the 16 October 2026 update changed nothing about subscriptions or account deletion (`https://developer.apple.com/news/?id=92th7e5i`), and no later guideline change is listed. Small Business Program: 15%, USD 1 million threshold (`https://developer.apple.com/app-store/small-business-program/`).

Not confirmed on an Apple page: the state of the US link-out commission (press reports only: an appeals court allowed a cost-based commission in December 2025, no rate is set, the Supreme Court hears the case on 11 January 2027); that products fail to load until the Paid Apps agreement is active (widely reported, not found on the pages read); the External Purchase Link documentation page could not be fetched.
