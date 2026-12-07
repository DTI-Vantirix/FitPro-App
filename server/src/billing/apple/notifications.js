// POST /api/apple/notifications: App Store Server Notifications (version 2), Apple
// telling us something changed.
//
// The address is open to everyone and accepts only what Apple signed. A notice is only
// a prompt: after its signature is checked, the one thing taken from it is which
// subscription it is about; what that subscription actually is, we ask Apple (sync.js).
// Its type, subtype and status decide nothing. So a repeated notice, an old one arriving
// late, one that lies, or one that never arrives cannot leave an account in the wrong
// state.
//
// No database connection or row is held while Apple is being asked.
import { HttpError, readBody } from '../../lib/http.js';
import { serialised } from '../queue.js';
import { AppleJwsError, checkNotification, checkTransaction, transactionMoment, verifyAppleJws } from './jws.js';
import { syncAppleSubscription } from './sync.js';

const MAX_BODY_BYTES = 1024 * 1024;
// A notice carries a signed transaction and signed renewal information inside it.
const MAX_NOTICE_BYTES = 256 * 1024;
const KEEP_NOTICES_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Checks a signed notice and returns what may be read from it:
 * `{ id, type, subtype, environment, transaction }`, where `transaction` is the checked
 * `{ originalTransactionId, environment, presentedAt }` of the subscription it is about
 * (`presentedAt`: when that purchase was made), or null.
 * Throws AppleJwsError when it is not Apple's, not ours, or carries a transaction that is not.
 */
export function readAppleNotification(config, signedPayload) {
  const roots = config.apple.roots;
  const notice = checkNotification(verifyAppleJws(signedPayload, { roots, maxBytes: MAX_NOTICE_BYTES }), config);
  let transaction = null;
  if (notice.signedTransactionInfo) {
    const payload = verifyAppleJws(notice.signedTransactionInfo, { roots });
    transaction = { ...checkTransaction(payload, config), presentedAt: transactionMoment(payload) };
  }
  return { id: notice.id, type: notice.type, subtype: notice.subtype, environment: notice.environment, transaction };
}

/**
 * Handles one verified notice (what readAppleNotification returned). The notice's id is
 * recorded only after the work is done, so a notice is either handled and remembered, or
 * neither (and Apple sends it again). Two deliveries of one notice go one after the
 * other; the second finds it recorded.
 *   handled    Apple was asked and our copy of the subscription is right
 *   ignored    about no subscription (a test notice, a summary), or one nobody here owns
 *   duplicate  seen before
 */
export function handleAppleNotification(db, apple, config, notice) {
  return serialised(`apple-notice:${notice.id}`, async () => {
    const seen = await db.query('select id from apple_notifications where id = $1', [notice.id]);
    if (seen.length) return 'duplicate';
    let outcome = 'ignored';
    if (notice.transaction) {
      // No `presentedBy`: a notice alone gives a subscription to nobody but the account
      // Apple's record names, or the one it is already on.
      const synced = await syncAppleSubscription(db, apple, config, notice.transaction);
      // Apple's API does not know a subscription its own notice is about, and the purchase is
      // under a day old: not an answer yet. Failing here records nothing, so Apple sends
      // the notice again (and the daily look at its history finds it in the sandbox).
      if (synced.outcome === 'not_yet') throw new HttpError(503, 'Apple has not confirmed this subscription yet.');
      if (synced.outcome === 'written' || synced.outcome === 'unchanged') outcome = 'handled';
    }
    await db.query(
      'insert into apple_notifications (id, type, subtype, environment) values ($1, $2, $3, $4) on conflict (id) do nothing returning id',
      [notice.id, notice.type, notice.subtype, notice.environment]
    );
    await db.query(`delete from apple_notifications where received_at < now() - make_interval(days => $1::int) returning id`, [KEEP_NOTICES_DAYS]);
    return outcome;
  });
}

