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
