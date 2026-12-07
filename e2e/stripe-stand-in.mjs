// The browser tests' second server: the real API and website with SUBSCRIPTIONS on,
// and the fake Stripe from server/test/stripe-fake.js in place of the real client.
// Nothing here reaches Stripe, and no production file knows any of this exists.
//
// Three test-only addresses stand in for Stripe's own pages and dashboard:
//   GET  /__stripe/checkout?session=<id>   "the person paid": completes the session and
//                                          sends the browser back to the success address.
//                                          No webhook is sent, as when one is late.
//   GET  /__stripe/portal?id=<id>          Stripe's portal: confirms a cancellation if that
//                                          is what it was opened for, then sends them back.
//   POST /__stripe/control                 what the owner (or Stripe) does behind the scenes:
//                                          { action: 'refund' | 'state', email }, or
//                                          { action: 'cancel-next-checkout' }: the next person
//                                          to reach checkout presses Back instead of paying
//
// Apple has a stand-in too (server/test/apple-fake.js, which signs with its own certificate
// chain), for an account that pays in the iPhone app. There is no phone in these tests:
//   POST /__apple/control                  { email, do: 'buy' | 'set' | 'renew' | 'refund' | 'state', ... }
//                                          changes the fake and posts the signed notice Apple
//                                          would send to /api/apple/notifications
import http from 'node:http';