/**
 * The daily look at Apple's own record of what it sent: every notice of the last `days`
 * days that Apple could not deliver is handled now. This is what finds a refund whose
 * notice never arrived (a refunded row is not overdue, so the overdue sweep would never
 * look at it), and everything the sandbox sent while the server was down (the sandbox
 * never retries). Returns how many notices were handled or ignored for the first time.
 */
export async function replayAppleNotifications({ db, apple, config, now = new Date(), days = 3 }) {
  if (!config?.apple?.ready) return 0;
  const environments = ['Production'];
  if (config.apple.sandboxEveryone || config.apple.sandboxEmails?.length) environments.push('Sandbox');
  let fresh = 0;
  for (const environment of environments) {
    let paginationToken = null;
    // A bound on the pages, so a misbehaving answer cannot keep the sweep going for ever.
    for (let page = 0; page < 200; page++) {
      const answer = await apple.getNotificationHistory({ environment, startDate: now.getTime() - days * DAY_MS, endDate: now.getTime(), paginationToken });
      for (const signedPayload of answer.signedPayloads || []) {
        try {
          const outcome = await handleAppleNotification(db, apple, config, readAppleNotification(config, signedPayload));
          if (outcome !== 'duplicate') fresh += 1;
        } catch (error) {
          // One notice that cannot be read or handled does not stop the rest; it is still there tomorrow.
          console.error(`[billing] a notice from Apple's history could not be handled: ${error?.message || error}`);
        }
      }
      paginationToken = answer.next || null;
      if (!paginationToken) break;
    }
  }
  return fresh;
}

// Refused notices are said in the log, or a wrong setting would be silent: with a wrong
// APPLE_APP_ID every production notice is refused and nothing else shows it. At most one
// line a minute for each kind of refusal (anyone can post to this address), and never
// anything of the notice itself. (`now` and `log` are here so a test can replace them.)
export const refusals = { everyMs: 60 * 1000, last: new Map(), now: Date.now, log: console };

function logRefusal(error) {
  const jws = error instanceof AppleJwsError ? error : null;
  const kind = jws ? `${jws.reason}:${jws.what || ''}` : 'unreadable';
  const now = refusals.now();
  if (now - (refusals.last.get(kind) ?? -Infinity) < refusals.everyMs) return;
  refusals.last.set(kind, now);
  let why;
  if (jws?.what === 'app_id') why = "it is signed by Apple, but for another app id. Check that APPLE_APP_ID is this app's Apple ID (App Store Connect, App Information)";
  else if (jws?.what === 'bundle') why = 'it is signed by Apple, but for another bundle id. Check APPLE_BUNDLE_ID';
  else if (!jws || jws.reason === 'malformed') why = 'it could not be read as a notice from Apple';
  else why = `its signature could not be accepted (${jws.reason})`;
  refusals.log.warn(`[billing] refused an Apple notice: ${why}. More refusals of this kind are not logged for a minute.`);
}

export function registerAppleRoutes(router) {
  router.add(
    'POST',
    '/api/apple/notifications',
    async (ctx) => {
      // Without the keys there is no endpoint: nothing to ask Apple with.
      if (!ctx.config.apple?.ready) throw new HttpError(404, 'Not found');
      const raw = await readBody(ctx.req, MAX_BODY_BYTES);
      let notice;
      try {
        const body = JSON.parse(raw.toString('utf8'));
        if (!body || typeof body.signedPayload !== 'string') throw new AppleJwsError('malformed');
        notice = readAppleNotification(ctx.config, body.signedPayload);
      } catch (error) {
        if (!(error instanceof AppleJwsError || error instanceof SyntaxError)) throw error;
        // The sender is told nothing about why; the log is (see logRefusal).
        logRefusal(error);
        throw new HttpError(400, 'Invalid signature.');
      }
      // A failure in here (Apple unreachable, the database down) is a 500, which is what
      // makes Apple deliver the notice again later.
      const outcome = await handleAppleNotification(ctx.db, ctx.apple, ctx.config, notice);
      return outcome === 'duplicate' ? { received: true, duplicate: true } : { received: true };
    },
    { raw: true }
  );
}
