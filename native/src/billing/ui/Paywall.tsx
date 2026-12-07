/** The paywall: what a signed-in person without access sees when the server sells
 * subscriptions. Apple's purchase (the two plans, at Apple's prices), Restore purchases,
 * the website on the US storefront, the invite code, and always: sign out and delete
 * account. What may be shown and every sentence come from paywall-model.ts. */
import React, { useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useAccessGate } from '../../access/access-gate';
import { DeleteAccount } from '../../account/DeleteAccount';
import { useSession } from '../../auth/session';
import { Action, AuthHero, Card, ErrorNotice, Field, Notice, Screen } from '../../components/Ui';
import { WEB_URL } from '../../config';
import { fetchMe } from '../../run/api';
import { colors } from '../../theme';
import { type } from '../../typography';
import { getPortalUrl } from '../api';
import { STORE_DOWN, paywallModel } from '../paywall-model';
import type { Plan } from '../store';
import { useBilling } from '../use-billing';

const hostOf = (url: string) => url.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '');
const open = (url: string) => { void Linking.openURL(url).catch(() => {}); };

export function Paywall() {
  const router = useRouter();
  const { accessToken, forgetSession, sessionError } = useSession();
  const { access, error: accessError, redeem, recheck } = useAccessGate();
  const billing = useBilling();
  const [plan, setPlan] = useState<Plan>('annual');
  const [showCode, setShowCode] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');

  useEffect(() => {
    let live = true;
    if (accessToken) void fetchMe(accessToken).then((me) => { if (live) setEmail(me.email); }).catch(() => {});
    return () => { live = false; };
  }, [accessToken]);

  const model = paywallModel({
    status: billing.status, access, plans: billing.plans, eligible: billing.eligible, storefront: billing.storefront,
    platform: Platform.OS, webHost: hostOf(WEB_URL), storeFailed: billing.storeFailed,
  });
  const selected = model.choices.some((choice) => choice.plan === plan) ? plan : model.choices[0]?.plan ?? plan;
  const working = busy || billing.busy;

  async function attempt(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const redeemCode = () => attempt(async () => {
    await redeem(code);
    setCode('');
    router.replace('/home');
  });
  const signOut = () => attempt(async () => {
    await forgetSession();
    router.replace('/');
  });
  const updateCard = () => attempt(async () => {
    if (!accessToken) return;
    await Linking.openURL(await getPortalUrl(accessToken));
  });
  const tryAgain = () => attempt(async () => {
    await billing.reload();
    await recheck();
  });

  const footer = <>
    <View style={styles.rule} />
    {showCode
      ? <Card>
        <Field label="Invite code" value={code} onChangeText={setCode} />
        <Action label="Redeem invite and continue" onPress={() => { void redeemCode(); }} busy={working} disabled={!code.trim()} />
      </Card>
      : <Action label="I have an invite code" onPress={() => setShowCode(true)} variant="ghost" />}
    {!!email && <Text style={[type.small, styles.center]}>{email}</Text>}
    <Action label="Sign out" onPress={() => { void signOut(); }} busy={working} secondary />
    {showDelete
      ? <Card><DeleteAccount /></Card>
      : <Action label="Delete account" onPress={() => setShowDelete(true)} variant="ghost" />}
  </>;

  const notices = <>
    <ErrorNotice message={error ?? accessError ?? sessionError} />
    {!!billing.message && <Notice>{billing.message}</Notice>}
  </>;

  // A payment failed and the allowance ran out: it is put right where it was made.
  if (model.state === 'stripe_payment_failed' || model.state === 'apple_payment_failed') {
    return <Screen>
      <AuthHero title={model.heading} subtitle={model.lead} />
      {notices}
      <Action label={model.action ?? ''} busy={working}
        onPress={() => { if (model.state === 'apple_payment_failed') void billing.store.manage().catch(() => {}); else void updateCard(); }} />
      <Action label="Check again" onPress={() => { void tryAgain(); }} busy={working} variant="ghost" />
      {model.showRestore && <Action label="Restore purchases" onPress={() => { void billing.restore(); }} busy={working} secondary />}
      {footer}
    </Screen>;
  }

  return <Screen>
    <AuthHero title={model.heading || 'Subscribe to VantraRun'} subtitle={model.lead} />
    {notices}

    {model.storeDown && <>
      <Notice>{STORE_DOWN}</Notice>
      <Action label="Try again" onPress={() => { void tryAgain(); }} busy={working} secondary />
    </>}

    {model.showApple && <>
      {model.choices.map((choice) => (
        <Pressable key={choice.plan} accessibilityRole="radio" accessibilityState={{ selected: choice.plan === selected }} onPress={() => setPlan(choice.plan)}>
          <Card selected={choice.plan === selected} style={styles.choice}>
            <Text style={type.bodyStrong}>{choice.title}</Text>
            <Text style={type.body}>{choice.line}</Text>
          </Card>
        </Pressable>
      ))}
      <Text style={[type.bodyStrong, styles.price]}>{model.priceLine(selected)}</Text>
      {model.terms(selected).map((line) => <Text key={line} style={[type.small, styles.term]}>{line}</Text>)}
      <Action label={billing.busy ? 'Opening the App Store…' : 'Subscribe'} onPress={() => { void billing.buy(selected); }} busy={working} />
      <Action label="Restore purchases" onPress={() => { void billing.restore(); }} busy={working} secondary />
    </>}

    {model.showWebsite && <>
      <Action label="Subscribe on the website" onPress={() => open(WEB_URL)} secondary={model.showApple} />
      {!!model.websiteLine && <Text style={[type.small, styles.term]}>{model.websiteLine}</Text>}
    </>}

    {(model.showApple || model.showWebsite) && <Text style={[type.small, styles.term]}>
      By subscribing you agree to the{' '}
      <Text style={styles.link} accessibilityRole="link" onPress={() => open(`${WEB_URL}/terms`)}>Terms of use</Text>
      {' '}and the{' '}
      <Text style={styles.link} accessibilityRole="link" onPress={() => open(`${WEB_URL}/privacy`)}>Privacy policy</Text>.
    </Text>}

    {/* Always there on an iPhone, also when nothing can be bought on this screen. */}
    {model.showRestore && !model.showApple && <Action label="Restore purchases" onPress={() => { void billing.restore(); }} busy={working} secondary />}

    {/* Someone back from paying on the website gets in when the app comes to the front; this is the same look, by hand. */}
    {model.showWebsite && <Action label="Check access again" onPress={() => { void tryAgain(); }} busy={working} variant="ghost" />}
    {footer}
  </Screen>;
}

const styles = StyleSheet.create({
  choice: { marginBottom: 10, gap: 2 },
  price: { marginTop: 8, marginBottom: 6 },
  term: { marginBottom: 8 },
  center: { textAlign: 'center', marginTop: 10, marginBottom: 4 },
  rule: { height: 1, backgroundColor: colors.panelBorder, marginVertical: 16 },
  link: { color: colors.accent, textDecorationLine: 'underline' },
});