export async function startSellingServer({ baseUrl, port }) {
  const { createApp } = await import('../server/src/app.js');
  const { loadConfig } = await import('../server/src/config.js');
  const { createDb } = await import('../server/src/db.js');
  const { loadRegistry } = await import('../server/src/entities/registry.js');
  const { TEST_STRIPE, createFakeStripe, signedEvent } = await import('../server/test/stripe-fake.js');
  const { TEST_APPLE, createFakeApple } = await import('../server/test/apple-fake.js');

  const loaded = loadConfig();
  // Made-up Stripe ids; `selling` is what the switch plus the four settings give in production.
  // The same for Apple: throwaway keys and the fake's own root certificate.
  const config = { ...loaded, subscriptions: true, stripe: TEST_STRIPE, selling: true, apple: TEST_APPLE, sellingInApp: true };
  const db = createDb(config.databaseUrl);
  const registry = await loadRegistry(db);
  const fake = createFakeStripe({
    checkoutUrl: (session) => `${baseUrl}/__stripe/checkout?session=${encodeURIComponent(session.id)}`,
    portalUrl: (portal) => `${baseUrl}/__stripe/portal?id=${encodeURIComponent(portal.id)}`,
  });
  const fakeApple = createFakeApple();
  // Posts a notice to this server's own address for them, as Apple would.
  async function sendAppleNotice(notice) {
    const res = await fetch(`${baseUrl}/api/apple/notifications`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: notice.body });
    return res.status;
  }
  // "Send a test notice from Apple": Apple answers at once and posts the TEST notice a moment later.
  const askForTestNotice = fakeApple.requestTestNotification;
  const apple = {
    ...fakeApple,
    async requestTestNotification(environment) {
      const answer = await askForTestNotice(environment);
      setTimeout(() => sendAppleNotice(fakeApple.notification('TEST', null, null, { environment })).catch(() => {}), 300);
      return answer;
    },
  };
  const handle = createApp({ db, config, registry, stripe: fake, apple });
  let eventsSent = 0;
  let cancelNextCheckout = false;
  // Which Apple subscription (original transaction id) an account's email bought.
  const appleBought = new Map();

  // What Apple, or the person in their iPhone's settings, does behind the scenes. Each
  // change is followed by the signed notice Apple would post.
  //   { email, do: 'buy', plan, trial }        a purchase in the app, signed in to that account
  //   { email, do: 'set', status, transaction, renewal, notice }   any change (see the fake's `set`)
  //   { email, do: 'renew' }                    the next period is paid for (or they subscribe again)
  //   { email, do: 'refund' }                   Apple gives the money back
  //   { email, do: 'state' }                    what the fake holds, and whether the account exists
  async function appleControl(body) {
    const email = String(body.email || '').toLowerCase();
    const [user] = await db.query('select id from users where lower(email) = $1', [email]);
    if (body.do === 'buy') {
      if (!user) throw new Error(`no account for ${email}`);
      const bought = fakeApple.buy({ token: user.id, plan: body.plan || 'monthly', trial: body.trial !== false, environment: body.environment || 'Production' });
      appleBought.set(email, bought.originalTransactionId);
      return { id: bought.originalTransactionId, notice: await sendAppleNotice(fakeApple.notification('SUBSCRIBED', 'INITIAL_BUY', bought.originalTransactionId)) };
    }
    const id = appleBought.get(email);
    if (!id) throw new Error(`no Apple subscription for ${email}`);
    if (body.do === 'state') {
      const held = fakeApple.state.subscriptions.get(id);
      return { account: Boolean(user), subscription: { id, status: held.status, autoRenewStatus: held.renewal.autoRenewStatus } };
    }
    if (body.do === 'set') {
      fakeApple.set(id, { status: body.status, transaction: body.transaction, renewal: body.renewal });
      return { notice: await sendAppleNotice(fakeApple.notification(body.notice || 'DID_CHANGE_RENEWAL_STATUS', null, id)) };
    }
    if (body.do === 'renew') {
      fakeApple.renew(id);
      return { notice: await sendAppleNotice(fakeApple.notification('DID_RENEW', null, id)) };
    }
    if (body.do === 'refund') {
      fakeApple.refund(id);
      return { notice: await sendAppleNotice(fakeApple.notification('REFUND', null, id)) };
    }
    throw new Error(`unknown Apple control action ${body.do}`);
  }

  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const redirect = (res, to) => {
    res.writeHead(302, { Location: to });
    res.end();
  };
  const readJson = async (req) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  };
  const planOf = (priceId) => Object.entries(TEST_STRIPE.prices).find(([, id]) => id === priceId)?.[0] || null;

  // Delivers a signed event to this server's own webhook, as Stripe would.
  async function sendEvent(type, object) {
    const { body, header } = signedEvent(TEST_STRIPE.webhookSecret, { type, object });
    const res = await fetch(`${baseUrl}/api/stripe/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
      body,
    });
    eventsSent += 1;
    return res.status;
  }

  async function control(body) {
    if (body.action === 'cancel-next-checkout') {
      cancelNextCheckout = true;
      return { ok: true };
    }
    const email = String(body.email || '').toLowerCase();
    const [user] = await db.query('select id, stripe_customer_id from users where lower(email) = $1', [email]);
    const customer = [...fake.state.customers.values()].find((c) => c.email === email) || null;
    const customerId = customer?.id || null;
    const subscriptions = [...fake.state.subscriptions.values()].filter((s) => s.customer === customerId);

    if (body.action === 'state') {
      return {
        account: Boolean(user),
        customer: Boolean(customer),
        customersDeleted: [...fake.state.customers.values()].filter((c) => c.deleted).map((c) => c.email),
        sessions: [...fake.state.sessions.values()]
          .filter((s) => s.customer === customerId)
          .map((s) => ({ status: s.status, plan: planOf(s.price), trialDays: s.trialDays })),
        subscriptions: subscriptions.map((s) => ({ id: s.id, status: s.status, cancel_at_period_end: s.cancel_at_period_end })),
        eventsSent,
      };
    }
    if (body.action === 'refund') {
      // The owner refunds the charge in Stripe's dashboard; Stripe tells the server.
      const subscription = subscriptions.at(-1);
      if (!subscription) throw new Error(`no subscription for ${email}`);
      const charge = fake.chargeFor(subscription.id);
      return { webhook: await sendEvent('charge.refunded', { id: charge, customer: customerId, refunded: true }) };
    }
    throw new Error(`unknown control action ${body.action}`);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, baseUrl);
      if (url.pathname === '/__stripe/checkout' && req.method === 'GET') {
        const session = fake.state.sessions.get(url.searchParams.get('session'));
        if (!session || session.status !== 'open') return json(res, 404, { error: 'That checkout session is not open.' });
        if (cancelNextCheckout) {
          cancelNextCheckout = false;
          return redirect(res, session.cancel_url);
        }
        fake.completeCheckout(session.id);
        return redirect(res, session.success_url);
      }
      if (url.pathname === '/__stripe/portal' && req.method === 'GET') {
        const portal = fake.state.portals.find((p) => p.id === url.searchParams.get('id'));
        if (!portal) return json(res, 404, { error: 'No such portal session.' });
        // The portal is set to cancel at the end of the billing period (docs/launch-checklist.md).
        if (portal.cancel) fake.setSubscription(portal.cancel, { cancel_at_period_end: true });
        return redirect(res, portal.return_url);
      }
      if (url.pathname === '/__stripe/control' && req.method === 'POST') {
        return json(res, 200, await control(await readJson(req)));
      }
      if (url.pathname === '/__apple/control' && req.method === 'POST') {
        return json(res, 200, await appleControl(await readJson(req)));
      }
      return await handle(req, res);
    } catch (error) {
      console.error('[e2e] stand-in failed', error);
      if (!res.headersSent) json(res, 500, { error: String(error?.message || error) });
      else res.end();
      return undefined;
    }
  });
  await new Promise((resolve) => server.listen(port, resolve));
  console.log(`VantraRun API (subscriptions on, fake Stripe) listening on ${baseUrl}`);
  return server;
}
