import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useSession } from '../auth/session';
import { saveAccessCache } from './access-cache';
import { getInviteStatus, redeemInviteCode, type InviteAccessResult } from './invite-api';
import { onNoAccess, shouldRecheck } from './no-access';

// `needs_invite` means "no access": an invite code is one way in, a subscription the
// other where the server sells them. The name stays because many screens depend on it.
export type GateStatus = 'blocked' | 'checking' | 'allowed' | 'needs_invite' | 'error';
type GateRecord = { key: string; status: GateStatus; error: string | null; access: InviteAccessResult | null };
type GateContextValue = {
  status: GateStatus;
  error: string | null;
  /** The server's last answer: why the account has access, and whether subscriptions are sold. */
  access: InviteAccessResult | null;
  refresh: () => Promise<void>;
  /** Asks the server again without showing "checking". A failure leaves things as they are. */
  recheck: () => Promise<void>;
  redeem: (code: string) => Promise<void>;
};

const GateContext = createContext<GateContextValue | null>(null);

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function AccessGateProvider({ children }: { children: React.ReactNode }) {
  const { accessToken, consentAccepted, consentGeneration } = useSession();
  const key = `${consentGeneration}:${accessToken ?? ''}`;
  const currentKeyRef = useRef(key);
  currentKeyRef.current = key;
  const requestSequence = useRef(0);
  const lastCheckedAt = useRef<number | null>(null);
  // Requests still waiting for an answer. A quiet look never starts while one is: it would
  // cancel a check or an invite code that is on its way.
  const inFlight = useRef(0);
  const [gate, setGate] = useState<GateRecord>({ key: '', status: 'blocked', error: null, access: null });

  const ask = useCallback(async (quiet: boolean) => {
    if (!accessToken || !consentAccepted) return;
    if (quiet && inFlight.current > 0) return;
    const targetKey = `${consentGeneration}:${accessToken}`;
    const sequence = ++requestSequence.current;
    if (!quiet) setGate({ key: targetKey, status: 'checking', error: null, access: null });
    inFlight.current += 1;
    try {
      const result = await getInviteStatus(accessToken);
      if (requestSequence.current === sequence && currentKeyRef.current === targetKey) {
        lastCheckedAt.current = Date.now();
        setGate({ key: targetKey, status: result.allowed ? 'allowed' : 'needs_invite', error: null, access: result });
        // Remembered for a phone with no signal (use-run.tsx).
        void saveAccessCache(accessToken, result);
      }
    } catch (error) {
      // A quiet look that fails changes nothing: the screens keep what they had.
      if (!quiet && requestSequence.current === sequence && currentKeyRef.current === targetKey) {
        setGate({ key: targetKey, status: 'error', error: message(error), access: null });
      }
    } finally {
      inFlight.current -= 1;
    }
  }, [accessToken, consentAccepted, consentGeneration]);

  const refresh = useCallback(() => ask(false), [ask]);
  const recheck = useCallback(() => ask(true), [ask]);

  useEffect(() => {
    if (!accessToken || !consentAccepted) {
      ++requestSequence.current;
      lastCheckedAt.current = null;
      setGate({ key: '', status: 'blocked', error: null, access: null });
    } else {
      void refresh();
    }
    return () => { ++requestSequence.current; };
  }, [accessToken, consentAccepted, consentGeneration, refresh]);

  const redeem = useCallback(async (code: string) => {
    if (!accessToken || !consentAccepted) throw new Error('Consent and sign-in are required.');
    const targetKey = `${consentGeneration}:${accessToken}`;
    const sequence = ++requestSequence.current;
    inFlight.current += 1;
    try {
      const result = await redeemInviteCode(accessToken, code);
      if (requestSequence.current !== sequence || currentKeyRef.current !== targetKey) {
        throw new Error('Session changed while verifying the invite. Sign in again.');
      }
      if (!result.allowed) {
        const refused = result.error || 'This invite code was not accepted.';
        setGate((previous) => ({ key: targetKey, status: 'needs_invite', error: refused, access: previous.key === targetKey ? previous.access : null }));
        throw new Error(refused);
      }
      lastCheckedAt.current = Date.now();
      setGate((previous) => ({ key: targetKey, status: 'allowed', error: null, access: { ...(previous.key === targetKey ? previous.access : null), ...result } }));
      void saveAccessCache(accessToken, result);
    } catch (error) {
      // Errors are displayed by the invite screen; access never becomes granted on failure.
      throw error;
    } finally {
      inFlight.current -= 1;
    }
  }, [accessToken, consentAccepted, consentGeneration]);

  const status: GateStatus = !accessToken || !consentAccepted ? 'blocked'
    : gate.key === key ? gate.status : 'checking';
  const error = gate.key === key ? gate.error : null;
  const access = gate.key === key ? gate.access : null;

  // Access can end while the app is open (a refund, a period that ran out, a pass taken
  // back): the server then refuses the next call, the API modules say so, and the status
  // is asked for again. It can also begin while the app is in the background (the person
  // paid on the website): coming back to the app looks again.
  const statusRef = useRef(status);
  statusRef.current = status;
  useEffect(() => {
    if (!accessToken || !consentAccepted) return;
    const stop = onNoAccess(() => { if (statusRef.current === 'allowed') void recheck(); });
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active' && shouldRecheck(statusRef.current, lastCheckedAt.current, Date.now())) void recheck();
    });
    return () => { stop(); subscription.remove(); };
  }, [accessToken, consentAccepted, recheck]);

  const value = useMemo(() => ({ status, error, access, refresh, recheck, redeem }), [status, error, access, refresh, recheck, redeem]);
  return <GateContext.Provider value={value}>{children}</GateContext.Provider>;
}

export function useAccessGate(): GateContextValue {
  const value = useContext(GateContext);
  if (!value) throw new Error('useAccessGate requires AccessGateProvider');
  return value;
}
