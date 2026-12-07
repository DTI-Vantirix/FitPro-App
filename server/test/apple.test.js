// The parts of Apple in-app purchase that need no database: settings, checking what
// Apple signs, the App Store Server API client and the mapping to an entitlement row.
// Nothing here reaches the network; keys and certificates are made inside the tests.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { planForProduct, APPLE_PRODUCTS, APPLE_SUBSCRIPTION_GROUP } from '../src/billing/plans.js';
import { APPLE_ROOT_G3_SHA256, SERVER_ROOT, loadConfig } from '../src/config.js';

const p256Pem = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const KEYS = { APPLE_IAP_ISSUER_ID: '11111111-2222-3333-4444-555555555555', APPLE_IAP_KEY_ID: 'ABC123DEFG', APPLE_IAP_PRIVATE_KEY: p256Pem() };

describe('Apple settings', () => {
  test('with no Apple settings the server is simply not selling in the app', () => {
    for (const env of [{ NODE_ENV: 'test' }, { NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40) }, { NODE_ENV: 'test', SUBSCRIPTIONS: 'on' }]) {
      const config = loadConfig(env);
      assert.equal(config.apple.ready, false);
      assert.equal(config.sellingInApp, false);
      assert.equal(config.apple.bundleId, 'com.vantrarun.app');
      assert.equal(config.apple.appAppleId, '6840079015');
      assert.deepEqual(config.apple.sandboxEmails, []);
      assert.equal(config.apple.sandboxEveryone, false);
    }
  });

  test('two of the three settings is not ready', () => {
    for (const missing of Object.keys(KEYS)) {
      const env = { NODE_ENV: 'test', SUBSCRIPTIONS: 'on', ...KEYS, [missing]: '' };
      const config = loadConfig(env);
      assert.equal(config.apple.ready, false, `without ${missing}`);
      assert.equal(config.sellingInApp, false);
    }
  });

  test('a private key that is not a P-256 key is not ready', () => {
    const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    for (const key of [p384, rsa, 'not a key at all', '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----']) {
      assert.equal(loadConfig({ NODE_ENV: 'test', SUBSCRIPTIONS: 'on', ...KEYS, APPLE_IAP_PRIVATE_KEY: key }).apple.ready, false);
    }
  });

  test('all three with the switch on means the app may sell; without the switch the keys still count', () => {
    const on = loadConfig({ NODE_ENV: 'test', SUBSCRIPTIONS: 'on', ...KEYS });
    assert.equal(on.apple.ready, true);
    assert.equal(on.sellingInApp, true);
    assert.equal(on.selling, false, 'selling on the website is a separate matter (Stripe)');
    const off = loadConfig({ NODE_ENV: 'test', ...KEYS });
    assert.equal(off.apple.ready, true);
    assert.equal(off.sellingInApp, false);
  });

  test('a key pasted on one line with \\n in it is read', () => {
    const oneLine = KEYS.APPLE_IAP_PRIVATE_KEY.trim().replace(/\r?\n/g, '\\n');
    assert.equal(loadConfig({ NODE_ENV: 'test', ...KEYS, APPLE_IAP_PRIVATE_KEY: oneLine }).apple.ready, true);
  });

  test('the sandbox list is trimmed and lower-cased; a star means everyone, but never in production', () => {
    assert.deepEqual(loadConfig({ NODE_ENV: 'test', APPLE_SANDBOX_EMAILS: ' A@x.com, b@x.com ' }).apple.sandboxEmails, ['a@x.com', 'b@x.com']);
    const star = loadConfig({ NODE_ENV: 'test', APPLE_SANDBOX_EMAILS: '*' });
    assert.equal(star.apple.sandboxEveryone, true);
    assert.deepEqual(star.apple.sandboxEmails, []);
    const production = loadConfig({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40), APPLE_SANDBOX_EMAILS: '*, c@x.com' });
    assert.equal(production.apple.sandboxEveryone, false);
    assert.deepEqual(production.apple.sandboxEmails, ['c@x.com']);
  });

  test('the committed root is Apple Root CA - G3', () => {
    const pem = fs.readFileSync(path.join(SERVER_ROOT, 'src/billing/apple/AppleRootCA-G3.pem'), 'utf8');
    const root = new crypto.X509Certificate(pem);
    assert.equal(root.fingerprint256, APPLE_ROOT_G3_SHA256);
    assert.equal(APPLE_ROOT_G3_SHA256, '63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79');
    assert.match(root.subject, /Apple Root CA - G3/);
    const config = loadConfig({ NODE_ENV: 'test' });
    assert.equal(config.apple.roots.length, 1);
    assert.equal(new crypto.X509Certificate(config.apple.roots[0]).fingerprint256, APPLE_ROOT_G3_SHA256);
    // The trusted root cannot be replaced from the environment.
    assert.deepEqual(loadConfig({ NODE_ENV: 'test', APPLE_ROOTS: 'x', APPLE_ROOT: 'x', APPLE_ROOT_CA: 'x' }).apple.roots, config.apple.roots);
  });

  test('planForProduct maps the two product ids and nothing else', () => {
    assert.deepEqual(APPLE_PRODUCTS, { monthly: 'com.vantrarun.app.monthly', annual: 'com.vantrarun.app.annual' });
    assert.equal(APPLE_SUBSCRIPTION_GROUP, 'VantraRun');
    assert.equal(planForProduct('com.vantrarun.app.monthly'), 'monthly');
    assert.equal(planForProduct('com.vantrarun.app.annual'), 'annual');
    for (const other of ['com.vantrarun.app.weekly', 'monthly', '', null, undefined, 42]) assert.equal(planForProduct(other), null);
  });
});

