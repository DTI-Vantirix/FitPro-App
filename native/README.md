# Native shell (Expo)

The Expo / Expo Router app, VantraRun (`com.vantrarun.app`), lives in this folder.
It is the run coach: sign-up, first-time zone setup, starting a run, the live run screen and
the post-run summary, plus the earlier read-only health import. It keeps its
own `package.json` and is not part of the npm workspaces, because Expo manages its own
dependency versions. Notes from the shell's earlier Base44 steps are in
[SHELL_NOTES.md](SHELL_NOTES.md); the install commands in it are out of date.

## Running it

```
cd native
npm install
cp .env.example .env      # then set EXPO_PUBLIC_API_URL
npm run check             # type check + boundary check + every scripts/test-*.mjs
npx expo start
```

`check:boundaries` fails if anything in the shell imports from outside `native/`
(so nothing from `../server` or `../web`) or still names a Base44 URL, and it holds the
run experience to its rules (runs go through `ingestActivity` only, the run logic stays
free of React and Expo, automatic health import stays off). `npm test` runs every
`scripts/test-*.mjs`; `npm run test:run` runs only the run-coach ones. A single file is
run directly, e.g. `node scripts/test-run-cues.mjs`.

The run screens need native modules (background location, Bluetooth, maps, notifications),
so they do not work in Expo Go: build a development client (`eas build --profile development`).

## What changed from the Base44 shell

Only the backend address and sign-in. Request and response bodies are unchanged.

| Before (Base44) | Now |
| --- | --- |
| `https://fitpro-route-flow.base44.app/functions/ingestActivity` | `${EXPO_PUBLIC_API_URL}/api/functions/ingestActivity` |
| `.../functions/inviteAccess` | `${EXPO_PUBLIC_API_URL}/api/functions/inviteAccess` |
| Base44 user session | `POST /api/auth/login` → `access_token`, sent as `Authorization: Bearer ...` |

In development `EXPO_PUBLIC_API_URL` is `http://<your computer's LAN IP>:4000`
(find it with `hostname -I` in WSL, or `ipconfig` on Windows). From WSL you may need
to forward the port to Windows so the phone can reach it.

Full details: [../docs/native-contract.md](../docs/native-contract.md).

## The run experience (Stage 1B)

| Where | What |
| --- | --- |
| `src/run/*.ts` | The run itself, as plain TypeScript with no React or Expo imports: zones and in-zone status (`zones`), GPS filtering, distance, splits and live pace (`tracker`, `geo`), when to cue (`cues`), turns and off-route (`directions`), the state machine that ties them together (`engine`), the summary and upload body (`payload`), the offline upload queue (`queue`), Bluetooth heart-rate decoding (`hr-parse`) and the controller that drives a run (`controller`). Each has a `scripts/test-run-*.mjs`. |
| `src/run/api.ts` | Every HTTP call the run experience makes. |
| `src/run/device/` | The only files that touch the phone: background GPS, Bluetooth, speech/vibration/notifications, run files on disk. |
| `src/run/runtime.ts`, `use-run.tsx` | The single run controller wired to the device, and the React hooks screens use. |
| `app/signup.tsx`, `setup.tsx`, `home.tsx`, `settings.tsx`, `run-start.tsx`, `run-live.tsx`, `run-summary.tsx` | Screens. Files in `app/` stay flat. |

How a run is kept safe: the run in progress is checkpointed to the phone every 15 seconds;
a finished run is written to the phone before any upload is tried; uploads go through
`ingestActivity` with `source: "fitpro"` and an `external_id` created when the run started,
so a retry updates the same run; nothing but the server accepting a run (or the owner
deleting their account) removes it from the phone.

Cue timing and GPS thresholds are constants at the top of `cues.ts`, `tracker.ts` and
`directions.ts`, and are listed in `docs/superpowers/plans/2026-11-25-stage1b-native-run-experience.md`.

Not built yet: Apple Watch heart rate (Stage 2), sharing to the feed (Stage 3), editing
zones and building routes in the app (Stage 4).
On Android the map needs a Google Maps key at build time (Stage 1C); until
`android.config.googleMaps.apiKey` is set the map is replaced by a notice and never created.

## Builds (Stage 1C)

`eas.json` has three profiles: `development` (dev client, talks to the API in `.env`),
`preview` (an installable Android APK / internal iOS build against the hosted API) and
`production` (store builds; build numbers are counted by EAS). The hosted API address
is in `eas.json`. `app.config.js` adds the Android Google Maps key from the
`GOOGLE_MAPS_ANDROID_KEY` build variable, so no key is in the repository.

## Subscriptions in the app (Apple in-app purchase)

| Where | What |
| --- | --- |
| `src/billing/store.ts` | The one door to the App Store: a small interface. `expo-iap-store.ts` is the real one (StoreKit 2 through `expo-iap`, pinned at exactly 6.7.2, and the only file that imports it); `fake-store.ts` is for tests. |
| `src/billing/products.ts` | The two product ids. No price is anywhere in the app: Apple's is whatever Apple returns, the website's comes from the server. |
| `src/billing/flow.ts` | From a purchase to an open account, as plain TypeScript: the signed transaction goes to the server (`subscription` → `apple_claim`), and Apple is told the purchase was delivered only after the server has answered. |
| `src/billing/paywall-model.ts`, `subscription-model.ts` | What the paywall and the Settings panel offer and say, as plain rules. |
| `src/billing/use-billing.tsx`, `ui/` | The React side and the two screens' parts. `app/invite.tsx` shows the paywall where the server sells subscriptions and the invite screen where it does not. |
| `src/access/no-access.ts`, `access-cache.ts` | How the app learns access was lost while it is open, and how long a phone with no signal stays usable. |

Each has a `scripts/test-billing-*.mjs` (or `test-access-gate.mjs`).

**Testing a purchase needs a development build on a real iPhone.** Expo Go and the iOS
simulator cannot buy. From `native/`:

1. Register the phone once: `npx eas-cli device:create`.
2. Build: `npx eas-cli build --platform ios --profile development`, and install it from the link EAS gives.
3. On the computer, in `server/.env` (never committed): `SUBSCRIPTIONS=on`, the three
   `APPLE_IAP_*` values and `APPLE_SANDBOX_EMAILS=*` (honoured outside production only).
   Start the API and `npx expo start --dev-client`, with `EXPO_PUBLIC_API_URL` in
   `native/.env` pointing at the computer.
4. On the phone: Settings, Developer, Sandbox Apple Account, sign in with the sandbox
   account from App Store Connect. Purchases then cost nothing and renew every few minutes.
5. Apple's notices need a public https address; a temporary tunnel to port 4000, entered
   in App Store Connect as the **Sandbox Server URL** only. Most of the test list works
   without it, because the app hands the purchase over itself and the status check asks Apple.

In a development build the developer screen (Settings, Connection test) has
`Request a refund (sandbox)`, which opens Apple's refund sheet. The owner's set-up steps
at Apple and the full test list are in
[../docs/launch-checklist.md](../docs/launch-checklist.md), step 10.

Crashes are reported to the FitPro API only (`src/diagnostics/`, `POST /api/client-errors`);
there is no monitoring SDK. The commands and the account steps are in
[../docs/launch-checklist.md](../docs/launch-checklist.md).
