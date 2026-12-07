/** The Subscription panel in Settings: the plan, where it stands, and the way to manage
 * it where it was bought. Renders nothing for someone with no subscription. The wording
 * comes from subscription-model.ts. */
import React, { useState } from 'react';
import { Linking, Platform, Text } from 'react-native';
import { useSession } from '../../auth/session';
import { Action, Card, ErrorNotice, Heading, Notice } from '../../components/Ui';
import { type } from '../../typography';
import { getPortalUrl } from '../api';
import { subscriptionModel } from '../subscription-model';
import { useBilling } from '../use-billing';

export function SubscriptionPanel() {
  const { accessToken } = useSession();
  const billing = useBilling();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = subscriptionModel({ status: billing.status, plans: billing.plans, platform: Platform.OS });
  if (!model) return null;

  async function manage() {
    if (!model || !accessToken) return;
    setBusy(true);
    setError(null);
    try {
      // Apple's own sheet for a subscription bought here; for one bought on the website,
      // Stripe's pages in the browser (the card, invoices and cancelling are there).
      if (model.action === 'apple') await billing.store.manage();
      else await Linking.openURL(await getPortalUrl(accessToken));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return <Card>
    <Heading>Subscription</Heading>
    <Text style={type.bodyStrong}>{model.planLine}</Text>
    <Text style={type.body}>{model.dateLine}</Text>
    <Text style={type.body}>{model.note}</Text>
    {!!model.duplicate && <Notice>{model.duplicate}</Notice>}
    <ErrorNotice message={error} />
    {model.action && <Action label="Manage subscription" onPress={() => { void manage(); }} busy={busy} secondary />}
  </Card>;
}
