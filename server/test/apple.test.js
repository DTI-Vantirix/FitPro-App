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
