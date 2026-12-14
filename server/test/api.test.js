// End-to-end API tests against a real Postgres database.
//   TEST_DATABASE_URL=postgres://fitpro:fitpro@localhost:5432/fitpro_test npm test
// The test database is wiped at the start of every run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { GRACE_DAYS, accessOf, grantFree, hasAccess, syncInviteEntitlements } from '../src/access.js';
import { createApp } from '../src/app.js';
import { SERVER_ROOT, loadConfig } from '../src/config.js';
import { bootstrapAdmin } from '../src/auth/bootstrap.js';
import { hashPassword } from '../src/auth/crypto.js';
import { formatDay, sendTrialReminders } from '../src/billing/reminders.js';
import { deleteAccount } from '../src/billing/account.js';
import { serialised } from '../src/billing/queue.js';
import { syncOverdue } from '../src/billing/sync.js';
import { loadRegistry } from '../src/entities/registry.js';
import { priceCheck } from '../src/functions/subscription.js';
import { migrate } from '../src/migrate.js';
import { chooseDb } from './open-db.js';
import { TEST_PRICES, TEST_STRIPE, createFakeStripe, daysFromNowUnix, signBody, signedEvent } from './stripe-fake.js';
import { refusals as appleRefusals, replayAppleNotifications } from '../src/billing/apple/notifications.js';
import { syncAppleSubscription, syncOverdueApple } from '../src/billing/apple/sync.js';
import { TEST_APPLE, createFakeApple } from './apple-fake.js';

const DB_URL = process.env.TEST_DATABASE_URL || 'postgres://fitpro:fitpro@localhost:5432/fitpro_test';

// The real driver; without `pg` installed, a psql stand-in on a developer machine and a
// loud failure in CI (test/open-db.js).
const openDb = () => chooseDb({ url: DB_URL });

let db;
let server;
let base;
let testConfig;
let registry;
const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fitpro-uploads-'));

// `origin` sends the request to another instance of the API (see startApp).
async function call(method, url, { body, token, headers = {}, raw, origin = base } = {}) {
  const res = await fetch(origin + url, {
    method,
    headers: {
      ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

// Sign-up needs an invite code, so tests mint one straight into the database.
let codeSeq = 0;
async function mintCode() {
  codeSeq += 1;
  const code = `FP-TEST-${String(codeSeq).padStart(4, '0')}`;
  await db.query(`insert into invite_codes (code, status, note) values ($1, 'available', 'test') returning id`, [code]);
  return code;
}

async function signUp(email, password = 'correct-horse-1') {
  return signUpWith(email, await mintCode(), password);
}

// An account from before sign-up needed a code: verified, but no accepted invite
// and so no access. Written straight into the database, as such accounts were
// never made by today's sign-up (and so that it does not count as a sign-up).
let passwordHash;
async function legacyUser(email, password = 'correct-horse-1') {
  passwordHash ||= await hashPassword('correct-horse-1');
  await db.query(
    `insert into users (email, password_hash, full_name, email_verified_at) values ($1, $2, $3, now()) returning id`,
    [email, password === 'correct-horse-1' ? passwordHash : await hashPassword(password), email.split('@')[0]]
  );
  const login = await call('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  return { token: login.data.access_token, user: login.data.user };
}

// An account that has access through an invite code, without going through sign-up
// (the API allows 30 sign-ups an hour from one address, and the suite is near that).
async function invitedUser(email, code) {
  const account = await legacyUser(email);
  code ||= await mintCode();
  const res = await call('POST', '/api/functions/inviteAccess', { token: account.token, body: { action: 'redeem', code } });
  assert.deepEqual(res.data, { allowed: true });
  return account;
}

const userRow = async (id) => (await db.query('select * from users where id = $1', [id]))[0];
const entitlementsOf = (userId) =>
  db.query('select * from entitlements where user_id = $1 order by created_date, source', [userId]);
const daysFromNow = (days) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

async function signUpWith(email, inviteCode, password = 'correct-horse-1') {
  const reg = await call('POST', '/api/auth/register', {
    body: { email, password, full_name: email.split('@')[0], invite_code: inviteCode },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const ver = await call('POST', '/api/auth/verify-otp', { body: { email, otp_code: reg.data.dev_code } });
  assert.equal(ver.status, 200, JSON.stringify(ver.data));
  return { token: ver.data.access_token, user: ver.data.user };
}

before(async () => {
  db = await openDb();
  await db.exec('drop schema if exists public cascade; create schema public;');
  await migrate(db, { log: () => {} });
  testConfig = { ...loadConfig({ NODE_ENV: 'test' }), uploadDir, routerUrl: 'off' };
  registry = await loadRegistry(db);
  server = http.createServer(createApp({ db, config: testConfig, registry }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log = () => {}; // silence request logs
});

// A second instance of the API on the same database with some settings changed,
// for behaviour that sits behind a setting. Returns its address and a way to stop it.
// `stripe` replaces the Stripe client with a fake (test/stripe-fake.js), `apple` the
// Apple client (test/apple-fake.js).
async function startApp(overrides, { stripe, apple } = {}) {
  const other = http.createServer(createApp({ db, config: { ...testConfig, ...overrides }, registry, ...(stripe ? { stripe } : {}), ...(apple ? { apple } : {}) }));
  await new Promise((r) => other.listen(0, r));
  return {
    origin: `http://127.0.0.1:${other.address().port}`,
    close: () => new Promise((r) => other.close(r)),
  };
}

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await db?.close();
});

let alice;
let bob;
let admin;

describe('auth', () => {
  test('sign up, verify, me', async () => {
    alice = await signUp('alice@example.com');
    bob = await signUp('bob@example.com');
    const me = await call('GET', '/api/auth/me', { token: alice.token });
    assert.equal(me.status, 200);
    assert.equal(me.data.email, 'alice@example.com');
    assert.equal(me.data.role, 'user');
    assert.equal(me.data.password_hash, undefined);
  });

  test('wrong code and wrong password are rejected', async () => {
    const reg = await call('POST', '/api/auth/register', { body: { email: 'carol@example.com', password: 'longenough', invite_code: await mintCode() } });
    const bad = await call('POST', '/api/auth/verify-otp', { body: { email: 'carol@example.com', otp_code: '000000' === reg.data.dev_code ? '111111' : '000000' } });
    assert.equal(bad.status, 400);
    const unverified = await call('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'longenough' } });
    assert.equal(unverified.status, 403);
    assert.equal(unverified.data.needs_verification, true);
    const wrong = await call('POST', '/api/auth/login', { body: { email: 'alice@example.com', password: 'nope-nope' } });
    assert.equal(wrong.status, 401);
    const ok = await call('POST', '/api/auth/login', { body: { email: 'ALICE@example.com', password: 'correct-horse-1' } });
    assert.equal(ok.status, 200);
    assert.ok(ok.data.access_token);
  });

  test('duplicate verified email is refused', async () => {
    const dup = await call('POST', '/api/auth/register', { body: { email: 'alice@example.com', password: 'whatever123', invite_code: await mintCode() } });
    assert.equal(dup.status, 409);
  });

  test('no token, bad token -> 401', async () => {
    assert.equal((await call('GET', '/api/auth/me')).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: 'x.y.z' })).status, 401);
    assert.equal((await call('POST', '/api/entities/Run/query', { body: {} })).status, 401);
  });

  test('updateMe sets consent but never role', async () => {
    const res = await call('PUT', '/api/auth/me', {
      token: alice.token,
      body: { consent_version: '2026-11', consent_accepted_at: '2026-11-20T06:00:00Z', role: 'admin' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.consent_version, '2026-11');
    assert.equal(res.data.role, 'user');
  });

  test('password reset flow invalidates old tokens', async () => {
    const dave = await signUp('dave@example.com');
    const req = await call('POST', '/api/auth/reset-password-request', { body: { email: 'dave@example.com' } });
    assert.ok(req.data.dev_token);
    const reset = await call('POST', '/api/auth/reset-password', {
      body: { resetToken: req.data.dev_token, newPassword: 'brand-new-pass' },
    });
    assert.equal(reset.status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: dave.token })).status, 401);
    const again = await call('POST', '/api/auth/reset-password', {
      body: { resetToken: req.data.dev_token, newPassword: 'another-pass' },
    });
    assert.equal(again.status, 400, 'reset links are single use');
    const login = await call('POST', '/api/auth/login', { body: { email: 'dave@example.com', password: 'brand-new-pass' } });
    assert.equal(login.status, 200);
  });

  test('change password returns a fresh token', async () => {
    const erin = await signUp('erin@example.com');
    const res = await call('POST', '/api/auth/change-password', {
      token: erin.token,
      body: { currentPassword: 'correct-horse-1', newPassword: 'even-better-1' },
    });
    assert.equal(res.status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: erin.token })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: res.data.access_token })).status, 200);
  });

  test('mfa routes answer 501', async () => {
    assert.equal((await call('POST', '/api/auth/mfa/handoff', { body: {} })).status, 501);
  });
});

describe('entities and access rules', () => {
  let aliceRun;

  test('create and list own runs', async () => {
    const created = await call('POST', '/api/entities/Run', {
      token: alice.token,
      body: {
        distance_mi: 3.1,
        duration_sec: 1500,
        route_name: 'Ironworks loop',
        started_at: '2026-11-10T12:00:00Z',
        points: [{ lat: 40.7, lng: -74 }],
        route_id: '', // blank optional link is treated as unset
        not_a_field: 'dropped',
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    aliceRun = created.data;
    assert.equal(aliceRun.created_by_id, alice.user.id);
    assert.equal(aliceRun.created_by, 'alice@example.com');
    assert.deepEqual(aliceRun.points, [{ lat: 40.7, lng: -74 }]);
    assert.equal(aliceRun.not_a_field, undefined);
    assert.equal(aliceRun.route_id, undefined);

    const page = await call('POST', '/api/entities/Run/query', { token: alice.token, body: { sort: '-started_at', limit: 40 } });
    assert.equal(page.status, 200);
    assert.equal(page.data.items.length, 1);
  });

  test('required fields and enums are enforced', async () => {
    const missing = await call('POST', '/api/entities/Run', { token: alice.token, body: { distance_mi: 1 } });
    assert.equal(missing.status, 400);
    assert.match(missing.data.error, /duration_sec/);
    const badEnum = await call('POST', '/api/entities/Post', { token: alice.token, body: { kind: 'swim' } });
    assert.equal(badEnum.status, 400);
    const badNum = await call('POST', '/api/entities/Run', { token: alice.token, body: { distance_mi: 'far', duration_sec: 3 } });
    assert.equal(badNum.status, 400);
  });

  test("other users can't see, change or delete it", async () => {
    const list = await call('POST', '/api/entities/Run/query', { token: bob.token, body: {} });
    assert.equal(list.data.items.length, 0);
    assert.equal((await call('GET', `/api/entities/Run/${aliceRun.id}`, { token: bob.token })).status, 404);
    assert.equal((await call('PUT', `/api/entities/Run/${aliceRun.id}`, { token: bob.token, body: { notes: 'x' } })).status, 404);
    assert.equal((await call('DELETE', `/api/entities/Run/${aliceRun.id}`, { token: bob.token })).status, 404);
    const many = await call('POST', '/api/entities/Run/delete-many', { token: bob.token, body: { q: { created_by_id: alice.user.id } } });
    assert.equal(many.data.deleted, 0);
  });

  test('owner can update; system fields are not writable', async () => {
    const res = await call('PUT', `/api/entities/Run/${aliceRun.id}`, {
      token: alice.token,
      body: { notes: 'felt good', created_by_id: bob.user.id, id: 'nope' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.notes, 'felt good');
    assert.equal(res.data.created_by_id, alice.user.id);
    assert.equal(res.data.id, aliceRun.id);
  });

  test('filters: $in, $gte/$lt, $or, data.field', async () => {
    const q = (body) => call('POST', '/api/entities/Run/query', { token: alice.token, body });
    assert.equal((await q({ q: { started_at: { $gte: '2026-11-01', $lt: '2026-12-01' } } })).data.items.length, 1);
    assert.equal((await q({ q: { started_at: { $gte: '2026-12-01' } } })).data.items.length, 0);
    assert.equal((await q({ q: { id: { $in: [aliceRun.id, 'not-an-id'] } } })).data.items.length, 1);
    assert.equal((await q({ q: { $or: [{ route_name: 'nope' }, { 'data.route_name': 'Ironworks loop' }] } })).data.items.length, 1);
    assert.equal((await q({ q: { route_id: 'not-a-uuid' } })).data.items.length, 0);
    assert.equal((await q({ q: { points: [] } })).status, 400);
    assert.equal((await q({ sort: 'bogus' })).status, 400);
    assert.equal((await q({ q: { distance_mi: { $regex: 'x' } } })).status, 400);
  });

  test('public posts are readable by others, friends posts are not', async () => {
    const pub = await call('POST', '/api/entities/Post', { token: alice.token, body: { kind: 'run', title: 'public run', visibility: 'public' } });
    const fr = await call('POST', '/api/entities/Post', { token: alice.token, body: { kind: 'run', title: 'friends run' } });
    assert.equal(fr.data.visibility, 'friends', 'schema default applied');
    const seen = await call('POST', '/api/entities/Post/query', { token: bob.token, body: { q: { visibility: 'public' } } });
    assert.deepEqual(seen.data.items.map((p) => p.id), [pub.data.id]);
    assert.equal((await call('GET', `/api/entities/Post/${fr.data.id}`, { token: bob.token })).status, 404);
    assert.equal((await call('DELETE', `/api/entities/Post/${pub.data.id}`, { token: bob.token })).status, 403);
  });

  test('field rules: a membership must be your own', async () => {
    const ch = await call('POST', '/api/entities/Challenge', {
      token: alice.token,
      body: { name: 'November 100', metric: 'distance', target_value: 100, month: '2026-11', start_date: '2026-11-01T00:00:00Z', end_date: '2026-12-01T00:00:00Z' },
    });
    assert.equal(ch.status, 201);
    const forged = await call('POST', '/api/entities/ChallengeMember', {
      token: bob.token,
      body: { challenge_id: ch.data.id, user_id: alice.user.id },
    });
    assert.equal(forged.status, 403);
    const own = await call('POST', '/api/entities/ChallengeMember', {
      token: bob.token,
      body: { challenge_id: ch.data.id, user_id: bob.user.id, handle: 'bob' },
    });
    assert.equal(own.status, 201);
    const handOff = await call('PUT', `/api/entities/ChallengeMember/${own.data.id}`, {
      token: bob.token,
      body: { user_id: alice.user.id },
    });
    assert.equal(handOff.status, 403, "can't reassign a record to someone else");
    const dup = await call('POST', '/api/entities/ChallengeMember', {
      token: bob.token,
      body: { challenge_id: ch.data.id, user_id: bob.user.id },
    });
    assert.equal(dup.status, 409);
    await call('POST', '/api/entities/ChallengeMember', {
      token: alice.token,
      body: { challenge_id: ch.data.id, user_id: alice.user.id, name: 'Alice' },
    });

    await call('POST', '/api/entities/Run', { token: bob.token, body: { distance_mi: 5, duration_sec: 2400, started_at: '2026-11-15T10:00:00Z' } });
    await call('POST', '/api/entities/Run', { token: bob.token, body: { distance_mi: 9, duration_sec: 4000, started_at: '2026-10-15T10:00:00Z' } });
    const board = await call('POST', '/api/functions/challengeBoard', { token: bob.token, body: { challenge_id: ch.data.id } });
    assert.equal(board.status, 200, JSON.stringify(board.data));
    assert.equal(board.data.member_count, 2);
    assert.equal(board.data.joined, true);
    assert.deepEqual(
      board.data.rows.map((r) => [r.handle || r.name, r.value]),
      [['bob', 5], ['Alice', 3.1]]
    );
  });

  test('bulk create and bulk update pace zones', async () => {
    const zones = [1, 2, 3].map((n) => ({ name: `Zone ${n}`, zone_number: n, fast_sec: 600 - n * 30, slow_sec: 660 - n * 30 }));
    const created = await call('POST', '/api/entities/PaceZone/bulk', { token: alice.token, body: zones });
    assert.equal(created.status, 200);
    assert.equal(created.data.length, 3);
    const updated = await call('PUT', '/api/entities/PaceZone/bulk', {
      token: alice.token,
      body: created.data.map((z) => ({ id: z.id, color: '#ff0000' })),
    });
    assert.equal(updated.status, 200);
    assert.ok(updated.data.every((z) => z.color === '#ff0000'));
    const sorted = await call('POST', '/api/entities/PaceZone/query', { token: alice.token, body: { sort: 'fast_sec' } });
    assert.deepEqual(sorted.data.items.map((z) => z.zone_number), [3, 2, 1]);
  });

  test('admins can read everyone; invite codes are admin-only', async () => {
    const adminReg = await signUp('admin@example.com');
    await db.query(`update users set role = 'admin' where id = $1 returning id`, [adminReg.user.id]);
    admin = adminReg;
    const runs = await call('POST', '/api/entities/Run/query', { token: admin.token, body: {} });
    assert.ok(runs.data.items.length >= 3);
    const codes = await call('POST', '/api/entities/InviteCode/query', { token: alice.token, body: {} });
    assert.equal(codes.data.items.length, 0);
    assert.equal((await call('POST', '/api/entities/InviteCode', { token: alice.token, body: { code: 'MINE' } })).status, 403);
  });
});

describe('invite access', () => {
  let codes;
  let nina;
  let omar;
  let before;

  test('non-admins cannot mint codes', async () => {
    const res = await call('POST', '/api/functions/adminInviteCodes', { token: alice.token, body: { action: 'generate' } });
    assert.equal(res.status, 403);
  });

  test('admin generates, user redeems, code is single use', async () => {
    nina = await legacyUser('nina@example.com');
    omar = await legacyUser('omar@example.com');
    before = (await call('POST', '/api/functions/adminInviteCodes', { token: admin.token, body: { action: 'list' } })).data;
    const gen = await call('POST', '/api/functions/adminInviteCodes', { token: admin.token, body: { action: 'generate', count: 3, note: 'batch 1' } });
    assert.equal(gen.status, 200);
    codes = gen.data.created;
    assert.equal(codes.length, 3);
    assert.match(codes[0].code, /^FP-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    assert.deepEqual((await call('POST', '/api/functions/inviteAccess', { token: nina.token, body: { action: 'status' } })).data, {
      allowed: false, reason: null, source: null, plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: false, renews: false, free_pass: false,
    });
    const wrong = await call('POST', '/api/functions/inviteAccess', { token: nina.token, body: { action: 'redeem', code: 'FP-NOPE-NOPE' } });
    assert.equal(wrong.data.allowed, false);
    const redeem = await call('POST', '/api/functions/inviteAccess', {
      token: nina.token,
      body: { action: 'redeem', code: ` ${codes[0].code.toLowerCase()} ` },
    });
    assert.deepEqual(redeem.data, { allowed: true });
    assert.equal((await call('POST', '/api/functions/inviteAccess', { token: nina.token, body: {} })).data.allowed, true);

    const reuse = await call('POST', '/api/functions/inviteAccess', { token: omar.token, body: { action: 'redeem', code: codes[0].code } });
    assert.equal(reuse.data.allowed, false);
    assert.match(reuse.data.error, /already been used/);

    assert.deepEqual((await call('POST', '/api/functions/inviteAccess', { token: admin.token, body: {} })).data, {
      allowed: true, admin: true, reason: 'admin', source: null, plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: false, renews: false, free_pass: false,
    });
  });

  test('revoke only unused codes', async () => {
    const used = await call('POST', '/api/functions/adminInviteCodes', { token: admin.token, body: { action: 'revoke', id: codes[0].id } });
    assert.equal(used.status, 400);
    const ok = await call('POST', '/api/functions/adminInviteCodes', { token: admin.token, body: { action: 'revoke', id: codes[1].id } });
    assert.equal(ok.data.code.status, 'revoked');
    const list = await call('POST', '/api/functions/adminInviteCodes', { token: admin.token, body: { action: 'list' } });
    assert.deepEqual(
      [list.data.stats.available - before.stats.available, list.data.stats.used - before.stats.used, list.data.stats.revoked - before.stats.revoked],
      [1, 1, 1]
    );
    assert.equal(list.data.grants.length - before.grants.length, 1);
    const grant = await call('POST', '/api/entities/AccessGrant/query', { token: nina.token, body: {} });
    assert.equal(grant.data.items.length, 1, 'a user can read their own grant');
  });
});

describe('access', () => {
  test('an account that signed up with a code has access because of the invite', async () => {
    const code = await mintCode();
    const ada = await signUpWith('ada.access@example.com', code);
    const access = await accessOf(db, await userRow(ada.user.id));
    assert.equal(access.allowed, true);
    assert.equal(access.admin, false);
    assert.equal(access.reason, 'invite');
    assert.equal(access.source, 'invite');
    assert.equal(access.plan, null);
    assert.equal(access.expires_at, null);
    assert.equal(access.cancel_at_period_end, false);
    assert.equal(await hasAccess(db, await userRow(ada.user.id)), true);

    const rows = await entitlementsOf(ada.user.id);
    assert.deepEqual(rows.map((r) => [r.source, r.status, r.granted_by]), [['invite', 'active', code]]);
    const grants = await db.query('select code from access_grants where user_id = $1', [ada.user.id]);
    assert.deepEqual(grants.map((g) => g.code), [code], 'the invite-code screen still reads access_grants');
  });

  test('an admin has access by role alone, with no entitlement row', async () => {
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: 'role-only@example.com', ADMIN_PASSWORD: 'a-long-enough-password' }), 'created');
    const [row] = await db.query(`select * from users where email = 'role-only@example.com'`, []);
    assert.equal((await entitlementsOf(row.id)).length, 0);
    const access = await accessOf(db, row);
    assert.equal(access.allowed, true);
    assert.equal(access.admin, true);
    assert.equal(access.reason, 'admin');
    assert.equal(access.source, null);
    assert.equal(await hasAccess(db, row), true);
  });

  test('a verified account with no grant has no access until it redeems a code', async () => {
    const lena = await legacyUser('lena.access@example.com');
    const before = await accessOf(db, await userRow(lena.user.id));
    assert.equal(before.allowed, false);
    assert.equal(before.admin, false);
    assert.equal(before.reason, null);
    assert.equal(before.source, null);
    assert.equal(await hasAccess(db, await userRow(lena.user.id)), false);

    const code = await mintCode();
    const res = await call('POST', '/api/functions/inviteAccess', { token: lena.token, body: { action: 'redeem', code } });
    assert.equal(res.data.allowed, true);
    const after = await accessOf(db, await userRow(lena.user.id));
    assert.equal(after.allowed, true);
    assert.equal(after.reason, 'invite');
    assert.deepEqual((await entitlementsOf(lena.user.id)).map((r) => [r.source, r.status, r.granted_by]), [['invite', 'active', code]]);
  });

  test('an entitlement just past its end is good for the allowance, and not after it', async () => {
    const paul = await legacyUser('paul.access@example.com');
    const user = await userRow(paul.user.id);
    const [row] = await db.query(
      `insert into entitlements (user_id, source, status, plan, expires_at, external_id)
       values ($1, 'stripe', 'active', 'monthly', $2, 'sub_paul') returning *`,
      [user.id, daysFromNow(-(GRACE_DAYS - 1))]
    );
    const inGrace = await accessOf(db, user);
    assert.equal(inGrace.allowed, true);
    assert.equal(inGrace.reason, 'subscription');
    assert.equal(inGrace.plan, 'monthly');
    assert.equal(new Date(inGrace.expires_at).getTime(), new Date(row.expires_at).getTime());

    await db.query('update entitlements set expires_at = $2 where id = $1 returning id', [row.id, daysFromNow(-(GRACE_DAYS + 1))]);
    const past = await accessOf(db, user);
    assert.equal(past.allowed, false);
    assert.equal(past.reason, null);
    assert.equal(past.plan, null);
  });

  test('with an invite and a paid entitlement, the paid one is reported and either keeps access', async () => {
    const tess = await invitedUser('tess.access@example.com');
    const user = await userRow(tess.user.id);
    await db.query(
      `insert into entitlements (user_id, source, status, plan, expires_at, cancel_at_period_end, external_id)
       values ($1, 'stripe', 'trial', 'annual', $2, true, 'sub_tess') returning id`,
      [user.id, daysFromNow(5)]
    );
    const both = await accessOf(db, user);
    assert.equal(both.allowed, true);
    assert.equal(both.reason, 'trial', 'paid before free');
    assert.equal(both.source, 'stripe');
    assert.equal(both.plan, 'annual');
    assert.equal(both.cancel_at_period_end, true);

    await db.query(`update entitlements set status = 'active' where user_id = $1 and source = 'stripe' returning id`, [user.id]);
    assert.equal((await accessOf(db, user)).reason, 'subscription');

    // the free pass goes: the paid one still holds
    await db.query(`update entitlements set status = 'revoked' where user_id = $1 and source = 'invite' returning id`, [user.id]);
    const paidOnly = await accessOf(db, user);
    assert.equal(paidOnly.allowed, true);
    assert.equal(paidOnly.source, 'stripe');

    // the paid one lapses and the free one comes back: access is by invite again
    await db.query(`update entitlements set status = 'expired' where user_id = $1 and source = 'stripe' returning id`, [user.id]);
    assert.equal((await accessOf(db, user)).allowed, false);
    await db.query(`update entitlements set status = 'active' where user_id = $1 and source = 'invite' returning id`, [user.id]);
    const freeOnly = await accessOf(db, user);
    assert.equal(freeOnly.allowed, true);
    assert.equal(freeOnly.reason, 'invite');
  });

  test('grantFree gives one row per person and source, and brings a revoked one back', async () => {
    const gus = await legacyUser('gus.access@example.com');
    const user = await userRow(gus.user.id);
    const first = await db.tx((tx) => grantFree(tx, { userId: user.id, source: 'admin', grantedBy: 'owner@example.com', note: 'coach' }));
    assert.deepEqual([first.source, first.status, first.granted_by, first.note], ['admin', 'active', 'owner@example.com', 'coach']);
    assert.equal((await accessOf(db, user)).reason, 'granted');

    const again = await db.tx((tx) => grantFree(tx, { userId: user.id, source: 'admin', grantedBy: 'other@example.com' }));
    assert.equal(again.id, first.id, 'granting twice is harmless');
    assert.deepEqual([again.granted_by, again.note], ['owner@example.com', 'coach'], 'a pass that is still good keeps its history');
    assert.equal((await entitlementsOf(user.id)).length, 1);

    await db.query(`update entitlements set status = 'revoked' where id = $1 returning id`, [first.id]);
    assert.equal(await hasAccess(db, user), false);
    const back = await db.tx((tx) => grantFree(tx, { userId: user.id, source: 'admin', grantedBy: 'other@example.com', note: 'back again' }));
    assert.deepEqual([back.id, back.status, back.granted_by, back.note], [first.id, 'active', 'other@example.com', 'back again']);
    assert.equal(await hasAccess(db, user), true);

    await assert.rejects(db.tx((tx) => grantFree(tx, { userId: user.id, source: 'stripe', grantedBy: 'x' })), /free/i);
  });

  test('the database refuses an unknown source or status, and a second row for one subscription', async () => {
    const user = await userRow(bob.user.id);
    const insert = (source, status, externalId, expiresAt = daysFromNow(30)) =>
      db.query('insert into entitlements (user_id, source, status, external_id, expires_at) values ($1, $2, $3, $4, $5) returning id', [
        user.id, source, status, externalId, expiresAt,
      ]);
    await assert.rejects(insert('paypal', 'active', null));
    await assert.rejects(insert('stripe', 'paused', null));
    await assert.rejects(insert('invite', 'active', null, null), 'bob already has his invite row');
    const insertApple = (status, externalId) =>
      db.query(`insert into entitlements (user_id, source, status, external_id, expires_at, environment) values ($1, 'apple', $2, $3, $4, 'Production') returning id`, [
        user.id, status, externalId, daysFromNow(30),
      ]);
    await insertApple('expired', 'orig-tx-1');
    await assert.rejects(insertApple('active', 'orig-tx-1'));
    await db.query(`delete from entitlements where user_id = $1 and source = 'apple' returning id`, [user.id]);
  });

  test('migration 008 refuses an apple row with no environment', async () => {
    const user = await userRow(bob.user.id);
    const insert = (source, environment) =>
      db.query('insert into entitlements (user_id, source, status, external_id, expires_at, environment) values ($1, $2, $3, $4, $5, $6) returning id', [
        user.id, source, 'expired', `env-test-${source}-${environment}`, daysFromNow(30), environment,
      ]);
    await assert.rejects(insert('apple', null), /check constraint|not allowed/i);
    await assert.rejects(insert('apple', 'TestFlight'), /check constraint|not allowed/i, 'only the two environments Apple has');
    const [sandbox] = await insert('apple', 'Sandbox');
    const [production] = await insert('apple', 'Production');
    await assert.rejects(db.query('update entitlements set environment = null where id = $1 returning id', [sandbox.id]), 'nor can it be taken away later');
    // a Stripe row needs none
    const [stripeRow] = await insert('stripe', null);
    await db.query('delete from entitlements where id = any($1::uuid[]) returning id', [[sandbox.id, production.id, stripeRow.id]]);
    // notices already handled are remembered by Apple's own id
    await db.query(`insert into apple_notifications (id, type) values ('uuid-1', 'TEST') returning id`, []);
    await assert.rejects(db.query(`insert into apple_notifications (id, type) values ('uuid-1', 'TEST') returning id`, []));
    await db.query(`delete from apple_notifications where id = 'uuid-1' returning id`, []);
  });

  test('a paid entitlement must say when it ends; only a free pass may be open-ended', async () => {
    const pia = await legacyUser('pia.paid@example.com');
    const user = await userRow(pia.user.id);
    const insert = (source, status, expiresAt) =>
      db.query('insert into entitlements (user_id, source, status, external_id, expires_at) values ($1, $2, $3, $4, $5) returning id', [
        user.id, source, status, source === 'stripe' || source === 'apple' ? `${source}-pia` : null, expiresAt,
      ]);
    for (const source of ['stripe', 'apple']) {
      for (const status of ['trial', 'active', 'grace', 'expired', 'revoked']) {
        await assert.rejects(insert(source, status, null), /check constraint|not allowed/i, `${source} ${status} with no end date`);
      }
    }
    assert.equal(await hasAccess(db, user), false);
    const [paid] = await insert('stripe', 'active', daysFromNow(30));
    assert.equal(await hasAccess(db, user), true);
    await assert.rejects(db.query('update entitlements set expires_at = null where id = $1 returning id', [paid.id]), 'nor can the end date be taken away later');
    await db.query('delete from entitlements where id = $1 returning id', [paid.id]);

    await insert('admin', 'active', null);
    await insert('invite', 'active', null);
    assert.equal(await hasAccess(db, user), true);
  });

  test('the migration carries redeemed invite codes over, once', async () => {
    // an account as it stood before the migration: a grant, and no entitlement yet
    const old = await legacyUser('old.tester@example.com');
    await db.query(
      `insert into access_grants (user_id, email, code, granted_at) values ($1, $2, 'FP-OLD0-CODE', '2026-10-01T09:00:00Z') returning id`,
      [old.user.id, old.user.email]
    );
    assert.equal(await hasAccess(db, await userRow(old.user.id)), false);

    const sql = fs.readFileSync(path.join(SERVER_ROOT, 'migrations', '005_entitlements.sql'), 'utf8');
    const backfill = /insert into entitlements[\s\S]*?from access_grants[\s\S]*?;/i.exec(sql)?.[0];
    assert.ok(backfill, 'the migration copies access_grants into entitlements');
    const total = async () => (await db.query('select count(*)::int as n from entitlements', []))[0].n;
    const before = await total();
    await db.exec(backfill);
    assert.equal(await total(), before + 1, 'only the account that had no row gets one');
    await db.exec(backfill);
    assert.equal(await total(), before + 1, 'running it again adds nothing');

    const rows = await entitlementsOf(old.user.id);
    assert.deepEqual(rows.map((r) => [r.source, r.status, r.granted_by]), [['invite', 'active', 'FP-OLD0-CODE']]);
    assert.equal((await accessOf(db, await userRow(old.user.id))).reason, 'invite');
  });
});

describe('invite grants written by an older build are picked up at start-up', () => {
  // What the previous build does when someone redeems a code: a row in access_grants and nothing else.
  const oldBuildGrant = (who, code) =>
    db.query(
      `insert into access_grants (user_id, email, code, granted_at) values ($1, $2, $3, '2026-11-26T09:00:00Z') returning id`,
      [who.user.id, who.user.email, code]
    );
  const runs = (who) => call('POST', '/api/entities/Run/query', { token: who.token, body: {} });

  test('a grant with no entitlement gets one, once', async () => {
    const rolf = await legacyUser('rolf.rollback@example.com');
    await oldBuildGrant(rolf, 'FP-ROLL-BACK');
    assert.equal((await runs(rolf)).status, 403, 'locked out until the sync runs');

    assert.equal(await syncInviteEntitlements(db), 1);
    assert.equal((await runs(rolf)).status, 200);
    const rows = await entitlementsOf(rolf.user.id);
    assert.deepEqual(rows.map((r) => [r.source, r.status, r.granted_by]), [['invite', 'active', 'FP-ROLL-BACK']]);
    assert.equal(new Date(rows[0].created_date).toISOString(), '2026-11-26T09:00:00.000Z');

    assert.equal(await syncInviteEntitlements(db), 0, 'a second run finds nothing to do');
    assert.equal((await entitlementsOf(rolf.user.id)).length, 1);
  });

  test('it never touches a row that is already there: a revoked pass stays revoked', async () => {
    const rita = await invitedUser('rita.revoked@example.com');
    const [before] = await db.query(
      `update entitlements set status = 'revoked', note = 'asked to leave' where user_id = $1 and source = 'invite' returning *`,
      [rita.user.id]
    );
    assert.equal((await db.query('select id from access_grants where user_id = $1', [rita.user.id])).length, 1);

    assert.equal(await syncInviteEntitlements(db), 0);
    const [after] = await entitlementsOf(rita.user.id);
    assert.deepEqual(
      [after.id, after.status, after.granted_by, after.note, String(after.updated_date)],
      [before.id, 'revoked', before.granted_by, 'asked to leave', String(before.updated_date)]
    );
    assert.equal((await runs(rita)).status, 403);
  });

  test('a free pass from the owner or a subscription is not mistaken for the invite', async () => {
    const hugo = await legacyUser('hugo.handgrant@example.com');
    await db.tx((tx) => grantFree(tx, { userId: hugo.user.id, source: 'admin', grantedBy: 'owner@example.com' }));
    await oldBuildGrant(hugo, 'FP-HUGO-CODE');
    assert.equal(await syncInviteEntitlements(db), 1);
    assert.deepEqual((await entitlementsOf(hugo.user.id)).map((r) => r.source).sort(), ['admin', 'invite']);
  });
});

describe('the server refuses product calls without access', () => {
  const NO_ACCESS = { status: 403, data: { error: 'Enter an invite code to use VantraRun.', code: 'no_access' } };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);
  const aRun = { distance_mi: 2, duration_sec: 1200, route_name: 'Before the lapse', started_at: '2026-11-21T12:00:00Z' };
  const upload = {
    kind: 'run', source: 'fitpro', external_id: 'fp-lapse-0001',
    distance_mi: 4, duration_sec: 2000, started_at: '2026-11-22T12:00:00Z',
  };
  const fn = (who, name, body = {}) => call('POST', `/api/functions/${name}`, { token: who.token, body });
  const setFree = (who, status) =>
    db.query(`update entitlements set status = $2 where user_id = $1 and source = 'invite' returning id`, [who.user.id, status]);
  let mia;
  let run;
  let zone;

  // Every product call, by name. `own` are the ids of records the person made while they had access.
  const productCalls = (who, own) => ({
    'entity list': () => call('GET', '/api/entities/Run', { token: who.token }),
    'entity query': () => call('POST', '/api/entities/Run/query', { token: who.token, body: {} }),
    'entity get': () => call('GET', `/api/entities/Run/${own.run}`, { token: who.token }),
    'entity create': () => call('POST', '/api/entities/Run', { token: who.token, body: { ...aRun, route_name: 'Sneaked in' } }),
    'entity update': () => call('PUT', `/api/entities/Run/${own.run}`, { token: who.token, body: { notes: 'changed' } }),
    'entity bulk create': () =>
      call('POST', '/api/entities/PaceZone/bulk', { token: who.token, body: [{ name: 'Sneaked zone', zone_number: 9, fast_sec: 300, slow_sec: 330 }] }),
    'entity bulk update': () => call('PUT', '/api/entities/PaceZone/bulk', { token: who.token, body: [{ id: own.zone, color: '#00ff00' }] }),
    'entity update-many': () =>
      call('POST', '/api/entities/PaceZone/update-many', { token: who.token, body: { q: { created_by_id: who.user.id }, data: { color: '#0000ff' } } }),
    'entity delete-many': () =>
      call('POST', '/api/entities/PaceZone/delete-many', { token: who.token, body: { q: { created_by_id: who.user.id } } }),
    'entity delete': () => call('DELETE', `/api/entities/Run/${own.run}`, { token: who.token }),
    upload: () => call('POST', '/api/uploads', { token: who.token, raw: png, headers: { 'Content-Type': 'image/png' } }),
    snapRoute: () => fn(who, 'snapRoute', { points: [{ lat: 40.7, lng: -74.0, offroad: true }, { lat: 40.71, lng: -74.0, offroad: true }] }),
    socialFeed: () => fn(who, 'socialFeed'),
    challengeBoard: () => fn(who, 'challengeBoard', { challenge_id: own.run }),
    routeDirections: () => fn(who, 'routeDirections', { route_id: own.run }),
    ingestActivity: () => fn(who, 'ingestActivity', { ...upload, external_id: 'fp-sneak-0001' }),
    adminInviteCodes: () => fn(who, 'adminInviteCodes', { action: 'list' }),
    adminClientErrors: () => fn(who, 'adminClientErrors', { action: 'list' }),
  });

  const snapshot = async (who) => ({
    runs: (await db.query('select id, route_name, notes from runs where created_by_id = $1 order by id', [who.user.id])).map((r) => ({ ...r })),
    zones: (await db.query('select id, name, color from pace_zones where created_by_id = $1 order by id', [who.user.id])).map((r) => ({ ...r })),
    posts: (await db.query('select count(*)::int as n from posts where created_by_id = $1', [who.user.id]))[0].n,
  });

  test('every product call is a 403 once access is gone, and nothing is read or changed', async () => {
    mia = await invitedUser('mia.lapsed@example.com');
    run = (await call('POST', '/api/entities/Run', { token: mia.token, body: aRun })).data;
    zone = (await call('POST', '/api/entities/PaceZone', { token: mia.token, body: { name: 'Easy', zone_number: 1, fast_sec: 540, slow_sec: 600 } })).data;
    assert.ok(run.id && zone.id);
    const filesBefore = fs.readdirSync(uploadDir).length;
    const before = await snapshot(mia);

    await setFree(mia, 'revoked');
    const calls = productCalls(mia, { run: run.id, zone: zone.id });
    assert.equal(Object.keys(calls).length, 18);
    for (const [name, send] of Object.entries(calls)) {
      assert.deepEqual(await send(), NO_ACCESS, name);
    }
    assert.deepEqual(await snapshot(mia), before, 'nothing was created, changed or deleted');
    assert.equal(fs.readdirSync(uploadDir).length, filesBefore, 'no file was stored');
  });

  test('function names cannot be probed without signing in', async () => {
    const UNAUTHORIZED = { status: 401, data: { error: 'Unauthorized' } };
    for (const name of ['socialFeed', 'inviteAccess', 'adminAccess', 'noSuchFunction', 'constructor', 'toString']) {
      assert.deepEqual(await call('POST', `/api/functions/${name}`, { body: {} }), UNAUTHORIZED, name);
      assert.deepEqual(await call('POST', `/api/functions/${name}`, { body: {}, token: 'x.y.z' }), UNAUTHORIZED, `${name}, bad token`);
    }
    // signed in, a name that does not exist is still a plain 404
    for (const name of ['noSuchFunction', 'constructor']) {
      assert.deepEqual(await call('POST', `/api/functions/${name}`, { token: bob.token, body: {} }), {
        status: 404,
        data: { error: `Unknown function "${name}".` },
      });
    }
  });

  test('no token is still a 401, never a 403', async () => {
    assert.equal((await call('GET', '/api/entities/Run')).status, 401);
    assert.equal((await call('POST', '/api/functions/socialFeed', { body: {} })).status, 401);
    assert.equal((await call('POST', '/api/uploads', { raw: png, headers: { 'Content-Type': 'image/png' } })).status, 401);
  });

  test('a person without access can still see their account, their access status and sign out', async () => {
    const me = await call('GET', '/api/auth/me', { token: mia.token });
    assert.equal(me.status, 200);
    assert.equal(me.data.email, 'mia.lapsed@example.com');
    const consent = await call('PUT', '/api/auth/me', { token: mia.token, body: { consent_version: '2026-11' } });
    assert.equal(consent.status, 200);
    assert.equal((await call('POST', '/api/auth/logout', { token: mia.token, body: {} })).status, 200);
    assert.equal((await call('GET', '/api/auth/options')).status, 200);
    assert.equal((await call('GET', '/api/health')).status, 200);
    assert.equal((await call('GET', '/.well-known/apple-app-site-association')).status, 200);
    assert.equal((await call('GET', '/.well-known/assetlinks.json')).status, 200);

    const status = await fn(mia, 'inviteAccess', { action: 'status' });
    assert.deepEqual(status, {
      status: 200,
      data: { allowed: false, reason: null, source: null, plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: false, renews: false, free_pass: false },
    });
  });

  test('redeeming an invite code opens every product call again', async () => {
    const wrong = await fn(mia, 'inviteAccess', { action: 'redeem', code: 'FP-NOPE-NOPE' });
    assert.deepEqual(wrong, { status: 200, data: { allowed: false, error: 'That code is not recognised.' } });
    const redeem = await fn(mia, 'inviteAccess', { action: 'redeem', code: await mintCode() });
    assert.deepEqual(redeem, { status: 200, data: { allowed: true } });
    const status = await fn(mia, 'inviteAccess', { action: 'status' });
    assert.deepEqual(status.data, {
      allowed: true, reason: 'invite', source: 'invite', plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: false, renews: false, free_pass: true,
    });

    const calls = productCalls(mia, { run: run.id, zone: zone.id });
    const refusedAnyway = { challengeBoard: 404, routeDirections: 404, adminInviteCodes: 403, adminClientErrors: 403 };
    for (const [name, send] of Object.entries(calls)) {
      const res = await send();
      if (refusedAnyway[name]) {
        assert.equal(res.status, refusedAnyway[name], name);
        assert.notEqual(res.data.error, NO_ACCESS.data.error, `${name} is refused for its own reason now`);
      } else {
        assert.ok(res.status === 200 || res.status === 201, `${name}: ${res.status} ${JSON.stringify(res.data)}`);
      }
    }
  });

  test('an entitlement that ended four days ago is refused; two days ago is inside the allowance', async () => {
    const quin = await legacyUser('quin.expired@example.com');
    await db.query(
      `insert into entitlements (user_id, source, status, plan, expires_at, external_id)
       values ($1, 'stripe', 'active', 'monthly', $2, 'sub_quin') returning id`,
      [quin.user.id, daysFromNow(-4)]
    );
    assert.deepEqual(await call('POST', '/api/entities/Run/query', { token: quin.token, body: {} }), NO_ACCESS);
    assert.deepEqual(await fn(quin, 'socialFeed'), NO_ACCESS);
    assert.equal((await fn(quin, 'inviteAccess', { action: 'status' })).data.allowed, false);

    await db.query(`update entitlements set expires_at = $2 where user_id = $1 returning id`, [quin.user.id, daysFromNow(-2)]);
    const inside = await call('POST', '/api/entities/Run/query', { token: quin.token, body: {} });
    assert.equal(inside.status, 200);
    const status = (await fn(quin, 'inviteAccess', { action: 'status' })).data;
    assert.deepEqual(
      [status.allowed, status.reason, status.source, status.plan, status.cancel_at_period_end],
      [true, 'subscription', 'stripe', 'monthly', false]
    );
    assert.equal(Math.round((Date.now() - new Date(status.expires_at).getTime()) / 86400000), 2);
  });

  test('a run the phone retries after access lapses gets a clear 403, and saves once access is back', async () => {
    const ravi = await invitedUser('ravi.retry@example.com');
    const first = await fn(ravi, 'ingestActivity', upload);
    assert.equal(first.data.action, 'created');

    await setFree(ravi, 'revoked');
    const queued = { ...upload, external_id: 'fp-lapse-0002', started_at: '2026-11-23T12:00:00Z' };
    for (const body of [queued, { ...upload, distance_mi: 9 }]) {
      const refused = await fn(ravi, 'ingestActivity', body);
      // 403 with a readable `error` is what makes the phone keep the run and try again (native/src/run/queue.ts)
      assert.equal(refused.status, 403);
      assert.equal(refused.data.error, 'Enter an invite code to use VantraRun.');
    }
    const stored = await db.query('select external_id, distance_mi from runs where created_by_id = $1', [ravi.user.id]);
    assert.deepEqual(stored.map((r) => [r.external_id, Number(r.distance_mi)]), [['fp-lapse-0001', 4]], 'nothing stored or changed while refused');

    await setFree(ravi, 'active');
    const retried = await fn(ravi, 'ingestActivity', queued);
    assert.equal(retried.status, 200);
    assert.equal(retried.data.action, 'created', 'the queued run is saved by the retry');
  });

  test('an admin with no entitlement row passes everywhere by role', async () => {
    const login = await call('POST', '/api/auth/login', { body: { email: 'role-only@example.com', password: 'a-long-enough-password' } });
    const boss = { token: login.data.access_token, user: login.data.user };
    assert.equal((await entitlementsOf(boss.user.id)).length, 0);
    assert.equal((await call('POST', '/api/entities/Run/query', { token: boss.token, body: {} })).status, 200);
    assert.equal((await call('POST', '/api/entities/Run', { token: boss.token, body: aRun })).status, 201);
    assert.equal((await call('POST', '/api/uploads', { token: boss.token, raw: png, headers: { 'Content-Type': 'image/png' } })).status, 201);
    assert.equal((await fn(boss, 'socialFeed')).status, 200);
    assert.equal((await fn(boss, 'adminInviteCodes', { action: 'list' })).status, 200);
    assert.equal((await fn(boss, 'ingestActivity', { ...upload, external_id: 'fp-boss-0001' })).status, 200);
    assert.deepEqual((await fn(boss, 'inviteAccess', { action: 'status' })).data, {
      allowed: true, admin: true, reason: 'admin', source: null, plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: false, renews: false, free_pass: false,
    });
  });

  test('a person without access can change or reset their password and delete their account', async () => {
    const zed = await legacyUser('zed.leaving@example.com');
    assert.deepEqual(await call('POST', '/api/entities/Run/query', { token: zed.token, body: {} }), NO_ACCESS);

    const changed = await call('POST', '/api/auth/change-password', {
      token: zed.token,
      body: { currentPassword: 'correct-horse-1', newPassword: 'another-horse-2' },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));

    const ask = await call('POST', '/api/auth/reset-password-request', { body: { email: 'zed.leaving@example.com' } });
    const reset = await call('POST', '/api/auth/reset-password', { body: { resetToken: ask.data.dev_token, newPassword: 'third-horse-3' } });
    assert.equal(reset.status, 200);
    const login = await call('POST', '/api/auth/login', { body: { email: 'zed.leaving@example.com', password: 'third-horse-3' } });
    assert.equal(login.status, 200);

    const report = await call('POST', '/api/client-errors', { token: login.data.access_token, body: { message: 'the paywall crashed' } });
    assert.equal(report.status, 201, 'a crash on the way in can still be reported');

    const gone = await call('DELETE', '/api/auth/me', { token: login.data.access_token, body: { password: 'third-horse-3' } });
    assert.deepEqual(gone, { status: 200, data: { ok: true, deleted: true, apple_subscription: false } });
    assert.equal((await db.query('select id from users where id = $1', [zed.user.id])).length, 0);
  });
});

describe('sign-up needs a code', () => {
  test('no code, unknown code and used code are refused', async () => {
    const body = { email: 'erin2@example.com', password: 'longenough1' };
    assert.equal((await call('POST', '/api/auth/register', { body })).data.error, 'Enter your invite code.');
    assert.equal(
      (await call('POST', '/api/auth/register', { body: { ...body, invite_code: 'FP-NOPE-NOPE' } })).data.error,
      'That code is not recognised.'
    );
    const used = await mintCode();
    await signUpWith('frank@example.com', used);
    const res = await call('POST', '/api/auth/register', { body: { ...body, invite_code: used } });
    assert.equal(res.status, 400);
    assert.equal(res.data.error, 'That code has already been used.');
  });

  test('a valid code, typed loosely, opens the app after verifying', async () => {
    const code = await mintCode();
    const gina = await signUpWith('gina@example.com', `  ${code.toLowerCase()} `);
    const status = await call('POST', '/api/functions/inviteAccess', { token: gina.token, body: { action: 'status' } });
    assert.deepEqual(status.data, {
      allowed: true, reason: 'invite', source: 'invite', plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: false, renews: false, free_pass: true,
    });
    const [row] = await db.query('select status, used_by_email from invite_codes where code = $1', [code]);
    assert.deepEqual({ ...row }, { status: 'used', used_by_email: 'gina@example.com' });
  });

  test('registering without verifying leaves the code available', async () => {
    const code = await mintCode();
    await call('POST', '/api/auth/register', { body: { email: 'hal@example.com', password: 'longenough1', invite_code: code } });
    const [row] = await db.query('select status from invite_codes where code = $1', [code]);
    assert.equal(row.status, 'available');
  });

  test('two sign-ups holding one code: the first to verify wins', async () => {
    const code = await mintCode();
    const a = await call('POST', '/api/auth/register', { body: { email: 'ivy@example.com', password: 'longenough1', invite_code: code } });
    const b = await call('POST', '/api/auth/register', { body: { email: 'jo@example.com', password: 'longenough1', invite_code: code } });
    assert.equal((await call('POST', '/api/auth/verify-otp', { body: { email: 'ivy@example.com', otp_code: a.data.dev_code } })).status, 200);
    const late = await call('POST', '/api/auth/verify-otp', { body: { email: 'jo@example.com', otp_code: b.data.dev_code } });
    assert.equal(late.status, 409);
    const login = await call('POST', '/api/auth/login', { body: { email: 'jo@example.com', password: 'longenough1' } });
    assert.equal(login.status, 403);
    assert.equal(login.data.needs_verification, true);
  });

  test('a password reset does not verify an account that still owes its code', async () => {
    const code = await mintCode();
    const email = 'pat@example.com';
    await call('POST', '/api/auth/register', { body: { email, password: 'longenough1', invite_code: code } });
    const ask = await call('POST', '/api/auth/reset-password-request', { body: { email } });
    const reset = await call('POST', '/api/auth/reset-password', { body: { reset_token: ask.data.dev_token, new_password: 'another-pass-1' } });
    assert.equal(reset.status, 200, JSON.stringify(reset.data));

    const login = await call('POST', '/api/auth/login', { body: { email, password: 'another-pass-1' } });
    assert.equal(login.status, 403, 'still has to verify, which is where the code is claimed');
    assert.equal(login.data.needs_verification, true);
    const [row] = await db.query('select status from invite_codes where code = $1', [code]);
    assert.equal(row.status, 'available');

    const ver = await call('POST', '/api/auth/verify-otp', { body: { email, otp_code: login.data.dev_code } });
    assert.equal(ver.status, 200);
    const [after] = await db.query('select status, used_by_email from invite_codes where code = $1', [code]);
    assert.deepEqual({ ...after }, { status: 'used', used_by_email: email });
  });

  test('an older account with no code can still sign in and redeem one', async () => {
    const kim = await legacyUser('kim@example.com');
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'kim@example.com', password: 'correct-horse-1' } })).status, 200);
    const res = await call('POST', '/api/functions/inviteAccess', { token: kim.token, body: { action: 'redeem', code: await mintCode() } });
    assert.deepEqual(res.data, { allowed: true });
  });
});

