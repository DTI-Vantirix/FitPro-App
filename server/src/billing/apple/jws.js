// Checks that something was signed by Apple, with node:crypto only.
//
// Apple signs transactions, renewal information and notifications as compact JWS
// (ES256) and puts the certificate chain in the header (`x5c`: leaf, intermediate,
// root). A token is accepted only when all of this holds:
//   - the algorithm is exactly ES256;
//   - there are exactly three certificates, and the third is, byte for byte, a root
//     this server already trusts (the token's own root is never trusted otherwise);
//   - the root signed the intermediate and the intermediate signed the leaf;
//   - the intermediate is a CA, and both carry Apple's marker extensions;
//   - leaf and intermediate were valid when the payload was signed;
//   - the leaf's key signed the header and payload.
// There is no online revocation (OCSP) check. That is why a verified token is only
// ever used to decide which subscription to ask Apple about over TLS (sync.js), and
// never written from (docs/decisions.md).
//
// This file and sync.js are the only two that read fields of an Apple payload.
import crypto from 'node:crypto';

export class AppleJwsError extends Error {
  /**
   * `reason`: malformed, algorithm, chain, expired or signature.
   * `what`: set when the signature was Apple's and the payload was for someone else:
   * 'bundle' (another bundle id) or 'app_id' (another app's Apple ID). It lets a log tell
   * "the signature is bad" from "this is not our app" (a wrong APPLE_APP_ID looks the same
   * from outside: every production notice refused).
   */
  constructor(reason, message = `Apple signature refused: ${reason}`, what = null) {
    super(message);
    this.name = 'AppleJwsError';
    this.reason = reason;
    this.what = what;
  }
}

const refuse = (reason, what = null) => {
  throw new AppleJwsError(reason, undefined, what);
};

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const TOLERANCE_MS = 60 * 1000;

// Apple's marker extensions, as the DER bytes of the object identifier. They are looked
// for in the raw certificate because X509Certificate has no list of extensions on the
// Node version the server runs on (22).
//   leaf:         1.2.840.113635.100.6.11.1
//   intermediate: 1.2.840.113635.100.6.2.1
const LEAF_MARKER = Buffer.from('060a2a864886f76364060b01', 'hex');
const INTERMEDIATE_MARKER = Buffer.from('060a2a864886f76364060201', 'hex');

// The trusted roots, parsed once per PEM text.
const parsedRoots = new Map();
function rootFor(pem) {
  if (!parsedRoots.has(pem)) {
    let parsed = null;
    try {
      parsed = new crypto.X509Certificate(pem);
    } catch {
      parsed = null;
    }
    parsedRoots.set(pem, parsed);
  }
  return parsedRoots.get(pem);
}

