import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/access/invite-api.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const calls = [];
let nextStatus = 200;
let nextData = { allowed: false };
const module = { exports: {} };
const context = {
  module,
  exports: module.exports,
  require: (id) => {
    assert.equal(id, '../config');
    return { API_URL: 'http://192.168.1.50:4000' };
  },
  setTimeout, clearTimeout, AbortController,
  fetch: async (url, options) => {
    calls.push({ url, options });
    return { status: nextStatus, ok: nextStatus >= 200 && nextStatus < 300, text: async () => JSON.stringify(nextData) };
  },
};
vm.runInNewContext(compiled.outputText, vm.createContext(context));
const { getInviteStatus, redeemInviteCode } = module.exports;

let result = await getInviteStatus('test-user-token');
assert.equal(result.allowed, false);
assert.equal(calls[0].url, 'http://192.168.1.50:4000/api/functions/inviteAccess');
assert.equal(calls[0].options.headers.Authorization, 'Bearer test-user-token');
assert.deepEqual(JSON.parse(calls[0].options.body), { action: 'status' });

nextData = { allowed: true };
result = await redeemInviteCode('test-user-token', ' abcd-1234 ');
assert.equal(result.allowed, true);
assert.deepEqual(JSON.parse(calls[1].options.body), { action: 'redeem', code: 'ABCD-1234' });

nextData = { allowed: false, error: 'That code has already been used.' };
result = await redeemInviteCode('test-user-token', 'USED');
assert.equal(result.allowed, false);
assert.equal(result.error, 'That code has already been used.');

nextStatus = 401;
nextData = { error: 'Unauthorized' };
await assert.rejects(getInviteStatus('expired'), /HTTP 401: Unauthorized/);

nextStatus = 200;
nextData = { unknown: true };
await assert.rejects(getInviteStatus('test-user-token'), /did not include allowed: boolean/);

assert.equal(calls.length, 5);

// What the server says about why (stage 3): read when present, each field on its own.
nextData = { allowed: true, reason: 'trial', source: 'apple', plan: 'annual', expires_at: '2026-12-11T10:00:00.000Z', cancel_at_period_end: true, subscriptions: true };
result = await getInviteStatus('test-user-token');
assert.equal(JSON.stringify(result), JSON.stringify({
  allowed: true, reason: 'trial', source: 'apple', plan: 'annual', expires_at: '2026-12-11T10:00:00.000Z', cancel_at_period_end: true, subscriptions: true,
}));
// someone without access on a server that sells: the fields are there, and empty
nextData = { allowed: false, reason: null, source: null, plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: true };
result = await getInviteStatus('test-user-token');
assert.equal(JSON.stringify(result), JSON.stringify({ allowed: false, reason: null, source: null, plan: null, expires_at: null, cancel_at_period_end: false, subscriptions: true }));
// values this build does not know become null; they never break the check
nextData = { allowed: true, reason: 'gift', source: 'paypal', plan: 'weekly', expires_at: 'soon', cancel_at_period_end: 'yes', subscriptions: 'on', admin: true };
result = await getInviteStatus('test-user-token');
assert.equal(JSON.stringify(result), JSON.stringify({ allowed: true, admin: true, reason: null, source: null, plan: null, expires_at: null }));
// a reply without any of them (an older server) still works, and has exactly the old shape
nextData = { allowed: true };
result = await getInviteStatus('test-user-token');
assert.equal(JSON.stringify(result), JSON.stringify({ allowed: true }));
assert.equal(result.subscriptions, undefined);

// whether the subscription renews, and whether a free pass stands behind it (for offline use)
nextData = { allowed: true, reason: 'subscription', source: 'apple', plan: 'monthly', expires_at: '2026-12-11T10:00:00.000Z', cancel_at_period_end: false, subscriptions: true, renews: true, free_pass: false };
result = await getInviteStatus('test-user-token');
assert.equal(result.renews, true);
assert.equal(result.free_pass, false);
nextData = { allowed: true, reason: 'subscription', source: 'stripe', renews: 'yes', free_pass: 1 };
result = await getInviteStatus('test-user-token');
assert.equal('renews' in result, false, 'only a real true or false is read');
assert.equal('free_pass' in result, false);

console.log('PASS: invite status, auth header, code normalization, used-code rejection, 401, missing allowed fail-closed, and the reason fields.');