describe('sign-up when subscriptions are on', () => {
  // The refusal names what is on offer: a subscription only where one can be bought.
  const NO_ACCESS = { status: 403, data: { error: 'Subscribe or enter an invite code to use VantraRun.', code: 'no_access' } };
  const NO_ACCESS_OFF = { status: 403, data: { error: 'Enter an invite code to use VantraRun.', code: 'no_access' } };
  let open; // the API with SUBSCRIPTIONS=on
  const on = (method, url, options = {}) => call(method, url, { ...options, origin: open.origin });
  const register = (body) => on('POST', '/api/auth/register', { body });
  // These tests already send the password with the emailed code, as the website and the phone do.
  const verify = (email, code, password = 'longenough1') =>
    on('POST', '/api/auth/verify-otp', { body: { email, otp_code: code, ...(password === null ? {} : { password }) } });
  const WRONG_CODE = { status: 400, data: { error: 'That code is wrong or has expired.' } };
  // A sign-up with no invite code is not mailed a second code within a minute of the first
  // (see 'open sign-up cannot be used to send mail'). Where a test needs the next email, a
  // few minutes pass first: the codes this address was sent so far become that much older.
  const aFewMinutesLater = (email) =>
    db.query(
      `update auth_codes set created_date = created_date - interval '5 minutes'
        where user_id = (select id from users where email = $1) returning id`,
      [email]
    );
  // Sign-ups are limited per address; these tests come from their own (see TRUST_PROXY in src/lib/http.js).
  const from = (address) => ({ 'X-Forwarded-For': address });
  const withProxy = async (work) => {
    process.env.TRUST_PROXY = 'true';
    try {
      await work();
    } finally {
      delete process.env.TRUST_PROXY;
    }
  };

  before(async () => {
    open = await startApp({ subscriptions: true });
  });
  after(async () => {
    await open?.close();
  });

  test('the switch is off unless SUBSCRIPTIONS is exactly "on"', () => {
    assert.equal(loadConfig({ NODE_ENV: 'test' }).subscriptions, false);
    assert.equal(loadConfig({ NODE_ENV: 'test', SUBSCRIPTIONS: 'off' }).subscriptions, false);
    assert.equal(loadConfig({ NODE_ENV: 'test', SUBSCRIPTIONS: '' }).subscriptions, false);
    assert.equal(loadConfig({ NODE_ENV: 'test', SUBSCRIPTIONS: 'true' }).subscriptions, false);
    assert.equal(loadConfig({ NODE_ENV: 'test', SUBSCRIPTIONS: 'on' }).subscriptions, true);
    assert.equal(testConfig.subscriptions, false, 'the suite itself runs with it off');
  });

  test('the sign-in options say whether subscriptions are on', async () => {
    const off = await call('GET', '/api/auth/options');
    assert.deepEqual(off, { status: 200, data: { name: 'VantraRun', auth_config: { mfa_policy: 'off', providers: [] }, subscriptions: false } });
    const yes = await on('GET', '/api/auth/options');
    assert.deepEqual(yes, { status: 200, data: { name: 'VantraRun', auth_config: { mfa_policy: 'off', providers: [] }, subscriptions: true } });
  });

  test('with the switch off, sign-up without a code is refused exactly as before', async () => {
    const body = { email: 'nocode.off@example.com', password: 'longenough1' };
    // (a sign-up with the field left out altogether is in 'sign-up needs a code' above)
    assert.deepEqual(await call('POST', '/api/auth/register', { body: { ...body, invite_code: '   ' } }), { status: 400, data: { error: 'Enter your invite code.' } });
    assert.equal((await db.query(`select id from users where email = 'nocode.off@example.com'`, [])).length, 0);
  });

  test('sign-up with no code makes an account that signs in and has no access', async () => {
    const email = 'nocode.on@example.com';
    const reg = await register({ email, password: 'longenough1', full_name: 'No Code' });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    assert.equal(reg.data.ok, true);
    const [held] = await db.query('select pending_invite_code, email_verified_at from users where email = $1', [email]);
    assert.equal(held.pending_invite_code ?? null, null);
    assert.equal(held.email_verified_at ?? null, null);

    const ver = await verify(email, reg.data.dev_code);
    assert.equal(ver.status, 200, JSON.stringify(ver.data));
    assert.ok(ver.data.access_token);
    assert.equal(ver.data.user.email, email);
    const token = ver.data.access_token;
    assert.equal((await on('GET', '/api/auth/me', { token })).status, 200);
    assert.equal((await entitlementsOf(ver.data.user.id)).length, 0);
    assert.equal((await db.query('select id from access_grants where user_id = $1', [ver.data.user.id])).length, 0);

    const status = await on('POST', '/api/functions/inviteAccess', { token, body: { action: 'status' } });
    assert.deepEqual(status.data, {
      allowed: false, reason: null, source: null, plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: true, renews: false, free_pass: false,
    });
    assert.deepEqual(await on('POST', '/api/entities/Run/query', { token, body: {} }), NO_ACCESS);
    assert.deepEqual(await on('POST', '/api/entities/Run', { token, body: { distance_mi: 1, duration_sec: 600 } }), NO_ACCESS);
    assert.deepEqual(await on('POST', '/api/functions/socialFeed', { token, body: {} }), NO_ACCESS);
    // the same account is just as closed on an instance with the switch off
    assert.deepEqual(await call('POST', '/api/entities/Run/query', { token, body: {} }), NO_ACCESS_OFF);
    assert.deepEqual(await call('POST', '/api/uploads', { token, raw: 'x', headers: { 'Content-Type': 'image/png' } }), NO_ACCESS_OFF);
    assert.deepEqual(await on('POST', '/api/uploads', { token, raw: 'x', headers: { 'Content-Type': 'image/png' } }), NO_ACCESS);
    assert.deepEqual(await call('POST', '/api/functions/ingestActivity', { token, body: {} }), NO_ACCESS_OFF);
    assert.deepEqual(await on('POST', '/api/functions/ingestActivity', { token, body: {} }), NO_ACCESS);

    const redeem = await on('POST', '/api/functions/inviteAccess', { token, body: { action: 'redeem', code: await mintCode() } });
    assert.deepEqual(redeem.data, { allowed: true });
    assert.equal((await on('POST', '/api/entities/Run/query', { token, body: {} })).status, 200);
    assert.equal((await on('POST', '/api/entities/Run', { token, body: { distance_mi: 1, duration_sec: 600 } })).status, 201);
    const after = await on('POST', '/api/functions/inviteAccess', { token, body: { action: 'status' } });
    assert.deepEqual([after.data.allowed, after.data.reason, after.data.subscriptions], [true, 'invite', true]);
  });

  test('a code given at sign-up is still checked, held and claimed as today', async () => {
    const body = { email: 'withcode.on@example.com', password: 'longenough1' };
    assert.deepEqual(await register({ ...body, invite_code: 'FP-NOPE-NOPE' }), { status: 400, data: { error: 'That code is not recognised.' } });
    const used = await mintCode();
    await invitedUser('first.on@example.com', used);
    assert.deepEqual(await register({ ...body, invite_code: used }), { status: 400, data: { error: 'That code has already been used.' } });
    assert.equal((await db.query('select id from users where email = $1', [body.email])).length, 0, 'a refused code makes no account');

    const code = await mintCode();
    const reg = await register({ ...body, invite_code: ` ${code.toLowerCase()} ` });
    assert.equal(reg.status, 200);
    const [held] = await db.query('select pending_invite_code from users where email = $1', [body.email]);
    assert.equal(held.pending_invite_code, code);
    assert.equal((await db.query('select status from invite_codes where code = $1', [code]))[0].status, 'available', 'not claimed before verifying');
    const ver = await verify(body.email, reg.data.dev_code);
    assert.equal(ver.status, 200);
    assert.equal((await db.query('select status from invite_codes where code = $1', [code]))[0].status, 'used');
    assert.equal((await on('POST', '/api/entities/Run/query', { token: ver.data.access_token, body: {} })).status, 200);
  });

  test('someone who re-registers your email cannot get you verified on their password', () => withProxy(async () => {
    const email = 'vic.tim@example.com';
    const signUp = (password, address) => on('POST', '/api/auth/register', { body: { email, password }, headers: from(address) });
    const login = (password) => on('POST', '/api/auth/login', { body: { email, password } });
    const verified = async () => Boolean((await db.query('select email_verified_at from users where email = $1', [email]))[0].email_verified_at);

    assert.equal((await signUp('victim-pass-V1', '198.51.100.1')).status, 200);
    // Before the victim types their code, someone else signs up with the same address
    // and their own password. The new code goes to the victim's inbox, not to them.
    await aFewMinutesLater(email);
    const hijack = await signUp('attacker-pass-A1', '198.51.100.2');
    assert.equal(hijack.status, 200);

    // The victim types the code that arrived, with the password they chose: refused,
    // because the account now holds someone else's password.
    assert.deepEqual(await verify(email, hijack.data.dev_code, 'victim-pass-V1'), WRONG_CODE);
    assert.equal(await verified(), false);

    // The other person never sees the code: they cannot guess it in, and signing in only
    // sends the victim another code.
    const guess = hijack.data.dev_code === '000000' ? '111111' : '000000';
    assert.deepEqual(await verify(email, guess, 'attacker-pass-A1'), WRONG_CODE);
    const theirLogin = await login('attacker-pass-A1');
    assert.equal(theirLogin.status, 403);
    assert.equal(theirLogin.data.access_token, undefined);
    assert.equal(await verified(), false);

    // The victim starts again with their own password and gets in.
    await aFewMinutesLater(email);
    const again = await signUp('victim-pass-V1', '198.51.100.1');
    assert.equal(again.status, 200);
    const code = again.data.dev_code;
    assert.deepEqual(await verify(email, code, null), WRONG_CODE, 'with subscriptions on the password is required');
    assert.deepEqual(await verify(email, code, ''), WRONG_CODE);
    assert.deepEqual(await verify(email, code, 'attacker-pass-A1'), WRONG_CODE);
    assert.equal(await verified(), false);
    // none of those refusals used the code up
    const ok = await verify(email, code, 'victim-pass-V1');
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.ok(ok.data.access_token);

    assert.equal((await login('attacker-pass-A1')).status, 401);
    assert.equal((await login('victim-pass-V1')).status, 200);
  }));

  test('with the switch off the password is optional at verification, and a wrong one does not burn the code', () => withProxy(async () => {
    const email = 'old.phone@example.com';
    const verifyOff = (body) => call('POST', '/api/auth/verify-otp', { body: { email, ...body } });
    const reg = await call('POST', '/api/auth/register', {
      body: { email, password: 'longenough1', invite_code: await mintCode() },
      headers: from('198.51.100.3'),
    });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    assert.deepEqual(await verifyOff({ otp_code: reg.data.dev_code, password: 'not-the-password' }), WRONG_CODE);
    assert.deepEqual(await verifyOff({ otp_code: reg.data.dev_code, password: 'not-the-password' }), WRONG_CODE);
    // an installed phone build sends no password: still accepted, with the same code
    const ok = await verifyOff({ otp_code: reg.data.dev_code });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.ok(ok.data.access_token);
  }));

  test('with the switch off, the right password with the code is accepted too', () => withProxy(async () => {
    const email = 'new.phone@example.com';
    const reg = await call('POST', '/api/auth/register', {
      body: { email, password: 'longenough1', invite_code: await mintCode() },
      headers: from('198.51.100.3'),
    });
    const ok = await call('POST', '/api/auth/verify-otp', { body: { email, otp_code: reg.data.dev_code, password: 'longenough1' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    // an address with no account gets the same answer as a wrong code
    const nobody = await call('POST', '/api/auth/verify-otp', { body: { email: 'nobody.at.all@example.com', otp_code: '123456', password: 'longenough1' } });
    assert.deepEqual(nobody, WRONG_CODE);
  }));

  test('starting again without the code lets go of the code that was held', async () => {
    const email = 'changed.mind@example.com';
    const code = await mintCode();
    await register({ email, password: 'longenough1', invite_code: code });
    await aFewMinutesLater(email);
    const again = await register({ email, password: 'longenough1', invite_code: '  ' });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    const ver = await verify(email, again.data.dev_code);
    assert.equal(ver.status, 200);
    assert.equal((await db.query('select status from invite_codes where code = $1', [code]))[0].status, 'available');
    assert.deepEqual(await on('POST', '/api/entities/Run/query', { token: ver.data.access_token, body: {} }), NO_ACCESS);
  });
});

describe('the owner sees and controls access', () => {
  const NO_ACCESS = { status: 403, data: { error: 'Enter an invite code to use VantraRun.', code: 'no_access' } };
  const access = (who, body) => call('POST', '/api/functions/adminAccess', { token: who.token, body });
  const runs = (who) => call('POST', '/api/entities/Run/query', { token: who.token, body: {} });
  const find = async (email) => (await access(admin, { action: 'list', search: email })).data.people.find((p) => p.email === email);
  let invited;
  let legacy;
  let inviteCode;

  before(async () => {
    inviteCode = await mintCode();
    invited = await invitedUser('ines.invited@example.com', inviteCode);
    legacy = await legacyUser('lars.legacy@example.com');
  });

  test('only admins may use it', async () => {
    for (const body of [{ action: 'list' }, { action: 'grant', email: 'lars.legacy@example.com' }, { action: 'revoke', entitlement_id: 'x' }, {}]) {
      assert.deepEqual(await access(invited, body), { status: 403, data: { error: 'Admins only' } });
      assert.deepEqual(await access(legacy, body), NO_ACCESS);
    }
    assert.equal((await call('POST', '/api/functions/adminAccess', { body: { action: 'list' } })).status, 401);
    assert.equal(await hasAccess(db, await userRow(legacy.user.id)), false, 'the refused grant gave nothing');
  });

  test('the list shows each person, whether they have access and why', async () => {
    const list = await access(admin, { action: 'list' });
    assert.equal(list.status, 200, JSON.stringify(list.data));
    const people = list.data.people;
    assert.ok(people.length >= 10 && people.length <= 200);
    const created = (await db.query('select id from users order by created_date desc, id desc limit 200', [])).map((u) => u.id);
    assert.deepEqual(people.map((p) => p.user_id), created, 'newest accounts first');
    assert.ok(!JSON.stringify(people).includes('password_hash'));
    assert.ok(!JSON.stringify(people).includes('token_version'));

    const ines = people.find((p) => p.email === 'ines.invited@example.com');
    assert.deepEqual(
      { ...ines, entitlements: ines.entitlements.map(({ id, created_date, ...rest }) => rest) },
      {
        user_id: invited.user.id, email: 'ines.invited@example.com', full_name: 'ines.invited', role: 'user',
        allowed: true, reason: 'invite', source: 'invite', plan: null, expires_at: null, cancel_at_period_end: false,
        entitlements: [{
          source: 'invite', status: 'active', plan: null, expires_at: null, granted_by: inviteCode, note: null,
          cancel_at_period_end: false, revoked_by: null, revoked_at: null,
        }],
      }
    );
    assert.match(ines.entitlements[0].id, /^[0-9a-f-]{36}$/);
    assert.ok(!Number.isNaN(new Date(ines.entitlements[0].created_date).getTime()));

    const lars = people.find((p) => p.email === 'lars.legacy@example.com');
    assert.deepEqual(
      [lars.allowed, lars.reason, lars.source, lars.plan, lars.expires_at, lars.entitlements],
      [false, null, null, null, null, []]
    );
    const boss = people.find((p) => p.email === 'admin@example.com');
    assert.deepEqual([boss.role, boss.allowed, boss.reason], ['admin', true, 'admin']);
  });

  test('search matches part of the email and nothing else', async () => {
    const some = await access(admin, { action: 'list', search: '  LEGACY@exam ' });
    assert.deepEqual(some.data.people.map((p) => p.email), ['lars.legacy@example.com']);
    assert.deepEqual((await access(admin, { action: 'list', search: 'nobody-by-this-name' })).data.people, []);
    // % and _ are ordinary characters in a search, not wildcards
    assert.deepEqual((await access(admin, { action: 'list', search: '%' })).data.people, []);
    assert.deepEqual((await access(admin, { action: 'list', search: 'lars_legacy' })).data.people, []);
  });

  test('a free grant by email opens a closed account, and granting twice is harmless', async () => {
    assert.deepEqual(await runs(legacy), NO_ACCESS);
    const grant = await access(admin, { action: 'grant', email: ' Lars.Legacy@Example.com ', note: 'club coach' });
    assert.equal(grant.status, 200, JSON.stringify(grant.data));
    assert.equal(grant.data.ok, true);
    const { id, created_date: createdDate, ...rest } = grant.data.entitlement;
    assert.deepEqual(rest, { source: 'admin', status: 'active', plan: null, expires_at: null, granted_by: 'admin@example.com', note: 'club coach' });
    assert.ok(id && createdDate);
    assert.equal((await runs(legacy)).status, 200);

    const again = await access(admin, { action: 'grant', email: 'lars.legacy@example.com' });
    assert.equal(again.status, 200);
    assert.equal(again.data.entitlement.id, id);
    assert.equal((await entitlementsOf(legacy.user.id)).length, 1);

    const lars = await find('lars.legacy@example.com');
    assert.deepEqual([lars.allowed, lars.reason, lars.source, lars.entitlements.length], [true, 'granted', 'admin', 1]);
  });

  test('an email with no account is a 404 that says what to do instead', async () => {
    assert.deepEqual(await access(admin, { action: 'grant', email: 'not.here.yet@example.com' }), {
      status: 404,
      data: { error: 'No account with that email yet. Send them an invite code instead.' },
    });
    assert.equal((await access(admin, { action: 'grant' })).status, 404);
    assert.equal((await db.query(`select id from users where email = 'not.here.yet@example.com'`, [])).length, 0);
  });

  test('removing the free pass closes the account again; granting brings it back', async () => {
    const [pass] = await entitlementsOf(legacy.user.id);
    assert.deepEqual(await access(admin, { action: 'revoke', entitlement_id: pass.id }), { status: 200, data: { ok: true } });
    assert.deepEqual(await runs(legacy), NO_ACCESS);
    const lars = await find('lars.legacy@example.com');
    assert.deepEqual([lars.allowed, lars.reason, lars.entitlements.map((e) => e.status)], [false, null, ['revoked']]);
    assert.deepEqual(await access(admin, { action: 'revoke', entitlement_id: pass.id }), { status: 200, data: { ok: true } }, 'twice is harmless');

    const back = await access(admin, { action: 'grant', email: 'lars.legacy@example.com', note: 'second time' });
    assert.deepEqual([back.data.entitlement.id, back.data.entitlement.status, back.data.entitlement.note], [pass.id, 'active', 'second time']);
    assert.equal((await runs(legacy)).status, 200);
  });

  test('an invite-code pass can be removed too, and a new code brings the person back', async () => {
    const [pass] = await entitlementsOf(invited.user.id);
    assert.equal(pass.source, 'invite');
    assert.equal((await access(admin, { action: 'revoke', entitlement_id: pass.id })).status, 200);
    assert.deepEqual(await runs(invited), NO_ACCESS);
    const code = await mintCode();
    const redeem = await call('POST', '/api/functions/inviteAccess', { token: invited.token, body: { action: 'redeem', code } });
    assert.deepEqual(redeem.data, { allowed: true });
    assert.equal((await runs(invited)).status, 200);
    assert.deepEqual((await entitlementsOf(invited.user.id)).map((r) => [r.source, r.status, r.granted_by]), [['invite', 'active', code]]);
  });

  test('removing a free pass leaves a paid subscription on the same account alone', async () => {
    const [paid] = await db.query(
      `insert into entitlements (user_id, source, status, plan, expires_at, external_id)
       values ($1, 'stripe', 'active', 'annual', $2, 'sub_ines') returning *`,
      [invited.user.id, daysFromNow(200)]
    );
    const [free] = (await entitlementsOf(invited.user.id)).filter((r) => r.source === 'invite');
    assert.equal((await find('ines.invited@example.com')).reason, 'subscription');

    assert.equal((await access(admin, { action: 'revoke', entitlement_id: free.id })).status, 200);
    assert.equal((await runs(invited)).status, 200, 'the paid entitlement still opens the product');
    const ines = await find('ines.invited@example.com');
    assert.deepEqual([ines.allowed, ines.reason, ines.source, ines.plan], [true, 'subscription', 'stripe', 'annual']);
    assert.deepEqual(
      ines.entitlements.map((e) => [e.source, e.status]).sort(),
      [['invite', 'revoked'], ['stripe', 'active']]
    );

    // a paid one cannot be removed from here
    assert.deepEqual(await access(admin, { action: 'revoke', entitlement_id: paid.id }), {
      status: 400,
      data: { error: 'Paid subscriptions are cancelled with the payment provider.' },
    });
    assert.equal((await db.query('select status from entitlements where id = $1', [paid.id]))[0].status, 'active');
  });

  test('revoke needs a real entitlement', async () => {
    assert.equal((await access(admin, { action: 'revoke' })).status, 400);
    assert.equal((await access(admin, { action: 'revoke', entitlement_id: 'nope' })).status, 404);
    assert.equal((await access(admin, { action: 'revoke', entitlement_id: '00000000-0000-4000-8000-000000000000' })).status, 404);
    assert.equal((await access(admin, { action: 'dance' })).status, 400);
  });
});

describe('ingestActivity (native contract)', () => {
  const run = {
    kind: 'run',
    external_id: 'HK-UUID-1',
    source: 'apple',
    distance_mi: '5.123',
    duration_sec: 2490,
    started_at: '2026-11-18T11:00:00Z',
    points: [{ lat: 40.1, lng: -74.2 }, { lat: 999, lng: 0 }, { lat: 'x' }],
    splits: [{ mile: 1, pace_sec: 480 }, { mile: 0, pace_sec: 400 }],
    avg_hr: 151.6,
  };

  test('first send creates, second send updates', async () => {
    const first = await call('POST', '/api/functions/ingestActivity', { token: alice.token, body: run });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.action, 'created');
    assert.equal(first.data.distance_mi, 5.12);
    assert.equal(first.data.avg_pace_sec, 486);
    assert.equal(first.data.points, 1);

    const second = await call('POST', '/api/functions/ingestActivity', { token: alice.token, body: { ...run, duration_sec: 2400, avg_hr: undefined } });
    assert.equal(second.data.action, 'updated');
    assert.equal(second.data.run_id, first.data.run_id);

    const stored = await call('GET', `/api/entities/Run/${first.data.run_id}`, { token: alice.token });
    assert.equal(stored.data.duration_sec, 2400);
    assert.equal(stored.data.avg_hr, 152, 'fields not sent are left alone on update');
    assert.deepEqual(stored.data.splits, [{ mile: 1, pace_sec: 480 }]);
  });

  test('same external id from another user is a separate record', async () => {
    const res = await call('POST', '/api/functions/ingestActivity', { token: bob.token, body: run });
    assert.equal(res.data.action, 'created');
  });

  test('workout: volume computed, bad sets dropped', async () => {
    const res = await call('POST', '/api/functions/ingestActivity', {
      token: alice.token,
      body: {
        kind: 'workout',
        external_id: 'HK-W-1',
        source: 'apple',
        name: 'Push A',
        exercises: [
          { name: 'Bench press', muscle: 'chest', sets: [{ reps: 8, weight: 185 }, { reps: 8, weight: 185 }, { reps: 5 }] },
          { name: 'Push-up', sets: [{ reps: 20, weight: 0 }] },
          { name: 'Nothing valid', sets: [{ reps: -1, weight: 10 }] },
        ],
        set_count: 999,
        total_volume: 1,
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.action, 'created');
    assert.equal(res.data.set_count, 3);
    assert.equal(res.data.total_volume, 2960);
    assert.equal(res.data.exercises, 2);
  });

  test('contract errors', async () => {
    const send = (body) => call('POST', '/api/functions/ingestActivity', { token: alice.token, body });
    assert.equal((await send({ ...run, external_id: '' })).status, 400);
    assert.equal((await send({ ...run, distance_mi: 0 })).status, 400);
    assert.equal((await send({ ...run, duration_sec: 300000 })).status, 400);
    assert.equal((await send({ ...run, started_at: 'yesterday-ish' })).status, 400);
    assert.equal((await send({ kind: 'swim', external_id: 'x' })).status, 400);
    assert.equal((await send({ kind: 'workout', external_id: 'x', exercises: [{ name: 'Curl', sets: [{ reps: 10 }] }] })).status, 400);
    const unauth = await call('POST', '/api/functions/ingestActivity', { body: run });
    assert.deepEqual(unauth, { status: 401, data: { error: 'Unauthorized' } });
  });

  test('no accepted invite code -> 403, nothing stored', async () => {
    const lee = await legacyUser('lee@example.com');
    const res = await call('POST', '/api/functions/ingestActivity', { token: lee.token, body: run });
    assert.deepEqual(res, { status: 403, data: { error: 'Enter an invite code to use VantraRun.', code: 'no_access' } });
    assert.equal((await db.query('select id from runs where created_by_id = $1', [lee.user.id])).length, 0);
    // and they cannot read runs either: the whole product is closed, not only the upload
    const mine = await call('POST', '/api/entities/Run/query', { token: lee.token, body: {} });
    assert.deepEqual(mine, { status: 403, data: { error: 'Enter an invite code to use VantraRun.', code: 'no_access' } });
  });

  test('admins upload without a code', async () => {
    await db.query('delete from access_grants where user_id = $1 returning id', [admin.user.id]);
    await db.query('delete from entitlements where user_id = $1 returning id', [admin.user.id]);
    const res = await call('POST', '/api/functions/ingestActivity', { token: admin.token, body: { ...run, external_id: 'HK-ADMIN-1' } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  });
});

describe('runs recorded by FitPro', () => {
  const liveRun = {
    kind: 'run', source: 'fitpro', external_id: 'fp-run-0001',
    distance_mi: 3.1, duration_sec: 1600, started_at: '2026-11-20T12:00:00Z',
    target_zone_name: 'Zone 2', target_fast_sec: 495, target_slow_sec: 540,
    in_zone_pct: 71.6, min_hr: 98.4, avg_hr: 141, max_hr: 163,
    hr_target_min: 125, hr_target_max: 145, hr_in_zone_pct: 64,
  };
  const ingest = (who, body) => call('POST', '/api/functions/ingestActivity', { token: who.token, body });
  const stored = async (who, id) => (await call('GET', `/api/entities/Run/${id}`, { token: who.token })).data;

  test('a FitPro run stores its zone and heart-rate stats', async () => {
    const route = await call('POST', '/api/entities/Route', { token: alice.token, body: { name: 'River loop' } });
    const res = await ingest(alice, { ...liveRun, route_id: route.data.id });
    assert.equal(res.data.action, 'created', JSON.stringify(res.data));
    const run = await stored(alice, res.data.run_id);
    assert.equal(run.route_id, route.data.id);
    assert.equal(run.route_name, 'Free run');
    assert.deepEqual(
      [run.target_zone_name, run.target_fast_sec, run.target_slow_sec, run.in_zone_pct],
      ['Zone 2', 495, 540, 72]
    );
    assert.deepEqual(
      [run.min_hr, run.max_hr, run.hr_target_min, run.hr_target_max, run.hr_in_zone_pct],
      [98, 163, 125, 145, 64]
    );
  });

  test('a retried FitPro upload updates the same run', async () => {
    const again = await ingest(alice, liveRun);
    assert.equal(again.data.action, 'updated');
  });

  test('bad optional values are dropped, never rejected', async () => {
    const bobRoute = await call('POST', '/api/entities/Route', { token: bob.token, body: { name: 'Not yours' } });
    const res = await ingest(alice, {
      ...liveRun, external_id: 'fp-run-0002', started_at: '2026-11-21T12:00:00Z',
      route_id: bobRoute.data.id, target_fast_sec: 600, target_slow_sec: 500,
      in_zone_pct: 140, min_hr: 5, hr_target_max: 999,
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const run = await stored(alice, res.data.run_id);
    for (const f of ['route_id', 'target_fast_sec', 'target_slow_sec', 'in_zone_pct', 'min_hr', 'hr_target_max']) {
      assert.equal(run[f] ?? null, null, f);
    }
    assert.equal(run.hr_target_min, 125);
  });

  test('a route deleted before the upload arrives does not block it', async () => {
    const res = await ingest(alice, {
      ...liveRun, external_id: 'fp-run-0003', started_at: '2026-11-22T12:00:00Z',
      route_id: '00000000-0000-4000-8000-000000000000',
    });
    assert.equal(res.data.action, 'created', JSON.stringify(res.data));
    const junk = await ingest(alice, { ...liveRun, external_id: 'fp-run-0004', started_at: '2026-11-24T12:00:00Z', route_id: 'not-a-uuid' });
    assert.equal(junk.data.action, 'created', JSON.stringify(junk.data));
  });

  test('a FitPro run stores its elevation gain and loss, in whole feet', async () => {
    const res = await ingest(alice, {
      ...liveRun, external_id: 'fp-run-elev-1', started_at: '2026-10-01T12:00:00Z',
      elevation_gain_ft: 312.4, elevation_loss_ft: '298.6',
    });
    assert.equal(res.data.action, 'created', JSON.stringify(res.data));
    const run = await stored(alice, res.data.run_id);
    assert.deepEqual([run.elevation_gain_ft, run.elevation_loss_ft], [312, 299]);
    // A flat run is a real measurement: zero is stored as zero.
    const flat = await ingest(alice, {
      ...liveRun, external_id: 'fp-run-elev-2', started_at: '2026-10-02T12:00:00Z',
      elevation_gain_ft: 0, elevation_loss_ft: 0,
    });
    const flatRun = await stored(alice, flat.data.run_id);
    assert.deepEqual([flatRun.elevation_gain_ft, flatRun.elevation_loss_ft], [0, 0]);
  });

  test('a FitPro run without elevation has none, never zero', async () => {
    const res = await ingest(alice, { ...liveRun, external_id: 'fp-run-elev-3', started_at: '2026-10-03T12:00:00Z' });
    assert.equal(res.data.action, 'created', JSON.stringify(res.data));
    const run = await stored(alice, res.data.run_id);
    assert.deepEqual([run.elevation_gain_ft ?? null, run.elevation_loss_ft ?? null], [null, null]);
    // A retry that leaves the fields out keeps what an earlier upload stored.
    const first = await ingest(alice, {
      ...liveRun, external_id: 'fp-run-elev-4', started_at: '2026-10-04T12:00:00Z', elevation_gain_ft: 80, elevation_loss_ft: 75,
    });
    const again = await ingest(alice, { ...liveRun, external_id: 'fp-run-elev-4', started_at: '2026-10-04T12:00:00Z' });
    assert.equal(again.data.action, 'updated');
    assert.equal((await stored(alice, first.data.run_id)).elevation_gain_ft, 80);
  });

  test('elevation that makes no sense is dropped, never rejected', async () => {
    const bad = [-1, 100001, 'lots', Infinity, null, true, {}];
    for (const [index, value] of bad.entries()) {
      const res = await ingest(alice, {
        ...liveRun, external_id: `fp-run-elev-bad-${index}`, started_at: `2026-10-${10 + index}T12:00:00Z`,
        elevation_gain_ft: value, elevation_loss_ft: 40,
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const run = await stored(alice, res.data.run_id);
      assert.equal(run.elevation_gain_ft ?? null, null, `gain ${JSON.stringify(value)}`);
      // Each value is judged on its own.
      assert.equal(run.elevation_loss_ft, 40);
    }
    const edge = await ingest(alice, {
      ...liveRun, external_id: 'fp-run-elev-edge', started_at: '2026-10-20T12:00:00Z', elevation_gain_ft: 100000, elevation_loss_ft: 100000.6,
    });
    const run = await stored(alice, edge.data.run_id);
    assert.deepEqual([run.elevation_gain_ft, run.elevation_loss_ft ?? null], [100000, null]);
  });

  test('elevation is taken from FitPro runs only', async () => {
    const res = await ingest(alice, {
      kind: 'run', source: 'apple', external_id: 'HK-ELEV-1',
      distance_mi: 2, duration_sec: 1200, started_at: '2026-09-01T12:00:00Z', elevation_gain_ft: 500, elevation_loss_ft: 500,
    });
    assert.equal(res.data.action, 'created', JSON.stringify(res.data));
    const run = await stored(alice, res.data.run_id);
    assert.deepEqual([run.elevation_gain_ft ?? null, run.elevation_loss_ft ?? null], [null, null]);
  });

  test("the watch's copy of a FitPro run is skipped", async () => {
    const res = await ingest(alice, {
      kind: 'run', source: 'apple', external_id: 'HK-DUP-1',
      distance_mi: 3.0, duration_sec: 1500, started_at: '2026-11-20T12:01:00Z',
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.action, 'skipped');
    assert.equal(res.data.reason, 'overlaps_fitpro_run');
    assert.equal(res.data.source, 'apple');
    const original = await ingest(alice, liveRun);
    assert.equal(res.data.run_id, original.data.run_id);
    const [count] = await db.query(`select count(*)::int as n from runs where external_id = 'HK-DUP-1'`, []);
    assert.equal(count.n, 0);
  });

  test('a run that only brushes a FitPro run is imported', async () => {
    const res = await ingest(alice, {
      kind: 'run', source: 'apple', external_id: 'HK-LATER-1',
      distance_mi: 2, duration_sec: 1200, started_at: '2026-11-20T12:25:00Z',
    });
    assert.equal(res.data.action, 'created');
  });

  test('a FitPro run that stopped early does not swallow the full run from the watch', async () => {
    const stub = await ingest(alice, { ...liveRun, external_id: 'fp-run-stub', distance_mi: 0.2, duration_sec: 120, started_at: '2026-11-19T12:00:00Z' });
    assert.equal(stub.data.action, 'created');
    const full = await ingest(alice, {
      kind: 'run', source: 'apple', external_id: 'HK-FULL-1',
      distance_mi: 6.2, duration_sec: 3600, started_at: '2026-11-19T12:00:00Z',
    });
    assert.equal(full.data.action, 'created', 'two minutes of overlap is not the same run as an hour');
  });

  test("another person's FitPro run never causes a skip", async () => {
    const res = await ingest(bob, {
      kind: 'run', source: 'apple', external_id: 'HK-BOB-1',
      distance_mi: 3, duration_sec: 1500, started_at: '2026-11-20T12:01:00Z',
    });
    assert.equal(res.data.action, 'created');
  });

  test('a run already imported keeps updating after a FitPro run overlaps it', async () => {
    const imported = { kind: 'run', source: 'apple', external_id: 'HK-BOB-2', distance_mi: 3, duration_sec: 1500, started_at: '2026-11-23T12:00:00Z' };
    assert.equal((await ingest(bob, imported)).data.action, 'created');
    const live = await ingest(bob, { ...liveRun, external_id: 'fp-run-bob-1', started_at: '2026-11-23T12:00:30Z' });
    assert.equal(live.data.action, 'created', 'a FitPro upload that arrives after the import still saves');
    assert.equal((await ingest(bob, imported)).data.action, 'updated');
  });
});

describe('route directions', () => {
  test('router off -> not available; not your route -> 404', async () => {
    const route = await call('POST', '/api/entities/Route', {
      token: alice.token,
      body: { name: 'Two points', points: [{ lat: 40.7, lng: -74.0 }, { lat: 40.71, lng: -74.0 }] },
    });
    const mine = await call('POST', '/api/functions/routeDirections', { token: alice.token, body: { route_id: route.data.id } });
    assert.deepEqual(mine, { status: 200, data: { available: false, maneuvers: [] } });
    const theirs = await call('POST', '/api/functions/routeDirections', { token: bob.token, body: { route_id: route.data.id } });
    assert.deepEqual(theirs, { status: 404, data: { error: 'Route not found.' } });
    const junk = await call('POST', '/api/functions/routeDirections', { token: alice.token, body: { route_id: 'nope' } });
    assert.equal(junk.status, 404);
    const none = await call('POST', '/api/functions/routeDirections', { token: alice.token, body: {} });
    assert.equal(none.status, 404);
  });

  test('an off-road waypoint is kept on the saved route and drawn as a straight line', async () => {
    const points = [{ lat: 40.7, lng: -74.0 }, { lat: 40.71, lng: -74.0, offroad: true }, { lat: 40.72, lng: -74.0 }];
    const route = await call('POST', '/api/entities/Route', { token: alice.token, body: { name: 'Across the field', points } });
    assert.ok(route.status === 200 || route.status === 201);
    const saved = await call('GET', '/api/entities/Route/' + route.data.id, { token: alice.token });
    assert.deepEqual(saved.data.points, points);

    const snap = await call('POST', '/api/functions/snapRoute', { token: alice.token, body: { points: points.slice(0, 2) } });
    assert.equal(snap.status, 200);
    assert.equal(snap.data.snapped, true, 'an all off-road route is not a routing failure');
    assert.equal(snap.data.path.length, 2);
  });
});

describe('social feed', () => {
  test('friends see non-private posts after accepting', async () => {
    const before = await call('POST', '/api/functions/socialFeed', { token: bob.token, body: {} });
    assert.ok(before.data.posts.every((p) => p.created_by_id === bob.user.id));

    const link = await call('POST', '/api/entities/Connection', {
      token: bob.token,
      body: { from_user_id: bob.user.id, to_user_id: alice.user.id, from_handle: 'bob' },
    });
    assert.equal(link.status, 201);
    assert.equal(link.data.status, 'pending');
    const accept = await call('PUT', `/api/entities/Connection/${link.data.id}`, { token: alice.token, body: { status: 'accepted' } });
    assert.equal(accept.status, 200);

    await call('POST', '/api/entities/Post', { token: alice.token, body: { kind: 'run', title: 'secret', visibility: 'private' } });
    const feed = await call('POST', '/api/functions/socialFeed', { token: bob.token, body: {} });
    const titles = feed.data.posts.map((p) => p.title).sort();
    assert.deepEqual(titles, ['friends run', 'public run']);
    assert.deepEqual(feed.data.friend_ids, [alice.user.id]);
  });
});

describe('friend requests cannot be forced', () => {
  let cara;
  let dan;
  const connect = (from, to, status) =>
    call('POST', '/api/entities/Connection', {
      token: from.token,
      body: { from_user_id: from.user.id, to_user_id: to.user.id, ...(status ? { status } : {}) },
    });
  const feedTitles = async (who) =>
    (await call('POST', '/api/functions/socialFeed', { token: who.token, body: {} })).data.posts.map((p) => p.title);

  before(async () => {
    cara = await signUp('cara.friend@example.com');
    dan = await signUp('dan.friend@example.com');
    await call('POST', '/api/entities/SocialProfile', { token: cara.token, body: { handle: 'cara', visibility: 'private' } });
    await call('POST', '/api/entities/Post', { token: cara.token, body: { kind: 'run', title: 'cara friends only', visibility: 'friends' } });
  });

  test('a request to a private account starts pending, whatever the sender asks for', async () => {
    const forced = await connect(dan, cara, 'accepted');
    assert.equal(forced.status, 201);
    assert.equal(forced.data.status, 'pending');
    assert.ok(!(await feedTitles(dan)).includes('cara friends only'));

    // The sender cannot approve their own request.
    const selfAccept = await call('PUT', '/api/entities/Connection/' + forced.data.id, { token: dan.token, body: { status: 'accepted' } });
    assert.equal(selfAccept.status, 403);
    assert.ok(!(await feedTitles(dan)).includes('cara friends only'));

    // Nor can either side point the request at somebody else.
    const retarget = await call('PUT', '/api/entities/Connection/' + forced.data.id, { token: cara.token, body: { from_user_id: cara.user.id, to_user_id: alice.user.id } });
    assert.equal(retarget.status, 403);

    // The person who was asked can accept, and only then do friends-only posts show.
    const accept = await call('PUT', '/api/entities/Connection/' + forced.data.id, { token: cara.token, body: { status: 'accepted' } });
    assert.equal(accept.status, 200);
    assert.equal(accept.data.status, 'accepted');
    assert.ok((await feedTitles(dan)).includes('cara friends only'));
    await call('DELETE', '/api/entities/Connection/' + forced.data.id, { token: dan.token });
  });

  test('a public account still accepts straight away', async () => {
    const profiles = await call('POST', '/api/entities/SocialProfile/query', { token: cara.token, body: { q: { created_by_id: cara.user.id } } });
    await call('PUT', '/api/entities/SocialProfile/' + profiles.data.items[0].id, { token: cara.token, body: { visibility: 'public' } });
    const open = await connect(dan, cara, 'accepted');
    assert.equal(open.status, 201);
    assert.equal(open.data.status, 'accepted');
    await call('DELETE', '/api/entities/Connection/' + open.data.id, { token: dan.token });
  });

  test('you cannot send a request to yourself, and one made in bulk obeys the same rule', async () => {
    const self = await connect(dan, dan);
    assert.equal(self.status, 400);

    const fern = await signUp('fern.friend@example.com');
    const bulk = await call('POST', '/api/entities/Connection/bulk', {
      token: dan.token,
      body: [{ from_user_id: dan.user.id, to_user_id: fern.user.id, status: 'accepted' }],
    });
    if (bulk.status === 200 || bulk.status === 201) {
      const rows = Array.isArray(bulk.data) ? bulk.data : bulk.data.items || [];
      assert.ok(rows.length && rows.every((r) => r.status === 'pending'), 'a bulk-created request is pending too');
    } else {
      assert.ok(bulk.status >= 400);
    }
  });

  test('a post can carry elevation gain and leave other stats out, and reaches only its audience', async () => {
    // The app lets the runner choose the stats: here elevation is shown, pace and time are not.
    const shared = { kind: 'run', distance_mi: 5.02, zone_name: 'Zone 2', elevation_gain_ft: 312 };
    const friendsPost = await call('POST', '/api/entities/Post', { token: cara.token, body: { ...shared, title: 'cara hill run', visibility: 'friends' } });
    assert.equal(friendsPost.status, 201, JSON.stringify(friendsPost.data));
    assert.equal(friendsPost.data.elevation_gain_ft, 312);
    assert.equal(friendsPost.data.avg_pace_sec ?? null, null);
    assert.equal(friendsPost.data.duration_sec ?? null, null);
    const publicPost = await call('POST', '/api/entities/Post', { token: cara.token, body: { ...shared, title: 'cara public hill run', visibility: 'public', elevation_gain_ft: 85 } });
    assert.equal(publicPost.status, 201, JSON.stringify(publicPost.data));
    const notNumber = await call('POST', '/api/entities/Post', { token: cara.token, body: { ...shared, title: 'bad', elevation_gain_ft: 'tall' } });
    assert.equal(notNumber.status, 400);

    // Someone who is not a friend: the public post with its elevation, and nothing of the friends one.
    const open = await call('POST', '/api/entities/Post/query', { token: dan.token, body: { q: { created_by_id: cara.user.id } } });
    assert.deepEqual(open.data.items.map((p) => [p.title, p.elevation_gain_ft]), [['cara public hill run', 85]]);
    assert.equal((await call('GET', `/api/entities/Post/${friendsPost.data.id}`, { token: dan.token })).status, 404);
    assert.ok(!(await feedTitles(dan)).includes('cara hill run'));
    // Nobody but the author can change what a post shows.
    assert.equal((await call('PUT', `/api/entities/Post/${publicPost.data.id}`, { token: dan.token, body: { elevation_gain_ft: 9000 } })).status, 403);

    // A friend sees the friends post in the feed, elevation included.
    // Cara's account is public by now, so a request that asks to be accepted is.
    const link = await connect(dan, cara, 'accepted');
    assert.equal(link.data.status, 'accepted');
    const feed =(await call('POST', '/api/functions/socialFeed', { token: dan.token, body: {} })).data.posts;
    const seen = feed.find((p) => p.title === 'cara hill run');
    assert.ok(seen, 'the friends post is in a friend\'s feed');
    assert.equal(seen.elevation_gain_ft, 312);
    assert.equal(seen.avg_pace_sec ?? null, null);
    assert.equal((await call('GET', `/api/entities/Post/${friendsPost.data.id}`, { token: dan.token })).status, 404, 'the entity route still serves public posts and your own only');
    await call('DELETE', '/api/entities/Connection/' + link.data.id, { token: dan.token });
    assert.ok(!(await feedTitles(dan)).includes('cara hill run'));
  });
});

describe('uploads', () => {
  test('upload an image and fetch it back', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const up = await call('POST', '/api/uploads', { token: alice.token, raw: bytes, headers: { 'Content-Type': 'image/png' } });
    assert.equal(up.status, 201);
    assert.match(up.data.file_url, /^\/uploads\/[0-9a-f-]+\.png$/);
    const res = await fetch(base + up.data.file_url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  });

  test('rejects other file types and anonymous uploads', async () => {
    const exe = await call('POST', '/api/uploads', { token: alice.token, raw: 'MZ', headers: { 'Content-Type': 'application/x-msdownload' } });
    assert.equal(exe.status, 415);
    const anon = await call('POST', '/api/uploads', { raw: 'x', headers: { 'Content-Type': 'image/png' } });
    assert.equal(anon.status, 401);
    assert.equal((await fetch(`${base}/uploads/..%2f..%2fetc%2fpasswd`)).status, 404);
  });
});

describe('first admin on a new host', () => {
  const login = (email, password) => call('POST', '/api/auth/login', { body: { email, password } });

  test('nothing happens unless both settings are present and the password is long enough', async () => {
    assert.equal(await bootstrapAdmin(db, {}), 'skipped');
    const said = [];
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: 'owner@example.com' }, (line) => said.push(line)), 'skipped');
    assert.deepEqual(said, [], 'the password setting removed after set-up is not worth a warning');
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: 'owner@example.com', ADMIN_PASSWORD: 'short-pw' }, (line) => said.push(line)), 'skipped');
    assert.match(said[0], /at least 12 characters/);
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: 'owner@example.com', ADMIN_PASSWORD: 'short-pw' }), 'skipped');
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: 'not-an-email', ADMIN_PASSWORD: 'a-long-enough-password' }), 'skipped');
    assert.equal((await db.query(`select id from users where email = 'owner@example.com'`, [])).length, 0);
  });

  test('creates a verified admin who can sign in and needs no invite code', async () => {
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: ' Owner@Example.com ', ADMIN_PASSWORD: 'a-long-enough-password' }), 'created');
    const signedIn = await login('owner@example.com', 'a-long-enough-password');
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.data));
    assert.equal(signedIn.data.user.role, 'admin');
    const access = await call('POST', '/api/functions/inviteAccess', { token: signedIn.data.access_token, body: { action: 'status' } });
    assert.equal(access.data.allowed, true);
  });

  test('a second start changes nothing, even with a different password', async () => {
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: 'owner@example.com', ADMIN_PASSWORD: 'a-different-password' }), 'exists');
    assert.equal((await login('owner@example.com', 'a-long-enough-password')).status, 200);
    assert.equal((await login('owner@example.com', 'a-different-password')).status, 401);
  });

  test('an existing ordinary account with that email is never promoted or reset', async () => {
    assert.equal(await bootstrapAdmin(db, { ADMIN_EMAIL: 'bob@example.com', ADMIN_PASSWORD: 'a-long-enough-password' }), 'exists');
    const stillBob = await login('bob@example.com', 'correct-horse-1');
    assert.equal(stillBob.status, 200);
    assert.equal(stillBob.data.user.role, 'user');
    assert.equal((await login('bob@example.com', 'a-long-enough-password')).status, 401);
  });
});

