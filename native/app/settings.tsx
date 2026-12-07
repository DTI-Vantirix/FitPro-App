import React, { useState } from 'react';
import { useRouter } from 'expo-router';
import { Text } from 'react-native';
import { useSession } from '../src/auth/session';
import { DeleteAccount } from '../src/account/DeleteAccount';
import { SubscriptionPanel } from '../src/billing/ui/SubscriptionPanel';
import { Action, ErrorNotice, Heading, Notice, SectionHeading } from '../src/components/Ui';
import { heartRateMonitor } from '../src/run/runtime';
import { Brand, Gated, Note, Panel, Screen, styles } from '../src/run/ui/Screen';
import { useRun, useWaitingRuns } from '../src/run/use-run';

function Settings() {
  const router = useRouter();
  const { forgetSession } = useSession();
  const run = useRun();
  const waiting = useWaitingRuns();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unsent = waiting.pending + waiting.needsAttention;

  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      await heartRateMonitor.disconnect();
      await forgetSession();
      router.replace('/');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  }

  return <Screen>
    <Brand onBack={() => (router.canGoBack() ? router.back() : router.replace('/home'))} />
    <SectionHeading kicker="Settings" title="Your account" subtitle="Your pace zones, your social profile and friends, importing runs, signing out and deleting your account." />
    <ErrorNotice message={error} />
    {run && <Notice>A run is in progress. Finish or discard it before signing out or deleting your account.</Notice>}

    <Panel>
      <Heading>Pace zones</Heading>
      <Text style={styles.body}>Your five training zones, your max heart rate and your threshold pace.</Text>
      <Action label="Pace zones" icon="sliders" onPress={() => router.push('/zones')} secondary />
    </Panel>

    <Panel>
      <Heading>Social profile</Heading>
      <Text style={styles.body}>How friends find you and who sees what you post. Nothing is ever posted automatically.</Text>
      <Action label="Social profile" icon="at-sign" onPress={() => router.push('/social-profile')} secondary />
      <Action label="Friends" icon="users" onPress={() => router.push('/friends')} secondary />
    </Panel>

    {/* Shown only to someone who has a subscription. */}
    <SubscriptionPanel />

    <Panel>
      <Heading>Sign out</Heading>
      {unsent > 0 && <Text style={styles.body}>
        {unsent} run{unsent === 1 ? ' is' : 's are'} not on the server yet. {unsent === 1 ? 'It stays' : 'They stay'} on this phone and will be sent when you sign back in to this account.
      </Text>}
      <Action label="Sign out" onPress={() => { void signOut(); }} busy={busy} disabled={Boolean(run)} secondary />
    </Panel>

    <Panel>
      <Heading>Health import</Heading>
      <Text style={styles.body}>Automatic import from Apple Health and Health Connect is off, so a run recorded here and on your watch is not saved twice. You can still import a run by hand.</Text>
      <Action label="Import runs" icon="download" onPress={() => router.push('/activities')} secondary />
    </Panel>

    <Panel>
      <Heading>Delete account</Heading>
      {/* The password, the word DELETE and the clean-up of this phone: src/account/DeleteAccount.tsx. */}
      <DeleteAccount />
    </Panel>

    <Panel>
      <Heading>For developers</Heading>
      <Action label="Connection test" onPress={() => router.push('/spike')} variant="ghost" />
    </Panel>
    <Note>VantraRun uses no advertising or analytics software.</Note>
  </Screen>;
}

export default function SettingsScreen() {
  return <Gated setup={false}><Settings /></Gated>;
}
