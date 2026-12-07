import { GRACE_DAYS, decideAccess, grantFree } from '../access.js';
import { AppleError } from '../billing/apple/client.js';
import { HttpError } from '../lib/http.js';
import { isUuid } from '../lib/serialize.js';

// Admin-only: who has access and why, with free passes given and taken back by hand.
// Paid subscriptions are shown but never changed here; those are cancelled with the
// payment provider, which then tells the server.
const MAX_PEOPLE = 200;
const FREE_SOURCES = ['invite', 'admin'];

const iso = (value) => (value ? new Date(value).toISOString() : null);

const PAID_SOURCES = ['stripe', 'apple'];

const publicEntitlement = (row) => ({
  id: row.id,
  source: row.source,
  status: row.status,
  plan: row.plan ?? null,
  expires_at: iso(row.expires_at),
  granted_by: row.granted_by ?? null,
  note: row.note ?? null,
  created_date: iso(row.created_date),
});

// What the list shows on top of that: whether a subscription is set to end, who took a
// free pass away and when, and for a paid row the id to look up at the payment provider.
const listedEntitlement = (row) => ({
  ...publicEntitlement(row),
  cancel_at_period_end: Boolean(row.cancel_at_period_end),
  revoked_by: row.revoked_by ?? null,
  revoked_at: iso(row.revoked_at),
  ...(PAID_SOURCES.includes(row.source) ? { external_id: row.external_id ?? null } : {}),
  // An Apple row says whether it is a real purchase or a sandbox (test) one.
  ...(row.source === 'apple' ? { environment: row.environment ?? null } : {}),
});

// Turns what the admin typed into a pattern that matches it literally, anywhere in the email.
const containing = (text) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

export default async function adminAccess({ db, user, body, config, apple }) {
  if (user.role !== 'admin') throw new HttpError(403, 'Admins only');
  const action = body?.action || 'list';

  if (action === 'list') {
    const search = typeof body?.search === 'string' ? body.search.trim().toLowerCase().slice(0, 254) : '';
    const users = await db.query(
      `select id, email, full_name, role
         from users
        where ($1 = '' or lower(email) like $2 escape '\\')
        order by created_date desc, id desc
        limit ${MAX_PEOPLE}`,
      [search, containing(search)]
    );
    const rows = users.length
      ? await db.query('select * from entitlements where user_id = any($1::uuid[]) order by created_date, id', [users.map((u) => u.id)])
      : [];
    const byUser = new Map();
    for (const row of rows) {
      if (!byUser.has(row.user_id)) byUser.set(row.user_id, []);
      byUser.get(row.user_id).push(row);
    }
    const now = new Date();
    const people = users.map((person) => {
      const own = byUser.get(person.id) || [];
      const { admin: _admin, ...access } = decideAccess(person, own, now);
      return {
        user_id: person.id,
        email: person.email,
        full_name: person.full_name ?? null,
        role: person.role,
        ...access,
        entitlements: own.map(listedEntitlement),
      };
    });
    // When Apple's last test notice arrived (see apple_check below): it shows that the keys,
    // the notification address and the signature check all work, with no phone involved.
    // Per environment: a production notice is also checked against APPLE_APP_ID, so a
    // sandbox notice arriving proves less than a production one.
    const tests = await db.query(`select environment, max(received_at) as at from apple_notifications where type = 'TEST' group by environment`, []);
    const lastIn = (environment) => iso(tests.find((row) => row.environment === environment)?.at);
    const lastTest = { at: tests.reduce((latest, row) => (!latest || row.at > latest ? row.at : latest), null) };
    return {
      people,
      // How long a paid period still counts after it ends: the screen works out "access until" from it.
      grace_days: GRACE_DAYS,
      apple: {
        ready: Boolean(config?.apple?.ready),
        last_test_notice_at: iso(lastTest.at),
        last_test_notice: { Sandbox: lastIn('Sandbox'), Production: lastIn('Production') },
      },
    };
  }

  if (action === 'apple_check') {
    // Asks Apple to post a TEST notice to the address set in App Store Connect. The list
    // then shows when it arrived.
    if (!config?.apple?.ready) throw new HttpError(503, 'The Apple in-app purchase keys are not set on this server.');
    const environment = body?.environment === undefined ? 'Sandbox' : body.environment;
    if (environment !== 'Sandbox' && environment !== 'Production') throw new HttpError(400, 'environment must be Sandbox or Production.');
    try {
      const { token } = await apple.requestTestNotification(environment);
      return { ok: true, token: token ?? null };
    } catch (error) {
      if (!(error instanceof AppleError)) throw error;
      // Apple's code only: it says which setting is wrong (401: the key, the issuer or the
      // bundle id), and nothing of the request is repeated.
      throw new HttpError(502, `Apple did not accept the request: ${error.code || error.status || 'no answer'}.`);
    }
  }

  if (action === 'grant') {
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 200) : null;
    const [person] = email ? await db.query('select id from users where lower(email) = $1', [email]) : [];
    if (!person) throw new HttpError(404, 'No account with that email yet. Send them an invite code instead.');
    const entitlement = await db.tx((tx) =>
      grantFree(tx, { userId: person.id, source: 'admin', grantedBy: user.email, note })
    );
    return { ok: true, entitlement: publicEntitlement(entitlement) };
  }

  if (action === 'revoke') {
    const id = typeof body?.entitlement_id === 'string' ? body.entitlement_id : '';
    if (!id) throw new HttpError(400, 'entitlement_id is required');
    const [row] = isUuid(id) ? await db.query('select id, source from entitlements where id = $1', [id]) : [];
    if (!row) throw new HttpError(404, 'Not found');
    if (!FREE_SOURCES.includes(row.source)) {
      throw new HttpError(400, 'Paid subscriptions are cancelled with the payment provider.');
    }
    // Who took it away, and when. Removing it a second time keeps the first record.
    await db.query(
      `update entitlements
          set status = 'revoked', revoked_by = $2, revoked_at = now(), updated_date = now()
        where id = $1 and status <> 'revoked'
        returning id`,
      [id, user.email]
    );
    return { ok: true };
  }

  throw new HttpError(400, 'Unknown action');
}
