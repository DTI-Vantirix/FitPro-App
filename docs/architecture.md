# Architecture

```
 ┌──────────────┐     ┌──────────────┐
 │  web (Vite)  │     │ native (Expo)│
 │  React SPA   │     │ iOS/Android  │
 └──────┬───────┘     └──────┬───────┘
        │  HTTPS + JSON, Authorization: Bearer <token>
        └──────────┬─────────┘
            ┌──────▼───────┐        ┌───────────────┐
            │  server/     │───────▶│ Valhalla      │ route snapping
            │  Node API    │        │ (OSM, public) │
            │              │        └───────────────┘
            │              │        ┌───────────────┐
            │              │◀──────▶│ Stripe        │ website subscriptions:
            │              │        └───────────────┘ API calls out, webhooks in
            │              │        ┌───────────────┐
            │              │◀──────▶│ Apple         │ subscriptions bought in the iPhone app:
            └──────┬───────┘        └───────────────┘ API calls out, notifications in
                   │ SQL
            ┌──────▼───────┐        ┌───────────────┐
            │ Postgres 16  │        │ uploads/ dir  │ (object storage later)
            └──────────────┘        └───────────────┘
```

## What replaced each Base44 feature

| Base44 | Now | Where |
| --- | --- | --- |
| `base44.entities.X.*` | `/api/entities/X/*`, same methods and return shapes | `server/src/entities/` |
| Entity schemas + RLS rules | Same JSON files, enforced by the API | `server/entities/*.json`, `rules.js` |
| Entity storage (hosted, schemaless) | One Postgres table per entity | `server/migrations/` |
| `base44.functions.invoke(name)` | `POST /api/functions/:name`, same bodies | `server/src/functions/` |
| Email + password auth, email code | `/api/auth/*`, scrypt hashes, signed tokens | `server/src/auth/` |
| Password reset | Emailed one-time link | `server/src/auth/routes.js` |
| `UploadPublicFile` | `POST /api/uploads` to local disk | `server/src/uploads.js` |
| Google sign-in, MFA | **Not built yet** (buttons show a clear message) | see decisions.md |
| Hosting | Not chosen yet | see decisions.md |

The web app talks to the API through `web/src/api/client.js`, which has the same
surface as the Base44 SDK (`api.entities.Run.list(...)`, `api.auth.me()`,
`api.functions.invoke(...)`). Pages and components only changed their import.

## Server

Plain `node:http`, one runtime dependency (`pg`). No framework, so there is very
little to learn or upgrade.

- `src/app.js`: request handling, CORS, error responses (`{ "error": "..." }`
  everywhere, matching what the native contract promises).
- `src/auth/`: sign-up with an emailed 6-digit code, sign-in, password change
  and reset, account deletion. Passwords are hashed with scrypt. Access tokens
  are HS256 JWTs carrying the user id and a `token_version`; changing the password
  bumps the version, which signs out every other device.
- `src/entities/`: generic storage for every entity. `registry.js` reads the
  entity JSON (rules, required fields, defaults, enums) and the column types from
  the live database. `query.js` turns the app's Mongo-style filters (`$in`, `$gte`,
  `$or`, ...) into SQL. `service.js` applies the access rules.
- `src/functions/`: the six backend functions ported from
  `docs/reference/base44-functions/`, plus `routeDirections` (turn-by-turn
  directions for a saved route, from the same Valhalla router). Behaviour is the same; they now use SQL
  directly, and the invite claim and the health-data upsert are atomic.
  `adminClientErrors` lists the error reports below. `adminAccess` lists who has
  access and gives or takes back free passes (see "Who may use the product").
- `src/access.js`: the one place that answers "may this account use the product, and
  why". Everything else asks it.
- `src/billing/`: subscriptions bought on the website (see "Stripe" below).
  - `stripe.js`: the only code that talks to Stripe, over HTTPS with `fetch` (no SDK),
    with the API version pinned in `STRIPE_API_VERSION`. The app puts it on `ctx.stripe`;
    tests pass a fake with the same methods (`test/stripe-fake.js`).
  - `signature.js`: checks a webhook's `Stripe-Signature` header.
  - `plans.js`: the two plans, their prices and the trial length.
  - `sync.js`: turns a Stripe subscription into our `entitlements` row, and
    `syncCustomer`, which asks Stripe for a customer's subscriptions and writes what it says.
  - `webhook.js`: `POST /api/stripe/webhook`.
  - `queue.js`: one thing at a time per customer (and per account), inside the process.
    This, not a database lock, is what keeps billing work in order: nothing in the
    database is held while Stripe is being asked.
  - `account.js`: deleting an account that may have a Stripe customer (open checkouts
    expired, the customer deleted, then the account).
  - `reminders.js`: the email two days before a free trial ends, from an hourly sweep,
    and the start of billing's other background job, the daily check of subscriptions
    whose period has passed without word from Stripe (`syncOverdue` in `sync.js`).
