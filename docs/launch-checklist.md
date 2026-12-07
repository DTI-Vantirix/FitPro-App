# VantraRun launch checklist

Everything the code needs to go live is in the repository. What is left are the
account actions only the owner can take: they cost money, register a permanent
name, or need your sign-in. They are in order; each says what to do and how to
tell it worked. Where it says "tell Claude", that is the point to hand back.

Nothing in this list has been done yet.

| # | Step | Needs | Roughly |
| - | ---- | ----- | ------- |
| 1 | Put the code on `main` | GitHub | 2 min |
| 2 | Email sending (Resend) | a domain you own | 20 min + DNS wait |
| 3 | Hosting (Render) | a card | 15 min |
| 4 | First sign-in and invite codes | the site from step 3 | 5 min |
| 5 | Android build | step 3 | 30 min |
| 6 | iPhone build | Apple developer account | 45 min |
| 7 | Google Maps key (Android map) | Google Cloud | 10 min |
| 8 | Optional: routing key, media bucket | | later |
| 9 | Payments (Stripe), test mode first | a Stripe account for the company | 1 to 2 hours, then the test list |

---

## 1. Put the code on `main`

Two merges, in this order (or tell Claude to do both):

1. Pull request [#5](https://github.com/DTI-Vantirix/FitPro-App/pull/5) into `native-shell-wiring`. It holds
   the hosting files (`render.yaml`, `Dockerfile`); without it Render finds nothing to set up.
2. Pull request [#2](https://github.com/DTI-Vantirix/FitPro-App/pull/2) into `main`.

Render deploys whatever is on the branch you point it at, each time GitHub's checks pass.

## 2. Email sending

Sign-up emails a 6-digit code. Without an email provider **nobody can sign up on the
live site**; the server says so in its log at start-up.

1. Create an account at [resend.com](https://resend.com).
2. Add a sending domain you own (Domains → Add) and add the DNS records it shows at
   your domain registrar. Wait until Resend shows the domain as verified.
3. Create an API key (API Keys → Create). Copy it; it is shown once.
4. Decide the "from" address, for example `VantraRun <no-reply@yourdomain.com>`.

You will paste the key and the from address into Render in step 3.

Not checked from here: Resend's current free allowance, and whether it will send to
other people before a domain is verified. Check their site.

## 3. Hosting

The file `render.yaml` describes the whole hosted side: one web service (the API, which
also serves the website) and one Postgres database, both in Virginia.

1. Create an account at [render.com](https://render.com) and connect your GitHub account.
2. New → **Blueprint** → choose the repository `DTI-Vantirix/FitPro-App` and the branch from step 1.
3. Render asks for four values:

   | Asked for | What to enter |
   | --- | --- |
   | `RESEND_API_KEY` | the key from step 2 |
   | `MAIL_FROM` | the from address from step 2 |
   | `ADMIN_EMAIL` | your own email address |
   | `ADMIN_PASSWORD` | a new password of **12 or more characters** (shorter ones are ignored); you will remove it in step 4 |

   One setting is deliberately **not** asked for: `SUBSCRIPTIONS`. Leave it unset. Unset
   (or `off`) keeps sign-up invite-only, which is how testing runs. Setting it to `on`
   lets anyone create an account without a code, and such an account can do nothing
   until it pays, so do not turn it on until step 9 (Payments) is finished and its test
   list has been run. The four `STRIPE_*` values are not asked for here either; step 9
   adds them. To check what a running site is using, open
   `<site address>/api/auth/options`: it should show `"subscriptions":false`.

4. Review the cost Render shows and apply. The plans in the file are the smallest paid
   ones: about **$13 a month** at the prices listed on 2026-11-25 (web $7, database $6,
   1 GB disk $0.25). Free plans are not used because free services sleep and the free
   database expires.
5. Wait for the first deploy to finish (a few minutes).

**It worked if** the service page shows "Live" and opening its address shows the
sign-in page. Note the address. The app builds assume
**`https://vantrarun.onrender.com`**; if Render gave you a different one (the name was
taken), tell Claude so `native/eas.json` is corrected before any build.

Backups: Render's pricing page lists point-in-time recovery for Postgres. Whether the
smallest plan includes it was not stated there. Check the database's "Recovery" tab
after it is created; if there is none, say so and a nightly export can be added.

## 4. First sign-in and invite codes

1. Open the site and sign in with `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
   If it says the email or password is wrong, open Render → the service → Logs and look
   for a line starting `[admin]`: it says why no account was made (usually a password
   under 12 characters). Fix the value in Environment and the service restarts.
2. In Render → the service → Environment, **delete `ADMIN_PASSWORD`** and save. The
   account stays; the variable was only needed once. (Leaving it does no harm to your
   account, since it can never change an existing one, but a password should not sit in
   a settings page.)
3. Settings → change your password if you like, then create invite codes (Settings →
   Invite codes), one per tester.
4. Settings → **Who has access** lists every account and why it can or cannot use the
   app ("Admin", "Invite code", "Granted by you", "No access"). You can give free access
   to someone who already has an account by typing their email, and take a free pass
   back with "Remove". Someone with no account yet needs an invite code instead.
4. Settings → Error reports should say "No errors recorded". This is where crashes from
   the phone app and unexpected server errors appear.
5. Create a test account in a private browser window with one of the codes, to confirm
   the 6-digit email arrives.

## 5. Android build

Claude can run these for you once step 3 is done; say "build Android". They use your
Expo account (already signed in on this computer) and create the app's signing key,
which Expo stores. The same key signs every later version.

```
cd native
npx eas-cli build --platform android --profile preview
```

This produces an install link for an APK. Open it on an Android phone to install
directly, no store needed. That is enough for the phone test list on the build board.

**Invite links that open the app (`ANDROID_CERT_SHA256`).** A friend invite link
(`https://<site>/friends?add=<handle>`) opens the Android app only after the site vouches
for the app's signing certificate. Until then the link opens the website, as before.

1. After the first Android build, run `npx eas-cli credentials` → Android → the keystore,
   and copy its **SHA-256 fingerprint** (`AA:BB:…`, 32 pairs).
2. In Render → the service → Environment, add `ANDROID_CERT_SHA256` with that value and
   save. For several certificates, separate them with commas: once the app is on Google
   Play, add the **Play app signing** fingerprint too (Play Console → Setup → App signing),
   because Play re-signs the store build with its own key.
3. Check: `https://<site>/.well-known/assetlinks.json` shows the package
   `com.vantrarun.app` and the fingerprint(s). With the variable unset it shows `[]`.
4. Android verifies the link when the app is installed, so reinstall the app after step 2.
   Not verified from here: this needs a real build and the deployed site.

iPhone needs no setting: `https://<site>/.well-known/apple-app-site-association` already
names the app `LA4YX3HF32.com.vantrarun.app` (Apple team id + bundle id). Only if the app
ever moves to another Apple team, set `IOS_APP_ID` in Render → Environment. Apple fetches
that file through its own servers when the app is installed and may take a while to notice
a change, so test with a fresh install from TestFlight after the site is deployed.

**The site's address is written into the app.** `native/app.json` names
`vantrarun.onrender.com` twice (`ios.associatedDomains` and the Android `intentFilters`
entry). If the site later moves to a custom domain, both the `app.json` entries and the
links must change: update the two entries (and `EXPO_PUBLIC_API_URL` in `native/eas.json`,
which is where invite links get their address), build and release the app again, and keep
serving the two `/.well-known` files on the new domain. Links already shared on the old
address keep opening the app only while the old address still serves them.

For Play internal testing (later, when you want testers to install from the store):

1. In [Play Console](https://play.google.com/console), create an app named VantraRun.
2. `npx eas-cli build --platform android --profile production` produces an `.aab`.
3. Upload it to Testing → Internal testing, add your testers' Google addresses, and send
   them the opt-in link. The first upload sets the package name to
   **`com.vantrarun.app`** permanently.
4. Play asks for a privacy policy address: `https://<your site>/privacy`. It also asks
   what data is collected: email, name, precise location (during runs), health and
   fitness data (runs, heart rate if a sensor is paired, and any workouts you choose
   to import from Health Connect), crash reports. Play may also ask you to declare why
   the app reads Health Connect and why it uses location while a run is recorded;
   whether it asks at the internal-testing stage was not confirmed. None is shared with other companies or used
   for advertising.

## 6. iPhone build

Needs your Apple ID in a terminal (Apple sends a code to your phone), so you run this
one yourself, or sit with Claude while it runs.

```
cd native
npx eas-cli build --platform ios --profile production
npx eas-cli submit --platform ios --profile production
```

The first build asks to sign in to Apple and offers to create the certificates and the
app identifier **`com.vantrarun.app`**; accept. This registers the identifier with
Apple permanently. `submit` uploads the build to App Store Connect and offers to
create the app record there (name: VantraRun).

Then in [App Store Connect](https://appstoreconnect.apple.com) → the app → TestFlight:
add your testers to an **internal** group (they must be added to your team under Users
and Access first). Internal testing needs no Apple review. Testers install the
TestFlight app and accept the invitation.

Apple will ask whether the app uses encryption: no (already declared). The location
question on the build page: the app uses location in the background to record a run.

## 7. Google Maps key (the map on Android)

iPhone uses Apple Maps and needs nothing. On Android the map shows a notice until the
build carries a Google Maps key.

1. In [Google Cloud Console](https://console.cloud.google.com), create a project, enable
   **Maps SDK for Android**, and create an API key.
2. Restrict the key to Android apps with the package `com.vantrarun.app` and **two**
   SHA-1 fingerprints, or the map stays blank for one kind of install:
   - the one shown by `npx eas-cli credentials` for the Android keystore (covers the
     APK installed straight from the build link);
   - once the app is in Play Console, the "App signing key certificate" SHA-1 under
     Test and release → App integrity (covers installs from the Play Store, which
     Google re-signs with its own key).
3. Give the key to the build (or tell Claude the key is ready):

   ```
   cd native
   npx eas-cli env:set --name GOOGLE_MAPS_ANDROID_KEY --value PASTE_THE_KEY_HERE --environment production --environment preview --visibility sensitive
   ```

4. Build Android again. The key is never written into the repository.

## 8. Optional, later

- **Routing.** Route snapping and turn directions use a public, best-effort map server.
  For something dependable, create a key at a hosted Valhalla provider (Stadia Maps is
  one) and set `ROUTER_URL` and `ROUTER_API_KEY` in Render → Environment. Nothing else
  changes. Not verified from here: that provider's exact address and free allowance.
- **Media bucket.** Photos attached to posts are kept on the service's disk, which is
  fine for testing. To move them to object storage (Cloudflare R2, Backblaze B2, AWS S3),
  set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and
  `S3_REGION` in Render → Environment. `S3_REGION` is `auto` for Cloudflare R2; for AWS
  and Backblaze it must be the bucket's own region (for example `us-east-1`), or every
  upload is refused. Afterwards attach a photo to a post to confirm it works: nothing
  checks the bucket at start-up. Files already on the disk are not copied across, so
  do this before testers have uploaded anything.

## 9. Payments (Stripe)

Subscriptions bought on the website: $4.99 a month or $49.99 a year, 7 days free once.
The code is built and tested against a stand-in for Stripe; none of it has touched a
real Stripe account. Do everything below in Stripe's **test mode** (a sandbox) first.
Nothing here needs the site to be public.

1. Create the Stripe account for the company and finish its business details and bank
   account.
2. Stay in **test mode**. Product catalogue: one product named `VantraRun`, with two
   recurring prices in USD: **$4.99 monthly** and **$49.99 yearly**. Copy both price ids
   (`price_...`). The server checks these amounts before it sends anyone to checkout; if
   either is different, nobody can subscribe and Settings → Error reports says why.
3. Developers → API keys: copy the secret key (`sk_test_...`).
4. Developers → Webhooks: add an endpoint `https://<site>/api/stripe/webhook` with these
   events: `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`,
   `invoice.payment_failed`, `charge.refunded`. Copy its signing secret (`whsec_...`).
5. Settings → Billing → Customer portal: allow updating the payment method and viewing
   invoices; allow cancelling, **at the end of the billing period**; switch plan changes
   **off**; set the links to `https://<site>/terms` and `https://<site>/privacy`.
6. Settings → Billing → Subscriptions and emails: leave Stripe's free-trial reminder
   email **off** (VantraRun sends its own two days before the trial ends; with both on,
   people get two, and Stripe's would arrive the moment a 7-day trial starts).
7. Billing → Revenue recovery (failed payments):
   - **Retries.** Smart Retries, or a custom schedule. VantraRun keeps access for 3 days
     after a payment fails, so the retry window should not be longer than that, or a
     person could be charged after losing access. Choose the shortest window offered;
     if the shortest is longer than 3 days, use a custom schedule whose last try is
     within 3 days of the first failure. Not checked from here: which windows that page
     offers today.
   - **If all retries fail:** cancel the subscription.
   - **Failed-payment emails:** on, so Stripe tells the person their card failed and
     links to a page to update it. VantraRun sends no email of its own for this.
8. Managed Payments: make sure it is **on** for the account (Settings → Managed
   Payments). VantraRun asks for it on every checkout, so Stripe (as Link) is the seller,
   adds and files sales tax, and handles disputes. If it is off or not available, Stripe
   refuses the checkout and nobody can subscribe. Check the fee shown there.
9. Render → the service → Environment: add the four values by hand (an existing service
   is not asked for new ones):

   | Name | Value |
   | --- | --- |
   | `STRIPE_SECRET_KEY` | the secret key from 3 |
   | `STRIPE_WEBHOOK_SECRET` | the signing secret from 4 |
   | `STRIPE_PRICE_MONTHLY` | the monthly price id from 2 |
   | `STRIPE_PRICE_ANNUAL` | the yearly price id from 2 |

   Leave `SUBSCRIPTIONS` unset for now. After the restart the log shows
   `[billing] Stripe keys are for TEST mode.` With any of the four missing it works as
   before and, once `SUBSCRIPTIONS` is on, says which setting is missing.
10. **Make the sign-up limits count real addresses (`TRUSTED_PROXY_HOPS`).** Do this before
    the next step. The limits on sign-ups count the address a request comes from, and
    behind Render that address is read from a header a visitor can partly forge.
    - Sign in to the site as the admin, open the browser's developer tools (F12) →
      Console, and paste:

      ```
      fetch('/api/functions/requestInfo', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('fitpro_access_token') }, body: '{}' }).then((r) => r.json()).then(console.log)
      ```

      (or tell Claude and it will read it with you).
    - Look at `forwarded_for`. Find your own public address in it (search the web for
      "what is my IP" to know it) and count its position **from the right**: last is 1,
      second from last is 2.
    - Render → the service → Environment: add `TRUSTED_PROXY_HOPS` with that number, save,
      and run the line again: `client_ip` must now show your own address, and
      `trusted_proxy_hops` the number.
    - If your address is not in the list at all, stop and say so: the limits would then
      count everyone as one visitor.

    Not checked from here: what Render's proxy puts in that header. Without this setting
    the server works as before and warns about it in its log at start-up.
11. Set `SUBSCRIPTIONS=on` **on a site that is not yet public**, and run the test list:
    - sign up without an invite code: you land on the subscription screen, not in the app;
    - subscribe with Stripe's test card `4242 4242 4242 4242` (any future date, any CVC):
      the app opens within seconds;
    - Settings → Subscription shows the trial and the date it ends; "Cancel subscription"
      opens Stripe's confirmation, and afterwards the card says "Ends on" with "Resume";
      Resume puts it back;
    - Settings → Who has access shows the account as "Trial (monthly)" (or annual) with
      its subscription id;
    - in Stripe, refund an annual charge in full: the account is closed at once and shows
      "Refunded";
    - delete a subscribed account in Settings → Your data: its customer is gone in Stripe;
    - Stripe → Developers → Webhooks → the endpoint: deliveries are marked succeeded;
    - two days before a trial ends the reminder email arrives (Stripe's test clocks can
      move a test subscription forward; otherwise wait).
    - an account that has an invite code or a free pass is never shown the subscription
      screen.
12. Going live: repeat 2 to 8 in **live mode** (live prices, the live key `sk_live_...`,
    a live webhook endpoint with its own signing secret), replace the four values in
    Render, check the log says `LIVE mode`, and only then set `SUBSCRIPTIONS=on` on the
    public site.

Two things to remember afterwards:

- **Never turn `SUBSCRIPTIONS` off as a way to stop billing.** It stops new sales only.
  People who already subscribed keep being charged by Stripe and keep their access. To
  stop charging someone, cancel or refund them in Stripe.
- **Never remove the `STRIPE_*` values while anyone is subscribed.** Without them the
  server cannot hear from Stripe, and a subscriber cannot manage, cancel or delete.

Trying it on your own computer instead of a hosted site: put the same four values and
`SUBSCRIPTIONS=on` in `server/.env` (never commit that file), and use the Stripe CLI to
bring webhooks to your machine:
`stripe listen --events checkout.session.completed,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,invoice.paid,invoice.payment_failed,charge.refunded --forward-to localhost:4000/api/stripe/webhook`
(the CLI refuses to start without `--events`; quote the list in PowerShell). It prints a
signing secret to use as `STRIPE_WEBHOOK_SECRET`. If the listener stops, replay what it
missed with `stripe events resend <event id>`. `APP_URL` must be the address
you open the website at (`http://localhost:5173` with `npm run dev`), because that is
where Stripe sends people back.

## 10. Payments in the iPhone app (Apple)

People can also subscribe inside the iPhone app, through Apple (App Store review expects
it of an app that unlocks a subscription bought on the web). It is built and switched
off: until the three `APPLE_IAP_*` settings below are in place the app offers the
website (on the US storefront) and the invite code only, and with `SUBSCRIPTIONS` off it
is the invite-only app it has always been. Nothing here has been tried against Apple yet.

### Owner setup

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

**More on step 11: confirm a Production test notice arrives, and that `APPLE_APP_ID` is right.**
`Send a test notice from Apple` asks Apple twice, once for the sandbox and once for
Production, and shows each answer and, per environment, when a test notice last arrived.
Both lines must show a time. The Production one is the one that counts: a Production
notice is also checked against the app's Apple ID, the number under Apps, VantraRun, App
Information, "Apple ID". The server uses `6840079015` unless `APPLE_APP_ID` says
otherwise; check that this is the number App Store Connect shows, and set `APPLE_APP_ID`
in Render if it is not. With the wrong number the sandbox line still shows a time, the
Production line never does, and every real purchase notice would be refused. If a line
stays empty, the service log says why, at most once a minute: `[billing] refused an Apple
notice: it is signed by Apple, but for another app id…` (the number is wrong),
`…for another bundle id` (`APPLE_BUNDLE_ID`), or `…its signature could not be accepted`
(tell the builder: the signature check itself is at fault). If the page says
`Apple did not accept the request: 401.`, the key, the issuer or the bundle id is wrong;
no notice was sent.

Two things to remember afterwards, as with Stripe:

- **Turning `SUBSCRIPTIONS` off does not stop Apple billing anyone.** It stops new sales
  only. A subscription is cancelled by the person, in their Apple account; a refund is
  Apple's decision.
- **Never remove the `APPLE_IAP_*` values while anyone is subscribed through Apple.**
  Without them the server cannot ask Apple, hears no notices, and a renewal would
  eventually lock a payer out.
- **Deleting an account does not cancel an Apple subscription.** The app and the website
  say so before and after. If someone writes in about a charge after deleting, point them
  to Settings, their name, Subscriptions on the iPhone.

### Sandbox test list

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

## Decisions still yours

- **Legal review of the privacy policy.** The page at `/privacy` is a full policy and
  names Dynamic Technology Integration and info@dtisys.com (given by the owner; use the
  same address as the support contact in both stores). It has not been reviewed by a
  lawyer, and it names Render, Resend, Stripe and Apple, so edit it if you pick other
  providers.
- **Legal review of the terms of use.** The page at `/terms` states the price, the
  trial, automatic renewal, cancelling and the refund rules as the product applies them.
  It was written without a lawyer. Two sections are placeholders in plain words and
  must be settled by one before `SUBSCRIPTIONS` is on for the public: **Liability**, and
  **Governing law** (which names no state yet). Several US states have their own rules
  for automatic renewals; ask about those too.
- **Sales tax.** Collected and filed by Stripe through Managed Payments (step 9.8); it is
  added on top of the price at checkout. Tell your accountant that Link is the seller of
  record for website sales.
- **Stripe's own trial-reminder email.** Off by choice (step 9.6). You can turn it on
  as well, but for a 7-day trial it arrives at sign-up, not before the charge.
- **Card disputes.** With Managed Payments, Link handles a chargeback as the seller.
  Nothing in VantraRun reacts to the dispute itself; if it ends in a full refund, the
  account loses access through the usual refund notice.

For payments in the iPhone app (step 10):

- **In-app prices.** Proposed $5.99 a month and $59.99 a year (website: $4.99 and $49.99). They exist only in App Store Connect; the app shows whatever Apple returns, so changing them later needs no build.
- **Small Business Program.** 15% instead of 30% for developers under USD 1 million a year; it starts 15 days after the end of the fiscal month of approval.
- **Apple's Billing Grace Period.** Recommended on, at 3 days, so Apple's rule and ours agree. Off: a failed renewal still gets our 3 days. 16 or 28 days: access follows Apple's longer period.
- **Android.** The design leaves Android in-app billing out. In this plan the Android app shows the website button and the invite code. That is right for a build shared as a file; before any Google Play listing, Play's own payment rules must be read and the button may have to go. Say if Android should stay invite-only instead.
- **Where the acceptance test runs.** The hosted site with `SUBSCRIPTIONS=on` for the test window (opens sign-up), or a second Render service used only for testing (about $13 a month).
- **App Review and sandbox purchases.** Recommended: reviewers use the demo account, which is on the sandbox list. If a reviewer makes their own account their purchase will not open it; the alternative is to accept every sandbox purchase on the live site during review, which also lets any TestFlight tester in for free for that time.
- **Legal review** of the two added Terms sentences and the added privacy sentences, with the rest of those pages.
- **Apple's root certificate.** The server trusts one certificate for Apple's signatures,
  `server/src/billing/apple/AppleRootCA-G3.pem`, whose SHA-256 fingerprint is
  `63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79`.
  Apple's certificate authority page (apple.com/certificateauthority) prints no
  fingerprint; it links the file `AppleRootCA-G3.cer`. To check: download that file from
  Apple's page and compare its SHA-256 with the value above (in PowerShell,
  `Get-FileHash AppleRootCA-G3.cer -Algorithm SHA256`; the same digits, without the
  colons). This was done once already, on 2026-12-06, and it matched. Nothing to do unless
  the committed file is ever changed.

## After each step, what to check

| After | Check |
| --- | --- |
| 3 | `https://<site>/api/health` shows `{"ok":true}` |
| 4 | a test sign-up receives its 6-digit email |
| 5 / 6 | the app opens, signs in, and "Start a run" appears; then the phone test list on the build board |
| 7 | the map appears in "Free run with map" on Android |
| 9 | `requestInfo` shows your own address as `client_ip`; the service log shows `[billing] Stripe keys are for TEST mode.` (or `LIVE mode.`); after `SUBSCRIPTIONS=on`, `<site>/api/auth/options` shows `"subscriptions":true`; after a test purchase, Stripe shows the webhook delivery as succeeded |
| 10 | the service log shows `[billing] Apple in-app purchase keys are set for com.vantrarun.app. Sandbox purchases are accepted for <n> account(s).`; on the website, Settings, Who has access, `Send a test notice from Apple` shows `Apple accepted the request.` for Sandbox and for Production, and within a minute `last test notice received` with a time on **both** lines (Production proves `APPLE_APP_ID` is the app's real Apple ID) |
| 5 / 6, with the site deployed | a friend's invite link tapped in Messages or Notes opens the app on the Friends screen and says whose request was sent (Android: only after `ANDROID_CERT_SHA256` is set and the app reinstalled) |