function decodeJson(part) {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const validAt = (certificate, at) => {
  const from = new Date(certificate.validFrom).getTime();
  const to = new Date(certificate.validTo).getTime();
  if (Number.isNaN(from) || Number.isNaN(to)) return false;
  return at >= from - TOLERANCE_MS && at <= to + TOLERANCE_MS;
};

/**
 * Verifies a compact JWS from Apple and returns its decoded payload. Throws
 * AppleJwsError otherwise. `roots` are the trusted root certificates as PEM text
 * (config.apple.roots); with none, nothing is accepted.
 */
export function verifyAppleJws(jws, { roots = [], maxBytes = 32768, now = Date.now() } = {}) {
  // Size first, before anything is decoded.
  if (typeof jws !== 'string' || jws.length === 0 || jws.length > maxBytes) refuse('malformed');
  const parts = jws.split('.');
  if (parts.length !== 3 || !parts.every((part) => BASE64URL.test(part))) refuse('malformed');
  const [headerPart, payloadPart, signaturePart] = parts;

  const header = decodeJson(headerPart);
  if (!header) refuse('malformed');
  if (header.alg !== 'ES256') refuse('algorithm');

  const x5c = header.x5c;
  if (!Array.isArray(x5c) || x5c.length !== 3 || !x5c.every((entry) => typeof entry === 'string' && entry.length > 0)) refuse('chain');
  let leaf;
  let intermediate;
  let sentRoot;
  try {
    [leaf, intermediate, sentRoot] = x5c.map((entry) => new crypto.X509Certificate(Buffer.from(entry, 'base64')));
  } catch {
    refuse('chain');
  }

  // The root that was sent must be one we hold already; from here on only our copy is used.
  const root = roots.map(rootFor).find((trusted) => trusted && trusted.raw.equals(sentRoot.raw));
  if (!root) refuse('chain');
  let chained = false;
  try {
    chained = intermediate.verify(root.publicKey) && leaf.verify(intermediate.publicKey);
  } catch {
    chained = false;
  }
  if (!chained) refuse('chain');
  if (intermediate.ca !== true) refuse('chain');
  if (!intermediate.raw.includes(INTERMEDIATE_MARKER) || !leaf.raw.includes(LEAF_MARKER)) refuse('chain');

  // The signature, over the exact characters received, before the payload is read.
  const signature = Buffer.from(signaturePart, 'base64url');
  if (signature.length !== 64) refuse('signature');
  let signed = false;
  try {
    signed = crypto.verify('sha256', Buffer.from(`${headerPart}.${payloadPart}`), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    signed = false;
  }
  if (!signed) refuse('signature');

  const payload = decodeJson(payloadPart);
  if (!payload) refuse('malformed');

  // The certificates must have been good when Apple signed this; with no date in the payload, now.
  const at = typeof payload.signedDate === 'number' && Number.isFinite(payload.signedDate) ? payload.signedDate : now;
  if (!validAt(leaf, at) || !validAt(intermediate, at)) refuse('expired');

  return payload;
}

const ENVIRONMENTS = new Set(['Production', 'Sandbox']);

/**
 * Is this verified payload a subscription transaction of our app? Returns the only two
 * things anything else is allowed to take from it: which subscription, and in which of
 * Apple's environments. Everything else is asked of Apple (sync.js).
 */
export function checkTransaction(payload, config) {
  if (!payload || typeof payload !== 'object') refuse('malformed');
  if (payload.bundleId !== config.apple.bundleId) refuse('malformed', 'bundle');
  if (!ENVIRONMENTS.has(payload.environment)) refuse('malformed');
  if (payload.type !== 'Auto-Renewable Subscription') refuse('malformed');
  const id = payload.originalTransactionId;
  if (typeof id !== 'string' || !/^\d{1,32}$/.test(id)) refuse('malformed');
  return { originalTransactionId: id, environment: payload.environment };
}

/**
 * When the purchase in a verified transaction was made (milliseconds), or failing that
 * when Apple signed it; null when it says neither. Used for one thing: telling "Apple
 * does not know this yet" (minutes old) from "Apple does not know this" (sync.js).
 */
export function transactionMoment(payload) {
  const usable = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
  if (usable(payload?.purchaseDate)) return payload.purchaseDate;
  return usable(payload?.signedDate) ? payload.signedDate : null;
}

/**
 * Is this verified payload a notification about our app? Returns its id, type and
 * subtype (recorded, never acted on) and the signed transaction it carries, if any.
 * A notice with no `data` (a test notice, a summary) is about no subscription.
 */
export function checkNotification(payload, config) {
  if (!payload || typeof payload !== 'object') refuse('malformed');
  const id = payload.notificationUUID;
  const type = payload.notificationType;
  if (typeof id !== 'string' || !id || id.length > 255) refuse('malformed');
  if (typeof type !== 'string' || !type || type.length > 100) refuse('malformed');
  const subtype = typeof payload.subtype === 'string' && payload.subtype ? payload.subtype.slice(0, 100) : null;

  const data = payload.data;
  if (data === undefined || data === null) return { id, type, subtype, environment: null, signedTransactionInfo: null };
  if (typeof data !== 'object') refuse('malformed');
  if (data.bundleId !== config.apple.bundleId) refuse('malformed', 'bundle');
  if (!ENVIRONMENTS.has(data.environment)) refuse('malformed');
  // Apple sends the app's id in production only.
  if (data.environment === 'Production' && String(data.appAppleId ?? '') !== String(config.apple.appAppleId)) refuse('malformed', 'app_id');
  const signedTransactionInfo = typeof data.signedTransactionInfo === 'string' && data.signedTransactionInfo ? data.signedTransactionInfo : null;
  return { id, type, subtype, environment: data.environment, signedTransactionInfo };
}
