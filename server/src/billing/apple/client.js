// The one module that talks to Apple: the App Store Server API, over HTTPS, signed
// in with a short-lived token made from the In-App Purchase key. Tests pass a fake
// with the same methods to createApp (test/apple-fake.js), so nothing in a test run
// reaches Apple. Nothing here runs at start-up.
import crypto from 'node:crypto';

export class AppleError extends Error {
  /** `status`: the HTTP status (0 when Apple could not be reached). `code`: Apple's errorCode, when it sent one. */
  constructor(status, message, { code = null, retryAfterMs = undefined } = {}) {
    super(message);
    this.name = 'AppleError';
    this.status = status;
    this.code = code;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

export const APPLE_HOSTS = {
  Production: 'https://api.storekit.apple.com',
  Sandbox: 'https://api.storekit-sandbox.apple.com',
};

const TIMEOUT_MS = 10000;
const TOKEN_LIFE_SEC = 300;
const TOKEN_REUSE_MS = 4 * 60 * 1000;
// "Transaction id not found": what Apple answers for an id it does not know in that environment.
const TRANSACTION_NOT_FOUND = 4040010;

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// One token per set of keys, reused for four of its five minutes.
const tokens = new WeakMap();

/** The bearer token for the App Store Server API: an ES256 JWT good for five minutes. */
export function apiToken(config, now = Date.now()) {
  const apple = config.apple;
  const held = tokens.get(apple);
  if (held && now >= held.madeAt && now - held.madeAt < TOKEN_REUSE_MS) return held.token;
  const iat = Math.floor(now / 1000);
  const head = b64url({ alg: 'ES256', kid: apple.keyId, typ: 'JWT' });
  const body = b64url({ iss: apple.issuerId, iat, exp: iat + TOKEN_LIFE_SEC, aud: 'appstoreconnect-v1', bid: apple.bundleId });
  let signature;
  try {
    signature = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: crypto.createPrivateKey(apple.privateKey), dsaEncoding: 'ieee-p1363' });
  } catch {
    // Never the underlying message: it can quote the key text.
    throw new AppleError(503, 'The Apple private key could not be used to sign a request.');
  }
  const token = `${head}.${body}.${signature.toString('base64url')}`;
  tokens.set(apple, { token, madeAt: now });
  return token;
}

export function createApple(config, { fetch = globalThis.fetch } = {}) {
  async function request(environment, method, path, body) {
    if (!config.apple?.ready) throw new AppleError(503, 'Apple in-app purchase is not set up on this server.');
    const host = APPLE_HOSTS[environment];
    if (!host) throw new AppleError(400, `Apple has no environment called "${environment}".`);
    const token = apiToken(config);
    let res;
    try {
      res = await fetch(`${host}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new AppleError(0, `Could not reach Apple (${error?.name === 'TimeoutError' ? 'no answer in 10 seconds' : 'network error'}).`);
    }
    let data = null;
    try {
      const text = await res.text();
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.status >= 200 && res.status < 300) return data || {};
    const code = Number.isFinite(Number(data?.errorCode)) && data?.errorCode !== null && data?.errorCode !== undefined ? Number(data.errorCode) : null;
    const extra = { code };
    if (res.status === 429) {
      // Apple sends Retry-After as a time in milliseconds since 1970.
      const until = Number(res.headers?.get?.('retry-after'));
      extra.retryAfterMs = Number.isFinite(until) && until > Date.now() ? until - Date.now() : 60 * 1000;
    }
    // Apple's status and code only: nothing of the request (which carries the token) is repeated.
    throw new AppleError(res.status, `Apple answered ${res.status}${code ? ` (error ${code})` : ''} for ${method} ${path.split('?')[0].replace(/\/\d+$/, '/:id')}.`, extra);
  }

  return {
    /**
     * Everything Apple knows about the subscription a transaction belongs to. `items` is
     * one entry per subscription in the group, each with Apple's status number and the
     * signed transaction and renewal information (still to be verified by the caller).
     */
    async getSubscriptionStatuses(transactionId, environment) {
      let data;
      try {
        data = await request(environment, 'GET', `/inApps/v1/subscriptions/${encodeURIComponent(String(transactionId))}`);
      } catch (error) {
        if (error instanceof AppleError && error.code === TRANSACTION_NOT_FOUND) return { environment, bundleId: config.apple.bundleId, items: [] };
        throw error;
      }
      const items = [];
      for (const group of Array.isArray(data.data) ? data.data : []) {
        for (const last of Array.isArray(group?.lastTransactions) ? group.lastTransactions : []) {
          items.push({
            originalTransactionId: String(last.originalTransactionId ?? ''),
            status: last.status,
            signedTransactionInfo: last.signedTransactionInfo ?? null,
            signedRenewalInfo: last.signedRenewalInfo ?? null,
          });
        }
      }
      return { environment: data.environment ?? environment, bundleId: data.bundleId ?? null, items };
    },

    /** The notifications Apple could not deliver to us between two moments (milliseconds). */
    async getNotificationHistory({ environment, startDate, endDate, paginationToken = null }) {
      const query = paginationToken ? `?paginationToken=${encodeURIComponent(paginationToken)}` : '';
      const data = await request(environment, 'POST', `/inApps/v1/notifications/history${query}`, { startDate, endDate, onlyFailures: true });
      const history = Array.isArray(data.notificationHistory) ? data.notificationHistory : [];
      return {
        signedPayloads: history.map((entry) => entry?.signedPayload).filter((value) => typeof value === 'string'),
        next: data.hasMore && data.paginationToken ? String(data.paginationToken) : null,
      };
    },

    /** Asks Apple to post a TEST notification to the address set in App Store Connect. */
    async requestTestNotification(environment) {
      const data = await request(environment, 'POST', '/inApps/v1/notifications/test');
      return { token: data.testNotificationToken ?? null };
    },
  };
}
