// A stand-in for Apple: the same methods as src/billing/apple/client.js, kept in memory,
// plus the signing Apple does. The API tests and the browser tests' second server pass it
// to createApp, so nothing in a test run reaches Apple.
//
// What Apple signs (transactions, renewal info, notifications) is signed here under a
// certificate chain made when this file loads: a root, an intermediate and a leaf, with
// Apple's two marker extensions. `node:crypto` cannot issue certificates, so the small
// DER writer below is test code we own; a test parses every certificate it makes.
// Objects have the field names of Apple's JWSTransactionDecodedPayload and
// JWSRenewalInfoDecodedPayload where our code reads them.
import crypto from 'node:crypto';
import { AppleError } from '../src/billing/apple/client.js';

// ---------------------------------------------------------------- DER, just enough for a certificate
const lengthOf = (n) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), lengthOf(body.length), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
const oid = (hex) => tlv(0x06, Buffer.from(hex, 'hex'));
const integer = (bytes) => tlv(0x02, bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
const utf8 = (text) => tlv(0x0c, Buffer.from(text, 'utf8'));
const boolean = (value) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const octets = (bytes) => tlv(0x04, bytes);
const bits = (bytes) => tlv(0x03, Buffer.from([0]), bytes);
const two = (n) => String(n).padStart(2, '0');
// UTCTime: good for years before 2050, which is plenty for a test.
const utcTime = (date) =>
  tlv(0x17, Buffer.from(`${two(date.getUTCFullYear() % 100)}${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`, 'ascii'));

const OID_COMMON_NAME = '550403';
const OID_ECDSA_SHA256 = '2a8648ce3d040302';
const OID_BASIC_CONSTRAINTS = '551d13';
// Apple's markers: 1.2.840.113635.100.6.11.1 on the leaf, 1.2.840.113635.100.6.2.1 on the intermediate.
export const OID_APPLE_LEAF = '2a864886f76364060b01';
export const OID_APPLE_INTERMEDIATE = '2a864886f76364060201';

const name = (commonName) => seq(set(seq(oid(OID_COMMON_NAME), utf8(commonName))));
const signatureAlgorithm = () => seq(oid(OID_ECDSA_SHA256));
const extension = (id, value, critical = false) => seq(oid(id), ...(critical ? [boolean(true)] : []), octets(value));

const DAY_MS = 24 * 60 * 60 * 1000;
const newKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

/** One X.509 v3 certificate, as DER. `ca`: null leaves basicConstraints out. */
function certificate({ subject, issuer, publicKey, signingKey, ca = null, marker = null, from = new Date(Date.now() - 3650 * DAY_MS), to = new Date(Date.now() + 3650 * DAY_MS) }) {
  const serial = crypto.randomBytes(8);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const extensions = [];
  if (ca !== null) extensions.push(extension(OID_BASIC_CONSTRAINTS, ca ? seq(boolean(true)) : seq(), true));
  if (marker) extensions.push(extension(marker, tlv(0x05)));
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))), // version 3
    integer(serial),
    signatureAlgorithm(),
    name(issuer),
    seq(utcTime(from), utcTime(to)),
    name(subject),
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(...extensions))
  );
  return seq(tbs, signatureAlgorithm(), bits(crypto.sign('sha256', tbs, signingKey)));
}

const pemOf = (der) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;

/** A root, an intermediate under it and a leaf under that, each with its key. */
function makeAuthority(label) {
  const root = newKey();
  const rootDer = certificate({ subject: `${label} Root`, issuer: `${label} Root`, publicKey: root.publicKey, signingKey: root.privateKey, ca: true });
  const intermediate = newKey();
  const intermediateDer = certificate({ subject: `${label} Intermediate`, issuer: `${label} Root`, publicKey: intermediate.publicKey, signingKey: root.privateKey, ca: true, marker: OID_APPLE_INTERMEDIATE });
  const leaf = newKey();
  const leafDer = certificate({ subject: `${label} Leaf`, issuer: `${label} Intermediate`, publicKey: leaf.publicKey, signingKey: intermediate.privateKey, ca: false, marker: OID_APPLE_LEAF });
  return { label, root, rootDer, intermediate, intermediateDer, leaf, leafDer };
}

