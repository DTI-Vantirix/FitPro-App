/** What the phone remembers after the server last said "allowed": until when a phone with
 * no signal may still be used (billing/flow.ts, allowedUntil). Kept with the sign-in it
 * belongs to, in secure storage, like the run owner id. It decides nothing online: with a
 * connection the server is always asked. */
import * as SecureStore from 'expo-secure-store';
import { allowedUntil } from '../billing/flow';
import type { InviteAccessResult } from './invite-api';

const ACCESS_KEY = 'fitpro.native.6af5fd196ba44438a305cc72.access_until.v1';
const tail = (token: string) => token.slice(-24);

export type AccessCache = { allowedUntil: string | null };

export async function saveAccessCache(token: string, access: InviteAccessResult): Promise<void> {
  // "No" is remembered only where subscriptions are sold (a refund must close the phone
  // offline too). On an invite-only server nothing changes from before: a sign-in that
  // passed once on this phone may still start a run without a signal.
  if (!access.allowed && access.subscriptions !== true) return;
  try {
    const until = access.allowed ? allowedUntil(access) : new Date(0).toISOString();
    await SecureStore.setItemAsync(ACCESS_KEY, JSON.stringify({ tail: tail(token), allowedUntil: until }));
  } catch {
    // only a cache: without it the phone asks the server, as it does anyway
  }
}

/** What was remembered for this sign-in, or null when nothing was (another sign-in, an older build). */
export async function readAccessCache(token: string): Promise<AccessCache | null> {
  try {
    const raw = await SecureStore.getItemAsync(ACCESS_KEY);
    const saved = raw ? (JSON.parse(raw) as { tail?: unknown; allowedUntil?: unknown }) : null;
    if (!saved || saved.tail !== tail(token)) return null;
    return { allowedUntil: typeof saved.allowedUntil === 'string' ? saved.allowedUntil : null };
  } catch {
    return null;
  }
}