- `src/billing/apple/`: subscriptions bought in the iPhone app (see "Apple" below).
  - `client.js`: the only code that talks to Apple: the App Store Server API over HTTPS
    with `fetch`, signed in with a five-minute token made from the In-App Purchase key.
    The app puts it on `ctx.apple`; tests pass a fake with the same methods
    (`test/apple-fake.js`, which signs with its own certificate chain).
  - `jws.js`: checks that a transaction, renewal information or a notification was signed
    by Apple, with `node:crypto` only (no Apple package). `AppleRootCA-G3.pem` beside it
    is Apple's public root certificate, the one thing the check trusts.
  - `sync.js`: turns Apple's answer about a subscription into our `entitlements` row,
    decides which account owns it, and `syncAppleSubscription`, which asks Apple and
    writes what it says. Also the daily check of overdue Apple rows.
  - `notifications.js`: `POST /api/apple/notifications`, and the daily look at the
    notices Apple could not deliver.
- `src/functions/subscription.js`: what the screens call: `status`, `checkout`,
  `refresh`, `portal`, `resume`, and `apple_claim` (the iPhone app hands over a purchase).
- `src/storage.js`: where uploads live. Local disk, or an S3-compatible bucket when the
  `S3_*` settings are present (requests signed here, no SDK).
- `src/lib/http.js`: the router, JSON helpers, the in-memory rate limiter and `clientIp`,
  the address a request is counted against. Behind a proxy that address comes from
  `X-Forwarded-For`; `TRUSTED_PROXY_HOPS` says which entry to believe, and the admin-only
  `requestInfo` function shows what arrives so the right value can be found on a host.
- `src/errors.js`: error reports kept in our own table (`client_errors`): crashes the
  phone app posts to `POST /api/client-errors`, and the API's own unexpected errors.
- `src/well-known.js`: the two public files that let a friend invite link
  (`/friends?add=<handle>`) open the phone app instead of the website:
  `GET /.well-known/apple-app-site-association` (iOS; app id from `IOS_APP_ID`) and
  `GET /.well-known/assetlinks.json` (Android; an empty list until `ANDROID_CERT_SHA256`
  is set). They are matched before the website's single-page fallback, and any other
  `/.well-known/` path is a 404 rather than the website's HTML.