// ---------------------------------------------------------------- what Apple signs
const { AppleJwsError, checkNotification, checkTransaction, verifyAppleJws } = await import('../src/billing/apple/jws.js');
const { FAKE_CERTIFICATES, TEST_APPLE, createFakeApple, signWith } = await import('./apple-fake.js');

const CONFIG = { apple: TEST_APPLE };
const ROOTS = { roots: TEST_APPLE.roots };
const reasonOf = (work) => {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof AppleJwsError, `expected an AppleJwsError, got ${error}`);
    return error.reason;
  }
  return 'accepted';
};

describe('checking what Apple signs', () => {
  const fake = createFakeApple();
  const bought = fake.buy({ token: crypto.randomUUID() });

  test("the fake's certificates parse and chain", () => {
    for (const [name, chain] of Object.entries(FAKE_CERTIFICATES)) {
      const [leaf, intermediate, root] = chain.map((der) => new crypto.X509Certificate(der));
      assert.equal(root.verify(root.publicKey), true, `${name}: the root signs itself`);
      assert.equal(intermediate.verify(root.publicKey), true, `${name}: the root signed the intermediate`);
      assert.equal(root.ca, true);
      assert.equal(leaf.ca, false);
      assert.match(leaf.subject, /Leaf/);
      if (name !== 'leaf-not-from-intermediate') assert.equal(leaf.verify(intermediate.publicKey), true, `${name}: the intermediate signed the leaf`);
      else assert.equal(leaf.verify(intermediate.publicKey), false);
      assert.equal(intermediate.ca, name !== 'intermediate-not-ca');
    }
    assert.match(new crypto.X509Certificate(TEST_APPLE.roots[0]).subject, /Fake Apple Root/);
  });

  test('a transaction signed under the trusted root is accepted and its payload returned', () => {
    const payload = verifyAppleJws(bought.jws, ROOTS);
    assert.equal(payload.originalTransactionId, bought.originalTransactionId);
    assert.equal(payload.bundleId, 'com.vantrarun.app');
    assert.deepEqual(checkTransaction(payload, CONFIG), { originalTransactionId: bought.originalTransactionId, environment: 'Production' });
  });

  test("a transaction not signed under Apple's root is refused", () => {
    const payload = fake.transactionOf(bought.originalTransactionId);
    assert.equal(reasonOf(() => verifyAppleJws(signWith({ chain: 'other-root' }, payload), ROOTS)), 'chain');
    // the right root in the token, but a leaf issued by another intermediate
    assert.equal(reasonOf(() => verifyAppleJws(signWith({ chain: 'leaf-not-from-intermediate' }, payload), ROOTS)), 'chain');
    // the token's own root is never trusted: with the real Apple root configured, the fake chain is refused
    assert.equal(reasonOf(() => verifyAppleJws(bought.jws, { roots: loadConfig({ NODE_ENV: 'test' }).apple.roots })), 'chain');
    assert.equal(reasonOf(() => verifyAppleJws(bought.jws, { roots: [] })), 'chain');
    assert.equal(reasonOf(() => verifyAppleJws(bought.jws)), 'chain');
  });

  test('a changed payload is refused', () => {
    const [header, payload, signature] = bought.jws.split('.');
    const at = Math.floor(payload.length / 2);
    const changed = payload.slice(0, at) + (payload[at] === 'A' ? 'B' : 'A') + payload.slice(at + 1);
    assert.equal(reasonOf(() => verifyAppleJws(`${header}.${changed}.${signature}`, ROOTS)), 'signature');
    // a payload swapped for another validly encoded one
    const other = Buffer.from(JSON.stringify({ ...fake.transactionOf(bought.originalTransactionId), appAccountToken: crypto.randomUUID() })).toString('base64url');
    assert.equal(reasonOf(() => verifyAppleJws(`${header}.${other}.${signature}`, ROOTS)), 'signature');
    // a signature that is not 64 bytes
    assert.equal(reasonOf(() => verifyAppleJws(`${header}.${payload}.${signature.slice(0, 40)}`, ROOTS)), 'signature');
  });

  test('alg none, HS256 and RS256 are refused', () => {
    const payload = fake.transactionOf(bought.originalTransactionId);
    for (const alg of ['none', 'HS256', 'RS256', 'es256', null]) {
      assert.equal(reasonOf(() => verifyAppleJws(signWith({ alg }, payload), ROOTS)), 'algorithm', String(alg));
    }
  });

  test('two certificates, or four, are refused', () => {
    const payload = fake.transactionOf(bought.originalTransactionId);
    for (const certificates of [0, 1, 2, 4]) {
      assert.equal(reasonOf(() => verifyAppleJws(signWith({ certificates }, payload), ROOTS)), 'chain', `${certificates} certificates`);
    }
    assert.equal(reasonOf(() => verifyAppleJws(signWith({ certificates: [Buffer.from('not a certificate'), Buffer.from('nor this'), Buffer.from('nor this')] }, payload), ROOTS)), 'chain');
  });

  test('a token over 32 KB is refused before it is parsed', () => {
    const big = signWith({}, { ...fake.transactionOf(bought.originalTransactionId), padding: 'x'.repeat(40000) });
    assert.equal(reasonOf(() => verifyAppleJws(big, ROOTS)), 'malformed');
    assert.equal(reasonOf(() => verifyAppleJws(big, { ...ROOTS, maxBytes: 200000 })), 'accepted', 'the limit is the caller\'s to raise');
    for (const junk of ['', 'a.b', 'a.b.c.d', '....', 42, null, undefined, {}, 'not-base64!.x.y']) {
      assert.equal(reasonOf(() => verifyAppleJws(junk, ROOTS)), 'malformed', String(junk));
    }
  });

  test('a leaf that had expired when the payload was signed is refused', () => {
    const payload = fake.transactionOf(bought.originalTransactionId);
    assert.equal(reasonOf(() => verifyAppleJws(signWith({ chain: 'expired-leaf' }, payload), ROOTS)), 'expired');
    // signed while that leaf was still good: accepted, as an old notice from Apple would be
    const then = Date.now() - 600 * 24 * 60 * 60 * 1000;
    assert.equal(reasonOf(() => verifyAppleJws(signWith({ chain: 'expired-leaf' }, { ...payload, signedDate: then }), ROOTS)), 'accepted');
    // a payload dated before the good chain existed
    assert.equal(reasonOf(() => verifyAppleJws(signWith({}, { ...payload, signedDate: Date.now() - 4000 * 24 * 60 * 60 * 1000 }), ROOTS)), 'expired');
  });

  test("a leaf without Apple's marker is refused", () => {
    assert.equal(reasonOf(() => verifyAppleJws(signWith({ chain: 'no-marker' }, fake.transactionOf(bought.originalTransactionId)), ROOTS)), 'chain');
  });

  test('an intermediate that is not a CA is refused', () => {
    assert.equal(reasonOf(() => verifyAppleJws(signWith({ chain: 'intermediate-not-ca' }, fake.transactionOf(bought.originalTransactionId)), ROOTS)), 'chain');
  });

  test('checkTransaction refuses another app, another kind of purchase and a bad original transaction id', () => {
    const good = fake.transactionOf(bought.originalTransactionId);
    assert.equal(reasonOf(() => checkTransaction(good, CONFIG)), 'accepted');
    const bad = [
      { bundleId: 'com.someone.else' },
      { type: 'Consumable' },
      { type: 'Non-Consumable' },
      { originalTransactionId: undefined },
      { originalTransactionId: 'abc123' },
      { originalTransactionId: 2000000123456789 },
      { originalTransactionId: '1'.repeat(33) },
      { originalTransactionId: '' },
      { environment: 'Xcode' },
      { environment: undefined },
    ];
    for (const change of bad) assert.equal(reasonOf(() => checkTransaction({ ...good, ...change }, CONFIG)), 'malformed', JSON.stringify(change));
    assert.equal(reasonOf(() => checkTransaction(null, CONFIG)), 'malformed');
    assert.equal(checkTransaction({ ...good, environment: 'Sandbox' }, CONFIG).environment, 'Sandbox');
  });

  test('checkNotification refuses another app, and in production another app id; a test notice is accepted', () => {
    const notice = fake.notificationPayload('DID_RENEW', null, bought.originalTransactionId);
    const read = checkNotification(notice, CONFIG);
    assert.deepEqual(
      { ...read, signedTransactionInfo: typeof read.signedTransactionInfo },
      { id: notice.notificationUUID, type: 'DID_RENEW', subtype: null, environment: 'Production', signedTransactionInfo: 'string' }
    );
    const withData = (change) => ({ ...notice, data: { ...notice.data, ...change } });
    assert.equal(reasonOf(() => checkNotification(withData({ bundleId: 'com.someone.else' }), CONFIG)), 'malformed');
    assert.equal(reasonOf(() => checkNotification(withData({ appAppleId: 1234567890 }), CONFIG)), 'malformed');
    assert.equal(reasonOf(() => checkNotification(withData({ appAppleId: undefined }), CONFIG)), 'malformed');
    assert.equal(reasonOf(() => checkNotification(withData({ environment: 'Xcode' }), CONFIG)), 'malformed');
    // the sandbox sends no app id
    assert.equal(reasonOf(() => checkNotification(withData({ environment: 'Sandbox', appAppleId: undefined }), CONFIG)), 'accepted');
    assert.equal(reasonOf(() => checkNotification({ ...notice, notificationUUID: undefined }, CONFIG)), 'malformed');
    assert.equal(reasonOf(() => checkNotification({ ...notice, notificationType: undefined }, CONFIG)), 'malformed');
    assert.equal(reasonOf(() => checkNotification(null, CONFIG)), 'malformed');

    const test = fake.notificationPayload('TEST', null, null);
    assert.equal(test.data, undefined);
    assert.deepEqual(checkNotification(test, CONFIG), { id: test.notificationUUID, type: 'TEST', subtype: null, environment: null, signedTransactionInfo: null });
    // a signed notice round-trips
    const { signedPayload } = fake.notification('SUBSCRIBED', 'INITIAL_BUY', bought.originalTransactionId);
    assert.equal(checkNotification(verifyAppleJws(signedPayload, { ...ROOTS, maxBytes: 262144 }), CONFIG).subtype, 'INITIAL_BUY');
  });
});

