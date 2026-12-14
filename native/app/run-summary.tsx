import React, { useCallback, useEffect, useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';
import { useSession } from '../src/auth/session';
import { Action, ErrorNotice, Heading, Label, StatRow } from '../src/components/Ui';
import { fetchRunDetail } from '../src/run/api';
import { detailFromSummary, type RunDetail } from '../src/run/detail';
import { runStore } from '../src/run/device/run-files';
import { formatDuration, formatMiles } from '../src/run/format';
import { retryRun, type StoredRun } from '../src/run/queue';
import { flushRuns } from '../src/run/runtime';
import { SummaryMap } from '../src/run/ui/RunMap';
import { Brand, Gated, Loading, Note, Panel, Screen, styles as shared } from '../src/run/ui/Screen';
import { useRunAccount, useWaitingRuns } from '../src/run/use-run';
import { formatPace } from '../src/run/zones';
import { display, stat } from '../src/typography';

/** What is on screen: the run, the copy kept on this phone when there is one (it knows
 * whether the run has reached the server yet), and the server's id for it once known. */
type Shown = { detail: RunDetail; stored: StoredRun | null; serverId: string | null };

const bpm = (value: number | null) => (value == null ? '–' : String(value));

/** One run's summary. Opened with `id` (the id the phone gave a run it still holds) straight
 * after a run and from the list on Home, or with `run` (the server's id) for a run that is
 * no longer on this phone: then it is read from VantraRun, the signed-in runner's own runs
 * only. `past` marks a run opened from the list rather than one that has just ended. */
function RunSummary() {
  const router = useRouter();
  const { id, run: serverRunId, past } = useLocalSearchParams<{ id?: string; run?: string; past?: string }>();
  const { accessToken } = useSession();
  const account = useRunAccount();
  const waiting = useWaitingRuns();
  const [shown, setShown] = useState<Shown | null | 'missing'>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const localId = typeof id === 'string' && id ? id : null;
  const remoteId = typeof serverRunId === 'string' && serverRunId ? serverRunId : null;
  const fromHistory = past === '1' || !localId;

  const load = useCallback(async () => {
    setError(null);
    try {
      if (localId) {
        const stored = await runStore.read(localId);
        // A run is only ever shown to the account that recorded it.
        if (stored && stored.ownerId === account.ownerId) {
          setShown({ detail: detailFromSummary(stored.summary), stored, serverId: stored.status === 'uploaded' ? stored.serverRunId : null });
          return;
        }
      }
      if (remoteId && accessToken && account.ownerId) {
        const found = await fetchRunDetail(accessToken, account.ownerId, remoteId);
        setShown(found ? { detail: found.detail, stored: null, serverId: found.serverId } : 'missing');
        return;
      }
      setShown('missing');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      // A run already on screen stays there; a failed refresh does not take it away.
      setShown((current) => (current && current !== 'missing' ? current : 'missing'));
    }
  }, [localId, remoteId, accessToken, account.ownerId]);

  useEffect(() => { void load(); }, [load, waiting]);

  async function sendNow() {
    if (!localId) return;
    setBusy(true);
    await retryRun(runStore, localId).catch(() => {});
    await flushRuns();
    await load();
    setBusy(false);
  }

  const done = () => (fromHistory && router.canGoBack() ? router.back() : router.replace('/home'));

  if (shown === null) return <Loading />;
  if (shown === 'missing') {
    return <Screen>
      <Brand nav={false} />
      <ErrorNotice message={error} />
      <Text style={shared.body}>{error
        ? 'That run could not be loaded.'
        : remoteId && !localId ? 'That run is not on VantraRun any more.' : 'That run is not on this phone.'}</Text>
      {!!error && <Action label="Try again" secondary onPress={() => { setShown(null); void load(); }} />}
      <Action label={fromHistory && router.canGoBack() ? 'Back' : 'Home'} onPress={done} />
    </Screen>;
  }

  const { detail: s, stored, serverId } = shown;
  const status = stored ? stored.status : 'uploaded';
  const hasMap = s.points.length >= 2;
  const when = s.startedAt ? new Date(s.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : null;
  const paceRange = s.zone.fast_sec != null && s.zone.slow_sec != null ? ` ${formatPace(s.zone.fast_sec)}–${formatPace(s.zone.slow_sec)} /mi` : '';
  return <Screen>
    <Brand nav={false} />
    <View style={styles.hero}>
      <Label>{fromHistory ? (when ? `Run · ${when}` : 'Run') : `Run complete${when ? ` · ${when}` : ''}`}</Label>
      <Heading size={22}>{s.routeName}</Heading>
      <View style={styles.distance}>
        <Text style={display(104)}>{formatMiles(s.distanceMi)}</Text>
        <Label style={styles.distanceUnit}>mi</Label>
      </View>
    </View>

    <StatRow boxed size={26} items={[
      { label: 'Time', value: formatDuration(s.durationSec) },
      { label: 'Avg pace', value: formatPace(s.avgPaceSec), unit: '/mi' },
      { label: 'Pace in zone', value: s.paceInZonePct != null ? `${s.paceInZonePct}%` : '–', highlight: s.paceInZonePct != null },
    ]} />

    {/* Only a run whose climb was measured has this; a run without it shows nothing rather than a zero. */}
    {s.elevationGainFt != null && <Panel>
      <Heading size={16}>Elevation</Heading>
      <StatRow items={[
        { label: 'Elevation gain', value: String(Math.round(s.elevationGainFt)), unit: 'ft' },
        { label: 'Elevation loss', value: s.elevationLossFt != null ? String(Math.round(s.elevationLossFt)) : '–', unit: 'ft' },
      ]} />
    </Panel>}

    <Panel>
      <Heading size={16}>Heart rate</Heading>
      {s.hr ? <StatRow items={[
        { label: 'Max', value: bpm(s.hr.max), unit: 'bpm' },
        { label: 'Min', value: bpm(s.hr.min), unit: 'bpm' },
        { label: 'Avg', value: bpm(s.hr.avg), unit: 'bpm' },
      ]} /> : <Text style={shared.body}>{stored ? 'No heart-rate sensor was connected for this run.' : 'No heart rate was saved with this run.'}</Text>}
    </Panel>

    <Panel>
      <Heading size={16}>{s.zone.name ? `Time in zone · ${s.zone.name}` : 'Time in zone'}</Heading>
      <Text style={shared.body}>
        Pace{paceRange}: {s.paceInZonePct != null ? `${s.paceInZonePct}% of the run` : 'not measured'}
      </Text>
      <Text style={shared.body}>
        {s.zone.hrMin != null && s.zone.hrMax != null ? `Heart rate ${s.zone.hrMin}–${s.zone.hrMax} bpm: ` : 'Heart rate: '}
        {s.hrInZonePct != null ? `${s.hrInZonePct}% of the time with a reading` : 'not measured'}
      </Text>
    </Panel>

    <Panel>
      <Heading size={16}>Mile splits</Heading>
      {s.splits.length === 0
        ? <Text style={shared.body}>{stored || s.distanceMi < 1 ? 'No full mile completed.' : 'No mile splits were saved with this run.'}</Text>
        : s.splits.map((split) => <View key={split.mile} style={shared.row}>
            <Text style={shared.body}>Mile {split.mile}</Text>
            <Text style={styles.split}>{formatPace(split.pace_sec)}</Text>
          </View>)}
    </Panel>

    {hasMap && <SummaryMap track={s.points} distanceMi={s.distanceMi} />}

    <Panel>
      <Heading size={16}>Saving</Heading>
      <ErrorNotice message={error} />
      {status === 'uploaded' && <Text style={shared.body}>Saved to VantraRun. It is on the website too.</Text>}
      {stored && status === 'pending' && <>
        <Text style={shared.body}>Waiting for a connection. The run is safe on this phone and is sent automatically.</Text>
        {!!stored.lastError && <Text style={shared.note}>Last try: {stored.lastError}</Text>}
        <Action label="Try sending now" onPress={() => { void sendNow(); }} busy={busy} secondary />
      </>}
      {stored && status === 'needs_attention' && <>
        <Text style={shared.body}>The server did not accept this run. It is still on this phone.</Text>
        <ErrorNotice message={stored.lastError} />
        <Action label="Try again" onPress={() => { void sendNow(); }} busy={busy} secondary />
      </>}
      {status === 'local_only' && <Text style={shared.body}>Too short to save to VantraRun (under 0.01 mi). It is kept on this phone only.</Text>}
    </Panel>

    {/* Only a run the server has can be posted: the post is made from the server's copy. */}
    {status === 'uploaded' && <Action label="Share to feed" icon="share-2" secondary
      onPress={() => router.push({ pathname: '/share-run', params: { ...(serverId ? { run: serverId } : {}), ...(s.externalId ? { ext: s.externalId } : {}) } })} />}
    <Action label="Done" onPress={done} />
    <Note>{status === 'uploaded'
      ? 'Nothing is posted unless you share it, and you choose who sees it: only you, your friends or everyone on VantraRun.'
      : 'You can share this run to the feed once it is saved to VantraRun.'}</Note>
  </Screen>;
}

const styles = StyleSheet.create({
  hero: { gap: 8, marginBottom: 18, paddingHorizontal: 4 },
  distance: { flexDirection: 'row', alignItems: 'baseline', gap: 8, marginTop: 6 },
  distanceUnit: { fontSize: 13 },
  split: { ...stat(20) },
});

export default function RunSummaryScreen() {
  return <Gated setup={false}><RunSummary /></Gated>;
}
