import { API_URL } from '../config';

// The FitPro API's inviteAccess function (see docs/native-contract.md).
// This is not a new backend endpoint and does not read or write health data.
export const INVITE_ACCESS_URL = `${API_URL}/api/functions/inviteAccess`;

export type InviteAccessResult = {
  allowed: boolean;
  admin?: boolean;
  error?: string;
  /** Why the account has access; null without access. */
  reason?: 'admin' | 'invite' | 'granted' | 'trial' | 'subscription' | null;
  /** Where the access comes from: a subscription on the website or in the app, a code, a free pass. */
  source?: 'stripe' | 'apple' | 'invite' | 'admin' | null;
  plan?: 'monthly' | 'annual' | null;
  /** End of the paid period; null for a free pass. */
  expires_at?: string | null;
  cancel_at_period_end?: boolean;
  /** Does the server sell subscriptions? False (or absent, on an older server): invite codes only. */
  subscriptions?: boolean;
  /** The subscription reported is running and set to renew (not cancelled, no payment being retried). */
  renews?: boolean;
  /** The account also holds a live invite code or free pass: its access has no end. */
  free_pass?: boolean;
};

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function requestInviteAccess(
  token: string,
  body: { action: 'status' } | { action: 'redeem'; code: string },
): Promise<InviteAccessResult> {
  if (!token) throw new Error('Missing app-user session. Sign in to continue.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let response: Response;
  try {
    response = await fetch(INVITE_ACCESS_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (cause) {
    if (controller.signal.aborted) throw new Error('Invite access request timed out. Check the network and retry.');
    throw new Error(`Invite access network error: ${cause instanceof Error ? cause.message : String(cause)}`);
  } finally {
    clearTimeout(timeout);
  }
  const raw = await response.text();
  let data: Record<string, unknown>;
  try {
    data = asObject(JSON.parse(raw));
  } catch {
    throw new Error(`Invite access HTTP ${response.status}: unexpected response ${raw.slice(0, 200)}`);
  }
  const detail = typeof data.error === 'string' ? data.error : 'Invite access request failed';
  if (!response.ok) throw new Error(`Invite access HTTP ${response.status}: ${detail}`);
  if (typeof data.allowed !== 'boolean') throw new Error('Invite access response did not include allowed: boolean. Access denied.');
  return {
    allowed: data.allowed,
    ...(typeof data.admin === 'boolean' ? { admin: data.admin } : {}),
    ...(typeof data.error === 'string' ? { error: data.error } : {}),
    ...why(data),
  };
}

const REASONS = ['admin', 'invite', 'granted', 'trial', 'subscription'] as const;
const SOURCES = ['stripe', 'apple', 'invite', 'admin'] as const;
const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T | null =>
  (allowed as readonly string[]).includes(value as string) ? (value as T) : null;

/** Why the account has access, where it was paid for, until when and whether it renews: each field is read
 * only when the server sent it, and a value this build does not know becomes null. */
function why(data: Record<string, unknown>): Partial<InviteAccessResult> {
  return {
    ...('reason' in data ? { reason: oneOf(REASONS, data.reason) } : {}),
    ...('source' in data ? { source: oneOf(SOURCES, data.source) } : {}),
    ...('plan' in data ? { plan: oneOf(['monthly', 'annual'] as const, data.plan) } : {}),
    ...('expires_at' in data ? { expires_at: typeof data.expires_at === 'string' && Number.isFinite(Date.parse(data.expires_at)) ? data.expires_at : null } : {}),
    ...(typeof data.cancel_at_period_end === 'boolean' ? { cancel_at_period_end: data.cancel_at_period_end } : {}),
    ...(typeof data.subscriptions === 'boolean' ? { subscriptions: data.subscriptions } : {}),
    ...(typeof data.renews === 'boolean' ? { renews: data.renews } : {}),
    ...(typeof data.free_pass === 'boolean' ? { free_pass: data.free_pass } : {}),
  };
}

export async function getInviteStatus(token: string): Promise<InviteAccessResult> {
  return requestInviteAccess(token, { action: 'status' });
}

export async function redeemInviteCode(token: string, code: string): Promise<InviteAccessResult> {
  const normalizedCode = code.trim().toUpperCase();
  if (!normalizedCode) throw new Error('Enter an invite code.');
  return requestInviteAccess(token, { action: 'redeem', code: normalizedCode });
}