const trusted = makeAuthority('Fake Apple');
const stranger = makeAuthority('Somebody Else');

// Variations on the trusted chain, each wrong in exactly one way.
function variation({ leafFrom, leafTo, leafMarker = OID_APPLE_LEAF, leafSigner = null, intermediateCa = true }) {
  let { intermediate, intermediateDer } = trusted;
  if (!intermediateCa) {
    intermediate = newKey();
    intermediateDer = certificate({ subject: 'Fake Apple Not A CA', issuer: 'Fake Apple Root', publicKey: intermediate.publicKey, signingKey: trusted.root.privateKey, ca: false, marker: OID_APPLE_INTERMEDIATE });
  }
  const leaf = newKey();
  const leafDer = certificate({
    subject: 'Fake Apple Leaf',
    issuer: 'Fake Apple Intermediate',
    publicKey: leaf.publicKey,
    signingKey: leafSigner || intermediate.privateKey,
    ca: false,
    marker: leafMarker,
    ...(leafFrom ? { from: leafFrom, to: leafTo } : {}),
  });
  return { leaf, x5c: [leafDer, intermediateDer, trusted.rootDer] };
}

// A second intermediate under the trusted root: a leaf it issued does not belong to the chain that is sent.
const otherIntermediate = newKey();

const CHAINS = {
  ok: { leaf: trusted.leaf, x5c: [trusted.leafDer, trusted.intermediateDer, trusted.rootDer] },
  'other-root': { leaf: stranger.leaf, x5c: [stranger.leafDer, stranger.intermediateDer, stranger.rootDer] },
  'expired-leaf': variation({ leafFrom: new Date(Date.now() - 800 * DAY_MS), leafTo: new Date(Date.now() - 400 * DAY_MS) }),
  'no-marker': variation({ leafMarker: null }),
  'leaf-not-from-intermediate': variation({ leafSigner: otherIntermediate.privateKey }),
  'intermediate-not-ca': variation({ intermediateCa: false }),
};

/** Every certificate this file made, for the test that parses them. */
export const FAKE_CERTIFICATES = Object.fromEntries(Object.entries(CHAINS).map(([key, chain]) => [key, chain.x5c]));

const b64url = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/**
 * A compact JWS as Apple makes them: ES256, the chain in `x5c`. `chain` picks one of the
 * chains above; `alg` and `certificates` (how many of the chain to send, or a list to
 * send instead) are there to make tokens that must be refused.
 */
export function signWith({ chain = 'ok', alg = 'ES256', certificates = null } = {}, payload) {
  const picked = CHAINS[chain];
  if (!picked) throw new Error(`no fake chain "${chain}"`);
  let x5c = picked.x5c;
  if (typeof certificates === 'number') x5c = [...x5c, ...x5c].slice(0, certificates);
  else if (Array.isArray(certificates)) x5c = certificates;
  const header = b64url({ alg, x5c: x5c.map((der) => der.toString('base64')) });
  const body = b64url(payload);
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${body}`), { key: picked.leaf.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${body}.${signature.toString('base64url')}`;
}

/** Apple settings for tests: throwaway keys and the fake root, never real ones. */
export const TEST_APPLE = {
  issuerId: '57246542-96fe-1a63-e053-0824d011072a',
  keyId: 'FAKEKEY123',
  privateKey: newKey().privateKey.export({ type: 'pkcs8', format: 'pem' }),
  bundleId: 'com.vantrarun.app',
  appAppleId: '6840079015',
  sandboxEmails: [],
  sandboxEveryone: false,
  roots: [pemOf(trusted.rootDer)],
  ready: true,
};

const PRODUCTS = { monthly: 'com.vantrarun.app.monthly', annual: 'com.vantrarun.app.annual' };
const PERIOD_DAYS = { monthly: 30, annual: 365 };
const TRIAL_DAYS = 7;
const planOfProduct = (productId) => (productId === PRODUCTS.annual ? 'annual' : 'monthly');