// ---------------------------------------------------------------- the App Store Server API client
const { APPLE_HOSTS, AppleError, apiToken, createApple } = await import('../src/billing/apple/client.js');

describe('the App Store Server API client', () => {
  const settings = () => ({ apple: { ...TEST_APPLE } });
  // A fetch that answers from a list and remembers what it was asked.
  const stubFetch = (...answers) => {
    const seen = [];
    const fetch = async (url, options = {}) => {
      seen.push({ url, options });
      const next = answers.shift() || { status: 200, body: {} };
      if (next.throws) throw next.throws;
      return {
        status: next.status,
        ok: next.status >= 200 && next.status < 300,
        headers: new Headers(next.headers || {}),
        text: async () => (next.body === undefined ? '' : typeof next.body === 'string' ? next.body : JSON.stringify(next.body)),
      };
    };
    return { fetch, seen };
  };
  const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

  test('the token is an ES256 JWT with the five claims, good for five minutes and reused for four', () => {
    const config = settings();
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    const token = apiToken(config, now);
    const [head, body, signature] = token.split('.');
    assert.deepEqual(decode(head), { alg: 'ES256', kid: TEST_APPLE.keyId, typ: 'JWT' });
    const claims = decode(body);
    assert.deepEqual(Object.keys(claims).sort(), ['aud', 'bid', 'exp', 'iat', 'iss']);
    assert.deepEqual(claims, { iss: TEST_APPLE.issuerId, iat: now / 1000, exp: now / 1000 + 300, aud: 'appstoreconnect-v1', bid: 'com.vantrarun.app' });
    assert.equal(claims.exp - claims.iat, 300);
    const publicKey = crypto.createPublicKey(TEST_APPLE.privateKey);
    const raw = Buffer.from(signature, 'base64url');
    assert.equal(raw.length, 64);
    assert.equal(crypto.verify('sha256', Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, raw), true);

    assert.equal(apiToken(config, now + 3 * 60 * 1000), token, 'reused within four minutes');
    const later = apiToken(config, now + 4 * 60 * 1000 + 1000);
    assert.notEqual(later, token, 'a new one after four');
    assert.equal(decode(later.split('.')[1]).iat, now / 1000 + 241);
  });

  test('getSubscriptionStatuses asks the right host with the bearer token and flattens the groups', async () => {
    const config = settings();
    const answer = {
      environment: 'Sandbox',
      bundleId: 'com.vantrarun.app',
      data: [
        { subscriptionGroupIdentifier: '1', lastTransactions: [{ originalTransactionId: '100', status: 1, signedTransactionInfo: 't1', signedRenewalInfo: 'r1' }] },
        { subscriptionGroupIdentifier: '2', lastTransactions: [{ originalTransactionId: '200', status: 2, signedTransactionInfo: 't2', signedRenewalInfo: 'r2' }, { originalTransactionId: '300', status: 5, signedTransactionInfo: 't3' }] },
      ],
    };
    const { fetch, seen } = stubFetch({ status: 200, body: answer }, { status: 200, body: { environment: 'Production', bundleId: 'com.vantrarun.app', data: [] } });
    const apple = createApple(config, { fetch });
    const sandbox = await apple.getSubscriptionStatuses('100', 'Sandbox');
    assert.deepEqual(sandbox, {
      environment: 'Sandbox',
      bundleId: 'com.vantrarun.app',
      items: [
        { originalTransactionId: '100', status: 1, signedTransactionInfo: 't1', signedRenewalInfo: 'r1' },
        { originalTransactionId: '200', status: 2, signedTransactionInfo: 't2', signedRenewalInfo: 'r2' },
        { originalTransactionId: '300', status: 5, signedTransactionInfo: 't3', signedRenewalInfo: null },
      ],
    });
    assert.deepEqual((await apple.getSubscriptionStatuses('100', 'Production')).items, []);
    assert.equal(seen[0].url, 'https://api.storekit-sandbox.apple.com/inApps/v1/subscriptions/100');
    assert.equal(seen[1].url, 'https://api.storekit.apple.com/inApps/v1/subscriptions/100');
    assert.deepEqual(APPLE_HOSTS, { Production: 'https://api.storekit.apple.com', Sandbox: 'https://api.storekit-sandbox.apple.com' });
    for (const { options } of seen) {
      assert.equal(options.method, 'GET');
      assert.match(options.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      assert.ok(options.signal, 'every call has a time limit');
    }
    await assert.rejects(apple.getSubscriptionStatuses('100', 'Xcode'), AppleError);
    assert.equal(seen.length, 2, 'an unknown environment never reaches the network');
  });

  test('a transaction Apple does not know is an empty answer; other failures are AppleErrors with no key in them', async () => {
    const config = settings();
    const { fetch } = stubFetch(
      { status: 404, body: { errorCode: 4040010, errorMessage: 'Transaction id not found.' } },
      { status: 500, body: { errorCode: 5000000, errorMessage: 'An unknown error occurred.' } },
      { status: 401, body: undefined },
      { status: 429, body: { errorCode: 4290000 }, headers: { 'Retry-After': String(Date.now() + 5000) } },
      { throws: Object.assign(new Error(`connect failed for key ${TEST_APPLE.privateKey}`), { name: 'TypeError' }) },
      { status: 404, body: { errorCode: 4040001 } }
    );
    const apple = createApple(config, { fetch });
    assert.deepEqual(await apple.getSubscriptionStatuses('999', 'Production'), { environment: 'Production', bundleId: 'com.vantrarun.app', items: [] });

    const failure = async () => {
      try {
        await apple.getSubscriptionStatuses('999', 'Production');
      } catch (error) {
        return error;
      }
      return null;
    };
    const keyBody = TEST_APPLE.privateKey.split('\n')[1];
    const noSecrets = (error) => {
      assert.ok(error instanceof AppleError);
      assert.ok(!error.message.includes(keyBody) && !error.message.includes('Bearer') && !/eyJ/.test(error.message), error.message);
    };
    const e500 = await failure();
    assert.deepEqual([e500.status, e500.code], [500, 5000000]);
    noSecrets(e500);
    const e401 = await failure();
    assert.deepEqual([e401.status, e401.code], [401, null]);
    noSecrets(e401);
    const e429 = await failure();
    assert.equal(e429.status, 429);
    assert.ok(e429.retryAfterMs > 0 && e429.retryAfterMs <= 5000, String(e429.retryAfterMs));
    const down = await failure();
    assert.equal(down.status, 0);
    noSecrets(down);
    const other404 = await failure();
    assert.deepEqual([other404.status, other404.code], [404, 4040001], 'only "transaction id not found" is an empty answer');
  });

  test('notification history and the test notice are POSTs with the dates Apple wants', async () => {
    const config = settings();
    const { fetch, seen } = stubFetch(
      { status: 200, body: { notificationHistory: [{ signedPayload: 'p1' }, { signedPayload: 'p2' }], hasMore: true, paginationToken: 'tok 2' } },
      { status: 200, body: { notificationHistory: [{ signedPayload: 'p3' }], hasMore: false } },
      { status: 200, body: { testNotificationToken: 'abc_123' } }
    );
    const apple = createApple(config, { fetch });
    assert.deepEqual(await apple.getNotificationHistory({ environment: 'Production', startDate: 1000, endDate: 2000 }), { signedPayloads: ['p1', 'p2'], next: 'tok 2' });
    assert.deepEqual(await apple.getNotificationHistory({ environment: 'Production', startDate: 1000, endDate: 2000, paginationToken: 'tok 2' }), { signedPayloads: ['p3'], next: null });
    assert.deepEqual(await apple.requestTestNotification('Sandbox'), { token: 'abc_123' });
    assert.equal(seen[0].url, 'https://api.storekit.apple.com/inApps/v1/notifications/history');
    assert.equal(seen[1].url, 'https://api.storekit.apple.com/inApps/v1/notifications/history?paginationToken=tok%202');
    assert.deepEqual(JSON.parse(seen[0].options.body), { startDate: 1000, endDate: 2000, onlyFailures: true });
    assert.equal(seen[2].url, 'https://api.storekit-sandbox.apple.com/inApps/v1/notifications/test');
    assert.equal(seen[2].options.method, 'POST');
  });

  test('the client refuses to call without keys', async () => {
    const { fetch, seen } = stubFetch();
    const apple = createApple(loadConfig({ NODE_ENV: 'test' }), { fetch });
    for (const call of [() => apple.getSubscriptionStatuses('1', 'Production'), () => apple.getNotificationHistory({ environment: 'Production', startDate: 1, endDate: 2 }), () => apple.requestTestNotification('Sandbox')]) {
      await assert.rejects(call(), (error) => error instanceof AppleError && error.status === 503);
    }
    assert.equal(seen.length, 0);
  });
});

// ---------------------------------------------------------------- Apple's answer -> our row
const { entitlementFromApple, sandboxAllowed } = await import('../src/billing/apple/sync.js');

describe("from Apple's answer to an entitlement row", () => {
  const NOW = new Date('2026-12-04T12:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;
  const at = (days) => NOW.getTime() + days * DAY;
  const isoAt = (days) => new Date(at(days)).toISOString();
  const quiet = { warn() {} };
  const TOKEN = '0b0e6c5e-93f4-4c58-9a0e-0d6f6f0a8a11';
  const transaction = (change = {}) => ({
    originalTransactionId: '2000000111222333',
    transactionId: '2000000111222333',
    bundleId: 'com.vantrarun.app',
    productId: 'com.vantrarun.app.monthly',
    purchaseDate: at(-2),
    expiresDate: at(28),
    type: 'Auto-Renewable Subscription',
    inAppOwnershipType: 'PURCHASED',
    environment: 'Production',
    appAccountToken: TOKEN,
    ...change,
  });
  const renewal = (change = {}) => ({ originalTransactionId: '2000000111222333', autoRenewStatus: 1, ...change });
  const map = (status, tx = {}, rn = {}) => entitlementFromApple({ status, transaction: transaction(tx), renewal: renewal(rn) }, NOW, quiet);
  const base = { external_id: '2000000111222333', plan: 'monthly', environment: 'Production', owner_token: TOKEN, cancel_at_period_end: false, trial_started_at: null, note: null };

  test('active', () => {
    assert.deepEqual(map(1), { ...base, status: 'active', expires_at: isoAt(28) });
    assert.equal(map(1, { productId: 'com.vantrarun.app.annual' }).plan, 'annual');
  });

  test('a trial is recognised only with both offer fields', () => {
    assert.deepEqual(map(1, { offerType: 1, offerDiscountType: 'FREE_TRIAL', expiresDate: at(5) }), {
      ...base, status: 'trial', expires_at: isoAt(5), trial_started_at: isoAt(-2),
    });
    assert.equal(map(1, { offerType: 1 }).status, 'active');
    assert.equal(map(1, { offerDiscountType: 'FREE_TRIAL' }).status, 'active');
    assert.equal(map(1, { offerType: 1, offerDiscountType: 'PAY_AS_YOU_GO' }).status, 'active');
    assert.equal(map(1, { offerType: 2, offerDiscountType: 'FREE_TRIAL' }).status, 'active');
    assert.equal(map(1, { offerType: 1 }).trial_started_at, null);
  });

  test('a cancelled trial keeps its access and says it will end', () => {
    const row = map(1, { offerType: 1, offerDiscountType: 'FREE_TRIAL', expiresDate: at(5) }, { autoRenewStatus: 0 });
    assert.deepEqual([row.status, row.cancel_at_period_end, row.expires_at], ['trial', true, isoAt(5)]);
    assert.equal(map(1, {}, { autoRenewStatus: 0 }).cancel_at_period_end, true);
    assert.equal(entitlementFromApple({ status: 1, transaction: transaction(), renewal: null }, NOW, quiet).cancel_at_period_end, false);
  });

  test("Apple's Billing Grace Period: access ends when Apple says it does", async () => {
    const { GRACE_DAYS, isLive } = await import('../src/access.js');
    // Apple's 16-day period: with our allowance added, the row is good to that moment and no further
    const sixteen = map(4, { expiresDate: at(-1) }, { gracePeriodExpiresDate: at(15) });
    assert.deepEqual([sixteen.status, sixteen.expires_at], ['grace', isoAt(15 - GRACE_DAYS)]);
    const row = { source: 'apple', ...sixteen };
    assert.equal(isLive(row, new Date(at(15) - 1000)), true);
    assert.equal(isLive(row, new Date(at(15) + 1000)), false);
    // Apple's 3-day period is our allowance exactly: the date is the end of the paid period
    assert.equal(map(4, { expiresDate: at(-1) }, { gracePeriodExpiresDate: at(2) }).expires_at, isoAt(-1));
    // never earlier than the end of the paid period
    assert.equal(map(4, { expiresDate: at(-1) }, { gracePeriodExpiresDate: at(0) }).expires_at, isoAt(-1));
    // Apple gave no date: as billing retry
    assert.equal(map(4, { expiresDate: at(-1) }).expires_at, isoAt(-1));
  });

  test('billing retry with no Apple grace ends three days after the paid period', async () => {
    const { isLive } = await import('../src/access.js');
    const retry = map(3, { expiresDate: at(-1) }, { isInBillingRetryPeriod: true });
    assert.deepEqual([retry.status, retry.expires_at, retry.cancel_at_period_end], ['grace', isoAt(-1), false]);
    const row = { source: 'apple', ...retry };
    assert.equal(isLive(row, new Date(at(1.9))), true);
    assert.equal(isLive(row, new Date(at(2.1))), false);
  });

  test('expired', () => {
    assert.deepEqual(map(2, { expiresDate: at(-10) }, { autoRenewStatus: 0 }), { ...base, status: 'expired', expires_at: isoAt(-10) });
    assert.equal(map(2, { expiresDate: undefined }).expires_at, NOW.toISOString());
  });

  test('a refund is revoked at the moment of the refund, whatever the status says', () => {
    assert.deepEqual(map(5, { revocationDate: at(-0.5), revocationReason: 0 }), { ...base, status: 'revoked', expires_at: isoAt(-0.5), note: 'Refunded by Apple' });
    assert.deepEqual(map(1, { revocationDate: at(-0.5) }).status, 'revoked');
    assert.equal(map(5).expires_at, NOW.toISOString());
    assert.equal(map(5, {}, { autoRenewStatus: 0 }).cancel_at_period_end, false);
  });

  test('nothing is written for a status this build does not know, or a live status with no end date', () => {
    const warnings = [];
    const log = { warn: (message) => warnings.push(message) };
    for (const status of [0, 6, 'active', undefined, null]) {
      assert.equal(entitlementFromApple({ status, transaction: transaction(), renewal: renewal() }, NOW, log), null, String(status));
    }
    for (const status of [1, 3, 4]) {
      assert.equal(entitlementFromApple({ status, transaction: transaction({ expiresDate: undefined }), renewal: renewal() }, NOW, log), null);
    }
    assert.equal(warnings.length, 8);
    assert.equal(entitlementFromApple({ status: 1, transaction: null, renewal: null }, NOW, log), null);
  });

  test('a family-shared transaction gives nothing', () => {
    assert.equal(map(1, { inAppOwnershipType: 'FAMILY_SHARED' }), null);
    assert.equal(map(1, { inAppOwnershipType: undefined }), null);
  });

  test('a product that is not one of ours gives nothing, and a warning', () => {
    for (const status of [1, 2, 3, 4, 5]) {
      const warnings = [];
      const row = entitlementFromApple({ status, transaction: transaction({ productId: 'com.vantrarun.app.lifetime' }), renewal: renewal() }, NOW, { warn: (m) => warnings.push(m) });
      assert.equal(row, null, `status ${status}: an unknown product must never become access`);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /com.vantrarun.app.lifetime/);
    }
    assert.equal(entitlementFromApple({ status: 1, transaction: transaction({ productId: undefined }), renewal: renewal() }, NOW, quiet), null);
  });

  test('the owner token is lower-cased, and anything that is not a UUID is no token', () => {
    assert.equal(map(1, { appAccountToken: TOKEN.toUpperCase() }).owner_token, TOKEN);
    for (const value of [undefined, '', 'not-a-uuid', 42, "'; drop table users; --"]) assert.equal(map(1, { appAccountToken: value }).owner_token, null);
  });

  test('who may use sandbox purchases', () => {
    const config = (apple) => ({ apple: { sandboxEmails: [], sandboxEveryone: false, ...apple } });
    assert.equal(sandboxAllowed(config({}), 'a@x.com'), false);
    assert.equal(sandboxAllowed(config({ sandboxEmails: ['a@x.com'] }), 'A@x.com'), true);
    assert.equal(sandboxAllowed(config({ sandboxEmails: ['a@x.com'] }), 'b@x.com'), false);
    assert.equal(sandboxAllowed(config({ sandboxEveryone: true }), 'b@x.com'), true);
    assert.equal(sandboxAllowed(config({ sandboxEmails: ['a@x.com'] }), null), false);
    assert.equal(sandboxAllowed({}, 'a@x.com'), false);
  });
});