describe('requests nobody should be able to hurt the server with', () => {
  const raw = (path) => fetch(base + path);
  const serverErrors = async () => (await db.query(`select count(*)::int as n from client_errors where platform = 'server'`, []))[0].n;

  test('a path that is not a valid address is a 400, and the server keeps running', async () => {
    const res = await raw('//');
    assert.equal(res.status, 400);
    assert.equal((await call('GET', '/api/health')).status, 200);
  });

  test('a badly encoded path is a 400 and is not recorded as a server error', async () => {
    const before = await serverErrors();
    for (const path of ['/uploads/%E0%A4%A', '/api/entities/Run/%E0%A4%A', '/api/functions/%E0%A4%A']) {
      const res = await raw(path);
      assert.equal(res.status, 400, path);
    }
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await serverErrors(), before);
  });

  test('sign-in guesses against one email are limited even from many addresses', async () => {
    process.env.TRUST_PROXY = 'true';
    try {
      let last;
      for (let i = 0; i < 40 && last !== 429; i++) {
        last = (await call('POST', '/api/auth/login', {
          body: { email: 'guess-target@example.com', password: `wrong-${i}` },
          headers: { 'X-Forwarded-For': `203.0.113.${i}` },
        })).status;
      }
      assert.equal(last, 429);
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  test('a download the reader abandons does not hold the file open', async () => {
    const big = Buffer.alloc(8 * 1024 * 1024, 7);
    big.set([0x89, 0x50, 0x4e, 0x47]);
    const up = await call('POST', '/api/uploads', { token: bob.token, raw: big, headers: { 'Content-Type': 'image/png' } });
    assert.equal(up.status, 201);
    const name = up.data.file_url.split('/').pop();
    for (let i = 0; i < 3; i++) {
      const controller = new AbortController();
      const res = await fetch(base + up.data.file_url, { signal: controller.signal });
      await res.body.getReader().read();
      controller.abort();
    }
    await new Promise((r) => setTimeout(r, 300));
    // On every platform a file that is still open cannot be renamed away and replaced cleanly;
    // the portable check is that removing it works and a later request is a clean 404.
    fs.rmSync(path.join(uploadDir, name));
    assert.equal((await fetch(base + up.data.file_url)).status, 404);
    assert.equal((await call('GET', '/api/health')).status, 200);
  });
});

describe('error reports', () => {
  const report = (token, body) => call('POST', '/api/client-errors', { token, body });
  let owner;

  test('only a signed-in person can send one', async () => {
    assert.equal((await report(undefined, { message: 'boom' })).status, 401);
    assert.equal((await report(bob.token, {})).status, 400);
    assert.equal((await report(bob.token, { message: '   ' })).status, 400);
  });

  test('a report is stored against the sender, with long fields cut down', async () => {
    const sent = await report(bob.token, {
      message: 'm'.repeat(900), stack: 's'.repeat(9000), context: 'c'.repeat(900), platform: 'ios', app_version: '1.0.0 (12)',
      user_id: alice.user.id, extra: { anything: true },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.deepEqual(sent.data, { ok: true });
    const [row] = await db.query('select * from client_errors where user_id = $1', [bob.user.id]);
    assert.deepEqual([row.message.length, row.stack.length, row.context.length, row.platform, row.app_version], [500, 4000, 200, 'ios', '1.0.0 (12)']);
    // only the API itself may label a report as coming from the server
    await report(bob.token, { message: 'pretending', platform: 'server' });
    const [fake] = await db.query(`select platform from client_errors where message = 'pretending'`, []);
    assert.equal(fake.platform, 'app');
    await db.query(`delete from client_errors where message = 'pretending' returning id`, []);
  });

  test('admins read them newest first; nobody else can', async () => {
    owner = (await call('POST', '/api/auth/login', { body: { email: 'owner@example.com', password: 'a-long-enough-password' } })).data;
    await report(bob.token, { message: 'second report', platform: 'android' });
    assert.equal((await call('POST', '/api/functions/adminClientErrors', { token: bob.token, body: { action: 'list' } })).status, 403);
    const list = await call('POST', '/api/functions/adminClientErrors', { token: owner.access_token, body: { action: 'list' } });
    assert.equal(list.status, 200);
    assert.equal(list.data.errors[0].message, 'second report');
    assert.equal(list.data.errors[0].user_email, 'bob@example.com');
    assert.equal(list.data.errors.length, 2);
    assert.equal(list.data.errors[0].password_hash, undefined);
  });

  test('an unexpected server error is recorded too, without the request body', async () => {
    const before = (await db.query(`select count(*)::int as n from client_errors where platform = 'server'`, []))[0].n;
    const crash = await call('POST', '/api/functions/adminClientErrors', { token: owner.access_token, body: { action: 'test-crash', secret: 'do-not-store-me' } });
    assert.equal(crash.status, 500);
    // the record is written just after the reply goes out
    let rows = [];
    for (let i = 0; i < 40 && rows.length <= before; i++) {
      await new Promise((r) => setTimeout(r, 25));
      rows = await db.query(`select * from client_errors where platform = 'server' order by created_date desc`, []);
    }
    assert.equal(rows.length, before + 1);
    assert.equal(rows[0].context, 'POST /api/functions/adminClientErrors');
    // the same failure again and again is recorded once, not once per request
    for (let i = 0; i < 3; i++) await call('POST', '/api/functions/adminClientErrors', { token: owner.access_token, body: { action: 'test-crash' } });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await db.query(`select id from client_errors where platform = 'server'`, [])).length, before + 1);
    assert.ok(!JSON.stringify(rows[0]).includes('do-not-store-me'));
  });

  test('one person cannot flood the table', async () => {
    let last;
    for (let i = 0; i < 20; i++) last = await report(bob.token, { message: `flood ${i}` });
    assert.equal(last.status, 429);
    const [{ n }] = await db.query('select count(*)::int as n from client_errors where user_id = $1', [bob.user.id]);
    assert.equal(n, 19, 'twenty accepted in the hour, one of which was removed above');
  });

  test('admins can clear the list; deleting an account deletes its reports', async () => {
    const carol = await signUp('errors-carol@example.com');
    await report(carol.token, { message: 'from carol' });
    await call('DELETE', '/api/auth/me', { token: carol.token, body: { password: 'correct-horse-1' } });
    assert.equal((await db.query('select id from client_errors where user_id = $1', [carol.user.id])).length, 0);
    const cleared = await call('POST', '/api/functions/adminClientErrors', { token: owner.access_token, body: { action: 'clear' } });
    assert.equal(cleared.status, 200);
    assert.equal((await db.query('select id from client_errors', [])).length, 0);
  });
});

describe('your data', () => {
  test('wipe training data, then delete the account', async () => {
    for (const entity of ['Run', 'Route', 'Workout', 'PaceZone', 'Profile']) {
      const res = await call('POST', `/api/entities/${entity}/delete-many`, { token: alice.token, body: { q: { created_by_id: alice.user.id } } });
      assert.equal(res.status, 200);
    }
    const runs = await call('POST', '/api/entities/Run/query', { token: alice.token, body: {} });
    assert.equal(runs.data.items.length, 0);

    assert.equal((await call('DELETE', '/api/auth/me', { token: alice.token, body: { password: 'wrong' } })).status, 401);
    const gone = await call('DELETE', '/api/auth/me', { token: alice.token, body: { password: 'correct-horse-1' } });
    assert.equal(gone.status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: alice.token })).status, 401);
    const [{ n }] = await db.query(
      `select (select count(*) from posts where created_by_id = $1)::int
            + (select count(*) from connections where to_user_id = $1)::int
            + (select count(*) from access_grants where user_id = $1)::int
            + (select count(*) from entitlements where user_id = $1)::int as n`,
      [alice.user.id]
    );
    assert.equal(n, 0, 'everything the user owned is gone');
    const [code] = await db.query(`select status, used_by_id from invite_codes where used_by_email = 'alice@example.com'`, []);
    assert.equal(code.status, 'used');
    assert.equal(code.used_by_id ?? null, null, 'invite history keeps the code but forgets the user');
  });
});

// ---------------------------------------------------------------- Stripe (stage 2)
// Every app in these tests gets a fake Stripe (test/stripe-fake.js): nothing here
// reaches the network. `shop()` is the API as it runs when it is selling.
const SELLING = { subscriptions: true, selling: true, stripe: TEST_STRIPE };
const UNAVAILABLE = { status: 503, data: { error: 'Subscriptions are not available right now.' } };
const PROVIDER_DOWN = { status: 502, data: { error: 'We could not reach the payment provider. Try again in a moment.' } };
// What stage 3 (Apple) added to the status answer, for an account with nothing bought in
// the iPhone app on a server without the Apple keys.
const nothingInApp = (who, { webSelling = false } = {}) => ({
  paid: null,
  apple: {
    selling: false,
    products: { monthly: 'com.vantrarun.app.monthly', annual: 'com.vantrarun.app.annual' },
    group: 'VantraRun',
    app_account_token: who.user.id,
    subscription: null,
  },
  web: { selling: webSelling, plans: { monthly: { price: '$4.99', per: 'month' }, annual: { price: '$49.99', per: 'year' } }, plus_tax: true },
});

async function shop(overrides = {}, fakeOptions = {}) {
  const fake = createFakeStripe(fakeOptions);
  const app = await startApp({ ...SELLING, ...overrides }, { stripe: fake });
  const on = (method, url, options = {}) => call(method, url, { ...options, origin: app.origin });
  return {
    ...app,
    fake,
    on,
    subscription: (who, body) => on('POST', '/api/functions/subscription', { token: who.token, body }),
    access: (who) => on('POST', '/api/functions/inviteAccess', { token: who.token, body: { action: 'status' } }),
    runs: (who) => on('POST', '/api/entities/Run/query', { token: who.token, body: {} }),
    // The newest checkout session the fake holds for this account.
    sessionOf: (who) => [...fake.state.sessions.values()].filter((s) => s.client_reference_id === who.user.id).at(-1),
    // Checkout and Stripe's page, with no webhook: returns the fake's subscription.
    async subscribe(who, plan = 'monthly') {
      const res = await on('POST', '/api/functions/subscription', { token: who.token, body: { action: 'checkout', plan } });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      return fake.completeCheckout(this.sessionOf(who).id);
    },
  };
}

describe('subscribing on the website', () => {
  let store;
  const NO_ACCESS = { status: 403, data: { error: 'Subscribe or enter an invite code to use VantraRun.', code: 'no_access' } };

  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
  });

  test('status says whether the server is selling', async () => {
    const pia = await legacyUser('pia.status@example.com');
    const fresh = { trial_available: true, customer: false, subscription: null, duplicate: false };
    assert.deepEqual(await call('POST', '/api/functions/subscription', { token: pia.token, body: { action: 'status' } }), {
      status: 200, data: { selling: false, ...fresh, ...nothingInApp(pia) },
    });
    const switchOnly = await startApp({ subscriptions: true });
    try {
      const res = await call('POST', '/api/functions/subscription', { token: pia.token, body: {}, origin: switchOnly.origin });
      assert.deepEqual(res, { status: 200, data: { selling: false, ...fresh, ...nothingInApp(pia) } });
    } finally {
      await switchOnly.close();
    }
    assert.deepEqual(await store.subscription(pia, { action: 'status' }), { status: 200, data: { selling: true, ...fresh, ...nothingInApp(pia, { webSelling: true }) } });
    assert.equal(store.fake.calls.length, 0, 'reading the status never calls Stripe');
    assert.equal((await store.subscription(pia, { action: 'dance' })).status, 400);
  });

  test('checkout returns the address at Stripe and asks for a 7-day trial once', async () => {
    const tom = await legacyUser('tom.trial@example.com');
    const first = await store.subscription(tom, { action: 'checkout', plan: 'monthly' });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const session = store.sessionOf(tom);
    assert.deepEqual(first.data, { url: session.url });
    const [made] = store.fake.callsTo('createCheckoutSession').filter((c) => c.args.userId === tom.user.id);
    assert.equal(made.args.trialDays, 7);
    assert.equal(made.args.priceId, TEST_STRIPE.prices.monthly);
    assert.equal(made.args.successUrl, `${testConfig.appUrl}/?checkout=success`);
    assert.equal(made.args.cancelUrl, `${testConfig.appUrl}/?checkout=cancelled`);
    assert.equal(session.client_reference_id, tom.user.id);
    const row = await userRow(tom.user.id);
    assert.match(row.stripe_customer_id, /^cus_/);
    assert.equal(row.stripe_customer_id, session.customer);
    assert.equal(row.trial_used_at, null, 'opening checkout does not use up the trial');
    assert.equal((await store.subscription(tom, { action: 'status' })).data.customer, true);

    // once the trial has been had, on either platform, the next checkout starts paid
    await db.query('update users set trial_used_at = now() where id = $1 returning id', [tom.user.id]);
    assert.equal((await store.subscription(tom, { action: 'status' })).data.trial_available, false);
    const second = await store.subscription(tom, { action: 'checkout', plan: 'annual' });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    const again = store.fake.callsTo('createCheckoutSession').filter((c) => c.args.userId === tom.user.id).at(-1);
    assert.equal(again.args.trialDays, 0);
    assert.equal(again.args.priceId, TEST_STRIPE.prices.annual);
    assert.equal(again.args.customerId, row.stripe_customer_id, 'the same customer is used again');
  });

  test('the plan must be one of the two', async () => {
    const pat = await legacyUser('pat.plan@example.com');
    for (const plan of [undefined, 'weekly', 'price_monthly_test', 42]) {
      assert.deepEqual(await store.subscription(pat, { action: 'checkout', plan }), {
        status: 400, data: { error: 'Choose the monthly or the annual plan.' },
      });
    }
    assert.equal(store.sessionOf(pat), undefined);
  });

  test('checkout is not offered while the switch is off or the keys are missing', async () => {
    const olga = await legacyUser('olga.off@example.com');
    const fake = createFakeStripe();
    // keys present, switch off
    const switchOff = await startApp({ stripe: TEST_STRIPE }, { stripe: fake });
    // switch on, keys missing
    const noKeys = await startApp({ subscriptions: true }, { stripe: fake });
    try {
      for (const app of [switchOff, noKeys]) {
        const res = await call('POST', '/api/functions/subscription', { token: olga.token, body: { action: 'checkout', plan: 'monthly' }, origin: app.origin });
        assert.deepEqual(res, UNAVAILABLE);
      }
      assert.deepEqual(await call('POST', '/api/functions/subscription', { token: olga.token, body: { action: 'checkout', plan: 'monthly' } }), UNAVAILABLE);
    } finally {
      await switchOff.close();
      await noKeys.close();
    }
    assert.equal(fake.calls.length, 0, 'Stripe was never called');
    assert.equal((await userRow(olga.user.id)).stripe_customer_id, null);
  });

  test('a price at Stripe that does not match the plan stops checkout', async () => {
    const mia = await legacyUser('mia.mismatch@example.com');
    const wrongAmount = { ...TEST_PRICES, [TEST_STRIPE.prices.monthly]: { ...TEST_PRICES[TEST_STRIPE.prices.monthly], unit_amount: 599 } };
    const wrongInterval = { ...TEST_PRICES, [TEST_STRIPE.prices.annual]: { ...TEST_PRICES[TEST_STRIPE.prices.annual], recurring: { interval: 'month', interval_count: 1 } } };
    const wrongCurrency = { ...TEST_PRICES, [TEST_STRIPE.prices.annual]: { ...TEST_PRICES[TEST_STRIPE.prices.annual], currency: 'eur' } };
    for (const prices of [wrongAmount, wrongInterval, wrongCurrency]) {
      const bad = await shop({}, { prices });
      try {
        // either plan is refused: nobody is sent to checkout while one price is wrong
        assert.deepEqual(await bad.subscription(mia, { action: 'checkout', plan: 'annual' }), UNAVAILABLE);
        assert.deepEqual(await bad.subscription(mia, { action: 'checkout', plan: 'monthly' }), UNAVAILABLE);
        assert.equal(bad.fake.state.sessions.size, 0);
        assert.equal(bad.fake.state.customers.size, 0);
      } finally {
        await bad.close();
      }
    }
    // the owner is told, in the error reports
    let reports = [];
    for (let i = 0; i < 40 && !reports.length; i++) {
      await new Promise((r) => setTimeout(r, 25));
      reports = await db.query(`select message, context from client_errors where platform = 'server' and message like 'The Stripe price for the%'`, []);
    }
    assert.ok(reports.length >= 1, 'a mismatch is written to the error reports');
    assert.match(reports[0].message, /does not match/);
    await db.query(`delete from client_errors where platform = 'server' returning id`, []);
  });

  test('someone with an invite code or a free pass is never sent to checkout', async () => {
    const ALREADY = { status: 409, data: { error: 'You already have access, so there is nothing to pay.' } };
    const ivy = await invitedUser('ivy.invited@example.com');
    const gus = await legacyUser('gus.granted@example.com');
    await db.tx((tx) => grantFree(tx, { userId: gus.user.id, source: 'admin', grantedBy: 'owner@example.com' }));
    for (const who of [ivy, gus, admin]) {
      assert.deepEqual(await store.subscription(who, { action: 'checkout', plan: 'monthly' }), ALREADY);
      assert.equal((await userRow(who.user.id)).stripe_customer_id, null);
    }
    assert.equal(store.fake.callsTo('createCustomer').filter((c) => [ivy, gus, admin].some((w) => w.user.id === c.args.userId)).length, 0);
  });

  test('two checkouts at once share one Stripe customer and leave one open session', async () => {
    const twin = await shop();
    try {
      const tab = await legacyUser('tab.twice@example.com');
      const [a, b] = await Promise.all([
        twin.subscription(tab, { action: 'checkout', plan: 'monthly' }),
        twin.subscription(tab, { action: 'checkout', plan: 'annual' }),
      ]);
      assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.data, b.data]));
      assert.equal(twin.fake.state.customers.size, 1);
      const statuses = [...twin.fake.state.sessions.values()].map((s) => s.status).sort();
      assert.deepEqual(statuses, ['expired', 'open']);
      // and a third, later, leaves still only one open
      await twin.subscription(tab, { action: 'checkout', plan: 'monthly' });
      assert.equal([...twin.fake.state.sessions.values()].filter((s) => s.status === 'open').length, 1);
      assert.equal(twin.fake.state.customers.size, 1);
    } finally {
      await twin.close();
    }
  });

  test('checkout is refused once a subscription exists at Stripe, even before its webhook', async () => {
    const SUBSCRIBED = { status: 409, data: { error: 'You already have a subscription. Manage it in Settings.' } };
    const paz = await legacyUser('paz.paid@example.com');
    assert.deepEqual(await store.runs(paz), NO_ACCESS);
    await store.subscribe(paz, 'monthly');
    // no webhook has arrived; a second tab tries to pay again
    assert.deepEqual(await store.subscription(paz, { action: 'checkout', plan: 'monthly' }), SUBSCRIBED);
    assert.equal((await store.runs(paz)).status, 200, 'and the check let the person in');
    assert.equal([...store.fake.state.sessions.values()].filter((s) => s.client_reference_id === paz.user.id).length, 1);
    const [row] = await entitlementsOf(paz.user.id);
    assert.deepEqual([row.source, row.status, row.plan], ['stripe', 'trial', 'monthly']);
    // with the row in place the refusal needs no call to Stripe at all
    const before = store.fake.calls.length;
    assert.deepEqual(await store.subscription(paz, { action: 'checkout', plan: 'annual' }), SUBSCRIBED);
    assert.equal(store.fake.calls.length, before);
  });

  test('a Stripe failure is a clear 502 and nothing is half-made', async () => {
    const fay = await legacyUser('fay.fail@example.com');
    for (const method of ['createCustomer', 'listOpenCheckoutSessions', 'createCheckoutSession']) {
      store.fake.failNext(method);
      assert.deepEqual(await store.subscription(fay, { action: 'checkout', plan: 'monthly' }), PROVIDER_DOWN, method);
      assert.equal(store.sessionOf(fay), undefined, `no session after ${method} failed`);
    }
    const ok = await store.subscription(fay, { action: 'checkout', plan: 'monthly' });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal([...store.fake.state.customers.values()].filter((c) => c.metadata.user_id === fay.user.id).length, 1);
    assert.equal((await entitlementsOf(fay.user.id)).length, 0);
  });

  test('the subscription function is open to an account without access, and closed to nobody signed in', async () => {
    const lee = await legacyUser('lee.locked@example.com');
    assert.deepEqual(await store.runs(lee), NO_ACCESS);
    assert.equal((await store.subscription(lee, { action: 'status' })).status, 200);
    assert.deepEqual(await store.on('POST', '/api/functions/subscription', { body: { action: 'status' } }), { status: 401, data: { error: 'Unauthorized' } });
  });

  test('a person is stopped after ten checkouts in an hour', async () => {
    const rex = await legacyUser('rex.repeat@example.com');
    let last;
    for (let i = 0; i < 11; i++) last = await store.subscription(rex, { action: 'checkout', plan: 'monthly' });
    assert.equal(last.status, 429);
    assert.equal(store.fake.callsTo('createCheckoutSession').filter((c) => c.args.userId === rex.user.id).length, 10);
  });
});