- `src/auth/bootstrap.js`: creates the first admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD`
  on a host with no shell. It never changes an existing account.
- `migrations/`: numbered SQL files, applied in order by `npm run migrate` (and on
  API start unless `MIGRATE_ON_START=false`).

### Who may use the product

Having an account is not the same as having access. An account has access when its
role is admin, or it has a live row in `entitlements` (migration 005). There is one row
per source of access per account:

| `source` | written by | today |
| --- | --- | --- |
| `invite` | redeeming an invite code, at sign-up or afterwards | in use |
| `admin` | the owner granting free access by email (Settings → Who has access) | in use |
| `stripe` | a subscription bought on the website; the row is a copy of what Stripe says (see "Stripe" below) | in use when the Stripe settings are present |
| `apple` | a subscription bought in the iPhone app; the row is a copy of what Apple says (see "Apple" below) | in use when the Apple settings are present |

A row is live when its `status` is `trial`, `active` or `grace` and it is not more than
three days past `expires_at` (`GRACE_DAYS`). Free passes have no expiry; a paid row
must have one (the table refuses a paid row without it, and one is never treated as live). The three days
are there so a renewal notice that arrives late never locks out someone who paid. With
more than one live row, access holds while any of them is good; the paid one is the
one reported. Admins need no row.

`src/access.js` holds all of it: `accessOf` (the full answer), `hasAccess`,
`requireAccess` (for routes) and `grantFree`. The server enforces it, not only the screens:

- **Closed without access** (`403 "Enter an invite code to use VantraRun."`, or
  `"Subscribe or enter an invite code to use VantraRun."` when `SUBSCRIPTIONS` is on):
  everything under `/api/entities/*`, `POST /api/uploads`, and every function except
  `inviteAccess` and `subscription`. The body also carries `"code": "no_access"`, which
  the website uses to show the gate when access ends in the middle of a session.
- **Open to any signed-in account**: everything under `/api/auth/*` (the account, sign-out,
  password change, deletion), the `inviteAccess` function (access status and redeeming
  a code), the `subscription` function (status, checkout and looking after a
  subscription) and `POST /api/client-errors`.
- **Open to everyone**: sign-in and sign-up, password reset, `/api/auth/options`,
  `/api/health`, the two `/.well-known/` files, uploaded media by its address, the
  website's own pages (the privacy policy and the terms among them),
  `POST /api/stripe/webhook`, which accepts only a body signed with the webhook secret,
  and `POST /api/apple/notifications`, which accepts only what Apple signed.

`access_grants` (one row per redeemed invite code) is still written, because the
invite-code screen reads it, but it no longer decides anything. Migration 005 copied
every existing row into `entitlements`, so testers kept access through the change.
Because a previous build writes `access_grants` only, the API repeats that copy every
time it starts (`syncInviteEntitlements`): a grant with no `invite` entitlement gets one,
and a row that exists is never changed. That covers a rollback or the old instance
serving during a deploy; people who redeem a code in that window have access again
at the new build's next start, not before.
Removing someone's invite pass revokes the entitlement and leaves the `access_grants`
row and the used code as history.

The `SUBSCRIPTIONS` setting (off by default) changes sign-up: off, an invite code
is required, as before; on, it is optional, and an account made without one is verified
but has no access until it subscribes or redeems a code. It stays off on the live site
until the payment test list in `docs/launch-checklist.md` has been run.

### Stripe (subscriptions bought on the website)

Stripe is the record of what was paid. Our `entitlements` row (source `stripe`,
`external_id` = the subscription id) is a copy of it, and there is one rule for keeping
the copy right: **ask Stripe, do not trust the notice.** Whenever something may have
changed, `syncCustomer` lists that customer's subscriptions at Stripe and writes what
it finds. It runs:

- for every webhook about a customer (the event's type and customer are read, nothing else);
- when the person comes back from Checkout or the portal (`subscription` → `refresh`);
- before a second checkout is sold, so someone who paid in another tab is let in instead;
- when an account that has a Stripe customer asks for its access status and is about
  to be told "no" (at most once in five minutes per account). The phone only ever
  calls `inviteAccess`, so this is what repairs a lost renewal notice for it;
- once a day, for subscriptions our table says are running but whose period has passed
  (at most 50 a run), which also catches an ending we never heard about;
- before a trial reminder is sent, so nobody who has just cancelled is told they are
  about to be charged.

Stripe is always asked first, with no transaction open, and the answer is then written
in a short transaction. Work for one customer is kept in order by `queue.js`.

So a repeated notice changes nothing, an old one arriving late cannot reopen access,
and a missing one is repaired the next time the person turns up. Event ids are kept
for 30 days (`stripe_events`) and a repeat answers `{ received: true, duplicate: true }`.
A failure while handling answers 500 and records nothing, so Stripe sends it again.

| Stripe status | Our row | `expires_at` |
| --- | --- | --- |
| `trialing` | `trial` | when the trial ends |
| `active` | `active` | end of the period paid for (read from the subscription's item) |
| `past_due` | `grace` | start of the unpaid period, so access lasts `GRACE_DAYS` (3) more and no longer; if Stripe gives no period start, the date the row already has is kept |
| `canceled`, `unpaid`, `incomplete_expired`, `paused` | `expired` | when Stripe ended it |
| `incomplete` | nothing is written | |

A charge refunded in full (`charge.refunded`) ends that subscription at once: it is
cancelled at Stripe and its row becomes `revoked` with the note `Refunded`. A revoked
row is never changed again. A partial refund changes nothing.

Settings and what they switch on:

| | needs |
| --- | --- |
| Checkout and the paywall (`config.selling`) | `SUBSCRIPTIONS=on` **and** all four `STRIPE_*` settings |
| The webhook, `refresh`, `portal`, `resume`, the status repair, the trial reminder, cancelling at Stripe when an account is deleted | the four `STRIPE_*` settings only |

With any of the four missing the server starts as usual, says so once in its log, and
the webhook address answers 404. An account that has a Stripe customer cannot be
deleted while the settings are missing or Stripe is unreachable (the person is asked
to try again), because the customer is deleted at Stripe first: that is what cancels
the subscription.

Nothing about a card is stored: only the customer id (`users.stripe_customer_id`),
subscription ids and event ids. The website loads nothing from Stripe; Checkout and
the portal are redirects to Stripe's own pages.

On the website, `AccessGate` shows the "Invite only" card while nothing is for sale and
`Paywall` when the server says it is selling. Back from Checkout (`/?checkout=success`)
the paywall calls `refresh` until the account is open, for up to 30 seconds.

### Apple (subscriptions bought in the iPhone app)

Apple is the record of what was paid. Our `entitlements` row (source `apple`,
`external_id` = Apple's original transaction id, `environment` = `Production` or
`Sandbox`) is a copy of it, kept right by the same rule as Stripe's: **ask Apple, do not
trust the notice (or the app).** A signed transaction or notification is checked
(`jws.js`) and then read for one thing only: which subscription it is about. What that
subscription is (status, dates, product, renewal, owner) comes from Apple's App Store
Server API (`GET /inApps/v1/subscriptions/{id}`), whose signed parts are checked again.
`syncAppleSubscription` does that. It runs:

- when the app hands over a signed transaction (`subscription` → `apple_claim`), for a
  new purchase and for "Restore purchases" alike;
- for every App Store Server Notification about a subscription (`POST /api/apple/notifications`;
  the notice's type, subtype and status decide nothing);
- when an account with an Apple row asks for its access status and is about to be told
  "no" (the same once-in-five-minutes limit as Stripe, shared);
- once a day, for Apple rows that say running but whose period has passed (at most 50 a
  run, the most recently lapsed first, so a lost renewal comes before a payment Apple has
  been retrying for weeks);
- once a day, for every notice of the last three days that Apple could not deliver
  (Get Notification History). This is what finds a refund whose notice was lost: a
  refunded row is not overdue, so the check above would never look at it;
- before a trial reminder is sent.

Apple is always asked with no transaction open; work for one subscription is kept in
order by `queue.js` (`apple-subscription:<id>`). Notification ids are kept for 30 days
(`apple_notifications`) and a repeat answers `{ received: true, duplicate: true }`. A
failure while handling answers 500 and records nothing, so Apple sends it again (in
production; the sandbox never retries, which the daily look at the history covers).

| Apple says | Our row | `expires_at` |
| --- | --- | --- |
| the transaction has a revocation date, or status 5 (revoked) | `revoked`, note `Refunded by Apple` | the moment of the refund |
| status 1 (active) with a free-trial introductory offer | `trial` | `expiresDate` |
| status 1 otherwise | `active` | `expiresDate` |
| status 4 (Apple's Billing Grace Period) | `grace` | Apple's `gracePeriodExpiresDate` minus `GRACE_DAYS`, never earlier than `expiresDate`: access ends when Apple says the grace period does |
| status 3 (billing retry) | `grace` | `expiresDate`, so access lasts `GRACE_DAYS` (3) more and no longer |
| status 2 (expired) | `expired` | `expiresDate` |
| anything else, a live status with no expiry date, a copy shared through Family Sharing, or a product that is not one of our two | nothing is written (and a row that was open for a subscription now on an unknown product is set to `expired`) | |

When Apple's API does not know a subscription that a signed transaction names, and that
purchase is under a day old, the answer is "not yet", not "no": the claim answers 503 (the
phone keeps the transaction) and a notice answers 503 (Apple sends it again). After a day
it is final.

A notice that is refused answers `400` and says nothing about why; the log does, at most
one line a minute per kind (`[billing] refused an Apple notice: …`), telling a bad
signature from a notice that is Apple's but for another app id (`APPLE_APP_ID`) or
bundle id.

When a row is written, the accounts that could own the subscription are locked before
the subscription's row: the order account deletion uses, so the two cannot deadlock.

Unlike a Stripe row, an Apple row is always a whole copy of Apple's answer, `revoked`
included: Apple keeps one original transaction id when a person subscribes again after a
refund, and Apple can reverse a refund, so a revoked Apple row can come back, but only
because Apple says so.

**Who owns an Apple subscription.** Every purchase made in the app carries the
account's own id as Apple's `appAccountToken`. In order:

1. If the token on Apple's latest transaction names an existing account, that account
   owns it. Always: if our row sits on another account, the row moves.
2. Otherwise (bought outside the app, or the token names an account that has been
   deleted), an existing row stays with the account it is on; if there is no row, the
   first signed-in account that presents a valid Apple-signed transaction for it gets it.
3. "Restore purchases" from another account is refused. One Apple subscription opens
   one account at a time (the table has one row per subscription).

A notification alone creates a row only under rule 1.

**Sandbox purchases** (test purchases: every TestFlight build and Apple's reviewers make
them) open an account only when its email is in `APPLE_SANDBOX_EMAILS`. Empty, the
default, refuses all; `*` means everyone and is ignored in production.

Settings and what they switch on:

| | needs |
| --- | --- |
| The app offering Apple's purchase (`config.sellingInApp`) | `SUBSCRIPTIONS=on` **and** the three `APPLE_IAP_*` settings |
| `apple_claim`, the notification address, the status repair, the daily checks, the trial reminder, the admin's connection test | the three `APPLE_IAP_*` settings only |

With any of the three missing (or a private key that cannot be read) the server starts
as usual, says so once in its log, never calls Apple, and the notification address
answers 404. Website checkout is refused for an account that has an Apple subscription
that still opens the account or whose payment Apple is retrying, so nobody is sold a second one (a stale Apple row is checked with Apple first); if someone does pay in both stores, both
rows are kept, the status says `duplicate`, and the owner refunds the website one.

Deleting an account does not, and cannot, cancel an Apple subscription: only the person
can, in their Apple account. The account and its rows go at once, the answer says
`apple_subscription: true` when one was still running, and the screens tell the person
before and after to cancel with Apple. Later notices for it are accepted and ignored.

Nothing about a payment is stored beyond the original transaction id, the environment
and notification ids. No signed transaction is stored or logged.

### Access rules

Each entity's `rls` block decides who may read, create, update and delete its
records, e.g. "the owner or an admin" for runs, "anyone signed in" for challenges,
"public posts or your own" for posts. The rules are the ones the Base44 app used.

- Reads are scoped in SQL, so a list never returns a record you can't see.
- Creates, updates and deletes check the record first, and updates check it again
  afterwards, so nobody can hand a record to another user.
- Records you can't see answer `404`, not `403`, so ids can't be probed.
- `id`, `created_by_id`, `created_by`, `created_date` and `updated_date` are set by
  the server and ignored if a client sends them.

Backend functions run with full access, like Base44's service role, and do their
own checks (`adminInviteCodes`, `adminAccess` and `requestInfo` are admin-only, `subscription` only ever
acts on the caller's own Stripe customer and on Apple transactions the caller presents, `challengeBoard` only returns the
one metric, `socialFeed` only friends' non-private posts).

### Database

One table per entity, columns named exactly as the entity fields so records keep
their shape. Every table has `id uuid`, `created_date`, `updated_date`,
`created_by_id` (foreign key to `users`, `on delete cascade`) and `created_by`.

Links between records are real foreign keys (memberships to challenges, runs to
routes, connections to users). Deleting a user deletes everything they own;
invite codes they redeemed keep their history but drop the user link.

Unique indexes back the rules the app relies on: one email per account, one
`@handle` per athlete, one membership per challenge per user, one grant per user, one
Stripe customer per account, one entitlement row per subscription (Stripe's or Apple's),
and one run or workout per user per `(source, external_id)` for health sync.

## Web

Unchanged React app. Vite proxies `/api` and `/uploads` to the API in development.
For a deployed build either serve it from the API (`WEB_DIST`) or host it
separately and set `VITE_API_URL`.

## Native

See `native/README.md` and `docs/native-contract.md`. The shell signs in with
`/api/auth/login`, stores the token in `expo-secure-store`, checks invite and
consent, then sends health data to `ingestActivity`.

Subscriptions on the phone live in `native/src/billing/`. StoreKit is reached through one
small interface (`store.ts`) with one real implementation (`expo-iap-store.ts`, the only
file that imports the purchase library, `expo-iap` pinned at 6.7.2) and one fake.
`flow.ts` hands a purchase to the server and finishes it with Apple only after the server
has answered. `paywall-model.ts` and `subscription-model.ts` hold what the screens offer
and say. While the server does not sell subscriptions (`inviteAccess` says
`subscriptions: false`) none of it runs and the invite screen is what it always was.