export function createFakeApple({ bundleId = TEST_APPLE.bundleId, appAppleId = TEST_APPLE.appAppleId, historyPageSize = 2 } = {}) {
  const state = {
    subscriptions: new Map(), // original transaction id -> { originalTransactionId, environment, status, transaction, renewal }
    notifications: [], // every notice made, as Apple's history holds them: { environment, at, signedPayload }
  };
  const calls = [];
  const failing = new Map();
  const holds = new Map();
  let seq = 0;
  const nextTransactionId = () => `2000000${String(Date.now()).slice(-6)}${String((seq += 1)).padStart(4, '0')}${crypto.randomInt(100, 999)}`;

  // Records the call, waits if a test is holding the method, then fails it if a test asked for that.
  async function enter(method, args) {
    calls.push({ method, args });
    if (holds.has(method)) await holds.get(method).promise;
    const left = failing.get(method);
    if (left && left.times > 0) {
      left.times -= 1;
      throw new AppleError(left.status, `Could not reach Apple (fake) for ${method}.`, { code: left.code });
    }
  }

  const need = (id) => {
    const sub = state.subscriptions.get(id);
    if (!sub) throw new Error(`no fake Apple subscription ${id}`);
    return sub;
  };
  const stamp = (payload) => ({ ...payload, signedDate: Date.now() });
  const signedTransaction = (id) => signWith({}, stamp(need(id).transaction));
  const signedRenewal = (id) => signWith({}, stamp(need(id).renewal));

  // Merges a patch into an object; a value of null removes the field, as Apple leaves fields out.
  const merge = (target, patch = {}) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined) delete target[key];
      else target[key] = value;
    }
  };

  const api = {
    async getSubscriptionStatuses(transactionId, environment) {
      await enter('getSubscriptionStatuses', { transactionId, environment });
      const sub = state.subscriptions.get(String(transactionId));
      // Apple answers "not found" for an id that belongs to the other environment.
      if (!sub || sub.environment !== environment) return { environment, bundleId, items: [] };
      return {
        environment,
        bundleId,
        items: [
          {
            originalTransactionId: sub.originalTransactionId,
            status: sub.status,
            signedTransactionInfo: signedTransaction(sub.originalTransactionId),
            signedRenewalInfo: signedRenewal(sub.originalTransactionId),
          },
        ],
      };
    },

    async getNotificationHistory({ environment, startDate, endDate, paginationToken = null }) {
      await enter('getNotificationHistory', { environment, startDate, endDate, paginationToken });
      const all = state.notifications.filter((n) => n.environment === environment && n.at >= startDate && n.at <= endDate);
      const start = paginationToken ? Number(paginationToken) : 0;
      const page = all.slice(start, start + historyPageSize);
      const next = start + historyPageSize < all.length ? String(start + historyPageSize) : null;
      return { signedPayloads: page.map((n) => n.signedPayload), next };
    },

    async requestTestNotification(environment) {
      await enter('requestTestNotification', { environment });
      return { token: `fake-test-notification-${crypto.randomBytes(6).toString('hex')}_${environment}` };
    },
  };

  /** What Apple would put in a notification about this subscription now (not yet signed). */
  function notificationPayload(type, subtype, id, { uuid, environment } = {}) {
    const sub = id ? need(id) : null;
    // A notice about no subscription (TEST) still says which app and environment it is for,
    // when an environment is given, as Apple's own test notice does.
    const about = !sub && environment
      ? { data: { ...(environment === 'Production' ? { appAppleId: Number(appAppleId) } : {}), bundleId, environment } }
      : {};
    return {
      notificationType: type,
      ...(subtype ? { subtype } : {}),
      notificationUUID: uuid || crypto.randomUUID(),
      version: '2.0',
      signedDate: Date.now(),
      ...(sub
        ? {
            data: {
              appAppleId: Number(appAppleId),
              bundleId,
              bundleVersion: '1',
              environment: sub.environment,
              status: sub.status,
              signedTransactionInfo: signedTransaction(id),
              signedRenewalInfo: signedRenewal(id),
            },
          }
        : about),
    };
  }

  return {
    ...api,
    calls,
    state,
    signWith,

    /**
     * A purchase in the app. `token` is the appAccountToken the app sent (the account's id);
     * leave it out for a purchase made outside the app. Returns the id and the signed
     * transaction the app would hand to our server.
     */
    buy({ token = null, plan = 'monthly', trial = true, environment = 'Production', ownership = 'PURCHASED' } = {}) {
      const originalTransactionId = nextTransactionId();
      const now = Date.now();
      const transaction = {
        transactionId: originalTransactionId,
        originalTransactionId,
        webOrderLineItemId: nextTransactionId(),
        bundleId,
        productId: PRODUCTS[plan],
        subscriptionGroupIdentifier: '21500001',
        purchaseDate: now,
        originalPurchaseDate: now,
        expiresDate: now + (trial ? TRIAL_DAYS : PERIOD_DAYS[plan]) * DAY_MS,
        quantity: 1,
        type: 'Auto-Renewable Subscription',
        inAppOwnershipType: ownership,
        environment,
        storefront: 'USA',
        transactionReason: 'PURCHASE',
        ...(token ? { appAccountToken: token } : {}),
        ...(trial ? { offerType: 1, offerDiscountType: 'FREE_TRIAL' } : {}),
      };
      const renewal = {
        originalTransactionId,
        autoRenewProductId: PRODUCTS[plan],
        productId: PRODUCTS[plan],
        autoRenewStatus: 1,
        environment,
        ...(token ? { appAccountToken: token } : {}),
      };
      state.subscriptions.set(originalTransactionId, { originalTransactionId, environment, status: 1, transaction, renewal });
      return { originalTransactionId, jws: signedTransaction(originalTransactionId) };
    },

    /** Changes a subscription as Apple would have: `{ status, transaction: {...}, renewal: {...} }`. A null field is removed. */
    set(originalTransactionId, patch = {}) {
      const sub = need(originalTransactionId);
      if (patch.status !== undefined) sub.status = patch.status;
      merge(sub.transaction, patch.transaction);
      merge(sub.renewal, patch.renewal);
      return JSON.parse(JSON.stringify(sub));
    },

    /** The next period was paid for: a new transaction under the same original id, with no offer. */
    renew(originalTransactionId) {
      const sub = need(originalTransactionId);
      const now = Date.now();
      const from = Math.max(now, sub.transaction.expiresDate || now);
      sub.status = 1;
      merge(sub.transaction, {
        transactionId: nextTransactionId(),
        purchaseDate: now,
        expiresDate: from + PERIOD_DAYS[planOfProduct(sub.transaction.productId)] * DAY_MS,
        offerType: null,
        offerDiscountType: null,
        revocationDate: null,
        revocationReason: null,
        transactionReason: 'RENEWAL',
      });
      merge(sub.renewal, { autoRenewStatus: 1, gracePeriodExpiresDate: null, isInBillingRetryPeriod: null });
      return JSON.parse(JSON.stringify(sub));
    },

    /** Apple gave the money back. */
    refund(originalTransactionId) {
      const sub = need(originalTransactionId);
      sub.status = 5;
      merge(sub.transaction, { revocationDate: Date.now(), revocationReason: 0 });
      return JSON.parse(JSON.stringify(sub));
    },

    signedTransaction,
    signedRenewal,
    /** A copy of the subscription's current transaction payload, to change and sign with `signWith`. */
    transactionOf: (id) => stamp(JSON.parse(JSON.stringify(need(id).transaction))),
    notificationPayload,

    /**
     * A notification as Apple posts it: `{ body }` is the JSON text to send. It is also kept
     * in the fake's history, as Apple keeps every notice it made. With no id it is a notice
     * about no subscription (TEST).
     */
    notification(type, subtype, id, { uuid, environment } = {}) {
      const payload = notificationPayload(type, subtype, id, { uuid, environment });
      const signedPayload = signWith({}, payload);
      state.notifications.push({ environment: environment || (id ? need(id).environment : 'Sandbox'), at: payload.signedDate, signedPayload, uuid: payload.notificationUUID });
      return { body: JSON.stringify({ signedPayload }), uuid: payload.notificationUUID, signedPayload };
    },

    /** Makes the next call (or the next `times` calls) to a method fail: unreachable by default, or with a status and Apple's error code. */
    failNext(methodName, times = 1, { status = 0, code = null } = {}) {
      failing.set(methodName, { times, status, code });
    },

    /** Makes every call to a method wait, as when Apple is slow, until the returned function is called. */
    hold(methodName) {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      holds.set(methodName, { promise });
      return () => {
        holds.delete(methodName);
        release();
      };
    },

    callsTo: (methodName) => calls.filter((c) => c.method === methodName),
  };
}