describe('Stripe webhook', () => {
  let store;
  const NO_ACCESS = { status: 403, data: { error: 'Subscribe or enter an invite code to use VantraRun.', code: 'no_access' } };
  const RECEIVED = { status: 200, data: { received: true } };
  const DAY_MS = 24 * 60 * 60 * 1000;
  const near = (actual, expectedMs, message) =>
    assert.ok(Math.abs(new Date(actual).getTime() - expectedMs) < 2 * 60 * 1000, `${message}: ${new Date(actual).toISOString()}`);

  // Posts a delivery exactly as Stripe would: the raw body and its signature header.
  const deliver = (event, { secret = TEST_STRIPE.webhookSecret, at, body, header } = {}) => {
    const signed = signedEvent(secret, event, { at });
    return store.on('POST', '/api/stripe/webhook', {
      raw: body ?? signed.body,
      headers: { 'Content-Type': 'application/json', ...(header === null ? {} : { 'Stripe-Signature': header ?? signed.header }) },
    });
  };
  const customerOf = async (who) => (await userRow(who.user.id)).stripe_customer_id;
  // A notice about the account's customer. Only the type and the customer are read from it.
  const notify = async (who, type, extra = {}) => deliver({ type, object: { id: 'obj_ignored', customer: await customerOf(who), ...extra } });
  const eventCount = async () => (await db.query('select count(*)::int as n from stripe_events', []))[0].n;
  const stripeRows = async (who) => (await entitlementsOf(who.user.id)).filter((r) => r.source === 'stripe');

  // Someone who went through checkout and whose first notice has arrived.
  async function subscriber(email, plan = 'monthly') {
    const who = await legacyUser(email);
    const sub = await store.subscribe(who, plan);
    assert.deepEqual(await notify(who, 'checkout.session.completed'), RECEIVED);
    return { who, sub };
  }

  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
    await new Promise((r) => setTimeout(r, 100));
    await db.query(`delete from client_errors where platform = 'server' returning id`, []);
  });

  test('an unsigned or wrongly signed notice is refused and changes nothing', async () => {
    const INVALID = { status: 400, data: { error: 'Invalid signature.' } };
    const uma = await legacyUser('uma.unsigned@example.com');
    await store.subscribe(uma);
    const event = { type: 'checkout.session.completed', object: { customer: await customerOf(uma) } };
    const before = await eventCount();

    assert.deepEqual(await deliver(event, { header: null }), INVALID);
    assert.deepEqual(await deliver(event, { header: 'nonsense' }), INVALID);
    assert.deepEqual(await deliver(event, { secret: 'whsec_someone_else' }), INVALID);
    assert.deepEqual(await deliver(event, { at: Date.now() - 10 * 60 * 1000 }), INVALID, 'a delivery replayed ten minutes later');
    // a correct signature, but over a different body
    const other = signedEvent(TEST_STRIPE.webhookSecret, { type: 'invoice.paid', object: { customer: 'cus_other' } });
    assert.deepEqual(await deliver(event, { header: other.header }), INVALID);
    // a body that does not match its signature is refused on the signature, before anything is read from it
    assert.deepEqual(await deliver(event, { body: 'not json' }), INVALID);
    // and one that is signed correctly but is not JSON is refused as not being an event
    const junk = 'this is not JSON {';
    assert.deepEqual(await deliver(event, { body: junk, header: signBody(TEST_STRIPE.webhookSecret, junk) }), {
      status: 400, data: { error: 'That is not a Stripe event.' },
    });
    const noId = JSON.stringify({ type: 'invoice.paid', data: { object: {} } });
    assert.deepEqual(await deliver(event, { body: noId, header: signBody(TEST_STRIPE.webhookSecret, noId) }), {
      status: 400, data: { error: 'That is not a Stripe event.' },
    });

    assert.equal((await stripeRows(uma)).length, 0);
    assert.equal(await eventCount(), before);
    assert.deepEqual(await store.runs(uma), NO_ACCESS);
    assert.equal(store.fake.callsTo('listSubscriptions').length, 0);
  });

  test('the webhook is not there without the keys', async () => {
    const { body, header } = signedEvent(TEST_STRIPE.webhookSecret, { type: 'invoice.paid', object: { customer: 'cus_x' } });
    const res = await call('POST', '/api/stripe/webhook', { raw: body, headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header } });
    assert.deepEqual(res, { status: 404, data: { error: 'Not found' } });
  });

  test('checkout completed opens the account', async () => {
    const cleo = await legacyUser('cleo.checkout@example.com');
    await store.subscribe(cleo, 'monthly');
    assert.deepEqual(await store.runs(cleo), NO_ACCESS);
    assert.deepEqual(await notify(cleo, 'checkout.session.completed'), RECEIVED);

    const [row] = await stripeRows(cleo);
    assert.deepEqual([row.status, row.plan, row.cancel_at_period_end], ['trial', 'monthly', false]);
    assert.match(row.external_id, /^sub_/);
    near(row.expires_at, Date.now() + 7 * DAY_MS, 'the trial ends in 7 days');
    assert.ok((await userRow(cleo.user.id)).trial_used_at, 'the free trial is used up');
    assert.equal((await store.runs(cleo)).status, 200);
    const access = (await store.access(cleo)).data;
    assert.deepEqual([access.allowed, access.reason, access.source, access.plan], [true, 'trial', 'stripe', 'monthly']);
    const status = (await store.subscription(cleo, { action: 'status' })).data;
    assert.deepEqual([status.trial_available, status.customer, status.subscription.status, status.duplicate], [false, true, 'trial', false]);
  });

  test('renewal moves the end date and clears grace', async () => {
    const { who, sub } = await subscriber('rene.renews@example.com', 'annual');
    store.fake.setSubscription(sub.id, { status: 'active', current_period_start: daysFromNowUnix(0), current_period_end: daysFromNowUnix(365) });
    assert.deepEqual(await notify(who, 'invoice.paid'), RECEIVED);
    let [row] = await stripeRows(who);
    assert.deepEqual([row.status, row.plan], ['active', 'annual']);
    near(row.expires_at, Date.now() + 365 * DAY_MS, 'the paid year');

    store.fake.setSubscription(sub.id, { status: 'past_due', current_period_start: daysFromNowUnix(-1), current_period_end: daysFromNowUnix(364) });
    await notify(who, 'invoice.payment_failed');
    [row] = await stripeRows(who);
    assert.equal(row.status, 'grace');

    store.fake.setSubscription(sub.id, { status: 'active' });
    await notify(who, 'invoice.paid');
    [row] = await stripeRows(who);
    assert.equal(row.status, 'active');
    near(row.expires_at, Date.now() + 364 * DAY_MS, 'the new period end');
    assert.equal((await store.access(who)).data.reason, 'subscription');
  });

  test('a failed payment keeps access for three days and no longer', async () => {
    const { who, sub } = await subscriber('fern.failed@example.com');
    // the period that was paid for ended two days ago, and the charge for the next one failed
    store.fake.setSubscription(sub.id, { status: 'past_due', current_period_start: daysFromNowUnix(-2), current_period_end: daysFromNowUnix(28) });
    assert.deepEqual(await notify(who, 'invoice.payment_failed'), RECEIVED);
    let [row] = await stripeRows(who);
    assert.equal(row.status, 'grace');
    near(row.expires_at, Date.now() - 2 * DAY_MS, 'the end of what was paid for');
    assert.equal((await store.runs(who)).status, 200, `inside the ${GRACE_DAYS}-day allowance`);

    store.fake.setSubscription(sub.id, { current_period_start: daysFromNowUnix(-4), current_period_end: daysFromNowUnix(26) });
    await notify(who, 'customer.subscription.updated');
    [row] = await stripeRows(who);
    assert.equal(row.status, 'grace');
    assert.deepEqual(await store.runs(who), NO_ACCESS);
    // the paywall can still see why
    assert.equal((await store.subscription(who, { action: 'status' })).data.subscription.status, 'grace');
  });

  test('cancel at period end, then resume', async () => {
    const { who, sub } = await subscriber('cara.cancels@example.com');
    store.fake.setSubscription(sub.id, { cancel_at_period_end: true });
    await notify(who, 'customer.subscription.updated');
    let [row] = await stripeRows(who);
    assert.deepEqual([row.status, row.cancel_at_period_end], ['trial', true]);
    assert.equal((await store.runs(who)).status, 200, 'access runs to the end of the period');
    assert.equal((await store.access(who)).data.cancel_at_period_end, true);

    store.fake.setSubscription(sub.id, { cancel_at_period_end: false });
    await notify(who, 'customer.subscription.updated');
    [row] = await stripeRows(who);
    assert.deepEqual([row.status, row.cancel_at_period_end], ['trial', false]);
  });

  test('final cancellation ends access', async () => {
    const { who, sub } = await subscriber('enzo.ends@example.com');
    store.fake.setSubscription(sub.id, { status: 'canceled', canceled_at: daysFromNowUnix(0), ended_at: daysFromNowUnix(0) });
    assert.deepEqual(await notify(who, 'customer.subscription.deleted'), RECEIVED);
    const [row] = await stripeRows(who);
    assert.equal(row.status, 'expired');
    assert.deepEqual(await store.runs(who), NO_ACCESS);
    const status = (await store.subscription(who, { action: 'status' })).data;
    assert.deepEqual([status.subscription, status.trial_available], [null, false]);
  });

  test('a refund without a free pass ends access immediately', async () => {
    const { who, sub } = await subscriber('rafa.refund@example.com', 'annual');
    store.fake.setSubscription(sub.id, { status: 'active', current_period_end: daysFromNowUnix(350) });
    await notify(who, 'invoice.paid');
    assert.equal((await store.runs(who)).status, 200);

    const charge = store.fake.chargeFor(sub.id);
    const refund = await deliver({ type: 'charge.refunded', object: { id: charge, customer: await customerOf(who), refunded: true } });
    assert.deepEqual(refund, RECEIVED);
    const [row] = await stripeRows(who);
    assert.deepEqual([row.status, row.note, row.cancel_at_period_end], ['revoked', 'Refunded', false]);
    near(row.expires_at, Date.now(), 'ended now');
    assert.deepEqual(store.fake.callsTo('cancelSubscription').map((c) => c.args.subscriptionId).filter((id) => id === sub.id), [sub.id]);
    assert.equal(store.fake.state.subscriptions.get(sub.id).status, 'canceled');
    assert.deepEqual(await store.runs(who), NO_ACCESS, 'no three-day allowance after a refund');
    assert.equal((await store.subscription(who, { action: 'status' })).data.subscription, null);
  });

  test('a refund ends the paid row and leaves a free pass standing', async () => {
    const { who, sub } = await subscriber('pola.pass@example.com');
    await db.tx((tx) => grantFree(tx, { userId: who.user.id, source: 'invite', grantedBy: 'FP-GIFT-0001' }));
    assert.equal((await store.access(who)).data.reason, 'trial');

    const charge = store.fake.chargeFor(sub.id);
    await deliver({ type: 'charge.refunded', object: { id: charge, customer: await customerOf(who), refunded: true } });
    assert.deepEqual((await entitlementsOf(who.user.id)).map((r) => [r.source, r.status]).sort(), [['invite', 'active'], ['stripe', 'revoked']]);
    const access = (await store.access(who)).data;
    assert.deepEqual([access.allowed, access.reason, access.source], [true, 'invite', 'invite']);
    assert.equal((await store.runs(who)).status, 200);
  });

  test('two subscriptions on one account: refunding one leaves the other', async () => {
    const { who, sub: first } = await subscriber('dora.double@example.com');
    const second = store.fake.addSubscription({ customerId: await customerOf(who), priceId: TEST_STRIPE.prices.annual, status: 'active' });
    await notify(who, 'customer.subscription.created');
    assert.deepEqual((await stripeRows(who)).map((r) => [r.external_id, r.status]).sort(), [[first.id, 'trial'], [second.id, 'active']].sort());
    assert.equal((await store.subscription(who, { action: 'status' })).data.duplicate, true);
    const listed = (await call('POST', '/api/functions/adminAccess', { token: admin.token, body: { action: 'list', search: 'dora.double@' } })).data.people[0];
    assert.equal(listed.entitlements.filter((e) => e.source === 'stripe').length, 2, 'the owner sees both');

    const charge = store.fake.chargeFor(first.id);
    await deliver({ type: 'charge.refunded', object: { id: charge, customer: await customerOf(who), refunded: true } });
    assert.deepEqual((await stripeRows(who)).map((r) => [r.external_id, r.status]).sort(), [[first.id, 'revoked'], [second.id, 'active']].sort());
    assert.equal(store.fake.state.subscriptions.get(second.id).status, 'active', 'the other one was not cancelled at Stripe');
    const access = (await store.access(who)).data;
    assert.deepEqual([access.allowed, access.reason, access.plan], [true, 'subscription', 'annual']);
    assert.equal((await store.subscription(who, { action: 'status' })).data.duplicate, false);
  });

  test('a refund Stripe cannot trace ends the only subscription, and neither of two', async () => {
    const { who: one, sub: only } = await subscriber('una.untraced@example.com');
    const lost = store.fake.chargeFor(only.id, { traceable: false });
    await deliver({ type: 'charge.refunded', object: { id: lost, customer: await customerOf(one), refunded: true } });
    assert.deepEqual((await stripeRows(one)).map((r) => r.status), ['revoked']);

    const { who: two, sub: first } = await subscriber('tess.two@example.com');
    const customer = await customerOf(two);
    store.fake.addSubscription({ customerId: customer, priceId: TEST_STRIPE.prices.annual, status: 'active' });
    const unknown = store.fake.chargeFor(first.id, { traceable: false });
    assert.deepEqual(await deliver({ type: 'charge.refunded', object: { id: unknown, customer, refunded: true } }), RECEIVED);
    assert.deepEqual((await stripeRows(two)).map((r) => r.status).sort(), ['active', 'trial'], 'neither was ended');
    let reports = [];
    for (let i = 0; i < 40 && !reports.length; i++) {
      await new Promise((r) => setTimeout(r, 25));
      reports = await db.query(`select message from client_errors where platform = 'server' and message like 'Refund received for%'`, []);
    }
    assert.equal(reports[0]?.message, `Refund received for ${customer} but the subscription could not be identified. Cancel it in Stripe.`);
  });

  test('a repeated event changes nothing', async () => {
    const dee = await legacyUser('dee.duplicate@example.com');
    await store.subscribe(dee);
    const customer = await customerOf(dee);
    const event = { id: 'evt_test_repeat_0001', type: 'checkout.session.completed', object: { customer } };
    assert.deepEqual(await deliver(event), RECEIVED);
    const [first] = await stripeRows(dee);
    const calls = store.fake.callsTo('listSubscriptions').filter((c) => c.args.customerId === customer).length;

    assert.deepEqual(await deliver(event), { status: 200, data: { received: true, duplicate: true } });
    const [second] = await stripeRows(dee);
    assert.equal(new Date(second.updated_date).getTime(), new Date(first.updated_date).getTime());
    assert.equal(store.fake.callsTo('listSubscriptions').filter((c) => c.args.customerId === customer).length, calls, 'Stripe was not asked again');
    assert.equal(calls, 1);
    // a different event that finds nothing new leaves the row as it was, too
    await notify(dee, 'customer.subscription.updated');
    const [third] = await stripeRows(dee);
    assert.equal(new Date(third.updated_date).getTime(), new Date(first.updated_date).getTime());
  });

  test('an old notice arriving after cancellation does not reopen access', async () => {
    const { who, sub } = await subscriber('otto.order@example.com');
    store.fake.setSubscription(sub.id, { status: 'canceled', canceled_at: daysFromNowUnix(0), ended_at: daysFromNowUnix(0) });
    await notify(who, 'customer.subscription.deleted');
    // the notice that the subscription was created turns up late, still saying "trialing"
    assert.deepEqual(await notify(who, 'customer.subscription.created', { status: 'trialing', id: sub.id }), RECEIVED);
    assert.deepEqual((await stripeRows(who)).map((r) => r.status), ['expired']);
    assert.deepEqual(await store.runs(who), NO_ACCESS);

    // after a refund the row stays ended whatever Stripe says about the subscription later
    const { who: back, sub: paid } = await subscriber('rory.reopened@example.com');
    await deliver({ type: 'charge.refunded', object: { id: store.fake.chargeFor(paid.id), customer: await customerOf(back), refunded: true } });
    store.fake.setSubscription(paid.id, { status: 'active', canceled_at: null, ended_at: null, current_period_end: daysFromNowUnix(30) });
    await notify(back, 'customer.subscription.updated');
    assert.deepEqual((await stripeRows(back)).map((r) => [r.status, r.note]), [['revoked', 'Refunded']]);
    assert.deepEqual(await store.runs(back), NO_ACCESS);
  });

  test('a notice is asked for again when Stripe cannot be reached', async () => {
    const ned = await legacyUser('ned.network@example.com');
    await store.subscribe(ned);
    const event = { id: 'evt_test_retry_0001', type: 'checkout.session.completed', object: { customer: await customerOf(ned) } };
    store.fake.failNext('listSubscriptions');
    const failed = await deliver(event);
    assert.equal(failed.status, 500);
    assert.equal((await db.query('select id from stripe_events where id = $1', [event.id])).length, 0);
    assert.equal((await stripeRows(ned)).length, 0);

    assert.deepEqual(await deliver(event), RECEIVED, 'the same event, sent again, is handled');
    assert.deepEqual((await stripeRows(ned)).map((r) => r.status), ['trial']);
    assert.equal((await db.query('select type from stripe_events where id = $1', [event.id]))[0].type, 'checkout.session.completed');
  });

  test('a notice for a customer we do not know is accepted and ignored', async () => {
    const [{ n: before }] = await db.query('select count(*)::int as n from entitlements', []);
    const calls = store.fake.calls.length;
    assert.deepEqual(await deliver({ type: 'customer.subscription.updated', object: { customer: 'cus_nobody_here' } }), RECEIVED);
    assert.deepEqual(await deliver({ type: 'charge.refunded', object: { id: 'ch_unknown', customer: 'cus_nobody_here', refunded: true } }), RECEIVED);
    assert.deepEqual(await deliver({ type: 'invoice.paid', object: {} }), RECEIVED, 'no customer at all');
    assert.deepEqual(await deliver({ type: 'customer.created', object: { id: 'cus_new' } }), RECEIVED, 'a type we do not act on');
    assert.equal((await db.query('select count(*)::int as n from entitlements', []))[0].n, before);
    assert.equal(store.fake.calls.length, calls, 'Stripe was not called');
  });

  test('a partial refund changes nothing', async () => {
    const { who, sub } = await subscriber('pru.partial@example.com');
    const cancels = store.fake.callsTo('cancelSubscription').length;
    const charge = store.fake.chargeFor(sub.id);
    assert.deepEqual(await deliver({ type: 'charge.refunded', object: { id: charge, customer: await customerOf(who), refunded: false, amount_refunded: 100 } }), RECEIVED);
    assert.deepEqual((await stripeRows(who)).map((r) => [r.status, r.note]), [['trial', null]]);
    assert.equal(store.fake.callsTo('cancelSubscription').length, cancels);
    assert.equal((await store.runs(who)).status, 200);
  });

  test('old event ids are cleared out as new ones arrive', async () => {
    await db.query(`insert into stripe_events (id, type, received_at) values ('evt_test_ancient', 'invoice.paid', now() - interval '31 days'), ('evt_test_recent', 'invoice.paid', now() - interval '29 days') returning id`, []);
    await deliver({ type: 'customer.created', object: {} });
    const left = (await db.query(`select id from stripe_events where id in ('evt_test_ancient', 'evt_test_recent')`, [])).map((r) => r.id);
    assert.deepEqual(left, ['evt_test_recent']);
  });

  test('no card details are stored', async () => {
    const { who, sub } = await subscriber('nina.nocard@example.com', 'annual');
    await deliver({ type: 'charge.refunded', object: { id: store.fake.chargeFor(sub.id), customer: await customerOf(who), refunded: true, payment_method_details: { card: { last4: '4242', brand: 'visa' } } } });
    const columns = async (table) =>
      (await db.query('select column_name from information_schema.columns where table_schema = current_schema() and table_name = $1', [table])).map((r) => r.column_name).sort();
    assert.deepEqual(await columns('stripe_events'), ['id', 'received_at', 'type']);
    for (const table of ['users', 'entitlements', 'stripe_events']) {
      assert.equal((await columns(table)).some((name) => /card|payment_method|last4|iban/.test(name)), false, table);
    }
    // the only things from Stripe on the account are its customer id and its subscription id
    const user = await userRow(who.user.id);
    const fromStripe = (row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && /^(cus|sub|evt|ch|pi|pm|cs|in|card|price)_/.test(v));
    assert.deepEqual(fromStripe(user).map(([k, v]) => [k, v.slice(0, 4)]), [['stripe_customer_id', 'cus_']]);
    for (const row of await entitlementsOf(who.user.id)) {
      assert.deepEqual(fromStripe(row).map(([k, v]) => [k, v.slice(0, 4)]), [['external_id', 'sub_']]);
    }
    const events = await db.query('select * from stripe_events', []);
    assert.ok(events.length > 0);
    for (const event of events) assert.match(event.id, /^evt_/);
    assert.equal(JSON.stringify([user, await entitlementsOf(who.user.id), events]).includes('4242'), false);
  });
});

