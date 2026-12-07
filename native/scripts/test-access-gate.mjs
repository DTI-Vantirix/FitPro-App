// How the phone learns it has lost access, and when it looks again (src/access/no-access.ts,
// and the API modules that report a refusal).
import assert from 'node:assert/strict';
import { load, test, done } from './run-test-kit.mjs';

const BASE = 'http://192.168.1.50:4000';
process.env.EXPO_PUBLIC_API_URL = BASE;
const NO_ACCESS = { error: 'Subscribe or enter an invite code to use VantraRun.', code: 'no_access' };

await test('a 403 with code no_access asks for the status again; "Admins only" does not', async () => {
  const gate = load('src/access/no-access.ts');
  assert.equal(gate.isNoAccess(403, NO_ACCESS), true);
  assert.equal(gate.isNoAccess(403, { error: 'Admins only' }), false);
  assert.equal(gate.isNoAccess(403, { error: 'Verify your email', code: 'unverified' }), false);
  assert.equal(gate.isNoAccess(401, NO_ACCESS), false);
  assert.equal(gate.isNoAccess(200, NO_ACCESS), false);
  for (const junk of [null, undefined, 'no_access', 42, [], [NO_ACCESS]]) assert.equal(gate.isNoAccess(403, junk), false);

  let asked = 0;
  const stop = gate.onNoAccess(() => { asked += 1; });
  gate.noteReply(403, { error: 'Admins only' });
  gate.noteReply(500, NO_ACCESS);
  assert.equal(asked, 0);
  gate.noteReply(403, NO_ACCESS);
  gate.reportNoAccess();
  assert.equal(asked, 2);
  // one listener failing does not stop the others, or the call that reported
  const stopBad = gate.onNoAccess(() => { throw new Error('listener broke'); });
  gate.reportNoAccess();
  assert.equal(asked, 3);
  stopBad();
  stop();
  gate.reportNoAccess();
  assert.equal(asked, 3);
});

await test('every call through the API modules reports a refusal for lack of access', async () => {
  let reply = { status: 403, data: NO_ACCESS };
  const fetch = async () => ({ status: reply.status, ok: reply.status >= 200 && reply.status < 300, text: async () => JSON.stringify(reply.data) });
  let asked = 0;
  const isNoAccess = (status, data) => status === 403 && data?.code === 'no_access';
  const gate = { isNoAccess, noteReply: (status, data) => { if (isNoAccess(status, data)) asked += 1; } };
  const mocks = { 'src/access/no-access': gate };
  const api = load('src/run/api.ts', mocks, { fetch, AbortController, setTimeout, clearTimeout });
  await assert.rejects(api.listZones('tok', 'owner-1'), (e) => e.status === 403);
  assert.equal(asked, 1);
  // a run recorded after the subscription lapsed stays on the phone: "try again later", as before
  const sent = await api.sendRun('tok', { kind: 'run' });
  assert.equal(sent.kind, 'retry');
  assert.equal(asked, 2);
  // the social screens use the same door
  const social = load('src/social/api.ts', mocks, { fetch, AbortController, setTimeout, clearTimeout });
  await assert.rejects(social.fetchAccount('tok'));
  assert.equal(asked, 3);
  // any other refusal is not a lost subscription
  reply = { status: 403, data: { error: 'Admins only' } };
  await assert.rejects(api.listZones('tok', 'owner-1'));
  reply = { status: 200, data: [] };
  await api.listZones('tok', 'owner-1');
  assert.equal(asked, 3);
});

await test('coming to the foreground rechecks when closed, and at most once a minute when open', async () => {
  const { shouldRecheck, RECHECK_AFTER_MS } = load('src/access/no-access.ts');
  const now = 1_000_000_000;
  assert.equal(RECHECK_AFTER_MS, 60000);
  // closed: always, so someone coming back from paying on the website gets in at once
  assert.equal(shouldRecheck('needs_invite', now - 1000, now), true);
  assert.equal(shouldRecheck('needs_invite', null, now), true);
  // open: only when the last answer is over a minute old
  assert.equal(shouldRecheck('allowed', now - 59000, now), false);
  assert.equal(shouldRecheck('allowed', now - 61000, now), true);
  assert.equal(shouldRecheck('allowed', null, now), true);
  // could not be checked last time (no signal): look again
  assert.equal(shouldRecheck('error', now - 1000, now), true);
  // signed out, or a check already running: nothing to do
  assert.equal(shouldRecheck('blocked', null, now), false);
  assert.equal(shouldRecheck('checking', now - 100000, now), false);
});

done('access gate');
