/** Deleting the account: the password, the word DELETE, and the clean-up of what this
 * phone holds. One component, shown in Settings and on the paywall, so someone who has
 * not paid can delete their account too.
 *
 * A subscription bought in the app is not cancelled by deleting the account, and cannot
 * be: only the person can cancel it, with Apple. So it is said here before the password
 * is asked for, with the way to Apple's own screen, and once more on the sign-in screen
 * after the account is gone. */
import React, { useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import { Text } from 'react-native';
import { useSession } from '../auth/session';
import { DELETE_WARNING, appleStillBilled } from '../billing/paywall-model';
import { useBilling } from '../billing/use-billing';
import { Action, ErrorNotice, Field, Notice } from '../components/Ui';
import { deleteAccount, fetchMe } from '../run/api';
import { deviceCache, runCheckpoint, runStore } from '../run/device/run-files';
import { removeOwnerRuns } from '../run/queue';
import { heartRateMonitor, setRunAuth } from '../run/runtime';
import { useRun, useRunAccount } from '../run/use-run';
import { type } from '../typography';
import { noteStillBilled } from './deleted-notice';

export function DeleteAccount() {
  const router = useRouter();
  const { accessToken, forgetSession } = useSession();
  const account = useRunAccount();
  const run = useRun();
  const billing = useBilling();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const stillBilled = appleStillBilled({ status: billing.status, owned: billing.owned });

  // The newest answer, when the person is about to decide.
  const { reload } = billing;
  useEffect(() => { if (deleting) void reload(); }, [deleting, reload]);

  async function removeAccount() {
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    // Whose files to clear from this phone. Someone without access has no run account
    // loaded, so the server is asked who they are before the account is gone.
    let ownerId = account.ownerId;
    let billed = false;
    try {
      if (!ownerId) ownerId = (await fetchMe(accessToken)).id;
      // The server goes first: if it refuses (wrong password, no connection) nothing here is touched.
      billed = (await deleteAccount(accessToken, password)).appleSubscription;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
      return;
    }
    try {
      await removeOwnerRuns(runStore, ownerId);
      await runCheckpoint.clear(ownerId);
      await deviceCache.remove(`account-${ownerId}`);
      await deviceCache.remove(`routes-${ownerId}`);
      await heartRateMonitor.disconnect();
    } catch {
      // The account is gone; anything left on the phone belongs to no one and is never uploaded.
    }
    if (billed || stillBilled) noteStillBilled();
    setRunAuth(null);
    await forgetSession().catch(() => {});
    router.replace('/');
  }

  return <>
    <ErrorNotice message={error} />
    <Text style={type.body}>Permanently deletes your VantraRun account and every run, route, zone and post it owns, on the server and on this phone. This cannot be undone.</Text>
    {!deleting
      ? <Action label="Delete my account…" onPress={() => { setDeleting(true); setError(null); }} disabled={Boolean(run)} variant="danger" />
      : <>
        {stillBilled && <>
          <Notice>{DELETE_WARNING}</Notice>
          <Action label="Manage subscription" onPress={() => { void billing.store.manage().catch(() => {}); }} secondary />
        </>}
        <Field label="Your password" value={password} onChangeText={setPassword} secure />
        <Field label='Type "DELETE" to confirm' value={confirm} onChangeText={setConfirm} />
        <Action label="Delete my account permanently" onPress={() => { void removeAccount(); }} busy={busy} variant="danger"
          disabled={Boolean(run) || !password || confirm.trim().toUpperCase() !== 'DELETE'} />
        <Action label="Cancel" onPress={() => { setDeleting(false); setPassword(''); setConfirm(''); }} secondary />
      </>}
  </>;
}