describe('when the webhook is late', () => {
  let store;
  const NO_ACCESS = { status: 403, data: { error: 'Subscribe or enter an invite code to use VantraRun.', code: 'no_access' } };
  const customerOf = async (who) => (await userRow(who.user.id)).stripe_customer_id;
  const stripeRows = async (who) => (await entitlementsOf(who.user.id)).filter((r) => r.source === 'stripe');
  const listCalls = (fake, customer) => fake.callsTo('listSubscriptions').filter((c) => c.args.customerId === customer).length;

  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
  });

  test('a payer whose webhook never arrives is let in on return from checkout', async () => {
    const wes = await legacyUser('wes.waiting@example.com');
    await store.subscribe(wes, 'annual');
    assert.deepEqual(await store.runs(wes), NO_ACCESS);

    const res = await store.subscription(wes, { action: 'refresh' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.allowed, true);
    assert.deepEqual(
      [res.data.selling, res.data.trial_available, res.data.customer, res.data.duplicate, res.data.subscription.status, res.data.subscription.plan],
      [true, false, true, false, 'trial', 'annual']
    );
    assert.equal((await store.runs(wes)).status, 200);
    assert.ok((await userRow(wes.user.id)).trial_used_at);
  });

  test('refresh for someone who abandoned checkout stays closed', async () => {
    const abe = await legacyUser('abe.abandoned@example.com');
    assert.equal((await store.subscription(abe, { action: 'checkout', plan: 'monthly' })).status, 200);
    const res = await store.subscription(abe, { action: 'refresh' });
    assert.deepEqual(res, {
      status: 200,
      data: { selling: true, trial_available: true, customer: true, subscription: null, duplicate: false, allowed: false, ...nothingInApp(abe, { webSelling: true }) },
    });
    assert.equal((await stripeRows(abe)).length, 0);
    assert.deepEqual(await store.runs(abe), NO_ACCESS);
    // someone who never started checkout: nothing to ask Stripe about
    const nell = await legacyUser('nell.never@example.com');
    const calls = store.fake.calls.length;
    assert.equal((await store.subscription(nell, { action: 'refresh' })).data.allowed, false);
    assert.equal(store.fake.calls.length, calls);
  });

  test("refresh cannot be pointed at someone else's subscription", async () => {
    const payer = await legacyUser('vera.victim@example.com');
    const paid = await store.subscribe(payer);
    const session = store.sessionOf(payer);
    const thief = await legacyUser('theo.thief@example.com');
    await store.subscription(thief, { action: 'checkout', plan: 'monthly' });

    const res = await store.subscription(thief, {
      action: 'refresh',
      subscription_id: paid.id, subscription: paid.id, customer: session.customer, customer_id: session.customer,
      session_id: session.id, user_id: payer.user.id,
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.allowed, false);
    assert.equal((await stripeRows(thief)).length, 0);
    assert.deepEqual(await store.runs(thief), NO_ACCESS);
    assert.equal(listCalls(store.fake, session.customer), 0, "the payer's customer was never asked about");
    // and the payer still gets what they paid for
    assert.equal((await store.subscription(payer, { action: 'refresh' })).data.allowed, true);
    assert.deepEqual((await stripeRows(payer)).map((r) => r.external_id), [paid.id]);
  });

  test('a lost renewal is repaired when the phone asks for its status', async () => {
    const lola = await legacyUser('lola.lost@example.com');
    const sub = await store.subscribe(lola);
    await store.subscription(lola, { action: 'refresh' });
    // the period ended five days ago as far as we know; the renewal notice never came
    await db.query(`update entitlements set status = 'active', expires_at = $2 where user_id = $1 and source = 'stripe' returning id`, [lola.user.id, daysFromNow(-5)]);
    assert.deepEqual(await store.runs(lola), NO_ACCESS);
    store.fake.setSubscription(sub.id, { status: 'active', current_period_start: daysFromNowUnix(-5), current_period_end: daysFromNowUnix(25) });

    const customer = await customerOf(lola);
    const before = listCalls(store.fake, customer);
    const status = await store.access(lola);
    assert.equal(status.status, 200);
    assert.deepEqual(Object.keys(status.data).sort(), ['allowed', 'cancel_at_period_end', 'expires_at', 'free_pass', 'plan', 'reason', 'renews', 'source', 'subscriptions'], 'the shape the phone knows');
    assert.deepEqual([status.data.allowed, status.data.reason, status.data.source], [true, 'subscription', 'stripe']);
    const [row] = await stripeRows(lola);
    assert.ok(new Date(row.expires_at).getTime() > Date.now() + 24 * 24 * 60 * 60 * 1000, 'the row has the new end date');
    assert.equal(listCalls(store.fake, customer), before + 1);
    // someone who has access is never a reason to call Stripe
    await store.access(lola);
    assert.equal(listCalls(store.fake, customer), before + 1);
  });

  test('a status check asks Stripe at most once in five minutes, and only for an account that has a customer', async () => {
    const gone = await legacyUser('gil.gone@example.com');
    const sub = await store.subscribe(gone);
    store.fake.setSubscription(sub.id, { status: 'canceled', canceled_at: daysFromNowUnix(0), ended_at: daysFromNowUnix(0) });
    const customer = await customerOf(gone);
    assert.equal((await store.access(gone)).data.allowed, false);
    assert.equal(listCalls(store.fake, customer), 1);
    assert.equal((await store.access(gone)).data.allowed, false);
    assert.equal((await store.access(gone)).data.allowed, false);
    assert.equal(listCalls(store.fake, customer), 1, 'the second and third checks made no call');

    const never = await legacyUser('nora.nocustomer@example.com');
    const calls = store.fake.calls.length;
    assert.equal((await store.access(never)).data.allowed, false);
    assert.equal(store.fake.calls.length, calls);
  });

  test('the status check still answers when Stripe is down', async () => {
    const dot = await legacyUser('dot.down@example.com');
    await store.subscribe(dot);
    store.fake.failNext('listSubscriptions');
    const res = await store.access(dot);
    assert.equal(res.status, 200);
    assert.equal(res.data.allowed, false);
    assert.equal(res.data.subscriptions, true);
  });

  test('looking after a subscription needs the keys, not the switch', async () => {
    const kit = await legacyUser('kit.keys@example.com');
    const sub = await store.subscribe(kit);
    // the owner has switched SUBSCRIPTIONS off again; the keys are still there
    const keysOnly = await startApp({ stripe: TEST_STRIPE }, { stripe: store.fake });
    // and here the keys are gone altogether
    const noKeys = await startApp({ subscriptions: true }, { stripe: store.fake });
    const ask = (app, body) => call('POST', '/api/functions/subscription', { token: kit.token, body, origin: app.origin });
    try {
      const refreshed = await ask(keysOnly, { action: 'refresh' });
      assert.deepEqual([refreshed.status, refreshed.data.allowed, refreshed.data.selling], [200, true, false]);
      assert.equal((await ask(keysOnly, { action: 'portal' })).status, 200);
      assert.deepEqual((await stripeRows(kit)).map((r) => r.external_id), [sub.id]);

      for (const action of ['refresh', 'portal', 'resume']) {
        assert.deepEqual(await ask(noKeys, { action }), UNAVAILABLE, action);
      }
    } finally {
      await keysOnly.close();
      await noKeys.close();
    }
  });

  test("the portal link is made for the account's own customer", async () => {
    const mo = await legacyUser('mo.manages@example.com');
    await store.subscribe(mo);
    await store.subscription(mo, { action: 'refresh' });
    const res = await store.subscription(mo, { action: 'portal', customer: 'cus_someone_else', return_url: 'https://evil.example/' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const made = store.fake.callsTo('createPortalSession').at(-1).args;
    assert.equal(made.customerId, await customerOf(mo));
    assert.equal(made.returnUrl, `${testConfig.appUrl}/settings?billing=updated`);
    assert.equal(made.cancelSubscriptionId ?? null, null);
    assert.deepEqual(res.data, { url: store.fake.state.portals.at(-1).url });
  });

  test("the cancel link names the account's subscription", async () => {
    const cy = await legacyUser('cy.cancel@example.com');
    const sub = await store.subscribe(cy);
    await store.subscription(cy, { action: 'refresh' });
    const res = await store.subscription(cy, { action: 'portal', flow: 'cancel', subscription: 'sub_someone_else' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const made = store.fake.callsTo('createPortalSession').at(-1).args;
    assert.deepEqual([made.customerId, made.cancelSubscriptionId], [await customerOf(cy), sub.id]);
  });

  test('no customer, no portal', async () => {
    const ann = await legacyUser('ann.nothing@example.com');
    const calls = store.fake.calls.length;
    for (const body of [{ action: 'portal' }, { action: 'portal', flow: 'cancel' }]) {
      assert.deepEqual(await store.subscription(ann, body), { status: 404, data: { error: 'You do not have a subscription to manage.' } });
    }
    assert.equal(store.fake.calls.length, calls);
  });

  test('resume clears the end date at Stripe and here', async () => {
    const ray = await legacyUser('ray.resumes@example.com');
    const sub = await store.subscribe(ray);
    store.fake.setSubscription(sub.id, { cancel_at_period_end: true });
    assert.equal((await store.subscription(ray, { action: 'refresh' })).data.subscription.cancel_at_period_end, true);

    const res = await store.subscription(ray, { action: 'resume' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual([res.data.subscription.status, res.data.subscription.cancel_at_period_end], ['trial', false]);
    assert.deepEqual(store.fake.callsTo('setCancelAtPeriodEnd').at(-1).args, { subscriptionId: sub.id, value: false });
    assert.equal(store.fake.state.subscriptions.get(sub.id).cancel_at_period_end, false);
    assert.equal((await stripeRows(ray))[0].cancel_at_period_end, false);
  });

  test('resume with nothing to resume', async () => {
    const NOTHING = { status: 400, data: { error: 'Your subscription is not set to end, so there is nothing to resume.' } };
    const sam = await legacyUser('sam.steady@example.com');
    assert.deepEqual(await store.subscription(sam, { action: 'resume' }), NOTHING, 'no subscription at all');
    await store.subscribe(sam);
    await store.subscription(sam, { action: 'refresh' });
    const calls = store.fake.callsTo('setCancelAtPeriodEnd').length;
    assert.deepEqual(await store.subscription(sam, { action: 'resume' }), NOTHING, 'one that is not ending');
    assert.equal(store.fake.callsTo('setCancelAtPeriodEnd').length, calls);
  });

  test('a Stripe failure in any of them is the same clear 502', async () => {
    const zed = await legacyUser('zed.zapped@example.com');
    const sub = await store.subscribe(zed);
    await store.subscription(zed, { action: 'refresh' });
    store.fake.setSubscription(sub.id, { cancel_at_period_end: true });
    await store.subscription(zed, { action: 'refresh' });

    store.fake.failNext('listSubscriptions');
    assert.deepEqual(await store.subscription(zed, { action: 'refresh' }), PROVIDER_DOWN);
    store.fake.failNext('createPortalSession');
    assert.deepEqual(await store.subscription(zed, { action: 'portal' }), PROVIDER_DOWN);
    store.fake.failNext('setCancelAtPeriodEnd');
    assert.deepEqual(await store.subscription(zed, { action: 'resume' }), PROVIDER_DOWN);
    assert.equal((await stripeRows(zed))[0].cancel_at_period_end, true, 'nothing changed here');
  });
});

describe('your data: an account with a subscription', () => {
  let store;
  const NOT_DELETED = {
    status: 502,
    data: { error: 'We could not cancel your subscription, so your account was not deleted. Try again in a few minutes, or email info@dtisys.com.' },
  };
  const remove = (app, who, password = 'correct-horse-1') =>
    call('DELETE', '/api/auth/me', { token: who.token, body: { password }, origin: app.origin });
  const login = (email) => call('POST', '/api/auth/login', { body: { email, password: 'correct-horse-1' } });

  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
  });

  test('deleting an account deletes its Stripe customer first', async () => {
    const del = await legacyUser('del.deletes@example.com');
    const sub = await store.subscribe(del);
    await store.subscription(del, { action: 'refresh' });
    const customer = (await userRow(del.user.id)).stripe_customer_id;
    // the customer is deleted while the account still exists: the fake looks when it is called
    let accountThere = null;
    const real = store.fake.deleteCustomer;
    store.fake.deleteCustomer = async (id) => {
      accountThere = Boolean(await userRow(del.user.id));
      return real(id);
    };
    try {
      assert.deepEqual(await remove(store, del), { status: 200, data: { ok: true, deleted: true, apple_subscription: false } });
    } finally {
      store.fake.deleteCustomer = real;
    }
    assert.equal(accountThere, true);
    assert.deepEqual(store.fake.callsTo('deleteCustomer').at(-1).args, { customerId: customer });
    assert.equal(store.fake.state.customers.get(customer).deleted, true);
    assert.equal(store.fake.state.subscriptions.get(sub.id).status, 'canceled', 'so nothing is billed again');
    assert.equal(await userRow(del.user.id), undefined);
    assert.equal((await entitlementsOf(del.user.id)).length, 0);
    assert.equal((await login('del.deletes@example.com')).status, 401);
  });

  test('the account is kept when Stripe cannot be reached', async () => {
    const kay = await legacyUser('kay.kept@example.com');
    const sub = await store.subscribe(kay);
    await store.subscription(kay, { action: 'refresh' });
    store.fake.failNext('deleteCustomer');
    assert.deepEqual(await remove(store, kay), NOT_DELETED);
    assert.ok(await userRow(kay.user.id));
    assert.equal((await login('kay.kept@example.com')).status, 200, 'the person can still sign in');
    assert.equal((await store.runs(kay)).status, 200, 'and still has what they pay for');
    assert.equal(store.fake.state.subscriptions.get(sub.id).status, 'trialing');

    assert.deepEqual(await remove(store, kay), { status: 200, data: { ok: true, deleted: true, apple_subscription: false } }, 'trying again succeeds');
    assert.equal(await userRow(kay.user.id), undefined);
    assert.equal(store.fake.state.subscriptions.get(sub.id).status, 'canceled');
  });

  test('the account is kept when the keys have been removed', async () => {
    const ken = await legacyUser('ken.keyless@example.com');
    await store.subscribe(ken);
    const calls = store.fake.callsTo('deleteCustomer').length;
    // the main app has no Stripe settings at all
    assert.deepEqual(await call('DELETE', '/api/auth/me', { token: ken.token, body: { password: 'correct-horse-1' } }), NOT_DELETED);
    assert.ok(await userRow(ken.user.id));
    assert.equal(store.fake.callsTo('deleteCustomer').length, calls);
    // with the switch off but the keys present, it works
    const keysOnly = await startApp({ stripe: TEST_STRIPE }, { stripe: store.fake });
    try {
      assert.equal((await remove(keysOnly, ken)).status, 200);
    } finally {
      await keysOnly.close();
    }
    assert.equal(await userRow(ken.user.id), undefined);
  });

  test('a wrong password never reaches Stripe', async () => {
    const wyn = await legacyUser('wyn.wrong@example.com');
    await store.subscribe(wyn);
    const calls = store.fake.callsTo('deleteCustomer').length;
    assert.deepEqual(await remove(store, wyn, 'not-the-password'), { status: 401, data: { error: 'Enter your current password to delete your account.' } });
    assert.equal(store.fake.callsTo('deleteCustomer').length, calls);
    assert.ok(await userRow(wyn.user.id));
  });

  test('an account that never subscribed is deleted with no Stripe call', async () => {
    const nan = await legacyUser('nan.never@example.com');
    const calls = store.fake.calls.length;
    assert.deepEqual(await remove(store, nan), { status: 200, data: { ok: true, deleted: true, apple_subscription: false } });
    assert.equal(store.fake.calls.length, calls);
    assert.equal(await userRow(nan.user.id), undefined);
  });

  test('the cancellation notice that follows a deleted account is accepted', async () => {
    const bye = await legacyUser('bye.bye@example.com');
    const sub = await store.subscribe(bye);
    const customer = (await userRow(bye.user.id)).stripe_customer_id;
    assert.equal((await remove(store, bye)).status, 200);
    const calls = store.fake.callsTo('listSubscriptions').length;
    const { body, header } = signedEvent(TEST_STRIPE.webhookSecret, { type: 'customer.subscription.deleted', object: { id: sub.id, customer, status: 'canceled' } });
    const res = await store.on('POST', '/api/stripe/webhook', { raw: body, headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header } });
    assert.deepEqual(res, { status: 200, data: { received: true } });
    assert.equal(store.fake.callsTo('listSubscriptions').length, calls);
    assert.equal((await db.query(`select id from entitlements where external_id = $1`, [sub.id])).length, 0);
  });
});

describe('trial reminder', () => {
  const HOUR_MS = 60 * 60 * 1000;
  let seq = 0;
  // An account with one Stripe row, written straight into the table.
  async function withRow(name, { status = 'trial', plan = 'monthly', endsInHours = 36, cancelled = false, source = 'stripe' } = {}) {
    const who = await legacyUser(`${name}@example.com`);
    seq += 1;
    await db.query(
      `insert into entitlements (user_id, source, status, plan, expires_at, cancel_at_period_end, external_id)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [who.user.id, source, status, source === 'stripe' ? plan : null, source === 'stripe' ? new Date(Date.now() + endsInHours * HOUR_MS).toISOString() : null, cancelled, source === 'stripe' ? `sub_reminder_${seq}` : null]
    );
    return who;
  }
  // Collects what would have been mailed; `answer` is what the mail provider said.
  function outbox(answer = { delivered: true }) {
    const sent = [];
    return { sent, send: async (_config, message) => (sent.push(message), answer), to: (who) => sent.filter((m) => m.to === who.user.email) };
  }
  const sweep = (box, config = testConfig, now = new Date()) => sendTrialReminders({ db, config, now, send: box.send });
  const claimed = async (who) => (await entitlementsOf(who.user.id))[0].trial_reminder_sent_at;

  test('a trial ending within two days gets one reminder', async () => {
    const mona = await withRow('mona.monthly', { plan: 'monthly', endsInHours: 36 });
    const anna = await withRow('anna.annual', { plan: 'annual', endsInHours: 47 });
    const box = outbox();
    const count = await sweep(box);
    assert.ok(count >= 2);

    const [monthly] = box.to(mona);
    const [row] = await entitlementsOf(mona.user.id);
    const day = formatDay(row.expires_at);
    assert.match(day, /^[A-Z][a-z]+ \d{1,2}, \d{4}$/);
    assert.equal(monthly.subject, `Your VantraRun free trial ends on ${day}`);
    assert.equal(
      monthly.text,
      `Your VantraRun free trial ends on ${day}. On that day your card will be charged $4.99 for the monthly plan, and it renews every month at that price until you cancel.\n\n` +
        `To cancel before you are charged, sign in at ${testConfig.appUrl}/settings and choose "Cancel subscription". You keep access until the trial ends and pay nothing.\n\n` +
        'Questions: info@dtisys.com'
    );
    const [annual] = box.to(anna);
    assert.match(annual.text, /your card will be charged \$49\.99 for the annual plan, and it renews every year at that price until you cancel\./);
    assert.ok(await claimed(mona));

    // a second sweep, and a third an hour later, send nothing more
    const again = outbox();
    assert.equal(await sweep(again), 0);
    assert.equal(await sweep(again, testConfig, new Date(Date.now() + HOUR_MS)), 0);
    assert.equal(again.sent.length, 0);
    assert.equal(box.to(mona).length, 1);
  });

  test('no reminder three days out, none after the trial has ended', async () => {
    const early = await withRow('earl.early', { endsInHours: 72 });
    const late = await withRow('lane.late', { endsInHours: -1 });
    const box = outbox();
    await sweep(box);
    assert.equal(box.to(early).length, 0);
    assert.equal(box.to(late).length, 0);
    assert.equal(await claimed(early), null);
    // a day later the first one is inside the two days
    await sweep(box, testConfig, new Date(Date.now() + 25 * HOUR_MS));
    assert.equal(box.to(early).length, 1);
  });

  test('no reminder for a trial already cancelled, an active subscription or a free pass', async () => {
    const cancelled = await withRow('cal.cancelled', { cancelled: true });
    const active = await withRow('ada.active', { status: 'active' });
    const free = await withRow('finn.free', { source: 'admin', status: 'active' });
    const expired = await withRow('exa.expired', { status: 'expired' });
    const box = outbox();
    await sweep(box);
    for (const who of [cancelled, active, free, expired]) {
      assert.equal(box.to(who).length, 0, who.user.email);
      assert.equal(await claimed(who), null);
    }
  });

  test('a refused message is tried again', async () => {
    const rita = await withRow('rita.refused');
    const withKey = { ...testConfig, mail: { ...testConfig.mail, resendApiKey: 're_test_not_real' } };
    const refused = outbox({ delivered: false });
    const before = await sweep(refused, withKey);
    assert.equal(refused.to(rita).length, 1, 'it was attempted');
    assert.equal(before, 0, 'and not counted as sent');
    assert.equal(await claimed(rita), null, 'the claim was cleared');

    const broken = { sent: [], send: async () => { throw new Error('mail provider timed out'); } };
    assert.equal(await sweep(broken, withKey), 0);
    assert.equal(await claimed(rita), null);

    const ok = outbox();
    assert.equal(await sweep(ok, withKey), 1);
    assert.equal(ok.to(rita).length, 1);
    assert.ok(await claimed(rita));
  });

  test('without a mail key the reminder is printed like every other email, once', async () => {
    const dev = await withRow('devon.dev');
    // no key: sendMail answers { delivered: false } after printing, which is not a refusal
    const box = outbox({ delivered: false });
    assert.equal(await sweep(box), 1);
    assert.ok(await claimed(dev));
    assert.equal(await sweep(box), 0);
  });
});

describe('who removed a free pass', () => {
  const access = (body) => call('POST', '/api/functions/adminAccess', { token: admin.token, body });
  const find = async (email) => (await access({ action: 'list', search: email })).data.people.find((p) => p.email === email);

  test('a removed pass records who removed it and when', async () => {
    const pam = await legacyUser('pam.pass@example.com');
    await access({ action: 'grant', email: 'pam.pass@example.com' });
    let listed = (await find('pam.pass@example.com')).entitlements[0];
    assert.deepEqual([listed.revoked_by, listed.revoked_at, listed.cancel_at_period_end], [null, null, false]);
    assert.equal('external_id' in listed, false, 'a free pass has no subscription id');

    assert.equal((await access({ action: 'revoke', entitlement_id: listed.id })).status, 200);
    const [row] = await entitlementsOf(pam.user.id);
    assert.deepEqual([row.status, row.revoked_by], ['revoked', 'admin@example.com']);
    assert.ok(Math.abs(new Date(row.revoked_at).getTime() - Date.now()) < 60 * 1000);
    listed = (await find('pam.pass@example.com')).entitlements[0];
    assert.equal(listed.revoked_by, 'admin@example.com');
    assert.equal(new Date(listed.revoked_at).getTime(), new Date(row.revoked_at).getTime());

    // removing it a second time keeps the first record
    await db.query(`update entitlements set revoked_by = 'first.admin@example.com' where id = $1 returning id`, [row.id]);
    assert.equal((await access({ action: 'revoke', entitlement_id: row.id })).status, 200);
    assert.equal((await entitlementsOf(pam.user.id))[0].revoked_by, 'first.admin@example.com');
  });

  test('granting again clears that record', async () => {
    const [before] = await db.query(`select e.* from entitlements e join users u on u.id = e.user_id where u.email = 'pam.pass@example.com'`, []);
    assert.equal(before.status, 'revoked');
    assert.equal((await access({ action: 'grant', email: 'pam.pass@example.com' })).status, 200);
    const [row] = await db.query('select * from entitlements where id = $1', [before.id]);
    assert.deepEqual([row.status, row.revoked_by, row.revoked_at], ['active', null, null]);
    // and so does a new invite code after an invite pass was removed
    const ian = await invitedUser('ian.invite@example.com');
    const [pass] = await entitlementsOf(ian.user.id);
    await access({ action: 'revoke', entitlement_id: pass.id });
    assert.equal((await entitlementsOf(ian.user.id))[0].revoked_by, 'admin@example.com');
    await call('POST', '/api/functions/inviteAccess', { token: ian.token, body: { action: 'redeem', code: await mintCode() } });
    const [again] = await entitlementsOf(ian.user.id);
    assert.deepEqual([again.status, again.revoked_by, again.revoked_at], ['active', null, null]);
  });

  test('a paid row is listed with its subscription id and whether it is ending', async () => {
    const sue = await legacyUser('sue.subscribed@example.com');
    await db.query(
      `insert into entitlements (user_id, source, status, plan, expires_at, cancel_at_period_end, external_id)
       values ($1, 'stripe', 'active', 'monthly', $2, true, 'sub_listed_0001') returning id`,
      [sue.user.id, daysFromNow(20)]
    );
    const [listed] = (await find('sue.subscribed@example.com')).entitlements;
    assert.deepEqual([listed.source, listed.external_id, listed.cancel_at_period_end, listed.revoked_by], ['stripe', 'sub_listed_0001', true, null]);
    // only the owner sees it
    assert.equal((await call('POST', '/api/functions/adminAccess', { token: sue.token, body: { action: 'list' } })).status, 403);
  });
});

describe('AccessGrant is history only', () => {
  test('nobody can write AccessGrant through the entity API', async () => {
    const holder = await invitedUser('hal.holder@example.com');
    const other = await legacyUser('olive.other@example.com');
    const [grant] = await db.query('select * from access_grants where user_id = $1', [holder.user.id]);
    const as = (who, method, url, body) => call(method, url, { token: who.token, body });
    const fresh = { user_id: other.user.id, email: 'olive.other@example.com', code: 'FP-FAKE-0001' };

    for (const who of [admin, holder]) {
      assert.equal((await as(who, 'POST', '/api/entities/AccessGrant', fresh)).status, 403, 'create');
      assert.equal((await as(who, 'POST', '/api/entities/AccessGrant/bulk', [fresh])).status, 403, 'bulk create');
      assert.equal((await as(who, 'PUT', `/api/entities/AccessGrant/${grant.id}`, { code: 'FP-EDIT-0001' })).status, 403, 'update');
      assert.equal((await as(who, 'PUT', '/api/entities/AccessGrant/bulk', [{ id: grant.id, code: 'FP-EDIT-0001' }])).status, 403, 'bulk update');
      assert.equal((await as(who, 'DELETE', `/api/entities/AccessGrant/${grant.id}`)).status, 403, 'delete');
      assert.deepEqual((await as(who, 'POST', '/api/entities/AccessGrant/delete-many', { q: { user_id: holder.user.id } })).data, { deleted: 0 }, 'deleteMany');
      assert.deepEqual((await as(who, 'POST', '/api/entities/AccessGrant/update-many', { q: { user_id: holder.user.id }, data: { code: 'FP-EDIT-0001' } })).data, { updated: 0 }, 'updateMany');
    }
    const [after] = await db.query('select * from access_grants where user_id = $1', [holder.user.id]);
    assert.deepEqual([after.id, after.code], [grant.id, grant.code], 'the row is as it was');
    assert.equal((await db.query('select id from access_grants where user_id = $1', [other.user.id])).length, 0);
    assert.equal(await hasAccess(db, other.user), false, 'and no access came of it');

    // reading is unchanged: the owner sees every row, a runner only their own
    const all = await as(admin, 'POST', '/api/entities/AccessGrant/query', {});
    assert.ok(all.data.items.length > 1);
    const own = await as(holder, 'POST', '/api/entities/AccessGrant/query', {});
    assert.deepEqual(own.data.items.map((g) => g.user_id), [holder.user.id]);

    // and redeeming a code still writes the row, because the server does that itself
    const code = await mintCode();
    assert.deepEqual((await as(other, 'POST', '/api/functions/inviteAccess', { action: 'redeem', code })).data, { allowed: true });
    assert.deepEqual((await db.query('select code from access_grants where user_id = $1', [other.user.id])).map((g) => g.code), [code]);
  });
});

describe('open sign-up cannot be used to send mail', () => {
  let open; // SUBSCRIPTIONS=on
  const BUSY_INBOX = { status: 429, data: { error: 'Too many emails requested. Try again later.' } };
  // "Resend" for an open sign-up that will not be mailed: the answer an unknown address gets.
  const QUIET = { status: 200, data: { ok: true } };
  // Signing in before confirming: what is said when a code went out, and when none did.
  const CODE_SENT = { status: 403, error: 'Verify your email first. We just sent you a new code.' };
  const NO_CODE_SENT = {
    status: 403,
    data: { error: 'Verify your email first. Enter the latest code we emailed you; you can ask for a new one later.', needs_verification: true },
  };
  const from = (address) => ({ 'X-Forwarded-For': address });
  const post = (app, path, body, address) => call('POST', path, { body, headers: address ? from(address) : {}, origin: app.origin });
  const register = (app, email, address, extra = {}) => post(app, '/api/auth/register', { email, password: 'longenough1', ...extra }, address);
  const resend = (app, email) => post(app, '/api/auth/resend-otp', { email });
  const login = (app, email) => post(app, '/api/auth/login', { email, password: 'longenough1' });
  // Time passes for one address: its codes so far were sent this long ago.
  const later = (email, interval) =>
    db.query(
      `update auth_codes set created_date = created_date - $2::interval
        where user_id = (select id from users where email = $1) returning id`,
      [email, interval]
    );
  const codesSent = async (email) =>
    (await db.query(`select count(*)::int as n from auth_codes c join users u on u.id = c.user_id where u.email = $1 and c.purpose = 'verify_email'`, [email]))[0].n;

  before(async () => {
    process.env.TRUST_PROXY = 'true'; // every sign-up here comes from its own address
    open = await startApp({ subscriptions: true });
  });
  after(async () => {
    delete process.env.TRUST_PROXY;
    await open?.close();
    await new Promise((r) => setTimeout(r, 100));
    await db.query(`delete from client_errors where platform = 'server' returning id`, []);
  });

  test('a second code within a minute is not mailed', async () => {
    const email = 'quick.again@example.com';
    const first = await register(open, email, '203.0.113.1');
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.ok(first.data.dev_code);
    assert.deepEqual(await resend(open, email), { status: 200, data: { ok: true } }, 'the same answer, and no new code');
    assert.deepEqual(await register(open, email, '203.0.113.1'), { status: 200, data: { ok: true } });
    // signing in still says the email needs confirming, and does not claim a code was sent
    assert.deepEqual(await login(open, email), NO_CODE_SENT);
    assert.equal(await codesSent(email), 1);
    // the one code that was mailed still works
    const ok = await post(open, '/api/auth/verify-otp', { email, otp_code: first.data.dev_code, password: 'longenough1' });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  });

  test('open sign-up mails one address at most three times an hour', async () => {
    const email = 'three.an.hour@example.com';
    const first = await register(open, email, '203.0.113.2');
    assert.ok(first.data.dev_code);
    await later(email, '2 minutes');
    const second = await resend(open, email);
    assert.ok(second.data.dev_code, 'a resend counts as the second');
    await later(email, '2 minutes');
    const third = await login(open, email);
    assert.deepEqual([third.status, third.data.error, third.data.needs_verification], [CODE_SENT.status, CODE_SENT.error, true]);
    assert.ok(third.data.dev_code, 'the sign-in that re-sends a code is the third');
    await later(email, '2 minutes');

    // "resend" says nothing either way (see the next test); sign-up with the address is refused
    assert.deepEqual(await resend(open, email), QUIET);
    assert.deepEqual(await register(open, email, '203.0.113.2'), BUSY_INBOX);
    // signing in is not refused for it: the person is sent to enter the code they have
    assert.deepEqual(await login(open, email), NO_CODE_SENT);
    assert.equal(await codesSent(email), 3);
    // an hour on, there is room again
    await later(email, '1 hour');
    assert.ok((await resend(open, email)).data.dev_code);
  });

  test('and at most eight times a day', async () => {
    const email = 'eight.a.day@example.com';
    await register(open, email, '203.0.113.3');
    // six more went out earlier in the day
    await db.query(
      `insert into auth_codes (user_id, purpose, code_hash, expires_at, used_at, created_date)
       select u.id, 'verify_email', 'x', now(), now(), now() - make_interval(hours => h)
         from users u, generate_series(2, 7) as h where u.email = $1 returning id`,
      [email]
    );
    await later(email, '2 minutes');
    assert.ok((await resend(open, email)).data.dev_code, 'the eighth');
    await later(email, '2 minutes');
    assert.equal(await codesSent(email), 8);
    assert.deepEqual(await resend(open, email), QUIET, 'the ninth in a day is not sent');
    assert.equal(await codesSent(email), 8);
  });

  test('"resend" answers the same for an address with no account and for one that has had its share', async () => {
    const known = 'has.account@example.com';
    const unknown = 'no.account.at.all@example.com';
    await register(open, known, '203.0.113.4');
    // three codes in the hour: nothing more will be sent to this address
    await db.query(
      `insert into auth_codes (user_id, purpose, code_hash, expires_at, used_at, created_date)
       select u.id, 'verify_email', 'x', now(), now(), now() - make_interval(mins => m)
         from users u, generate_series(10, 20, 10) as m where u.email = $1 returning id`,
      [known]
    );
    await later(known, '2 minutes');
    assert.equal(await codesSent(known), 3);
    // someone probing which addresses have accounts learns nothing from the answers
    for (let i = 0; i < 4; i++) {
      const a = await resend(open, known);
      const b = await resend(open, unknown);
      assert.deepEqual(a, QUIET, `known, try ${i + 1}`);
      assert.deepEqual(b, QUIET, `unknown, try ${i + 1}`);
    }
    assert.equal(await codesSent(known), 3, 'and nothing was sent');
  });

  test('at most ten code-less sign-ups an hour from one network', async () => {
    const cafe = '203.0.113.50';
    for (let i = 0; i < 10; i++) {
      const res = await register(open, `cafe.${i}@example.com`, cafe);
      assert.equal(res.status, 200, `sign-up ${i + 1}: ${JSON.stringify(res.data)}`);
    }
    assert.deepEqual(await register(open, 'cafe.11@example.com', cafe), {
      status: 429, data: { error: 'Too many sign-ups from this network. Try again later.' },
    });
    assert.equal((await db.query(`select id from users where email = 'cafe.11@example.com'`, [])).length, 0);
    // another network is not affected, and neither is someone on this one who has an invite code
    assert.equal((await register(open, 'elsewhere.1@example.com', '203.0.113.51')).status, 200);
    assert.equal((await register(open, 'cafe.invited@example.com', cafe, { invite_code: await mintCode() })).status, 200);
  });

  test('the hourly ceiling for everyone holds', async () => {
    const small = await startApp({ subscriptions: true, signup: { ...testConfig.signup, openMailsPerHour: 3 } });
    try {
      for (let i = 0; i < 3; i++) {
        assert.equal((await register(small, `crowd.${i}@example.com`, `203.0.113.${60 + i}`)).status, 200);
      }
      const BUSY = { status: 429, data: { error: 'Sign-up is busy right now. Try again in an hour.' } };
      assert.deepEqual(await register(small, 'crowd.3@example.com', '203.0.113.70'), BUSY);
      assert.equal((await db.query(`select id from users where email = 'crowd.3@example.com'`, [])).length, 0, 'no account is made');
      await later('crowd.0@example.com', '2 minutes');
      assert.deepEqual(await resend(small, 'crowd.0@example.com'), QUIET, 'a resend is one of those emails too, and is quietly not sent');
      assert.equal(await codesSent('crowd.0@example.com'), 1);
      assert.deepEqual(await login(small, 'crowd.0@example.com'), NO_CODE_SENT, 'and so is the sign-in that would re-send one');
      // a sign-up with an invite code is not part of the ceiling
      assert.equal((await register(small, 'crowd.invited@example.com', '203.0.113.71', { invite_code: await mintCode() })).status, 200);
      // the owner is told, once
      let reports = [];
      for (let i = 0; i < 40 && !reports.length; i++) {
        await new Promise((r) => setTimeout(r, 25));
        reports = await db.query(`select message from client_errors where platform = 'server' and message like 'Open sign-up reached%'`, []);
      }
      assert.equal(reports.length, 1);
      assert.match(reports[0].message, /3 verification emails/);
    } finally {
      await small.close();
    }
  });

  test('sign-up with an invite code keeps the old limits', async () => {
    const email = 'coded.signup@example.com';
    const first = await register(open, email, '203.0.113.80', { invite_code: await mintCode() });
    assert.ok(first.data.dev_code);
    // six emails an hour, with no wait between them, exactly as before
    for (let i = 0; i < 5; i++) assert.ok((await resend(open, email)).data.dev_code, `resend ${i + 1}`);
    assert.deepEqual(await resend(open, email), BUSY_INBOX);
    assert.equal(await codesSent(email), 6);
  });

  test('with the switch off nothing changed', async () => {
    const email = 'switch.off@example.com';
    const off = (path, body, address) => call('POST', path, { body, headers: address ? from(address) : {} });
    const first = await off('/api/auth/register', { email, password: 'longenough1', invite_code: await mintCode() }, '203.0.113.90');
    assert.ok(first.data.dev_code);
    for (let i = 0; i < 5; i++) assert.ok((await off('/api/auth/resend-otp', { email })).data.dev_code, `resend ${i + 1}`);
    assert.deepEqual(await off('/api/auth/resend-otp', { email }), BUSY_INBOX);
    // signing in before confirming still sends a code every time
    const unverified = await off('/api/auth/login', { email, password: 'longenough1' });
    assert.equal(unverified.status, 403);
    assert.ok(unverified.data.dev_code);
    assert.deepEqual(await off('/api/auth/register', { email: 'switch.off.nocode@example.com', password: 'longenough1' }, '203.0.113.90'), {
      status: 400, data: { error: 'Enter your invite code.' },
    });
  });
});

describe('a refusal for lack of access says so in a way a screen can act on', () => {
  test("the body is { error, code: 'no_access' } on an entity call, an upload and a function", async () => {
    const nia = await legacyUser('nia.noaccess@example.com');
    const REFUSED = { status: 403, data: { error: 'Enter an invite code to use VantraRun.', code: 'no_access' } };
    assert.deepEqual(await call('POST', '/api/entities/Run/query', { token: nia.token, body: {} }), REFUSED);
    assert.deepEqual(await call('POST', '/api/uploads', { token: nia.token, raw: 'x', headers: { 'Content-Type': 'image/png' } }), REFUSED);
    assert.deepEqual(await call('POST', '/api/functions/socialFeed', { token: nia.token, body: {} }), REFUSED);

    const open = await startApp({ subscriptions: true });
    try {
      assert.deepEqual(await call('POST', '/api/entities/Run/query', { token: nia.token, body: {}, origin: open.origin }), {
        status: 403, data: { error: 'Subscribe or enter an invite code to use VantraRun.', code: 'no_access' },
      });
    } finally {
      await open.close();
    }
  });

  test('no other 403 carries the code', async () => {
    const member = await invitedUser('mel.member@example.com');
    assert.deepEqual(await call('POST', '/api/functions/adminAccess', { token: member.token, body: { action: 'list' } }), {
      status: 403, data: { error: 'Admins only' },
    });
    const [run] = (await call('POST', '/api/entities/Run/query', { token: admin.token, body: { limit: 1 } })).data.items;
    const foreign = await call('DELETE', `/api/entities/InviteCode/${run?.id || '00000000-0000-4000-8000-000000000000'}`, { token: member.token });
    assert.equal(foreign.data?.code, undefined);
    const reg = await call('POST', '/api/auth/register', {
      body: { email: 'una.unverified@example.com', password: 'longenough1', invite_code: await mintCode() },
      headers: { 'X-Forwarded-For': '203.0.113.200' },
    });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    const unverified = await call('POST', '/api/auth/login', { body: { email: 'una.unverified@example.com', password: 'longenough1' } });
    assert.equal(unverified.status, 403);
    assert.equal(unverified.data.code, undefined);
  });
});

describe('nothing waits on Stripe with a database connection in hand', () => {
  let store;
  const soon = (promise, ms = 1500) =>
    Promise.race([promise.then(() => 'done'), new Promise((r) => setTimeout(() => r('still waiting'), ms))]);
  const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
  // Would fail at once if any transaction were holding this user's row.
  const rowIsFree = (userId) =>
    db.tx((tx) => tx.query('select id from users where id = $1 for update nowait', [userId])).then((rows) => rows.length === 1);
  const post = (event) => {
    const { body, header } = signedEvent(TEST_STRIPE.webhookSecret, event);
    return store.on('POST', '/api/stripe/webhook', { raw: body, headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header } });
  };

  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
  });

  test('a queue of work for one key runs one at a time, in order, and a failure does not stop the next', async () => {
    const order = [];
    const step = (name, ms, fail = false) =>
      serialised('test:queue', async () => {
        order.push(`${name} starts`);
        await new Promise((r) => setTimeout(r, ms));
        order.push(`${name} ends`);
        if (fail) throw new Error(`${name} failed`);
        return name;
      });
    const results = await Promise.allSettled([step('a', 30), step('b', 1, true), step('c', 1), serialised('test:other', async () => 'other')]);
    assert.deepEqual(order, ['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    assert.equal(results[2].value, 'c');
  });

  test('many notices for two customers while Stripe is slow leave the database free', async (t) => {
    if (db.transactional === false) return t.skip('the psql test driver has no pool to exhaust');
    const ann = await legacyUser('ann.slow@example.com');
    const ben = await legacyUser('ben.slow@example.com');
    const subs = { ann: await store.subscribe(ann), ben: await store.subscribe(ben) };
    const customers = { ann: (await userRow(ann.user.id)).stripe_customer_id, ben: (await userRow(ben.user.id)).stripe_customer_id };

    const release = store.fake.hold('listSubscriptions');
    let deliveries;
    try {
      // more notices than the pool has connections, all stuck on Stripe
      deliveries = [];
      for (let i = 0; i < 8; i++) {
        deliveries.push(post({ type: 'customer.subscription.updated', object: { customer: customers.ann } }));
        deliveries.push(post({ type: 'invoice.paid', object: { customer: customers.ben } }));
      }
      await settle(300);
      assert.ok(store.fake.callsTo('listSubscriptions').length >= 2, 'Stripe is being asked');
      assert.equal(await soon(db.query('select 1 as ok', [])), 'done', 'an unrelated query is answered while they wait');
      assert.equal(await soon(call('GET', '/api/health')), 'done');
      assert.equal(await soon(rowIsFree(ann.user.id)), 'done', "nobody holds the customer's account row");
      assert.equal(await soon(call('GET', '/api/auth/me', { token: ben.token })), 'done');
    } finally {
      release();
    }
    const answers = await Promise.all(deliveries);
    assert.deepEqual([...new Set(answers.map((a) => a.status))], [200]);
    // one customer's notices were handled one after another: Stripe was asked once per notice
    assert.equal(store.fake.callsTo('listSubscriptions').filter((c) => c.args.customerId === customers.ann).length, 8);
    assert.deepEqual((await entitlementsOf(ann.user.id)).map((r) => [r.external_id, r.status]), [[subs.ann.id, 'trial']]);
    assert.deepEqual((await entitlementsOf(ben.user.id)).map((r) => [r.external_id, r.status]), [[subs.ben.id, 'trial']]);
  });

  test('the later answer from Stripe is the one that is kept', async () => {
    const lia = await legacyUser('lia.later@example.com');
    const sub = await store.subscribe(lia);
    const customer = (await userRow(lia.user.id)).stripe_customer_id;
    const release = store.fake.hold('listSubscriptions');
    const first = post({ type: 'customer.subscription.created', object: { customer } });
    await settle();
    const second = post({ type: 'customer.subscription.deleted', object: { customer } });
    await settle();
    // Stripe ends the subscription while both notices are waiting; the first read is released first
    store.fake.setSubscription(sub.id, { status: 'canceled', canceled_at: daysFromNowUnix(0), ended_at: daysFromNowUnix(0) });
    release();
    assert.deepEqual((await Promise.all([first, second])).map((a) => a.status), [200, 200]);
    assert.deepEqual((await entitlementsOf(lia.user.id)).map((r) => r.status), ['expired']);
  });

  test('checkout holds nothing while Stripe makes the session', async (t) => {
    if (db.transactional === false) return t.skip('the psql test driver has no row locks');
    const cho = await legacyUser('cho.checkout@example.com');
    for (const method of ['createCustomer', 'createCheckoutSession']) {
      const release = store.fake.hold(method);
      let pending;
      try {
        pending = store.subscription(cho, { action: 'checkout', plan: 'monthly' });
        await settle(250);
        assert.ok(store.fake.callsTo(method).some((c) => c.args.userId === cho.user.id), `${method} is waiting`);
        assert.equal(await soon(rowIsFree(cho.user.id)), 'done', `row free during ${method}`);
        assert.equal(await soon(call('PUT', '/api/auth/me', { token: cho.token, body: { full_name: 'Cho' } })), 'done');
      } finally {
        release();
      }
      assert.equal((await pending).status, 200);
    }
    assert.equal([...store.fake.state.customers.values()].filter((c) => c.metadata.user_id === cho.user.id).length, 1);
  });

  test('a refund holds nothing while Stripe cancels the subscription', async (t) => {
    if (db.transactional === false) return t.skip('the psql test driver has no row locks');
    const rob = await legacyUser('rob.refunded@example.com');
    const sub = await store.subscribe(rob);
    const customer = (await userRow(rob.user.id)).stripe_customer_id;
    const release = store.fake.hold('cancelSubscription');
    let pending;
    try {
      pending = post({ type: 'charge.refunded', object: { id: store.fake.chargeFor(sub.id), customer, refunded: true } });
      await settle(300);
      assert.equal(store.fake.callsTo('cancelSubscription').filter((c) => c.args.subscriptionId === sub.id).length, 1);
      assert.equal(await soon(rowIsFree(rob.user.id)), 'done');
    } finally {
      release();
    }
    assert.equal((await pending).status, 200);
    assert.deepEqual((await entitlementsOf(rob.user.id)).map((r) => [r.status, r.note]), [['revoked', 'Refunded']]);
  });
});

describe('the owner can see which address the server counts a request against', () => {
  const info = (who, headers = {}) => call('POST', '/api/functions/requestInfo', { token: who?.token, body: {}, headers });
  const withEnv = async (env, work) => {
    const before = { TRUST_PROXY: process.env.TRUST_PROXY, TRUSTED_PROXY_HOPS: process.env.TRUSTED_PROXY_HOPS };
    Object.assign(process.env, env);
    try {
      await work();
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  test('only admins may ask', async () => {
    const member = await invitedUser('rita.requestinfo@example.com');
    assert.deepEqual(await info(member), { status: 403, data: { error: 'Admins only' } });
    assert.equal((await info(null)).status, 401);
  });

  test('it shows the forwarded list, the socket address and the one that is used', async () => {
    const plain = await info(admin, { 'X-Forwarded-For': '9.9.9.9, 203.0.113.7' });
    assert.equal(plain.status, 200, JSON.stringify(plain.data));
    assert.deepEqual(Object.keys(plain.data).sort(), ['client_ip', 'forwarded_for', 'socket', 'trusted_proxy_hops']);
    assert.deepEqual(plain.data.forwarded_for, ['9.9.9.9', '203.0.113.7']);
    assert.match(plain.data.socket, /127\.0\.0\.1|::1/);
    assert.equal(plain.data.client_ip, plain.data.socket, 'no proxy is trusted in the test run');
    assert.equal(plain.data.trusted_proxy_hops, null);

    await withEnv({ TRUST_PROXY: 'true' }, async () => {
      const leftmost = await info(admin, { 'X-Forwarded-For': '9.9.9.9, 203.0.113.7' });
      assert.deepEqual([leftmost.data.client_ip, leftmost.data.trusted_proxy_hops], ['9.9.9.9', null]);
    });
    await withEnv({ TRUST_PROXY: 'true', TRUSTED_PROXY_HOPS: '1' }, async () => {
      const real = await info(admin, { 'X-Forwarded-For': '9.9.9.9, 203.0.113.7' });
      assert.deepEqual([real.data.client_ip, real.data.trusted_proxy_hops], ['203.0.113.7', 1]);
    });
  });

  test('with TRUSTED_PROXY_HOPS set, a forged first entry no longer gets a fresh allowance', () =>
    withEnv({ TRUST_PROXY: 'true', TRUSTED_PROXY_HOPS: '1' }, async () => {
      // thirty sign-ups an hour from one network: the proxy appends the same real address each time
      let last;
      for (let i = 0; i < 31; i++) {
        last = await call('POST', '/api/auth/register', {
          body: { email: `forger.${i}@example.com`, password: 'longenough1', invite_code: 'FP-NOPE-NOPE' },
          headers: { 'X-Forwarded-For': `198.18.0.${i}, 203.0.113.250` },
        });
      }
      assert.deepEqual(last, { status: 429, data: { error: 'Too many sign-ups from this network. Try again later.' } });
    }));
});

describe('deleting an account leaves nothing behind at Stripe', () => {
  let store;
  const remove = (who) => store.on('DELETE', '/api/auth/me', { token: who.token, body: { password: 'correct-horse-1' } });
  const serverReports = async (like) => {
    let rows = [];
    for (let i = 0; i < 40 && !rows.length; i++) {
      await new Promise((r) => setTimeout(r, 25));
      rows = await db.query(`select message, context from client_errors where platform = 'server' and message like $1`, [like]);
    }
    return rows;
  };

  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
    await new Promise((r) => setTimeout(r, 100));
    await db.query(`delete from client_errors where platform = 'server' returning id`, []);
  });

  test('an open checkout is expired before the customer is deleted', async () => {
    const oda = await legacyUser('oda.open@example.com');
    assert.equal((await store.subscription(oda, { action: 'checkout', plan: 'annual' })).status, 200);
    const session = store.sessionOf(oda);
    assert.equal(session.status, 'open');

    assert.deepEqual(await remove(oda), { status: 200, data: { ok: true, deleted: true, apple_subscription: false } });
    assert.equal(store.fake.state.sessions.get(session.id).status, 'expired', 'nobody can pay into a deleted account');
    const order = store.fake.calls.filter((c) => ['expireCheckoutSession', 'deleteCustomer'].includes(c.method) && (c.args.sessionId === session.id || c.args.customerId === session.customer)).map((c) => c.method);
    assert.deepEqual(order, ['expireCheckoutSession', 'deleteCustomer']);
    assert.equal(await userRow(oda.user.id), undefined);
  });

  test('a session that can no longer be expired does not stop the deletion; an unreachable Stripe does', async () => {
    const eli = await legacyUser('eli.expire@example.com');
    await store.subscription(eli, { action: 'checkout', plan: 'monthly' });
    store.fake.failNext('listOpenCheckoutSessions');
    assert.equal((await remove(eli)).status, 502);
    assert.ok(await userRow(eli.user.id));
    assert.equal(store.fake.callsTo('deleteCustomer').filter((c) => c.args.customerId === store.sessionOf(eli).customer).length, 0);
    assert.equal((await remove(eli)).status, 200);
  });

  test('the customer id is read again at the moment of deleting, not taken from the sign-in', async () => {
    const sal = await legacyUser('sal.stale@example.com');
    // what a request read when it was authenticated: no customer yet
    const asRead = await userRow(sal.user.id);
    assert.equal(asRead.stripe_customer_id, null);
    // meanwhile, in another tab, checkout made one and the person paid
    const sub = await store.subscribe(sal);
    const customer = (await userRow(sal.user.id)).stripe_customer_id;

    await deleteAccount({ db, stripe: store.fake, config: { ...testConfig, ...SELLING }, user: asRead });
    assert.deepEqual(store.fake.callsTo('deleteCustomer').at(-1).args, { customerId: customer });
    assert.equal(store.fake.state.subscriptions.get(sub.id).status, 'canceled');
    assert.equal(await userRow(sal.user.id), undefined);
  });

  test('if the account cannot be removed after its customer was, the customer id is cleared', async () => {
    const hal = await legacyUser('hal.halfway@example.com');
    await store.subscription(hal, { action: 'checkout', plan: 'monthly' });
    const customer = (await userRow(hal.user.id)).stripe_customer_id;
    // a database that fails exactly when the user row is deleted
    const failing = {
      ...db,
      query: (sql, params) => (/^\s*delete from users/i.test(sql) ? Promise.reject(new Error('the database went away')) : db.query(sql, params)),
    };
    await assert.rejects(deleteAccount({ db: failing, stripe: store.fake, config: { ...testConfig, ...SELLING }, user: await userRow(hal.user.id) }), /went away/);
    assert.equal(store.fake.state.customers.get(customer).deleted, true);
    const row = await userRow(hal.user.id);
    assert.ok(row, 'the account is still there');
    assert.equal(row.stripe_customer_id, null, 'and no longer points at a customer that is gone');
    // so the person is not stuck: they can check out again, or delete again
    const again = await store.subscription(hal, { action: 'checkout', plan: 'monthly' });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.notEqual((await userRow(hal.user.id)).stripe_customer_id, customer);
    assert.equal((await remove(hal)).status, 200);
  });

  test('a payment for a customer no account owns is reported to the owner, and still accepted', async () => {
    const deliver = (type, object) => {
      const { body, header } = signedEvent(TEST_STRIPE.webhookSecret, { type, object });
      return store.on('POST', '/api/stripe/webhook', { raw: body, headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header } });
    };
    assert.deepEqual(await deliver('checkout.session.completed', { customer: 'cus_orphan_checkout' }), { status: 200, data: { received: true } });
    const [first] = await serverReports('%cus_orphan_checkout%');
    assert.ok(first, 'a report was written');
    assert.match(first.message, /payment arrived .* cus_orphan_checkout.* refund/i);
    assert.equal(first.context, 'POST /api/stripe/webhook');

    assert.deepEqual(await deliver('invoice.paid', { customer: 'cus_orphan_invoice' }), { status: 200, data: { received: true } });
    assert.equal((await serverReports('%cus_orphan_invoice%')).length, 1);

    // notices that are not about money arriving say nothing
    await deliver('customer.subscription.deleted', { customer: 'cus_orphan_quiet' });
    await deliver('invoice.payment_failed', { customer: 'cus_orphan_quiet' });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await db.query(`select id from client_errors where message like '%cus_orphan_quiet%'`, [])).length, 0);
  });
});

describe('the daily sweep puts overdue subscriptions right', () => {
  let store;
  const selling = () => ({ ...testConfig, ...SELLING });
  const listCalls = (customer) => store.fake.callsTo('listSubscriptions').filter((c) => c.args.customerId === customer).length;
  // A subscriber whose row is in place, then made to look as it would after missed notices.
  async function subscriber(email, { status = 'active', endedDaysAgo }) {
    const who = await legacyUser(email);
    const sub = await store.subscribe(who);
    await store.subscription(who, { action: 'refresh' });
    await db.query(`update entitlements set status = $2, expires_at = $3 where user_id = $1 and source = 'stripe' returning id`, [
      who.user.id, status, daysFromNow(-endedDaysAgo),
    ]);
    return { who, sub, customer: (await userRow(who.user.id)).stripe_customer_id };
  }
  const rowOf = async (who) => (await entitlementsOf(who.user.id)).find((r) => r.source === 'stripe');

  before(async () => {
    store = await shop();
    // rows left by earlier tests are not this suite's business
    await db.query(`update entitlements set expires_at = now() + interval '30 days' where source = 'stripe' and status in ('trial', 'active', 'grace') and expires_at < now() returning id`, []);
  });
  after(async () => {
    await store?.close();
  });

  test('a renewal and a cancellation whose notices were lost are both picked up', async () => {
    const renewed = await subscriber('rex.renewed@example.com', { endedDaysAgo: 5 });
    store.fake.setSubscription(renewed.sub.id, { status: 'active', current_period_start: daysFromNowUnix(-5), current_period_end: daysFromNowUnix(25) });
    const ended = await subscriber('eve.ended@example.com', { endedDaysAgo: 1 });
    store.fake.setSubscription(ended.sub.id, { status: 'canceled', canceled_at: daysFromNowUnix(-1), ended_at: daysFromNowUnix(-1) });
    const current = await subscriber('cai.current@example.com', { endedDaysAgo: -20 });
    const before = listCalls(current.customer);

    const result = await syncOverdue({ db, stripe: store.fake, config: selling() });
    assert.deepEqual(result, { checked: 2, failed: 0 });
    const fixed = await rowOf(renewed.who);
    assert.equal(fixed.status, 'active');
    assert.ok(new Date(fixed.expires_at).getTime() > Date.now() + 24 * 24 * 60 * 60 * 1000);
    assert.equal((await store.runs(renewed.who)).status, 200);
    assert.equal((await rowOf(ended.who)).status, 'expired');
    assert.equal(listCalls(current.customer), before, 'a subscription that is not overdue is not asked about');
    // nothing is overdue any more
    assert.deepEqual(await syncOverdue({ db, stripe: store.fake, config: selling() }), { checked: 0, failed: 0 });
  });

  test('it does at most so many in one run, and one failure does not stop the rest', async () => {
    const people = [];
    for (const name of ['una', 'duo', 'tri']) people.push(await subscriber(`${name}.overdue@example.com`, { status: 'grace', endedDaysAgo: 6 }));
    for (const person of people) store.fake.setSubscription(person.sub.id, { status: 'canceled', canceled_at: daysFromNowUnix(0), ended_at: daysFromNowUnix(0) });

    assert.deepEqual(await syncOverdue({ db, stripe: store.fake, config: selling(), limit: 1 }), { checked: 1, failed: 0 });
    assert.equal((await Promise.all(people.map((p) => rowOf(p.who)))).filter((r) => r.status === 'expired').length, 1);

    store.fake.failNext('listSubscriptions');
    assert.deepEqual(await syncOverdue({ db, stripe: store.fake, config: selling(), limit: 10 }), { checked: 1, failed: 1 });
    assert.deepEqual(await syncOverdue({ db, stripe: store.fake, config: selling(), limit: 10 }), { checked: 1, failed: 0 });
    assert.equal((await Promise.all(people.map((p) => rowOf(p.who)))).filter((r) => r.status === 'expired').length, 3);
  });

  test('without the Stripe settings it does nothing', async () => {
    await subscriber('nia.nokeys@example.com', { endedDaysAgo: 2 });
    const calls = store.fake.calls.length;
    assert.deepEqual(await syncOverdue({ db, stripe: store.fake, config: testConfig }), { checked: 0, failed: 0 });
    assert.equal(store.fake.calls.length, calls);
  });
});

describe('a failed payment never extends access by being looked at again', () => {
  let store;
  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
  });

  test('past_due with no period start keeps the end date we already have, however often it is synced', async () => {
    const gus = await legacyUser('gus.grace@example.com');
    const sub = await store.subscribe(gus);
    await store.subscription(gus, { action: 'refresh' });
    // what was paid for ended two days ago
    await db.query(`update entitlements set status = 'active', expires_at = $2 where user_id = $1 and source = 'stripe' returning id`, [gus.user.id, daysFromNow(-2)]);
    const [before] = await entitlementsOf(gus.user.id);
    // Stripe says the payment failed, and (unusually) gives no period start
    store.fake.setSubscription(sub.id, { status: 'past_due', current_period_start: null });

    for (let i = 0; i < 3; i++) {
      const res = await store.subscription(gus, { action: 'refresh' });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const [row] = await entitlementsOf(gus.user.id);
      assert.equal(row.status, 'grace');
      assert.equal(new Date(row.expires_at).getTime(), new Date(before.expires_at).getTime(), `sync ${i + 1} left the end date alone`);
    }
    assert.equal((await store.runs(gus)).status, 200, 'inside the three days');
    // and once the three days are up it is over, however many more times anyone looks
    await db.query(`update entitlements set expires_at = $2 where user_id = $1 and source = 'stripe' returning id`, [gus.user.id, daysFromNow(-4)]);
    await store.subscription(gus, { action: 'refresh' });
    await store.subscription(gus, { action: 'refresh' });
    assert.equal((await store.runs(gus)).status, 403);
  });

  test('a past_due subscription we have never seen, with no period start, gets no row at all', async () => {
    const neo = await legacyUser('neo.new@example.com');
    await store.subscription(neo, { action: 'checkout', plan: 'monthly' });
    const customer = (await userRow(neo.user.id)).stripe_customer_id;
    const sub = store.fake.addSubscription({ customerId: customer, priceId: TEST_STRIPE.prices.monthly, status: 'past_due' });
    store.fake.setSubscription(sub.id, { current_period_start: null });
    const res = await store.subscription(neo, { action: 'refresh' });
    assert.equal(res.data.allowed, false);
    assert.equal((await entitlementsOf(neo.user.id)).length, 0);
  });
});

describe('the trial reminder asks Stripe before it writes to anyone', () => {
  let store;
  const HOUR_MS = 60 * 60 * 1000;
  const selling = () => ({ ...testConfig, ...SELLING });
  function outbox(answer = { delivered: true }) {
    const sent = [];
    return { sent, send: async (_config, message) => (sent.push(message), answer), to: (who) => sent.filter((m) => m.to === who.user.email) };
  }
  const sweep = (box, now = new Date()) => sendTrialReminders({ db, config: selling(), stripe: store.fake, now, send: box.send });
  const rowOf = async (who) => (await entitlementsOf(who.user.id)).find((r) => r.source === 'stripe');
  // Someone 36 hours from the end of their trial, here and at Stripe.
  async function trialist(email) {
    const who = await legacyUser(email);
    const sub = await store.subscribe(who);
    store.fake.setSubscription(sub.id, { trial_end: daysFromNowUnix(1.5), current_period_end: daysFromNowUnix(1.5) });
    await store.subscription(who, { action: 'refresh' });
    return { who, sub };
  }

  before(async () => {
    store = await shop();
  });
  after(async () => {
    await store?.close();
  });

  test('a trial cancelled at Stripe a moment ago, with the notice still on its way, gets no reminder', async () => {
    const { who, sub } = await trialist('cass.cancelled@example.com');
    store.fake.setSubscription(sub.id, { cancel_at_period_end: true });
    assert.equal((await rowOf(who)).cancel_at_period_end, false, 'our copy has not heard yet');

    const box = outbox();
    await sweep(box);
    assert.equal(box.to(who).length, 0);
    const row = await rowOf(who);
    assert.equal(row.cancel_at_period_end, true, 'and the sweep brought our copy up to date');
    assert.equal(row.trial_reminder_sent_at, null);

    // they change their mind: the reminder is due after all, and goes out once
    store.fake.setSubscription(sub.id, { cancel_at_period_end: false });
    await store.subscription(who, { action: 'refresh' });
    await sweep(box);
    await sweep(box);
    assert.equal(box.to(who).length, 1);
    assert.ok((await rowOf(who)).trial_reminder_sent_at);
  });

  test('a trial that Stripe has ended gets none either', async () => {
    const { who, sub } = await trialist('enid.ended@example.com');
    store.fake.setSubscription(sub.id, { status: 'canceled', canceled_at: daysFromNowUnix(0), ended_at: daysFromNowUnix(0) });
    const box = outbox();
    await sweep(box);
    assert.equal(box.to(who).length, 0);
    assert.equal((await rowOf(who)).status, 'expired');
  });

  test('the date in the email is the one Stripe has now', async () => {
    const { who, sub } = await trialist('dana.date@example.com');
    // the trial was extended at Stripe by a few hours; still inside the two days
    store.fake.setSubscription(sub.id, { trial_end: daysFromNowUnix(1.9), current_period_end: daysFromNowUnix(1.9) });
    const box = outbox();
    await sweep(box);
    const [mail] = box.to(who);
    assert.ok(mail);
    assert.ok(mail.subject.endsWith(formatDay(new Date(Date.now() + 1.9 * 24 * HOUR_MS))));
  });

  test('when Stripe cannot be asked nothing is sent, and the next sweep tries again', async () => {
    const { who } = await trialist('una.unreachable@example.com');
    const box = outbox();
    store.fake.failNext('listSubscriptions', 100);
    assert.equal(await sweep(box), 0);
    assert.equal(box.to(who).length, 0);
    const held = await rowOf(who);
    assert.deepEqual([held.trial_reminder_sent_at, held.trial_reminder_claimed_at], [null, null]);
    store.fake.failNext('listSubscriptions', 0);
    await sweep(box);
    assert.equal(box.to(who).length, 1);
  });

  test('a reminder is marked as sent only once it has been; a claim left by a sweep that died is retried after an hour', async () => {
    const { who } = await trialist('cleo.claimed@example.com');
    // a sweep claimed this row half an hour ago and never finished
    await db.query(`update entitlements set trial_reminder_claimed_at = now() - interval '30 minutes' where id = $1 returning id`, [(await rowOf(who)).id]);
    const box = outbox();
    await sweep(box);
    assert.equal(box.to(who).length, 0, 'another sweep may still be working on it');
    await sweep(box, new Date(Date.now() + 35 * 60 * 1000));
    assert.equal(box.to(who).length, 1, 'an hour after the claim it is taken up again');
    const row = await rowOf(who);
    assert.ok(row.trial_reminder_sent_at);
    await sweep(box, new Date(Date.now() + 3 * HOUR_MS));
    assert.equal(box.to(who).length, 1);
  });

  test('nothing in the database is held while Stripe is asked', async (t) => {
    if (db.transactional === false) return t.skip('the psql test driver has no row locks');
    const { who } = await trialist('hope.held@example.com');
    const row = await rowOf(who);
    const release = store.fake.hold('listSubscriptions');
    const box = outbox();
    let pending;
    try {
      pending = sweep(box);
      await new Promise((r) => setTimeout(r, 250));
      const free = await Promise.race([
        db.tx((tx) => tx.query('select id from entitlements where id = $1 for update nowait', [row.id])).then(() => 'free'),
        new Promise((r) => setTimeout(() => r('held'), 1500)),
      ]);
      assert.equal(free, 'free');
    } finally {
      release();
    }
    await pending;
    assert.equal(box.to(who).length, 1);
  });
});

describe('the prices at Stripe are checked again every ten minutes', () => {
  test('a price changed at Stripe after the first sale stops checkout within ten minutes, and a fix is seen at once', async () => {
    const prices = JSON.parse(JSON.stringify(TEST_PRICES));
    const store = await shop({}, { prices });
    const realNow = priceCheck.now;
    try {
      const checkout = async (email) => store.subscription(await legacyUser(email), { action: 'checkout', plan: 'monthly' });
      assert.equal((await checkout('pri.one@example.com')).status, 200);
      assert.equal(store.fake.callsTo('retrievePrice').length, 2, 'both prices were read before the first sale');

      // someone edits the monthly price in the Stripe dashboard
      prices[TEST_STRIPE.prices.monthly].unit_amount = 999;
      assert.equal((await checkout('pri.two@example.com')).status, 200, 'inside ten minutes the earlier check still stands');
      assert.equal(store.fake.callsTo('retrievePrice').length, 2);

      priceCheck.now = () => realNow() + 11 * 60 * 1000;
      assert.deepEqual(await checkout('pri.three@example.com'), UNAVAILABLE);
      assert.ok(store.fake.callsTo('retrievePrice').length > 2, 'the prices were read again');
      assert.deepEqual(await checkout('pri.four@example.com'), UNAVAILABLE, 'a mismatch is checked every time, not remembered');

      // put right at Stripe: selling again straight away, and then quiet for another ten minutes
      prices[TEST_STRIPE.prices.monthly].unit_amount = 499;
      assert.equal((await checkout('pri.five@example.com')).status, 200);
      const calls = store.fake.callsTo('retrievePrice').length;
      assert.equal((await checkout('pri.six@example.com')).status, 200);
      assert.equal(store.fake.callsTo('retrievePrice').length, calls);
    } finally {
      priceCheck.now = realNow;
      await store.close();
      await new Promise((r) => setTimeout(r, 100));
      await db.query(`delete from client_errors where platform = 'server' returning id`, []);
    }
  });
});

describe('the admin list says how long the allowance is', () => {
  test('grace_days comes from the server, so the screen never has its own copy', async () => {
    const list = await call('POST', '/api/functions/adminAccess', { token: admin.token, body: { action: 'list', search: 'nobody-matches-this' } });
    assert.equal(list.status, 200);
    assert.deepEqual(list.data, { people: [], grace_days: GRACE_DAYS, apple: { ready: false, last_test_notice_at: list.data.apple.last_test_notice_at, last_test_notice: list.data.apple.last_test_notice } });
    assert.equal(GRACE_DAYS, 3);
  });
});

// ---------------------------------------------------------------- Apple (stage 3)
// Every app in these tests gets a fake Apple (test/apple-fake.js), which signs with its
// own certificate chain: nothing here reaches the network. `appStore()` is the API as it
// runs when the iPhone app may sell.
const IN_APP = { subscriptions: true, sellingInApp: true, apple: TEST_APPLE };
const DAY_MS = 24 * 60 * 60 * 1000;

async function appStore(overrides = {}, { stripe } = {}) {
  const fake = createFakeApple();
  const config = { ...testConfig, ...IN_APP, ...overrides };
  const app = await startApp({ ...IN_APP, ...overrides }, { apple: fake, ...(stripe ? { stripe } : {}) });
  const on = (method, url, options = {}) => call(method, url, { ...options, origin: app.origin });
  return {
    ...app,
    fake,
    config,
    on,
    subscription: (who, body) => on('POST', '/api/functions/subscription', { token: who.token, body }),
    // The app hands over signed transactions (a new purchase, or Restore purchases).
    claim: (who, ...transactions) => on('POST', '/api/functions/subscription', { token: who.token, body: { action: 'apple_claim', transactions } }),
    access: (who) => on('POST', '/api/functions/inviteAccess', { token: who.token, body: { action: 'status' } }),
    runs: (who) => on('POST', '/api/entities/Run/query', { token: who.token, body: {} }),
    // Apple posts a notice.
    notify: (notice) => on('POST', '/api/apple/notifications', { raw: notice.body, headers: { 'Content-Type': 'application/json' } }),
    // What every path does in the end: ask Apple about one subscription and write the answer.
    sync: (id, options = {}) => syncAppleSubscription(db, fake, config, { originalTransactionId: id, environment: 'Production', ...options }),
  };
}

const appleRows = (originalTransactionId) =>
  db.query(`select * from entitlements where source = 'apple' and external_id = $1`, [originalTransactionId]);
const appleRow = async (originalTransactionId) => (await appleRows(originalTransactionId))[0] || null;
const NO_ACCESS_ON = { status: 403, data: { error: 'Subscribe or enter an invite code to use VantraRun.', code: 'no_access' } };

describe('Apple subscriptions: keeping the copy right', () => {
  let store;
  before(async () => {
    store = await appStore();
  });
  after(async () => {
    await store?.close();
  });

  test("a purchase carrying the account's token opens that account", async () => {
    const ana = await legacyUser('ana.apple@iap.example.com');
    assert.deepEqual(await store.runs(ana), NO_ACCESS_ON);
    const bought = store.fake.buy({ token: ana.user.id });
    const result = await store.sync(bought.originalTransactionId);
    assert.deepEqual([result.outcome, result.userId, result.was], ['written', ana.user.id, null]);

    const [row] = await entitlementsOf(ana.user.id);
    assert.deepEqual(
      [row.source, row.status, row.plan, row.environment, row.external_id, row.cancel_at_period_end],
      ['apple', 'trial', 'monthly', 'Production', bought.originalTransactionId, false]
    );
    const sevenDays = new Date(row.expires_at).getTime() - Date.now();
    assert.ok(sevenDays > 6.9 * DAY_MS && sevenDays <= 7 * DAY_MS);
    assert.ok((await userRow(ana.user.id)).trial_used_at, 'the one free trial is used');
    assert.equal((await store.runs(ana)).status, 200);
    const status = await store.access(ana);
    assert.equal(status.status, 200);
    assert.deepEqual(
      [status.data.allowed, status.data.reason, status.data.source, status.data.plan, status.data.cancel_at_period_end],
      [true, 'trial', 'apple', 'monthly', false]
    );
  });

  test('renewal moves the end date, cancelling keeps access to the end and sets the flag, expiry ends access', async () => {
    const ren = await legacyUser('ren.renews@iap.example.com');
    const { originalTransactionId: id } = store.fake.buy({ token: ren.user.id, plan: 'annual', trial: false });
    await store.sync(id);
    let row = await appleRow(id);
    assert.deepEqual([row.status, row.plan], ['active', 'annual']);
    assert.equal((await userRow(ren.user.id)).trial_used_at, null, 'a purchase with no trial uses none up');
    const firstEnd = new Date(row.expires_at).getTime();

    store.fake.renew(id);
    assert.equal((await store.sync(id)).outcome, 'written');
    row = await appleRow(id);
    assert.ok(new Date(row.expires_at).getTime() > firstEnd + 300 * DAY_MS, 'the end date moved a year on');
    assert.equal(row.status, 'active');

    store.fake.set(id, { renewal: { autoRenewStatus: 0 } });
    await store.sync(id);
    row = await appleRow(id);
    assert.deepEqual([row.status, row.cancel_at_period_end], ['active', true]);
    assert.equal((await store.runs(ren)).status, 200, 'cancelled, and still paid for');
    assert.equal((await store.access(ren)).data.cancel_at_period_end, true);

    store.fake.set(id, { status: 2, transaction: { expiresDate: Date.now() - 60 * 1000 } });
    await store.sync(id);
    row = await appleRow(id);
    assert.deepEqual([row.status, row.cancel_at_period_end], ['expired', false]);
    assert.deepEqual(await store.runs(ren), NO_ACCESS_ON);
  });

  test('a refund ends access at once, and resubscribing later reopens it', async () => {
    const rae = await legacyUser('rae.refund@iap.example.com');
    const { originalTransactionId: id } = store.fake.buy({ token: rae.user.id, trial: false });
    await store.sync(id);
    assert.equal((await store.runs(rae)).status, 200);

    store.fake.refund(id);
    assert.equal((await store.sync(id)).outcome, 'written');
    let row = await appleRow(id);
    assert.deepEqual([row.status, row.note], ['revoked', 'Refunded by Apple']);
    assert.ok(new Date(row.expires_at).getTime() <= Date.now());
    assert.deepEqual(await store.runs(rae), NO_ACCESS_ON, 'weeks of the period were left, and it is closed all the same');

    // Apple keeps one original transaction id when the person subscribes again
    store.fake.renew(id);
    assert.equal((await store.sync(id)).outcome, 'written');
    row = await appleRow(id);
    assert.deepEqual([row.status, row.note], ['active', null]);
    assert.equal((await store.runs(rae)).status, 200);
    assert.equal((await appleRows(id)).length, 1);
  });

  test('a failed renewal keeps access for three days and no longer', async () => {
    const fay = await legacyUser('fay.failed@iap.example.com');
    const { originalTransactionId: id } = store.fake.buy({ token: fay.user.id, trial: false });
    store.fake.set(id, { status: 3, transaction: { expiresDate: Date.now() - 2 * DAY_MS }, renewal: { isInBillingRetryPeriod: true } });
    await store.sync(id);
    let row = await appleRow(id);
    assert.equal(row.status, 'grace');
    assert.equal((await store.runs(fay)).status, 200, 'two days after the paid period: still in');

    store.fake.set(id, { transaction: { expiresDate: Date.now() - 4 * DAY_MS } });
    await store.sync(id);
    row = await appleRow(id);
    assert.equal(row.status, 'grace');
    assert.deepEqual(await store.runs(fay), NO_ACCESS_ON, 'four days after: out');
    // looking again does not move the date
    const before = row.expires_at.toISOString();
    assert.equal((await store.sync(id)).outcome, 'unchanged');
    assert.equal((await appleRow(id)).expires_at.toISOString(), before);
  });

  test('syncing twice changes nothing', async () => {
    const tia = await legacyUser('tia.twice@iap.example.com');
    const { originalTransactionId: id } = store.fake.buy({ token: tia.user.id });
    assert.equal((await store.sync(id)).outcome, 'written');
    const first = await appleRow(id);
    await new Promise((r) => setTimeout(r, 20));
    const again = await store.sync(id);
    assert.deepEqual([again.outcome, again.userId, again.was], ['unchanged', tia.user.id, tia.user.id]);
    const second = await appleRow(id);
    assert.equal(second.updated_date.toISOString(), first.updated_date.toISOString());
    assert.deepEqual(second, first);
  });

  test('nothing is written when Apple cannot be reached', async () => {
    const dot = await legacyUser('dot.apple.down@iap.example.com');
    const { originalTransactionId: id } = store.fake.buy({ token: dot.user.id });
    store.fake.failNext('getSubscriptionStatuses');
    await assert.rejects(store.sync(id), /Could not reach Apple/);
    assert.equal(await appleRow(id), null);
    assert.deepEqual(await entitlementsOf(dot.user.id), []);
    // and an existing row is left as it was
    await store.sync(id);
    const before = await appleRow(id);
    store.fake.refund(id);
    store.fake.failNext('getSubscriptionStatuses');
    await assert.rejects(store.sync(id));
    assert.deepEqual(await appleRow(id), before);
  });

  test('a subscription nobody here owns is not written; one Apple does not know is not found', async () => {
    const { originalTransactionId: id } = store.fake.buy({ token: null });
    assert.deepEqual(await store.sync(id), { outcome: 'no_owner', userId: null, row: null, was: null });
    // a token that names no account is no owner either
    const ghost = store.fake.buy({ token: '5e1f3f0a-7c1c-4a52-9a52-2f8f3c1d9b77' });
    assert.equal((await store.sync(ghost.originalTransactionId)).outcome, 'no_owner');
    assert.equal(await appleRow(id), null);
    assert.equal((await store.sync('999999999999')).outcome, 'not_found');
    // the right id asked of the wrong environment
    assert.equal((await store.sync(id, { environment: 'Sandbox' })).outcome, 'not_found');
  });

  test('nothing waits on Apple with a database connection in hand', async (t) => {
    if (db.transactional === false) return t.skip('the psql test driver has no pool to exhaust');
    const soon = (promise, ms = 1500) =>
      Promise.race([promise.then(() => 'done'), new Promise((r) => setTimeout(() => r('still waiting'), ms))]);
    const rowIsFree = (userId) =>
      db.tx((tx) => tx.query('select id from users where id = $1 for update nowait', [userId])).then((rows) => rows.length === 1);
    const sam = await legacyUser('sam.slow@iap.example.com');
    const { originalTransactionId: id } = store.fake.buy({ token: sam.user.id });
    await store.sync(id);
    const calls = store.fake.callsTo('getSubscriptionStatuses').length;

    const release = store.fake.hold('getSubscriptionStatuses');
    let pending;
    try {
      // more work than the pool has connections, all stuck on Apple
      pending = Array.from({ length: 12 }, () => store.sync(id));
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(store.fake.callsTo('getSubscriptionStatuses').length, calls + 1, 'one at a time for one subscription');
      assert.equal(await soon(db.query('select 1 as ok', [])), 'done', 'an unrelated query is answered while they wait');
      assert.equal(await soon(rowIsFree(sam.user.id)), 'done', "nobody holds the account's row");
      assert.equal(await soon(store.runs(sam)), 'done', 'the same account is served meanwhile');
      assert.equal(await soon(call('PUT', '/api/auth/me', { token: sam.token, body: { full_name: 'Sam' } })), 'done');
    } finally {
      release();
    }
    const outcomes = await Promise.all(pending);
    assert.deepEqual([...new Set(outcomes.map((o) => o.outcome))], ['unchanged']);
    assert.equal(store.fake.callsTo('getSubscriptionStatuses').length, calls + 12);
  });
});

describe('subscribing in the iPhone app', () => {
  let store;
  let stripeFake;
  const claimed = (res) => res.data.results?.map((r) => r.outcome);

  before(async () => {
    stripeFake = createFakeStripe();
    store = await appStore({ selling: true, stripe: TEST_STRIPE }, { stripe: stripeFake });
  });
  after(async () => {
    await store?.close();
  });

  test('status says whether the app may sell, and which products', async () => {
    const sal = await legacyUser('sal.status@iap.example.com');
    const body = { action: 'status' };
    const plain = await call('POST', '/api/functions/subscription', { token: sal.token, body });
    assert.equal(plain.status, 200);
    assert.deepEqual(plain.data.apple, {
      selling: false,
      products: { monthly: 'com.vantrarun.app.monthly', annual: 'com.vantrarun.app.annual' },
      group: 'VantraRun',
      app_account_token: sal.user.id,
      subscription: null,
    });
    assert.equal(plain.data.paid, null);
    assert.deepEqual(plain.data.web, {
      selling: false,
      plans: { monthly: { price: '$4.99', per: 'month' }, annual: { price: '$49.99', per: 'year' } },
      plus_tax: true,
    });

    // the switch without the keys: nothing to sell in the app
    const switchOnly = await startApp({ subscriptions: true });
    // the keys without the switch: the same
    const keysOnly = await startApp({ apple: TEST_APPLE }, { apple: createFakeApple() });
    try {
      for (const app of [switchOnly, keysOnly]) {
        const res = await call('POST', '/api/functions/subscription', { token: sal.token, body, origin: app.origin });
        assert.equal(res.data.apple.selling, false);
      }
    } finally {
      await switchOnly.close();
      await keysOnly.close();
    }

    const selling = await store.subscription(sal, body);
    assert.equal(selling.data.apple.selling, true);
    assert.equal(selling.data.apple.app_account_token, sal.user.id);
    assert.equal(selling.data.web.selling, true);
    assert.equal(selling.data.web.plans.monthly.price, '$4.99');
    assert.equal(store.fake.calls.length, 0, 'reading the status never calls Apple');
    assert.equal(stripeFake.calls.length, 0, 'nor Stripe');
  });

  test('a purchase made in the app opens the account at once', async () => {
    const pam = await legacyUser('pam.purchase@iap.example.com');
    assert.deepEqual(await store.runs(pam), NO_ACCESS_ON);
    const bought = store.fake.buy({ token: pam.user.id, plan: 'annual' });
    const res = await store.claim(pam, bought.jws);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.allowed, true);
    assert.deepEqual(res.data.results, [{ original_transaction_id: bought.originalTransactionId, outcome: 'claimed' }]);
    assert.equal(res.data.paid, 'apple');
    assert.equal(res.data.subscription, null, '`subscription` stays the Stripe row');
    assert.deepEqual(
      { ...res.data.apple.subscription, expires_at: typeof res.data.apple.subscription.expires_at },
      { plan: 'annual', status: 'trial', expires_at: 'string', cancel_at_period_end: false, environment: 'Production' }
    );
    assert.equal(res.data.duplicate, false);
    assert.equal((await store.runs(pam)).status, 200);
    // the same account on a server that is not selling in the app is open too: one account, one answer
    assert.equal((await call('POST', '/api/entities/Run/query', { token: pam.token, body: {} })).status, 200);
  });

  test('the same transaction sent twice changes nothing', async () => {
    const tess = await legacyUser('tess.twice@iap.example.com');
    const bought = store.fake.buy({ token: tess.user.id });
    assert.deepEqual(claimed(await store.claim(tess, bought.jws)), ['claimed']);
    const first = await appleRow(bought.originalTransactionId);
    await new Promise((r) => setTimeout(r, 20));
    const again = await store.claim(tess, bought.jws, bought.jws);
    assert.deepEqual(claimed(again), ['yours', 'yours']);
    assert.equal(again.data.allowed, true);
    const second = await appleRow(bought.originalTransactionId);
    assert.equal(second.updated_date.toISOString(), first.updated_date.toISOString());
    assert.equal((await appleRows(bought.originalTransactionId)).length, 1);
  });

  test("a valid transaction for another account's subscription does not open mine", async () => {
    const amy = await legacyUser('amy.owner@iap.example.com');
    const bea = await legacyUser('bea.borrower@iap.example.com');
    const bought = store.fake.buy({ token: amy.user.id });
    assert.deepEqual(claimed(await store.claim(amy, bought.jws)), ['claimed']);

    const res = await store.claim(bea, bought.jws);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.results, [{ original_transaction_id: bought.originalTransactionId, outcome: 'other_account' }]);
    assert.equal(res.data.allowed, false);
    assert.equal(res.data.apple.subscription, null);
    assert.deepEqual(await store.runs(bea), NO_ACCESS_ON);
    assert.deepEqual(await entitlementsOf(bea.user.id), []);
    assert.equal((await store.runs(amy)).status, 200, 'the owner is unaffected');
    const rows = await appleRows(bought.originalTransactionId);
    assert.deepEqual(rows.map((r) => r.user_id), [amy.user.id], 'one subscription never opens two accounts');

    // nor before the owner's own claim has arrived: the token decides, not who came first
    const second = store.fake.buy({ token: amy.user.id });
    assert.deepEqual(claimed(await store.claim(bea, second.jws)), ['other_account']);
    assert.deepEqual((await appleRows(second.originalTransactionId)).map((r) => r.user_id), [amy.user.id]);
    assert.deepEqual(await store.runs(bea), NO_ACCESS_ON);
  });

  test('a purchase made outside the app goes to the first account that presents it', async () => {
    const una = await legacyUser('una.outside@iap.example.com');
    const bought = store.fake.buy({ token: null, trial: false });
    const res = await store.claim(una, bought.jws);
    assert.deepEqual(claimed(res), ['claimed']);
    assert.equal(res.data.allowed, true);
    assert.deepEqual((await appleRows(bought.originalTransactionId)).map((r) => r.user_id), [una.user.id]);
  });

  test('restore on a second account is refused while the first account has it', async () => {
    const ada = await legacyUser('ada.first@iap.example.com');
    const bo = await legacyUser('bo.second@iap.example.com');
    const bought = store.fake.buy({ token: null });
    assert.deepEqual(claimed(await store.claim(ada, bought.jws)), ['claimed']);
    const res = await store.claim(bo, store.fake.signedTransaction(bought.originalTransactionId));
    assert.deepEqual(claimed(res), ['other_account']);
    assert.equal(res.data.allowed, false);
    assert.deepEqual(await store.runs(bo), NO_ACCESS_ON);
    assert.deepEqual((await appleRows(bought.originalTransactionId)).map((r) => r.user_id), [ada.user.id], 'one subscription never opens two accounts');
    // and it stays with the first account after it has ended there
    store.fake.set(bought.originalTransactionId, { status: 2, transaction: { expiresDate: Date.now() - 1000 } });
    assert.deepEqual(claimed(await store.claim(bo, store.fake.signedTransaction(bought.originalTransactionId))), ['other_account']);
    assert.deepEqual((await appleRows(bought.originalTransactionId)).map((r) => [r.user_id, r.status]), [[ada.user.id, 'expired']]);
  });

  test('resubscribing while signed in to another account moves the subscription', async () => {
    const ann = await legacyUser('ann.before@iap.example.com');
    const ben = await legacyUser('ben.after@iap.example.com');
    const { originalTransactionId: id, jws } = store.fake.buy({ token: ann.user.id, trial: false });
    assert.deepEqual(claimed(await store.claim(ann, jws)), ['claimed']);
    store.fake.set(id, { status: 2, transaction: { expiresDate: Date.now() - 1000 } });
    await store.sync(id);
    assert.equal((await appleRow(id)).status, 'expired');

    // the same Apple ID subscribes again, in the app, signed in to Ben's account
    store.fake.renew(id);
    store.fake.set(id, { transaction: { appAccountToken: ben.user.id }, renewal: { appAccountToken: ben.user.id } });
    const res = await store.claim(ben, store.fake.signedTransaction(id));
    assert.deepEqual(claimed(res), ['claimed']);
    assert.equal(res.data.allowed, true);
    const rows = await appleRows(id);
    assert.deepEqual(rows.map((r) => [r.user_id, r.status]), [[ben.user.id, 'active']], 'the single row moved; one subscription never opens two accounts');
    assert.deepEqual(await store.runs(ann), NO_ACCESS_ON, 'the first account stays closed');
    assert.deepEqual(await entitlementsOf(ann.user.id), []);
    // the first account cannot take it back with an old transaction
    assert.deepEqual(claimed(await store.claim(ann, jws)), ['other_account']);
    assert.deepEqual((await appleRows(id)).map((r) => r.user_id), [ben.user.id]);
  });

  test('a forged transaction is refused and Apple is never asked', async () => {
    const fox = await legacyUser('fox.forger@iap.example.com');
    const before = store.fake.calls.length;
    const real = store.fake.buy({ token: fox.user.id });
    const payload = store.fake.transactionOf(real.originalTransactionId);
    const [header, body, signature] = real.jws.split('.');
    const forgeries = [
      store.fake.signWith({ chain: 'other-root' }, payload),
      store.fake.signWith({ chain: 'leaf-not-from-intermediate' }, payload),
      store.fake.signWith({ alg: 'none' }, payload),
      `${header}.${Buffer.from(JSON.stringify({ ...payload, originalTransactionId: '1' })).toString('base64url')}.${signature}`,
      `${header}.${body}.`,
      'not a transaction',
      store.fake.signWith({}, { ...payload, padding: 'x'.repeat(40000) }),
    ];
    const res = await store.claim(fox, ...forgeries);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.results, forgeries.map(() => ({ original_transaction_id: null, outcome: 'invalid' })), 'and nothing is said about why');
    assert.equal(res.data.allowed, false);
    assert.equal(store.fake.calls.length, before, 'Apple was never asked');
    assert.deepEqual(await entitlementsOf(fox.user.id), []);
    assert.deepEqual(await store.runs(fox), NO_ACCESS_ON);
  });

  test('a transaction for another app is refused', async () => {
    const oto = await legacyUser('oto.otherapp@iap.example.com');
    const real = store.fake.buy({ token: oto.user.id });
    const before = store.fake.calls.length;
    const payload = store.fake.transactionOf(real.originalTransactionId);
    const res = await store.claim(
      oto,
      store.fake.signWith({}, { ...payload, bundleId: 'com.someone.else' }),
      store.fake.signWith({}, { ...payload, type: 'Consumable' }),
      store.fake.signWith({}, { ...payload, environment: 'Xcode' })
    );
    assert.deepEqual(claimed(res), ['invalid', 'invalid', 'invalid']);
    assert.equal(store.fake.calls.length, before);
    assert.deepEqual(await entitlementsOf(oto.user.id), []);
  });

  test('between one and ten transactions, as text', async () => {
    const ned = await legacyUser('ned.number@iap.example.com');
    const wrong = { status: 400, data: { error: 'Send between one and ten transactions.' } };
    for (const transactions of [undefined, [], 'abc', [42], [null], Array(11).fill('a.b.c'), { 0: 'a.b.c' }]) {
      assert.deepEqual(await store.subscription(ned, { action: 'apple_claim', transactions }), wrong, JSON.stringify(transactions));
    }
    assert.equal((await store.claim(ned, ...Array(10).fill('a.b.c'))).status, 200);
  });

  test('claiming is limited to twenty tries in fifteen minutes', async () => {
    const lim = await legacyUser('lim.limit@iap.example.com');
    for (let i = 0; i < 20; i++) assert.equal((await store.claim(lim, 'a.b.c')).status, 200);
    const res = await store.claim(lim, 'a.b.c');
    assert.equal(res.status, 429);
    assert.equal(res.data.error, 'Too many attempts. Wait a few minutes and try again.');
  });

  test('a sandbox purchase does not open an account on a production-set server', async () => {
    const sid = await legacyUser('sid.sandbox@iap.example.com');
    const bought = store.fake.buy({ token: sid.user.id, environment: 'Sandbox' });
    const res = await store.claim(sid, bought.jws);
    assert.deepEqual(res.data.results, [{ original_transaction_id: bought.originalTransactionId, outcome: 'sandbox_refused' }]);
    assert.equal(res.data.allowed, false);
    assert.equal(await appleRow(bought.originalTransactionId), null, 'no row');
    assert.deepEqual(await store.runs(sid), NO_ACCESS_ON);
    assert.equal(store.fake.callsTo('getSubscriptionStatuses').at(-1).args.environment, 'Sandbox', "Apple's sandbox was the one asked");
  });

  test('...but does for an account on the sandbox list, until it is taken off', async () => {
    const tester = await legacyUser('Tess.Tester@iap.example.com');
    const listed = await appStore({ apple: { ...TEST_APPLE, sandboxEmails: ['tess.tester@iap.example.com'] } });
    try {
      const bought = listed.fake.buy({ token: tester.user.id, environment: 'Sandbox' });
      const res = await listed.claim(tester, bought.jws);
      assert.deepEqual(claimed(res), ['claimed']);
      assert.equal(res.data.allowed, true);
      assert.equal(res.data.apple.subscription.environment, 'Sandbox');
      assert.equal((await appleRow(bought.originalTransactionId)).environment, 'Sandbox');

      // taken off the list: the next look at the subscription closes it
      const result = await syncAppleSubscription(db, listed.fake, { ...listed.config, apple: TEST_APPLE }, { originalTransactionId: bought.originalTransactionId, environment: 'Sandbox' });
      assert.equal(result.outcome, 'sandbox_refused');
      assert.equal((await appleRow(bought.originalTransactionId)).status, 'expired');
      assert.deepEqual(await listed.runs(tester), NO_ACCESS_ON);
    } finally {
      await listed.close();
    }
  });

  test('a star in the list is ignored in production', async () => {
    const stu = await legacyUser('stu.star@iap.example.com');
    const keys = { APPLE_IAP_ISSUER_ID: TEST_APPLE.issuerId, APPLE_IAP_KEY_ID: TEST_APPLE.keyId, APPLE_IAP_PRIVATE_KEY: TEST_APPLE.privateKey, APPLE_SANDBOX_EMAILS: '*' };
    const asLoaded = (env) => ({ ...loadConfig({ ...env, ...keys }).apple, roots: TEST_APPLE.roots });
    const production = await appStore({ apple: asLoaded({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40) }) });
    const development = await appStore({ apple: asLoaded({ NODE_ENV: 'development' }) });
    try {
      const refused = production.fake.buy({ token: stu.user.id, environment: 'Sandbox' });
      assert.deepEqual(claimed(await production.claim(stu, refused.jws)), ['sandbox_refused']);
      assert.equal(await appleRow(refused.originalTransactionId), null);
      const taken = development.fake.buy({ token: stu.user.id, environment: 'Sandbox' });
      assert.deepEqual(claimed(await development.claim(stu, taken.jws)), ['claimed']);
    } finally {
      await production.close();
      await development.close();
    }
  });

  test('a family-shared copy is refused', async () => {
    const fam = await legacyUser('fam.shared@iap.example.com');
    const bought = store.fake.buy({ token: fam.user.id, ownership: 'FAMILY_SHARED' });
    const res = await store.claim(fam, bought.jws);
    assert.deepEqual(claimed(res), ['invalid']);
    assert.equal(res.data.allowed, false);
    assert.equal(await appleRow(bought.originalTransactionId), null);
  });

  test('claiming works with the switch off once the keys are present; without keys it is 503', async () => {
    const kit = await legacyUser('kit.keys@iap.example.com');
    const fake = createFakeApple();
    const keysOnly = await startApp({ apple: TEST_APPLE }, { apple: fake });
    try {
      const bought = fake.buy({ token: kit.user.id });
      const res = await call('POST', '/api/functions/subscription', { token: kit.token, body: { action: 'apple_claim', transactions: [bought.jws] }, origin: keysOnly.origin });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.deepEqual(claimed(res), ['claimed']);
      assert.equal(res.data.allowed, true);
      assert.equal(res.data.apple.selling, false);
      // no keys: nothing to check a transaction with
      assert.deepEqual(await call('POST', '/api/functions/subscription', { token: kit.token, body: { action: 'apple_claim', transactions: [bought.jws] } }), UNAVAILABLE);
      const switchOnly = await startApp({ subscriptions: true });
      try {
        assert.deepEqual(await call('POST', '/api/functions/subscription', { token: kit.token, body: { action: 'apple_claim', transactions: [bought.jws] }, origin: switchOnly.origin }), UNAVAILABLE);
      } finally {
        await switchOnly.close();
      }
    } finally {
      await keysOnly.close();
    }
  });

  test('Apple being down is a 502 and nothing is written', async () => {
    const dee = await legacyUser('dee.down@iap.example.com');
    const bought = store.fake.buy({ token: dee.user.id });
    store.fake.failNext('getSubscriptionStatuses');
    assert.deepEqual(await store.claim(dee, bought.jws), PROVIDER_DOWN);
    assert.equal(await appleRow(bought.originalTransactionId), null);
    assert.deepEqual(await store.runs(dee), NO_ACCESS_ON);
    // the app keeps the transaction and tries again
    assert.deepEqual(claimed(await store.claim(dee, bought.jws)), ['claimed']);
  });

  test('website checkout is refused for an iPhone subscriber', async () => {
    const ivy = await legacyUser('ivy.iphone@iap.example.com');
    const bought = store.fake.buy({ token: ivy.user.id });
    await store.claim(ivy, bought.jws);
    const before = stripeFake.calls.length;
    assert.deepEqual(await store.subscription(ivy, { action: 'checkout', plan: 'monthly' }), {
      status: 409,
      data: { error: 'You already have a subscription through the iPhone app. Manage it on your iPhone: Settings, your name, Subscriptions.' },
    });
    assert.equal(stripeFake.calls.length, before, 'the Stripe fake saw no call');
    assert.equal(stripeFake.callsTo('createCustomer').filter((c) => c.args.userId === ivy.user.id).length, 0);
    assert.equal((await userRow(ivy.user.id)).stripe_customer_id, null);

    // still refused while Apple is retrying a payment past the allowance (the account is closed, the subscription is not over)
    store.fake.set(bought.originalTransactionId, { status: 3, transaction: { expiresDate: Date.now() - 10 * DAY_MS } });
    await store.sync(bought.originalTransactionId);
    assert.deepEqual(await store.runs(ivy), NO_ACCESS_ON);
    assert.equal((await store.subscription(ivy, { action: 'checkout', plan: 'monthly' })).status, 409);
    // once it has ended at Apple, the website sells again
    store.fake.set(bought.originalTransactionId, { status: 2 });
    await store.sync(bought.originalTransactionId);
    assert.equal((await store.subscription(ivy, { action: 'checkout', plan: 'monthly' })).status, 200);
  });

  test('a second purchase in the other store is kept and reported as two subscriptions', async () => {
    const two = await legacyUser('two.stores@iap.example.com');
    const checkout = await store.subscription(two, { action: 'checkout', plan: 'monthly' });
    assert.equal(checkout.status, 200, JSON.stringify(checkout.data));
    const session = [...stripeFake.state.sessions.values()].filter((s) => s.client_reference_id === two.user.id).at(-1);
    stripeFake.completeCheckout(session.id);
    const refreshed = await store.subscription(two, { action: 'refresh' });
    assert.deepEqual([refreshed.data.paid, refreshed.data.duplicate, refreshed.data.subscription.status], ['stripe', false, 'trial']);

    // the app's button was still on screen: Apple took a purchase too
    const bought = store.fake.buy({ token: two.user.id, plan: 'annual', trial: false });
    const res = await store.claim(two, bought.jws);
    assert.deepEqual(claimed(res), ['claimed']);
    assert.equal(res.data.duplicate, true);
    assert.equal(res.data.paid, 'apple', 'with both, the one the access check reports (the one that lasts longer)');
    assert.equal(res.data.subscription.status, 'trial');
    assert.equal(res.data.apple.subscription.status, 'active');
    const rows = await entitlementsOf(two.user.id);
    assert.deepEqual(rows.map((r) => [r.source, r.status]).sort(), [['apple', 'active'], ['stripe', 'trial']], 'both are kept');
  });

  test("an Apple trial uses up the account's one trial", async () => {
    const uma = await legacyUser('uma.trial@iap.example.com');
    assert.equal((await store.subscription(uma, { action: 'status' })).data.trial_available, true);
    const { originalTransactionId: id, jws } = store.fake.buy({ token: uma.user.id });
    const res = await store.claim(uma, jws);
    assert.equal(res.data.trial_available, false);

    // the Apple subscription ends; a checkout on the website afterwards starts paid at once
    store.fake.set(id, { status: 2, transaction: { expiresDate: Date.now() - 1000 } });
    await store.sync(id);
    assert.equal((await store.subscription(uma, { action: 'checkout', plan: 'monthly' })).status, 200);
    const made = stripeFake.callsTo('createCheckoutSession').filter((c) => c.args.userId === uma.user.id).at(-1);
    assert.equal(made.args.trialDays, 0);
  });

  test('no signed transaction is stored', async () => {
    const nia = await legacyUser('nia.nothing@iap.example.com');
    const bought = store.fake.buy({ token: nia.user.id });
    await store.claim(nia, bought.jws);
    store.fake.renew(bought.originalTransactionId);
    await store.sync(bought.originalTransactionId);
    for (const table of ['users', 'entitlements', 'apple_notifications']) {
      const rows = await db.query(`select to_jsonb(t) as row from ${table} t`, []);
      for (const { row } of rows) {
        for (const [column, value] of Object.entries(row)) {
          const looksSigned = typeof value === 'string' && value.length > 200 && value.split('.').length >= 3;
          assert.equal(looksSigned, false, `${table}.${column} holds something that looks like a signed transaction`);
        }
      }
    }
  });
});

describe('Apple notifications', () => {
  let store;
  const INVALID = { status: 400, data: { error: 'Invalid signature.' } };
  const RECEIVED = { status: 200, data: { received: true } };
  const noticeRow = async (uuid) => (await db.query('select * from apple_notifications where id = $1', [uuid]))[0] || null;
  const noticeCount = async () => (await db.query('select count(*)::int as n from apple_notifications', []))[0].n;
  const postRaw = (raw) => store.on('POST', '/api/apple/notifications', { raw, headers: { 'Content-Type': 'application/json' } });
  // A subscriber whose purchase the server already knows.
  async function subscriber(email, options = {}) {
    const who = await legacyUser(email);
    const bought = store.fake.buy({ token: who.user.id, trial: false, ...options });
    await store.sync(bought.originalTransactionId, { environment: options.environment || 'Production' });
    return { who, id: bought.originalTransactionId };
  }

  before(async () => {
    store = await appStore();
  });
  after(async () => {
    await store?.close();
  });

  test('an unsigned or wrongly signed notice is refused and changes nothing', async () => {
    const { who, id } = await subscriber('nat.notice@iap.example.com');
    store.fake.refund(id);
    const before = { notices: await noticeCount(), calls: store.fake.calls.length, row: await appleRow(id) };
    const payload = store.fake.notificationPayload('REFUND', null, id);
    const bodyOf = (signedPayload) => JSON.stringify({ signedPayload });
    const forgeries = [
      'this is not JSON',
      '',
      JSON.stringify({ signedPayload: 42 }),
      JSON.stringify({ payload: 'x' }),
      JSON.stringify(payload), // the notice itself, unsigned
      bodyOf(Buffer.from(JSON.stringify(payload)).toString('base64url')),
      bodyOf(store.fake.signWith({ alg: 'none' }, payload)),
      // a valid signature under another root
      bodyOf(store.fake.signWith({ chain: 'other-root' }, payload)),
      // a valid notice, for another app
      bodyOf(store.fake.signWith({}, { ...payload, data: { ...payload.data, bundleId: 'com.someone.else' } })),
      // production, and not our app id
      bodyOf(store.fake.signWith({}, { ...payload, data: { ...payload.data, appAppleId: 1234567890 } })),
      // Apple's signature on the notice, somebody else's on the transaction inside it
      bodyOf(store.fake.signWith({}, { ...payload, data: { ...payload.data, signedTransactionInfo: store.fake.signWith({ chain: 'other-root' }, store.fake.transactionOf(id)) } })),
    ];
    for (const body of forgeries) assert.deepEqual(await postRaw(body), INVALID, body.slice(0, 60));
    assert.equal(await noticeCount(), before.notices, 'nothing recorded');
    assert.equal(store.fake.calls.length, before.calls, 'Apple was not asked');
    assert.deepEqual(await appleRow(id), before.row);
    assert.equal((await store.runs(who)).status, 200);
  });

  test('the endpoint is not there without the keys', async () => {
    const { id } = await subscriber('kay.nokeys@iap.example.com');
    const notice = store.fake.notification('DID_RENEW', null, id);
    const res = await call('POST', '/api/apple/notifications', { raw: notice.body, headers: { 'Content-Type': 'application/json' } });
    assert.deepEqual(res, { status: 404, data: { error: 'Not found' } });
    // with the switch on and no keys, the same
    const switchOnly = await startApp({ subscriptions: true });
    try {
      assert.equal((await call('POST', '/api/apple/notifications', { raw: notice.body, headers: { 'Content-Type': 'application/json' }, origin: switchOnly.origin })).status, 404);
    } finally {
      await switchOnly.close();
    }
    assert.equal(await noticeRow(notice.uuid), null);
  });

  test("a purchase whose claim never reached the server is opened by Apple's notice", async () => {
    const lou = await legacyUser('lou.lostclaim@iap.example.com');
    const bought = store.fake.buy({ token: lou.user.id });
    assert.deepEqual(await store.runs(lou), NO_ACCESS_ON);
    const notice = store.fake.notification('SUBSCRIBED', 'INITIAL_BUY', bought.originalTransactionId);
    assert.deepEqual(await store.notify(notice), RECEIVED);
    assert.equal((await store.runs(lou)).status, 200);
    const row = await appleRow(bought.originalTransactionId);
    assert.deepEqual([row.user_id, row.status, row.plan], [lou.user.id, 'trial', 'monthly']);
    const recorded = await noticeRow(notice.uuid);
    assert.deepEqual([recorded.type, recorded.subtype, recorded.environment], ['SUBSCRIBED', 'INITIAL_BUY', 'Production']);
  });

  test('renewal, failure to renew, expiry and a change of renewal setting each bring the row up to date', async () => {
    const { who, id } = await subscriber('una.uptodate@iap.example.com');
    const state = async () => {
      const row = await appleRow(id);
      return [row.status, row.cancel_at_period_end];
    };
    const firstEnd = (await appleRow(id)).expires_at.getTime();

    store.fake.renew(id);
    assert.deepEqual(await store.notify(store.fake.notification('DID_RENEW', null, id)), RECEIVED);
    assert.ok((await appleRow(id)).expires_at.getTime() > firstEnd);

    store.fake.set(id, { renewal: { autoRenewStatus: 0 } });
    await store.notify(store.fake.notification('DID_CHANGE_RENEWAL_STATUS', 'AUTO_RENEW_DISABLED', id));
    assert.deepEqual(await state(), ['active', true]);
    store.fake.set(id, { renewal: { autoRenewStatus: 1 } });
    await store.notify(store.fake.notification('DID_CHANGE_RENEWAL_STATUS', 'AUTO_RENEW_ENABLED', id));
    assert.deepEqual(await state(), ['active', false]);

    // the renewal fails, with Apple's Billing Grace Period (16 days here)
    const paidUntil = Date.now() - 60 * 1000;
    store.fake.set(id, { status: 4, transaction: { expiresDate: paidUntil }, renewal: { gracePeriodExpiresDate: paidUntil + 16 * DAY_MS, isInBillingRetryPeriod: true } });
    await store.notify(store.fake.notification('DID_FAIL_TO_RENEW', 'GRACE_PERIOD', id));
    let row = await appleRow(id);
    assert.equal(row.status, 'grace');
    assert.equal(row.expires_at.getTime(), paidUntil + (16 - GRACE_DAYS) * DAY_MS, 'access ends when Apple says the grace period does');
    assert.equal((await store.runs(who)).status, 200);

    // ...and without one: billing retry
    store.fake.set(id, { status: 3, renewal: { gracePeriodExpiresDate: null } });
    await store.notify(store.fake.notification('DID_FAIL_TO_RENEW', null, id));
    row = await appleRow(id);
    assert.deepEqual([row.status, row.expires_at.getTime()], ['grace', paidUntil]);
    assert.equal((await store.runs(who)).status, 200, 'inside our own three days');

    store.fake.set(id, { transaction: { expiresDate: Date.now() - 5 * DAY_MS } });
    await store.notify(store.fake.notification('GRACE_PERIOD_EXPIRED', null, id));
    assert.deepEqual(await store.runs(who), NO_ACCESS_ON);

    store.fake.set(id, { status: 2 });
    await store.notify(store.fake.notification('EXPIRED', 'BILLING_RETRY', id));
    assert.deepEqual(await state(), ['expired', false]);
  });

  test('a refund notice ends access at once, a revoke notice does the same, a reversed refund reopens it', async () => {
    const { who, id } = await subscriber('rex.refunded@iap.example.com', { plan: 'annual' });
    assert.equal((await store.runs(who)).status, 200);
    store.fake.refund(id);
    assert.deepEqual(await store.notify(store.fake.notification('REFUND', null, id)), RECEIVED);
    let row = await appleRow(id);
    assert.deepEqual([row.status, row.note], ['revoked', 'Refunded by Apple']);
    assert.deepEqual(await store.runs(who), NO_ACCESS_ON, 'although the period had months left');

    // Apple takes the refund back
    store.fake.set(id, { status: 1, transaction: { revocationDate: null, revocationReason: null } });
    assert.deepEqual(await store.notify(store.fake.notification('REFUND_REVERSED', null, id)), RECEIVED);
    row = await appleRow(id);
    assert.deepEqual([row.status, row.note], ['active', null]);
    assert.equal((await store.runs(who)).status, 200);

    // a revoke (the purchaser left Family Sharing, or Apple revoked it)
    store.fake.refund(id);
    assert.deepEqual(await store.notify(store.fake.notification('REVOKE', null, id)), RECEIVED);
    assert.equal((await appleRow(id)).status, 'revoked');
    assert.deepEqual(await store.runs(who), NO_ACCESS_ON);
  });

  test('a refund ends the Apple row and leaves a free pass standing', async () => {
    const { who, id } = await subscriber('fran.freepass@iap.example.com');
    await db.tx((tx) => grantFree(tx, { userId: who.user.id, source: 'admin', grantedBy: 'owner@example.com' }));
    store.fake.refund(id);
    await store.notify(store.fake.notification('REFUND', null, id));
    const rows = await entitlementsOf(who.user.id);
    assert.deepEqual(rows.map((r) => [r.source, r.status]).sort(), [['admin', 'active'], ['apple', 'revoked']]);
    assert.equal((await store.runs(who)).status, 200);
    assert.equal((await store.access(who)).data.reason, 'granted');
  });

  test('a notice that lies about the state changes nothing', async () => {
    const { who, id } = await subscriber('liz.lied@iap.example.com');
    const before = await appleRow(id);
    // Apple says active. A signed notice claims it expired (an old one replayed, or the wrong type).
    const payload = store.fake.notificationPayload('EXPIRED', 'VOLUNTARY', id);
    payload.data.status = 2;
    assert.deepEqual(await postRaw(JSON.stringify({ signedPayload: store.fake.signWith({}, payload) })), RECEIVED);
    assert.deepEqual(await appleRow(id), before);
    assert.equal((await store.runs(who)).status, 200);
    // and the other way round: a notice saying "renewed" for a subscription Apple says is refunded
    store.fake.refund(id);
    const lie = store.fake.notificationPayload('DID_RENEW', null, id);
    lie.data.status = 1;
    await postRaw(JSON.stringify({ signedPayload: store.fake.signWith({}, lie) }));
    assert.equal((await appleRow(id)).status, 'revoked');
  });

  test('a repeated notice changes nothing', async () => {
    const { id } = await subscriber('rita.repeat@iap.example.com');
    store.fake.renew(id);
    const notice = store.fake.notification('DID_RENEW', null, id);
    const calls = store.fake.callsTo('getSubscriptionStatuses').length;
    assert.deepEqual(await store.notify(notice), RECEIVED);
    const row = await appleRow(id);
    assert.deepEqual(await store.notify(notice), { status: 200, data: { received: true, duplicate: true } });
    assert.deepEqual(await store.notify(notice), { status: 200, data: { received: true, duplicate: true } });
    assert.equal(store.fake.callsTo('getSubscriptionStatuses').length, calls + 1, 'one call to Apple');
    assert.deepEqual(await appleRow(id), row);
    // two deliveries at the same moment: one is handled, the other finds it recorded
    store.fake.renew(id);
    const twin = store.fake.notification('DID_RENEW', null, id);
    const both = await Promise.all([store.notify(twin), store.notify(twin)]);
    assert.deepEqual(both.map((r) => Boolean(r.data.duplicate)).sort(), [false, true]);
  });

  test('an old notice arriving after expiry does not reopen access', async () => {
    const { who, id } = await subscriber('olga.old@iap.example.com');
    // made while the subscription was running, delivered a week late
    const old = store.fake.notification('DID_RENEW', null, id);
    store.fake.set(id, { status: 2, transaction: { expiresDate: Date.now() - DAY_MS } });
    await store.notify(store.fake.notification('EXPIRED', 'VOLUNTARY', id));
    assert.deepEqual(await store.runs(who), NO_ACCESS_ON);
    assert.deepEqual(await store.notify(old), RECEIVED);
    assert.equal((await appleRow(id)).status, 'expired');
    assert.deepEqual(await store.runs(who), NO_ACCESS_ON);
  });

  test('a notice is asked for again when Apple cannot be reached', async () => {
    const { id } = await subscriber('ada.again@iap.example.com');
    store.fake.refund(id);
    const notice = store.fake.notification('REFUND', null, id);
    store.fake.failNext('getSubscriptionStatuses');
    const failed = await store.notify(notice);
    assert.equal(failed.status, 500);
    assert.equal(await noticeRow(notice.uuid), null, 'nothing recorded, so Apple sends it again');
    assert.equal((await appleRow(id)).status, 'active');
    assert.deepEqual(await store.notify(notice), RECEIVED);
    assert.equal((await appleRow(id)).status, 'revoked');
    assert.ok(await noticeRow(notice.uuid));
  });

  test('a notice for a subscription nobody here owns is accepted and ignored', async () => {
    const outside = store.fake.buy({ token: null });
    const ghost = store.fake.buy({ token: '0d4b9a52-63a6-4f0e-8a4e-1c6a2f4f7e10' });
    for (const bought of [outside, ghost]) {
      const notice = store.fake.notification('SUBSCRIBED', 'INITIAL_BUY', bought.originalTransactionId);
      assert.deepEqual(await store.notify(notice), RECEIVED);
      assert.equal(await appleRow(bought.originalTransactionId), null, 'a notice alone gives it to nobody');
    }
    // the app's own claim, arriving later, still works
    const late = await legacyUser('late.claim@iap.example.com');
    assert.deepEqual((await store.claim(late, outside.jws)).data.results.map((r) => r.outcome), ['claimed']);
  });

  test('a sandbox notice writes nothing for an account that is not on the sandbox list', async () => {
    const sy = await legacyUser('sy.sandboxnotice@iap.example.com');
    const bought = store.fake.buy({ token: sy.user.id, environment: 'Sandbox' });
    assert.deepEqual(await store.notify(store.fake.notification('SUBSCRIBED', 'INITIAL_BUY', bought.originalTransactionId)), RECEIVED);
    assert.equal(await appleRow(bought.originalTransactionId), null);
    assert.deepEqual(await store.runs(sy), NO_ACCESS_ON);
    assert.equal(store.fake.callsTo('getSubscriptionStatuses').at(-1).args.environment, 'Sandbox');
  });

  test('a test notice is recorded', async () => {
    const before = await db.query('select count(*)::int as n from entitlements', []);
    const calls = store.fake.calls.length;
    const notice = store.fake.notification('TEST', null, null);
    assert.deepEqual(await store.notify(notice), RECEIVED);
    const row = await noticeRow(notice.uuid);
    assert.deepEqual([row.type, row.subtype, row.environment], ['TEST', null, null]);
    assert.ok(row.received_at instanceof Date);
    assert.deepEqual(await db.query('select count(*)::int as n from entitlements', []), before, 'nothing else');
    assert.equal(store.fake.calls.length, calls, 'and Apple is not asked about anything');
  });

  test('notices older than thirty days are removed as new ones arrive', async () => {
    await db.query(`insert into apple_notifications (id, type, received_at) values ('old-notice-1', 'DID_RENEW', now() - interval '31 days'), ('recent-notice-1', 'DID_RENEW', now() - interval '29 days') returning id`, []);
    await store.notify(store.fake.notification('TEST', null, null));
    assert.equal(await noticeRow('old-notice-1'), null);
    assert.ok(await noticeRow('recent-notice-1'));
  });
});

describe("when Apple's notice is late", () => {
  let store;
  // A subscriber whose row says the period ended `daysAgo` days ago, while Apple says something else.
  async function stale(email, { daysAgo = 5, status = 'active', environment = 'Production' } = {}) {
    const who = await legacyUser(email);
    const bought = store.fake.buy({ token: who.user.id, trial: false, environment });
    await db.query(
      `insert into entitlements (user_id, source, status, plan, expires_at, external_id, environment) values ($1, 'apple', $2, 'monthly', $3, $4, $5) returning id`,
      [who.user.id, status, daysFromNow(-daysAgo), bought.originalTransactionId, environment]
    );
    return { who, id: bought.originalTransactionId };
  }
  const asked = (id) => store.fake.callsTo('getSubscriptionStatuses').filter((c) => c.args.transactionId === id).length;
  // Earlier tests leave rows that stay overdue (a payment Apple is still retrying, a subscription another
  // test's fake holds). They are ended here so a sweep in this test meets only this test's rows.
  const settleOverdue = () =>
    db.query(`update entitlements set status = 'expired' where source = 'apple' and status in ('trial', 'active', 'grace') and expires_at < now() returning id`, []);

  before(async () => {
    store = await appStore();
  });
  after(async () => {
    await store?.close();
  });

  test('a lost renewal is repaired when the phone asks for its status', async () => {
    const { who, id } = await stale('lena.lost@iap.example.com');
    assert.deepEqual(await store.runs(who), NO_ACCESS_ON, 'the stored row ran out five days ago');
    // Apple took the renewal; the notice never came
    const res = await store.access(who);
    assert.equal(res.status, 200);
    assert.deepEqual([res.data.allowed, res.data.reason, res.data.source], [true, 'subscription', 'apple']);
    const row = await appleRow(id);
    assert.equal(res.data.expires_at, row.expires_at.toISOString());
    assert.ok(row.expires_at.getTime() > Date.now() + 20 * DAY_MS, 'the new end date');
    assert.equal((await store.runs(who)).status, 200);
    assert.equal(asked(id), 1);
    // the shape of the answer is the one the phone has always had
    assert.deepEqual(Object.keys(res.data).sort(), ['allowed', 'cancel_at_period_end', 'expires_at', 'free_pass', 'plan', 'reason', 'renews', 'source', 'subscriptions']);

    // closed again, and asked again within five minutes: Apple is not called a second time
    store.fake.set(id, { status: 2, transaction: { expiresDate: Date.now() - 1000 } });
    await store.sync(id);
    const calls = store.fake.calls.length;
    assert.equal((await store.access(who)).data.allowed, false);
    assert.equal((await store.access(who)).data.allowed, false);
    assert.equal(store.fake.calls.length, calls, 'no call to Apple');
  });

  test('the status check still answers when Apple is down', async () => {
    const { who, id } = await stale('dana.appledown@iap.example.com');
    store.fake.failNext('getSubscriptionStatuses');
    const res = await store.access(who);
    assert.equal(res.status, 200);
    assert.equal(res.data.allowed, false);
    assert.equal((await appleRow(id)).status, 'active', 'the stored answer stands');
  });

  test('someone with access, a refunded subscriber and someone who never bought are not asked about', async () => {
    const open = await legacyUser('opal.open@iap.example.com');
    const openBuy = store.fake.buy({ token: open.user.id });
    await store.sync(openBuy.originalTransactionId);
    const refunded = await legacyUser('rolf.refunded@iap.example.com');
    const refundedBuy = store.fake.buy({ token: refunded.user.id, trial: false });
    store.fake.refund(refundedBuy.originalTransactionId);
    await store.sync(refundedBuy.originalTransactionId);
    const never = await legacyUser('nev.never@iap.example.com');
    const calls = store.fake.calls.length;
    assert.equal((await store.access(open)).data.allowed, true);
    assert.equal((await store.access(refunded)).data.allowed, false);
    assert.equal((await store.access(never)).data.allowed, false);
    assert.equal(store.fake.calls.length, calls);
    // and a server without the Apple keys asks nobody, whatever rows there are
    const { who } = await stale('nora.nokeys@iap.example.com');
    assert.equal((await call('POST', '/api/functions/inviteAccess', { token: who.token, body: { action: 'status' } })).data.allowed, false);
    assert.equal(store.fake.calls.length, calls);
  });

  test('the daily sweep puts an overdue Apple subscription right', async () => {
    await settleOverdue();
    const renewed = await stale('rene.renewed@iap.example.com', { daysAgo: 1 });
    const ended = await stale('enid.ended@iap.example.com', { daysAgo: 2 });
    store.fake.set(ended.id, { status: 2, transaction: { expiresDate: Date.now() - 2 * DAY_MS } });
    const result = await syncOverdueApple({ db, apple: store.fake, config: store.config, limit: 500 });
    assert.ok(result.checked >= 2, JSON.stringify(result));
    assert.equal(result.failed, 0);
    const renewedRow = await appleRow(renewed.id);
    assert.ok(renewedRow.expires_at.getTime() > Date.now() + 20 * DAY_MS);
    assert.equal((await appleRow(ended.id)).status, 'expired');
    assert.equal((await store.runs(renewed.who)).status, 200);
    assert.deepEqual(await store.runs(ended.who), NO_ACCESS_ON);
    // nothing is overdue now
    assert.deepEqual(await syncOverdueApple({ db, apple: store.fake, config: store.config, limit: 500 }), { checked: 0, failed: 0 });
    // and without the keys the sweep does nothing
    assert.deepEqual(await syncOverdueApple({ db, apple: store.fake, config: testConfig }), { checked: 0, failed: 0 });
  });

  test('one failure does not stop the sweep', async () => {
    await settleOverdue();
    const a = await stale('abe.sweep@iap.example.com', { daysAgo: 1 });
    const b = await stale('bee.sweep@iap.example.com', { daysAgo: 1 });
    store.fake.failNext('getSubscriptionStatuses');
    const first = await syncOverdueApple({ db, apple: store.fake, config: store.config, limit: 500 });
    assert.deepEqual(first, { checked: 1, failed: 1 });
    const second = await syncOverdueApple({ db, apple: store.fake, config: store.config, limit: 500 });
    assert.deepEqual(second, { checked: 1, failed: 0 });
    for (const { id } of [a, b]) assert.ok((await appleRow(id)).expires_at.getTime() > Date.now());
  });

  test('a row that is not overdue is not asked about', async () => {
    await settleOverdue();
    const fine = await legacyUser('fine.current@iap.example.com');
    const bought = store.fake.buy({ token: fine.user.id });
    await store.sync(bought.originalTransactionId);
    const over = await stale('over.expired@iap.example.com', { status: 'expired' });
    const calls = store.fake.calls.length;
    await syncOverdueApple({ db, apple: store.fake, config: store.config, limit: 500 });
    assert.equal(store.fake.calls.length, calls, 'neither a running row nor one that has ended');
    assert.equal(asked(over.id), 0);
  });

  test("a refund whose notice was lost is found in Apple's history", async () => {
    await settleOverdue();
    const riley = await legacyUser('riley.lostrefund@iap.example.com');
    const bought = store.fake.buy({ token: riley.user.id, plan: 'annual', trial: false });
    await store.sync(bought.originalTransactionId);
    // a second subscriber, so the history runs to more than one page
    const other = await legacyUser('otis.history@iap.example.com');
    const otherBuy = store.fake.buy({ token: other.user.id, trial: false });
    await store.sync(otherBuy.originalTransactionId);
    store.fake.renew(otherBuy.originalTransactionId);
    store.fake.notification('DID_RENEW', null, otherBuy.originalTransactionId);
    store.fake.notification('TEST', null, null, { environment: 'Production' });

    // Apple refunds; the notice is made and never reaches us
    store.fake.refund(bought.originalTransactionId);
    store.fake.notification('REFUND', null, bought.originalTransactionId);
    assert.equal((await appleRow(bought.originalTransactionId)).status, 'active');
    assert.equal((await store.runs(riley)).status, 200, 'a refunded row is not overdue, so nothing else would look');
    assert.deepEqual(await syncOverdueApple({ db, apple: store.fake, config: store.config, limit: 500 }), { checked: 0, failed: 0 });

    const now = new Date();
    const handled = await replayAppleNotifications({ db, apple: store.fake, config: store.config, now });
    assert.ok(handled >= 3, String(handled));
    assert.equal((await appleRow(bought.originalTransactionId)).status, 'revoked');
    assert.deepEqual(await store.runs(riley), NO_ACCESS_ON);
    const asks = store.fake.callsTo('getNotificationHistory');
    assert.ok(asks.length >= 2, 'the next page was followed');
    assert.deepEqual([...new Set(asks.map((c) => c.args.environment))], ['Production'], 'the sandbox is not asked while nobody is on the sandbox list');
    assert.equal(asks.at(-1).args.endDate - asks.at(-1).args.startDate, 3 * DAY_MS, 'the last three days');

    // running it again handles nothing
    const calls = store.fake.callsTo('getSubscriptionStatuses').length;
    assert.equal(await replayAppleNotifications({ db, apple: store.fake, config: store.config }), 0);
    assert.equal(store.fake.callsTo('getSubscriptionStatuses').length, calls);
    // with someone on the sandbox list, the sandbox's history is read too
    await replayAppleNotifications({ db, apple: store.fake, config: { ...store.config, apple: { ...TEST_APPLE, sandboxEmails: ['someone@example.com'] } } });
    assert.ok(store.fake.callsTo('getNotificationHistory').some((c) => c.args.environment === 'Sandbox'));
    // and without the keys nothing is asked
    assert.equal(await replayAppleNotifications({ db, apple: store.fake, config: testConfig }), 0);
  });
});

describe('trial reminder for a trial started in the iPhone app', () => {
  let store;
  const HOUR_MS = 60 * 60 * 1000;
  function outbox(answer = { delivered: true }) {
    const sent = [];
    return { sent, send: async (_config, message) => (sent.push(message), answer), to: (who) => sent.filter((m) => m.to === who.user.email) };
  }
  // An account in an Apple trial that ends in `endsInHours`.
  async function onTrial(email, { plan = 'monthly', endsInHours = 36 } = {}) {
    const who = await legacyUser(email);
    const bought = store.fake.buy({ token: who.user.id, plan });
    store.fake.set(bought.originalTransactionId, { transaction: { expiresDate: Date.now() + endsInHours * HOUR_MS } });
    await store.sync(bought.originalTransactionId);
    return { who, id: bought.originalTransactionId };
  }
  const sweep = (box, options = {}) => sendTrialReminders({ db, config: store.config, apple: store.fake, send: box.send, ...options });

  before(async () => {
    store = await appStore();
  });
  after(async () => {
    await store?.close();
  });

  test('an Apple trial ending within two days gets one reminder that names Apple, not a card', async () => {
    const { who, id } = await onTrial('mia.appletrial@iap.example.com', { plan: 'monthly' });
    const annual = await onTrial('ann.appletrial@iap.example.com', { plan: 'annual', endsInHours: 47 });
    const box = outbox();
    assert.ok((await sweep(box)) >= 2);
    const [mail] = box.to(who);
    const day = formatDay((await appleRow(id)).expires_at);
    assert.equal(mail.subject, `Your VantraRun free trial ends on ${day}`);
    assert.equal(
      mail.text,
      `Your VantraRun free trial ends on ${day}. On that day Apple will charge your Apple account for the monthly plan, at the price shown in the app, and it renews every month until you cancel.\n\n` +
        'To cancel before you are charged, open Settings on your iPhone, tap your name, then Subscriptions, and cancel VantraRun at least a day before the trial ends. You keep access until the trial ends and pay nothing.\n\n' +
        'Questions: info@dtisys.com'
    );
    assert.ok(!/card|\$/.test(mail.text), 'no card and no price: Apple shows the price');
    assert.match(box.to(annual.who)[0].text, /for the annual plan, at the price shown in the app, and it renews every year until you cancel\./);
    assert.ok((await appleRow(id)).trial_reminder_sent_at);

    const again = outbox();
    assert.equal(await sweep(again), 0);
    assert.equal(await sweep(again, { now: new Date(Date.now() + HOUR_MS) }), 0);
    assert.equal(again.sent.length, 0);
  });

  test('none for an Apple trial already cancelled, or one further out', async () => {
    const cancelled = await onTrial('cal.applecancel@iap.example.com');
    store.fake.set(cancelled.id, { renewal: { autoRenewStatus: 0 } });
    await store.sync(cancelled.id);
    const early = await onTrial('eve.appleearly@iap.example.com', { endsInHours: 80 });
    const box = outbox();
    await sweep(box);
    assert.equal(box.to(cancelled.who).length, 0);
    assert.equal(box.to(early.who).length, 0);
    assert.equal((await appleRow(cancelled.id)).trial_reminder_sent_at, null);
  });

  test('the reminder asks Apple first', async () => {
    // cancelled at Apple a minute ago; the notice has not arrived, so our row still says it will renew
    const { who, id } = await onTrial('max.justcancelled@iap.example.com');
    store.fake.set(id, { renewal: { autoRenewStatus: 0 } });
    assert.equal((await appleRow(id)).cancel_at_period_end, false);
    const box = outbox();
    await sweep(box);
    assert.equal(box.to(who).length, 0, 'nobody is told they are about to be charged after cancelling');
    const row = await appleRow(id);
    assert.deepEqual([row.cancel_at_period_end, row.trial_reminder_sent_at, row.trial_reminder_claimed_at], [true, null, null]);

    // Apple cannot be asked: nothing is sent, and the next sweep tries again
    const later = await onTrial('may.appledown@iap.example.com');
    store.fake.failNext('getSubscriptionStatuses');
    const first = outbox();
    await sweep(first);
    assert.equal(first.to(later.who).length, 0);
    assert.equal((await appleRow(later.id)).trial_reminder_claimed_at, null, 'the claim was given back');
    const second = outbox();
    await sweep(second);
    assert.equal(second.to(later.who).length, 1);
  });
});

describe('the owner sees Apple subscriptions and can test the connection', () => {
  let store;
  const access = (who, body) => store.on('POST', '/api/functions/adminAccess', { token: who.token, body });
  const find = async (email) => (await access(admin, { action: 'list', search: email })).data.people.find((p) => p.email === email);

  before(async () => {
    store = await appStore({ apple: { ...TEST_APPLE, sandboxEmails: ['sandy.listed@iap.example.com'] } });
  });
  after(async () => {
    await store?.close();
  });

  test('the list shows an Apple row with its environment and transaction id', async () => {
    const paula = await legacyUser('paula.listed@iap.example.com');
    const bought = store.fake.buy({ token: paula.user.id, plan: 'annual' });
    await store.claim(paula, bought.jws);
    const person = await find('paula.listed@iap.example.com');
    assert.deepEqual([person.allowed, person.reason, person.source, person.plan], [true, 'trial', 'apple', 'annual']);
    assert.deepEqual(
      person.entitlements.map(({ id, created_date, expires_at, ...rest }) => rest),
      [{
        source: 'apple', status: 'trial', plan: 'annual', granted_by: null, note: null,
        cancel_at_period_end: false, revoked_by: null, revoked_at: null,
        external_id: bought.originalTransactionId, environment: 'Production',
      }]
    );

    const sandy = await legacyUser('sandy.listed@iap.example.com');
    const test = store.fake.buy({ token: sandy.user.id, environment: 'Sandbox', trial: false });
    await store.claim(sandy, test.jws);
    const [row] = (await find('sandy.listed@iap.example.com')).entitlements;
    assert.deepEqual([row.source, row.status, row.environment], ['apple', 'active', 'Sandbox']);

    // a refund shows as such
    store.fake.refund(bought.originalTransactionId);
    await store.sync(bought.originalTransactionId);
    const [refunded] = (await find('paula.listed@iap.example.com')).entitlements;
    assert.deepEqual([refunded.status, refunded.note], ['revoked', 'Refunded by Apple']);
    // rows from other sources carry no environment
    const anyone = (await access(admin, { action: 'list' })).data.people.flatMap((p) => p.entitlements).filter((e) => e.source !== 'apple');
    assert.ok(anyone.length > 0 && anyone.every((e) => !('environment' in e)));
  });

  test('revoke refuses an Apple row', async () => {
    const vic = await legacyUser('vic.norevoke@iap.example.com');
    const bought = store.fake.buy({ token: vic.user.id });
    await store.claim(vic, bought.jws);
    const row = await appleRow(bought.originalTransactionId);
    assert.deepEqual(await access(admin, { action: 'revoke', entitlement_id: row.id }), {
      status: 400, data: { error: 'Paid subscriptions are cancelled with the payment provider.' },
    });
    assert.equal((await appleRow(bought.originalTransactionId)).status, 'trial');
    assert.equal((await store.runs(vic)).status, 200);
  });

  test('apple_check is for admins only', async () => {
    const invited = await invitedUser('ina.notadmin@iap.example.com');
    const closed = await legacyUser('clo.closed@iap.example.com');
    const calls = store.fake.calls.length;
    assert.deepEqual(await access(invited, { action: 'apple_check' }), { status: 403, data: { error: 'Admins only' } });
    assert.deepEqual(await access(closed, { action: 'apple_check' }), NO_ACCESS_ON);
    assert.equal(store.fake.calls.length, calls);

    const ok = await access(admin, { action: 'apple_check' });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.deepEqual(Object.keys(ok.data).sort(), ['ok', 'token']);
    assert.equal(ok.data.ok, true);
    assert.equal(typeof ok.data.token, 'string');
    assert.deepEqual(store.fake.callsTo('requestTestNotification').at(-1).args, { environment: 'Sandbox' }, 'the sandbox unless asked otherwise');
    await access(admin, { action: 'apple_check', environment: 'Production' });
    assert.deepEqual(store.fake.callsTo('requestTestNotification').at(-1).args, { environment: 'Production' });
    assert.equal((await access(admin, { action: 'apple_check', environment: 'Xcode' })).status, 400);
    // a server without the keys has nothing to check
    const none = await call('POST', '/api/functions/adminAccess', { token: admin.token, body: { action: 'apple_check' } });
    assert.deepEqual(none, { status: 503, data: { error: 'The Apple in-app purchase keys are not set on this server.' } });
  });

  test("apple_check reports Apple's error code and nothing else", async () => {
    store.fake.failNext('requestTestNotification', 1, { status: 401 });
    assert.deepEqual(await access(admin, { action: 'apple_check' }), { status: 502, data: { error: 'Apple did not accept the request: 401.' } });
    store.fake.failNext('requestTestNotification', 1, { status: 404, code: 4040008 });
    assert.deepEqual(await access(admin, { action: 'apple_check' }), { status: 502, data: { error: 'Apple did not accept the request: 4040008.' } });
    store.fake.failNext('requestTestNotification');
    assert.deepEqual(await access(admin, { action: 'apple_check' }), { status: 502, data: { error: 'Apple did not accept the request: no answer.' } });
  });

  test('the list says when the last test notice arrived', async () => {
    await db.query(`delete from apple_notifications where type = 'TEST' returning id`, []);
    const before = await access(admin, { action: 'list', search: 'nobody-by-this-name' });
    assert.deepEqual(before.data, { people: [], grace_days: GRACE_DAYS, apple: { ready: true, last_test_notice_at: null, last_test_notice: { Sandbox: null, Production: null } } });

    const sent = Date.now();
    assert.equal((await store.notify(store.fake.notification('TEST', null, null))).status, 200);
    // another kind of notice does not count
    assert.equal((await store.notify(store.fake.notification('SUMMARY', null, null))).status, 200);
    const after = await access(admin, { action: 'list', search: 'nobody-by-this-name' });
    const at = new Date(after.data.apple.last_test_notice_at).getTime();
    assert.ok(at >= sent - 5000 && at <= Date.now() + 5000, after.data.apple.last_test_notice_at);

    // a server without the keys says so
    const plain = await call('POST', '/api/functions/adminAccess', { token: admin.token, body: { action: 'list', search: 'nobody-by-this-name' } });
    assert.equal(plain.data.apple.ready, false);
  });
});

describe('your data: an account with an Apple subscription', () => {
  let store;
  const remove = (who, password = 'correct-horse-1') => store.on('DELETE', '/api/auth/me', { token: who.token, body: { password } });

  before(async () => {
    store = await appStore();
  });
  after(async () => {
    await store?.close();
  });

  test('deleting an account with an Apple subscription says it is still being billed', async () => {
    const del = await legacyUser('del.applebilled@iap.example.com');
    const bought = store.fake.buy({ token: del.user.id });
    await store.claim(del, bought.jws);
    const calls = store.fake.calls.length;
    assert.deepEqual(await remove(del), { status: 200, data: { ok: true, deleted: true, apple_subscription: true } });
    assert.equal(await userRow(del.user.id), undefined, 'the account is gone');
    assert.deepEqual(await entitlementsOf(del.user.id), [], 'and its rows with it');
    assert.equal(await appleRow(bought.originalTransactionId), null);
    assert.equal(store.fake.calls.length, calls, 'Apple was not called: it cannot be told to stop billing');
    assert.equal(store.fake.state.subscriptions.get(bought.originalTransactionId).status, 1, 'the subscription runs on at Apple');
  });

  test('an account with no Apple subscription answers false', async () => {
    const none = await legacyUser('nan.noapple@iap.example.com');
    assert.deepEqual(await remove(none), { status: 200, data: { ok: true, deleted: true, apple_subscription: false } });
    // one that has ended, or was refunded, is not being billed
    for (const end of ['expire', 'refund']) {
      const who = await legacyUser(`${end}.before.delete@iap.example.com`);
      const bought = store.fake.buy({ token: who.user.id, trial: false });
      await store.claim(who, bought.jws);
      if (end === 'refund') store.fake.refund(bought.originalTransactionId);
      else store.fake.set(bought.originalTransactionId, { status: 2, transaction: { expiresDate: Date.now() - 1000 } });
      await store.sync(bought.originalTransactionId);
      assert.deepEqual(await remove(who), { status: 200, data: { ok: true, deleted: true, apple_subscription: false } }, end);
    }
    // a payment Apple is still retrying is a subscription that is still there
    const retry = await legacyUser('ret.retrying@iap.example.com');
    const bought = store.fake.buy({ token: retry.user.id, trial: false });
    store.fake.set(bought.originalTransactionId, { status: 3, transaction: { expiresDate: Date.now() - 10 * DAY_MS } });
    await store.claim(retry, bought.jws);
    assert.equal((await remove(retry)).data.apple_subscription, true);
  });

  test("a notice for a deleted account's subscription writes nothing", async () => {
    const gone = await legacyUser('gil.gone@iap.example.com');
    const bought = store.fake.buy({ token: gone.user.id, trial: false });
    await store.claim(gone, bought.jws);
    await remove(gone);
    store.fake.renew(bought.originalTransactionId);
    const users = (await db.query('select count(*)::int as n from users', []))[0].n;
    assert.deepEqual(await store.notify(store.fake.notification('DID_RENEW', null, bought.originalTransactionId)), { status: 200, data: { received: true } });
    assert.equal(await appleRow(bought.originalTransactionId), null, 'no row');
    assert.equal(await userRow(gone.user.id), undefined, 'no user');
    assert.equal((await db.query('select count(*)::int as n from users', []))[0].n, users);
  });

  test("a new account can restore a deleted account's subscription", async () => {
    const first = await legacyUser('fay.firstaccount@iap.example.com');
    const bought = store.fake.buy({ token: first.user.id, trial: false });
    await store.claim(first, bought.jws);
    assert.equal((await remove(first)).data.apple_subscription, true);
    // they are still paying Apple: a new account, on the same phone, taps Restore purchases
    const second = await legacyUser('sue.secondaccount@iap.example.com');
    const res = await store.claim(second, store.fake.signedTransaction(bought.originalTransactionId));
    assert.deepEqual(res.data.results, [{ original_transaction_id: bought.originalTransactionId, outcome: 'claimed' }]);
    assert.equal(res.data.allowed, true);
    assert.deepEqual((await appleRows(bought.originalTransactionId)).map((r) => r.user_id), [second.user.id]);
  });

  test('a new account that never presents the transaction gets nothing from it', async () => {
    const email = 'sam.sameemail@iap.example.com';
    const first = await legacyUser(email);
    const bought = store.fake.buy({ token: first.user.id, trial: false });
    await store.claim(first, bought.jws);
    await remove(first);
    // the same email signs up again; a notice arrives; they never tap Restore
    const again = await legacyUser(email);
    assert.notEqual(again.user.id, first.user.id);
    store.fake.renew(bought.originalTransactionId);
    await store.notify(store.fake.notification('DID_RENEW', null, bought.originalTransactionId));
    const status = await store.access(again);
    assert.equal(status.data.allowed, false);
    assert.deepEqual(await entitlementsOf(again.user.id), []);
    assert.deepEqual(await store.runs(again), NO_ACCESS_ON);
  });

  test('Apple being down does not stop a deletion', async () => {
    const dan = await legacyUser('dan.deleteswhiledown@iap.example.com');
    const bought = store.fake.buy({ token: dan.user.id });
    await store.claim(dan, bought.jws);
    store.fake.failNext('getSubscriptionStatuses', 5);
    store.fake.failNext('requestTestNotification', 5);
    store.fake.failNext('getNotificationHistory', 5);
    assert.deepEqual(await remove(dan), { status: 200, data: { ok: true, deleted: true, apple_subscription: true } });
    assert.equal(await userRow(dan.user.id), undefined);
    store.fake.failNext('getSubscriptionStatuses', 0);
    // nor does a server from which the Apple keys have been taken out
    const kim = await legacyUser('kim.keysgone@iap.example.com');
    const kimBuy = store.fake.buy({ token: kim.user.id });
    await store.claim(kim, kimBuy.jws);
    assert.deepEqual(await call('DELETE', '/api/auth/me', { token: kim.token, body: { password: 'correct-horse-1' } }), {
      status: 200, data: { ok: true, deleted: true, apple_subscription: true },
    });
  });
});

// ---------------------------------------------------------------- Apple: fixes after review
describe('Apple subscriptions: after the review', () => {
  let store;
  before(async () => {
    store = await appStore();
  });
  after(async () => {
    await store?.close();
  });

  test('a product that is not one of ours opens nothing, and closes a row that was open', async () => {
    const UNKNOWN = 'com.vantrarun.app.lifetime';
    // never seen before: no row, no access
    const una = await legacyUser('una.unknownproduct@iap.example.com');
    const strange = store.fake.buy({ token: una.user.id, trial: false });
    store.fake.set(strange.originalTransactionId, { transaction: { productId: UNKNOWN } });
    const res = await store.claim(una, store.fake.signedTransaction(strange.originalTransactionId));
    assert.deepEqual(res.data.results.map((r) => r.outcome), ['invalid']);
    assert.equal(res.data.allowed, false);
    assert.equal(await appleRow(strange.originalTransactionId), null);
    assert.deepEqual(await store.runs(una), NO_ACCESS_ON);

    // an open subscription whose product changes to one we do not know stops counting
    const kai = await legacyUser('kai.knownthenunknown@iap.example.com');
    const { originalTransactionId: id, jws } = store.fake.buy({ token: kai.user.id, trial: false });
    await store.claim(kai, jws);
    assert.equal((await store.runs(kai)).status, 200);
    store.fake.set(id, { transaction: { productId: UNKNOWN } });
    const synced = await store.sync(id);
    assert.equal(synced.outcome, 'not_found');
    const row = await appleRow(id);
    assert.deepEqual([row.status, row.plan, row.user_id], ['expired', 'monthly', kai.user.id], 'the row is ended, not deleted');
    assert.deepEqual(await store.runs(kai), NO_ACCESS_ON);
    // back on a product of ours: Apple's answer is copied again
    store.fake.set(id, { transaction: { productId: 'com.vantrarun.app.annual' } });
    assert.equal((await store.sync(id)).outcome, 'written');
    assert.deepEqual([(await appleRow(id)).status, (await appleRow(id)).plan], ['active', 'annual']);
  });

  test('a sync takes the account row before the subscription row, as deleting an account does', async (t) => {
    if (db.transactional === false) return t.skip('the psql test driver has no row locks');
    const settle = (ms) => new Promise((r) => setTimeout(r, ms));
    const lo = await legacyUser('lo.lockorder@iap.example.com');
    const { originalTransactionId: id, jws } = store.fake.buy({ token: lo.user.id, trial: false });
    await store.claim(lo, jws);
    store.fake.renew(id);
    // Something holds the account's row: a deletion, which goes on to its entitlements.
    let release;
    const held = new Promise((r) => { release = r; });
    const holder = db.tx(async (tx) => {
      await tx.query('select id from users where id = $1 for update', [lo.user.id]);
      await held;
    });
    await settle(100);
    const pending = store.sync(id);
    await settle(300);
    // The sync is waiting for the account and must be holding nothing the deletion needs.
    const subscriptionRowFree = await db
      .tx((tx) => tx.query(`select id from entitlements where source = 'apple' and external_id = $1 for update nowait`, [id]))
      .then(() => true, () => false);
    release();
    await holder;
    const result = await pending;
    assert.equal(subscriptionRowFree, true, 'the subscription row was locked while waiting for the account: a deletion would deadlock with it');
    assert.equal(result.outcome, 'written');
    assert.ok((await appleRow(id)).expires_at.getTime() > Date.now() + 40 * DAY_MS);
  });

  test('a deletion and many syncs of the same subscription at once all finish', async (t) => {
    if (db.transactional === false) return t.skip('the psql test driver has no row locks');
    const del = await legacyUser('del.whilesyncing@iap.example.com');
    const { originalTransactionId: id, jws } = store.fake.buy({ token: del.user.id, trial: false });
    await store.claim(del, jws);
    const syncs = Array.from({ length: 6 }, () => { store.fake.renew(id); return store.sync(id).then((r) => r.outcome, (e) => `error: ${e.message}`); });
    const deleted = store.on('DELETE', '/api/auth/me', { token: del.token, body: { password: 'correct-horse-1' } });
    const outcomes = await Promise.all(syncs);
    assert.equal((await deleted).status, 200);
    assert.ok(outcomes.every((o) => ['written', 'unchanged', 'no_owner'].includes(o)), outcomes.join(', '));
    assert.equal(await userRow(del.user.id), undefined);
    assert.equal(await appleRow(id), null);
  });

  test('the overdue sweep asks about the most recently lapsed first', async () => {
    await db.query(`update entitlements set status = 'expired' where source = 'apple' and status in ('trial', 'active', 'grace') and expires_at < now() returning id`, []);
    const order = [];
    for (const daysAgo of [20, 1, 5, 12]) {
      const who = await legacyUser(`sweep.order.${daysAgo}@iap.example.com`);
      const bought = store.fake.buy({ token: who.user.id, trial: false });
      await db.query(
        `insert into entitlements (user_id, source, status, plan, expires_at, external_id, environment) values ($1, 'apple', $2, 'monthly', $3, $4, 'Production') returning id`,
        [who.user.id, daysAgo === 20 ? 'grace' : 'active', daysFromNow(-daysAgo), bought.originalTransactionId]
      );
      order.push([daysAgo, bought.originalTransactionId]);
    }
    const expected = [...order].sort((a, b) => a[0] - b[0]).map(([, id]) => id);
    // one a run: a lost renewal from yesterday is asked about before a payment Apple has been retrying for weeks
    const asked = [];
    for (let run = 0; run < 4; run++) {
      const before = store.fake.callsTo('getSubscriptionStatuses').length;
      assert.deepEqual(await syncOverdueApple({ db, apple: store.fake, config: store.config, limit: 1 }), { checked: 1, failed: 0 });
      asked.push(store.fake.callsTo('getSubscriptionStatuses').at(-1).args.transactionId);
      assert.equal(store.fake.callsTo('getSubscriptionStatuses').length, before + 1);
    }
    assert.deepEqual(asked, expected);
  });

  // Apple's own servers can lag a purchase by a moment: "not found" for something bought
  // minutes ago is "not yet", and must be asked again, not thrown away.
  const NOT_YET = { status: 503, data: { error: 'Apple has not confirmed this purchase yet. Try again in a moment.' } };
  // A validly signed transaction for a subscription the fake Apple does not hold (yet).
  const unknownToApple = (who, { boughtMsAgo, environment = 'Production' }) => {
    const template = store.fake.buy({ token: who.user.id, trial: false, environment });
    const payload = store.fake.transactionOf(template.originalTransactionId);
    const id = `29${String(Date.now()).slice(-9)}${Math.floor(Math.random() * 900 + 100)}`;
    const at = Date.now() - boughtMsAgo;
    return { id, payload: { ...payload, originalTransactionId: id, transactionId: id, purchaseDate: at, originalPurchaseDate: at } };
  };

  test('a purchase Apple does not know yet is asked for again, not finished', async () => {
    const neo = await legacyUser('neo.notyet@iap.example.com');
    const fresh = unknownToApple(neo, { boughtMsAgo: 2 * 60 * 1000 });
    const res = await store.claim(neo, store.fake.signWith({}, fresh.payload));
    assert.deepEqual(res, NOT_YET, 'a retryable error: the phone keeps the transaction');
    assert.equal(await appleRow(fresh.id), null);
    assert.equal(store.fake.callsTo('getSubscriptionStatuses').at(-1).args.transactionId, fresh.id);
    assert.equal(store.fake.callsTo('getSubscriptionStatuses').at(-1).args.environment, 'Production', 'asked in the environment the transaction itself names');

    // a day later it is final: the phone is told, and may finish it
    const old = unknownToApple(neo, { boughtMsAgo: 25 * 60 * 60 * 1000 });
    const final = await store.claim(neo, store.fake.signWith({}, old.payload));
    assert.equal(final.status, 200);
    assert.deepEqual(final.data.results, [{ original_transaction_id: old.id, outcome: 'invalid' }]);

    // with no purchase date, the moment it was signed counts
    const undated = unknownToApple(neo, { boughtMsAgo: 0 });
    delete undated.payload.purchaseDate;
    assert.deepEqual(await store.claim(neo, store.fake.signWith({}, undated.payload)), NOT_YET);
    assert.equal((await store.claim(neo, store.fake.signWith({}, { ...undated.payload, signedDate: Date.now() - 30 * 60 * 60 * 1000 }))).status, 200);

    // once Apple knows it, the same transaction opens the account
    const real = store.fake.buy({ token: neo.user.id, trial: false });
    assert.deepEqual((await store.claim(neo, real.jws)).data.results.map((r) => r.outcome), ['claimed']);
  });

  test('a notice about a subscription Apple does not know yet is sent again by Apple', async () => {
    const ned = await legacyUser('ned.noticenotyet@iap.example.com');
    const noticeFor = (transaction) => {
      const real = store.fake.buy({ token: ned.user.id, trial: false });
      const payload = store.fake.notificationPayload('SUBSCRIBED', 'INITIAL_BUY', real.originalTransactionId);
      payload.data.signedTransactionInfo = store.fake.signWith({}, transaction);
      return { uuid: payload.notificationUUID, body: JSON.stringify({ signedPayload: store.fake.signWith({}, payload) }) };
    };
    const recorded = async (uuid) => (await db.query('select id from apple_notifications where id = $1', [uuid])).length;

    const fresh = unknownToApple(ned, { boughtMsAgo: 60 * 1000 });
    const notice = noticeFor(fresh.payload);
    const res = await store.notify(notice);
    assert.equal(res.status, 503, 'not a success: Apple delivers it again');
    assert.equal(await recorded(notice.uuid), 0, 'and nothing is remembered, so the next delivery is handled');
    assert.equal(await appleRow(fresh.id), null);

    // older than a day: accepted and ignored for good
    const old = unknownToApple(ned, { boughtMsAgo: 26 * 60 * 60 * 1000 });
    const stale = noticeFor(old.payload);
    assert.deepEqual(await store.notify(stale), { status: 200, data: { received: true } });
    assert.equal(await recorded(stale.uuid), 1);

    // nobody to give it to, and a sandbox purchase from an account not on the list, stay "ignored"
    const outside = store.fake.buy({ token: null });
    assert.equal((await store.notify(store.fake.notification('SUBSCRIBED', 'INITIAL_BUY', outside.originalTransactionId))).status, 200);
    const sandbox = store.fake.buy({ token: ned.user.id, environment: 'Sandbox' });
    assert.equal((await store.notify(store.fake.notification('SUBSCRIBED', 'INITIAL_BUY', sandbox.originalTransactionId))).status, 200);
  });

  test('the sweeps and the status check never wait on "not yet"', async () => {
    const sy = await legacyUser('sy.sweepfinal@iap.example.com');
    const missing = unknownToApple(sy, { boughtMsAgo: 0 });
    assert.equal((await store.sync(missing.id)).outcome, 'not_found', 'with nothing presented there is no age to go by');
    assert.equal((await store.sync(missing.id, { presentedAt: Date.now() - 1000 })).outcome, 'not_yet');
    assert.equal((await store.sync(missing.id, { presentedAt: Date.now() - 25 * 60 * 60 * 1000 })).outcome, 'not_found');
  });

  test('a Production notice with the wrong app id is refused and logged', async () => {
    const wes = await legacyUser('wes.wrongappid@iap.example.com');
    const { originalTransactionId: id } = store.fake.buy({ token: wes.user.id, trial: false });
    const lines = [];
    const kept = { log: appleRefusals.log, now: appleRefusals.now };
    let clock = Date.now();
    appleRefusals.log = { warn: (line) => lines.push(line) };
    appleRefusals.now = () => clock;
    appleRefusals.last.clear();
    const post = (payload, options) => store.on('POST', '/api/apple/notifications', { raw: JSON.stringify({ signedPayload: store.fake.signWith(options || {}, payload) }), headers: { 'Content-Type': 'application/json' } });
    try {
      const notice = () => store.fake.notificationPayload('DID_RENEW', null, id);
      const wrongApp = () => { const p = notice(); p.data.appAppleId = 1234567890; return p; };

      // signed by Apple, for Production, but not this app's Apple ID
      assert.deepEqual(await post(wrongApp()), { status: 400, data: { error: 'Invalid signature.' } });
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^\[billing\] refused an Apple notice: /);
      assert.match(lines[0], /another app id/);
      assert.match(lines[0], /APPLE_APP_ID/);
      // the same for a Production test notice, which is what the admin's connection test sends
      const testNotice = store.fake.notificationPayload('TEST', null, null, { environment: 'Production' });
      assert.equal(testNotice.data.appAppleId, 6840079015);
      testNotice.data.appAppleId = 1234567890;
      assert.equal((await post(testNotice)).status, 400);
      assert.equal(lines.length, 1, 'at most one line a minute for one kind of refusal');

      // another bundle id, and a signature that is not Apple's, each say so in their own words
      const otherBundle = notice();
      otherBundle.data.bundleId = 'com.someone.else';
      assert.equal((await post(otherBundle)).status, 400);
      assert.equal((await post(notice(), { chain: 'other-root' })).status, 400);
      assert.equal((await store.on('POST', '/api/apple/notifications', { raw: 'not json', headers: { 'Content-Type': 'application/json' } })).status, 400);
      assert.equal(lines.length, 4);
      assert.match(lines[1], /another bundle id/);
      assert.match(lines[2], /signature could not be accepted \(chain\)/);
      assert.match(lines[3], /could not be read/);
      assert.ok(!/another (app|bundle) id/.test(lines[2]), 'a bad signature is not described as a wrong app');

      // repeats within the minute are silent; after it, one more line
      for (let i = 0; i < 5; i++) await post(wrongApp());
      assert.equal(lines.length, 4);
      clock += 61 * 1000;
      await post(wrongApp());
      await post(wrongApp());
      assert.equal(lines.length, 5);

      // nothing of the notice itself is logged
      for (const line of lines) {
        assert.ok(line.length < 320, line);
        assert.ok(!/eyJ|[A-Za-z0-9_-]{60,}/.test(line), 'no payload, no token');
        assert.ok(!line.includes(id));
      }
      // an accepted notice logs nothing
      assert.equal((await post(notice())).status, 200);
      assert.equal(lines.length, 5);
    } finally {
      Object.assign(appleRefusals, kept);
      appleRefusals.last.clear();
    }
  });

  test('the admin sees when a test notice last arrived from each of Apple\'s two environments', async () => {
    await db.query(`delete from apple_notifications where type = 'TEST' returning id`, []);
    const list = async () => (await store.on('POST', '/api/functions/adminAccess', { token: admin.token, body: { action: 'list', search: 'nobody-by-this-name' } })).data.apple;
    assert.deepEqual(await list(), { ready: true, last_test_notice_at: null, last_test_notice: { Sandbox: null, Production: null } });

    assert.equal((await store.notify(store.fake.notification('TEST', null, null, { environment: 'Sandbox' }))).status, 200);
    let seen = await list();
    assert.ok(seen.last_test_notice.Sandbox);
    assert.equal(seen.last_test_notice.Production, null, 'a sandbox notice says nothing about Production');
    assert.equal(seen.last_test_notice_at, seen.last_test_notice.Sandbox);

    // a Production test notice for the wrong app id is refused, and the admin sees none arrive
    const wrong = store.fake.notificationPayload('TEST', null, null, { environment: 'Production' });
    wrong.data.appAppleId = 1234567890;
    appleRefusals.last.clear();
    const kept = appleRefusals.log;
    appleRefusals.log = { warn() {} };
    try {
      assert.equal((await store.on('POST', '/api/apple/notifications', { raw: JSON.stringify({ signedPayload: store.fake.signWith({}, wrong) }), headers: { 'Content-Type': 'application/json' } })).status, 400);
    } finally {
      appleRefusals.log = kept;
    }
    assert.equal((await list()).last_test_notice.Production, null);

    assert.equal((await store.notify(store.fake.notification('TEST', null, null, { environment: 'Production' }))).status, 200);
    seen = await list();
    assert.ok(seen.last_test_notice.Production);
    assert.ok(new Date(seen.last_test_notice_at).getTime() >= new Date(seen.last_test_notice.Sandbox).getTime());
    // asking Apple for one, in each environment
    for (const environment of ['Sandbox', 'Production']) {
      const res = await store.on('POST', '/api/functions/adminAccess', { token: admin.token, body: { action: 'apple_check', environment } });
      assert.equal(res.status, 200);
      assert.deepEqual(store.fake.callsTo('requestTestNotification').at(-1).args, { environment });
    }
  });

  test('the access status says whether the subscription renews, and whether a free pass stands behind it', async () => {
    const status = async (who) => (await store.access(who)).data;
    const flags = (data) => [data.allowed, data.renews, data.free_pass];

    // paid up and set to renew
    const ren = await legacyUser('ren.offlinerenews@iap.example.com');
    const { originalTransactionId: id, jws } = store.fake.buy({ token: ren.user.id, trial: false });
    await store.claim(ren, jws);
    assert.deepEqual(flags(await status(ren)), [true, true, false]);
    // a trial that will convert renews too
    const tri = await legacyUser('tri.offlinetrial@iap.example.com');
    const trial = store.fake.buy({ token: tri.user.id });
    await store.claim(tri, trial.jws);
    assert.deepEqual(flags(await status(tri)), [true, true, false]);

    // cancelled: it runs to the end of the period and does not renew
    store.fake.set(id, { renewal: { autoRenewStatus: 0 } });
    await store.sync(id);
    assert.deepEqual(flags(await status(ren)), [true, false, false]);
    // a payment being retried: not a renewal anyone can count on
    store.fake.set(id, { status: 3, transaction: { expiresDate: Date.now() - DAY_MS }, renewal: { autoRenewStatus: 1 } });
    await store.sync(id);
    assert.deepEqual(flags(await status(ren)), [true, false, false]);

    // a free pass as well as the subscription: the paid one is still the one reported, and the pass is said
    await db.tx((tx) => grantFree(tx, { userId: ren.user.id, source: 'admin', grantedBy: 'owner@example.com' }));
    const both = await status(ren);
    assert.deepEqual([both.source, both.reason, ...flags(both)], ['apple', 'subscription', true, false, true]);
    // a pass that was taken back no longer counts
    await db.query(`update entitlements set status = 'revoked' where user_id = $1 and source = 'admin' returning id`, [ren.user.id]);
    assert.equal((await status(ren)).free_pass, false);

    // an invite code alone, and nobody
    const inv = await invitedUser('inv.offlinepass@iap.example.com');
    assert.deepEqual(flags(await status(inv)), [true, false, true]);
    const closed = await legacyUser('clo.offlineclosed@iap.example.com');
    assert.deepEqual(flags(await status(closed)), [false, false, false]);
    // an admin passes by role: no row, no end date
    const boss = await status(admin);
    assert.deepEqual([boss.admin, boss.expires_at, boss.renews, boss.free_pass], [true, null, false, false]);
    // the fields the phone already read are all still there
    assert.deepEqual(Object.keys(both).sort(), ['allowed', 'cancel_at_period_end', 'expires_at', 'free_pass', 'plan', 'reason', 'renews', 'source', 'subscriptions']);
  });

  test('website checkout is refused for a payment Apple is retrying, and asks Apple about any other stale Apple row first', async () => {
    const stripeFake = createFakeStripe();
    const both = await appStore({ selling: true, stripe: TEST_STRIPE }, { stripe: stripeFake });
    const checkout = (who) => both.subscription(who, { action: 'checkout', plan: 'monthly' });
    const ALREADY = 'You already have a subscription through the iPhone app. Manage it on your iPhone: Settings, your name, Subscriptions.';
    // An account whose stored Apple row says "active" but ran out ten days ago: the notices were lost.
    const staleRow = async (email) => {
      const who = await legacyUser(email);
      const bought = both.fake.buy({ token: who.user.id, trial: false });
      await db.query(
        `insert into entitlements (user_id, source, status, plan, expires_at, external_id, environment) values ($1, 'apple', 'active', 'monthly', $2, $3, 'Production') returning id`,
        [who.user.id, daysFromNow(-10), bought.originalTransactionId]
      );
      return { who, id: bought.originalTransactionId };
    };
    try {
      // Apple says it ended: the row is put right and the website sells
      const ended = await staleRow('eve.staleended@iap.example.com');
      both.fake.set(ended.id, { status: 2, transaction: { expiresDate: Date.now() - 10 * DAY_MS } });
      const status = await both.subscription(ended.who, { action: 'status' });
      assert.equal(status.data.apple.subscription.status, 'active', 'the stale copy, as stored');
      const sold = await checkout(ended.who);
      assert.equal(sold.status, 200, JSON.stringify(sold.data));
      assert.equal((await appleRow(ended.id)).status, 'expired');

      // Apple says it renewed: nothing is sold, and the account is open again
      const renewed = await staleRow('ria.stalerenewed@iap.example.com');
      const refused = await checkout(renewed.who);
      assert.deepEqual([refused.status, refused.data.error], [409, ALREADY]);
      assert.equal((await both.runs(renewed.who)).status, 200);
      assert.equal(stripeFake.callsTo('createCustomer').filter((c) => c.args.userId === renewed.who.user.id).length, 0);

      // Apple cannot be asked: nothing is sold on a guess
      const unknown = await staleRow('uri.staleunknown@iap.example.com');
      both.fake.failNext('getSubscriptionStatuses');
      assert.deepEqual(await checkout(unknown.who), PROVIDER_DOWN);
      assert.equal(stripeFake.callsTo('createCustomer').filter((c) => c.args.userId === unknown.who.user.id).length, 0);
    } finally {
      await both.close();
    }
  });

  test('changing from monthly to annual on the same subscription updates the plan', async () => {
    const pat = await legacyUser('pat.planchange@iap.example.com');
    const { originalTransactionId: id, jws } = store.fake.buy({ token: pat.user.id, plan: 'monthly', trial: false });
    await store.claim(pat, jws);
    assert.equal((await appleRow(id)).plan, 'monthly');
    // They switch plan in Apple's own sheet: same subscription group, same original transaction id.
    const annualEnd = Date.now() + 365 * DAY_MS;
    store.fake.set(id, {
      transaction: { productId: 'com.vantrarun.app.annual', transactionId: `${id}9`, purchaseDate: Date.now(), expiresDate: annualEnd },
      renewal: { productId: 'com.vantrarun.app.annual', autoRenewProductId: 'com.vantrarun.app.annual' },
    });
    assert.deepEqual(await store.notify(store.fake.notification('DID_CHANGE_RENEWAL_PREF', 'UPGRADE', id)), { status: 200, data: { received: true } });
    const row = await appleRow(id);
    assert.deepEqual([row.plan, row.status, row.expires_at.getTime(), row.user_id], ['annual', 'active', annualEnd, pat.user.id]);
    assert.equal((await appleRows(id)).length, 1, 'the same row, not a second one');
    const status = await store.subscription(pat, { action: 'status' });
    assert.deepEqual([status.data.apple.subscription.plan, status.data.paid, status.data.duplicate], ['annual', 'apple', false]);
    assert.equal((await store.access(pat)).data.plan, 'annual');
    // and back again, through the app's own hand-over this time
    store.fake.set(id, { transaction: { productId: 'com.vantrarun.app.monthly' }, renewal: { productId: 'com.vantrarun.app.monthly', autoRenewProductId: 'com.vantrarun.app.monthly' } });
    assert.deepEqual((await store.claim(pat, store.fake.signedTransaction(id))).data.results.map((r) => r.outcome), ['yours']);
    assert.equal((await appleRow(id)).plan, 'monthly');
  });

  test('one subscription never opens two accounts', async () => {
    const open = async (who) => (await store.runs(who)).status === 200;
    const owners = async (id) => (await appleRows(id)).map((r) => r.user_id);
    const outcomes = (res) => res.data.results.map((r) => r.outcome);

    // 1. Restore on a second account is refused while the first account has it.
    const ava = await legacyUser('ava.onlyone@iap.example.com');
    const ben = await legacyUser('ben.onlyone@iap.example.com');
    const outside = store.fake.buy({ token: null, trial: false }); // bought outside the app: no account named
    assert.deepEqual(outcomes(await store.claim(ava, outside.jws)), ['claimed']);
    const refused = await store.claim(ben, store.fake.signedTransaction(outside.originalTransactionId));
    assert.deepEqual(outcomes(refused), ['other_account']);
    assert.equal(refused.data.allowed, false);
    assert.deepEqual([await open(ava), await open(ben)], [true, false]);
    assert.deepEqual(await owners(outside.originalTransactionId), [ava.user.id]);
    // both at the same moment, for a subscription nobody has claimed: exactly one gets it
    const cat = await legacyUser('cat.onlyone@iap.example.com');
    const dan = await legacyUser('dan.onlyone@iap.example.com');
    const contested = store.fake.buy({ token: null, trial: false });
    const race = await Promise.all([store.claim(cat, contested.jws), store.claim(dan, contested.jws)]);
    assert.deepEqual(race.map((r) => outcomes(r)[0]).sort(), ['claimed', 'other_account']);
    assert.equal((await owners(contested.originalTransactionId)).length, 1);
    assert.equal([await open(cat), await open(dan)].filter(Boolean).length, 1);
    // a notice, the sweep and the status check change nothing about who has it
    await store.notify(store.fake.notification('DID_RENEW', null, outside.originalTransactionId));
    await store.access(ben);
    assert.deepEqual(await owners(outside.originalTransactionId), [ava.user.id]);
    assert.equal(await open(ben), false);

    // 2. Resubscribing while signed in to another account moves the subscription.
    const eve = await legacyUser('eve.onlyone@iap.example.com');
    const fay = await legacyUser('fay.onlyone@iap.example.com');
    const { originalTransactionId: id, jws } = store.fake.buy({ token: eve.user.id, trial: false });
    assert.deepEqual(outcomes(await store.claim(eve, jws)), ['claimed']);
    store.fake.set(id, { status: 2, transaction: { expiresDate: Date.now() - 1000 } });
    await store.notify(store.fake.notification('EXPIRED', 'VOLUNTARY', id));
    assert.deepEqual([await open(eve), await open(fay)], [false, false]);
    // the same Apple account subscribes again, in the app, signed in to Fay's account
    store.fake.renew(id);
    store.fake.set(id, { transaction: { appAccountToken: fay.user.id }, renewal: { appAccountToken: fay.user.id } });
    // Apple's notice arrives first, then the app's own hand-over: the row moves once and stays
    await store.notify(store.fake.notification('SUBSCRIBED', 'RESUBSCRIBE', id));
    assert.deepEqual(await owners(id), [fay.user.id]);
    assert.deepEqual(outcomes(await store.claim(fay, store.fake.signedTransaction(id))), ['yours']);
    assert.deepEqual([await open(eve), await open(fay)], [false, true]);
    // the first account cannot take it back: not with an old transaction, not with the current one
    assert.deepEqual(outcomes(await store.claim(eve, jws)), ['other_account']);
    assert.deepEqual(outcomes(await store.claim(eve, store.fake.signedTransaction(id))), ['other_account']);
    assert.deepEqual(await owners(id), [fay.user.id]);
    assert.deepEqual([await open(eve), await open(fay)], [false, true]);
    assert.deepEqual(await entitlementsOf(eve.user.id), []);

    // Across everything above: no subscription has two rows, and none opens two accounts.
    const doubled = await db.query(`select external_id from entitlements where source = 'apple' group by external_id having count(*) > 1`, []);
    assert.deepEqual(doubled, []);
  });
});
