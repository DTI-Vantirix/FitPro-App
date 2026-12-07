// Deleting an account that may have a Stripe customer.
//
// Nobody is billed after their account is gone: the customer is deleted at Stripe first,
// which cancels its subscriptions at once, and only then the account. If Stripe cannot
// do it (unreachable, or the keys have been taken out), the account stays so the person
// can try again; deleting it would leave a subscription nobody can reach.
import { accountKey, serialised } from './queue.js';
import { StripeError } from './stripe.js';

/**
 * Deletes the user and, first, their Stripe customer. Throws StripeError when Stripe
 * could not be told; the account is then untouched.
 *
 * `user` only says who: the customer id is read again here, under the row's lock, because
 * the copy a request read when it was authenticated can be out of date (checkout in
 * another tab may have made a customer since). That lock is released before Stripe is
 * called. Checkout for the same account waits in the same queue, so within this process
 * no customer can appear in between; across processes the delete below only goes through
 * if the customer id is still the one that was dealt with, and otherwise starts again.
 *
 * A subscription bought in the iPhone app is different: only the person can cancel it, in
 * their Apple account, and Apple has no call for us to do it. So Apple is not called
 * here and cannot stop a deletion. The account and its rows go at once, and the answer
 * says (`appleSubscription`) whether an Apple subscription was still running, so the
 * screens can tell the person to cancel it with Apple.
 */
export function deleteAccount({ db, stripe, config, user }) {
  return serialised(accountKey(user.id), async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const found = await db.tx((tx) => tx.query('select stripe_customer_id from users where id = $1 for update', [user.id]));
      if (!found.length) return { appleSubscription: false }; // already gone
      const customerId = found[0].stripe_customer_id || null;

      if (customerId) {
        if (!config.stripe?.ready) throw new StripeError(503, 'Stripe is not set up on this server.');
        // A checkout page still open in some tab must not take a payment for an account that is going.
        for (const open of await stripe.listOpenCheckoutSessions(customerId)) {
          try {
            await stripe.expireCheckoutSession(open.id);
          } catch (error) {
            // "No longer open" (it was paid or expired a moment ago) is fine: deleting the
            // customer below cancels whatever it started. Anything else stops the deletion.
            if (!(error instanceof StripeError) || error.status < 400 || error.status >= 500) throw error;
          }
        }
        await stripe.deleteCustomer(customerId);
      }

      let removed;
      let appleSubscription = false;
      try {
        // Read just before the row goes (its entitlements go with it).
        const running = await db.query(
          `select id from entitlements where user_id = $1 and source = 'apple' and status in ('trial', 'active', 'grace') limit 1`,
          [user.id]
        );
        appleSubscription = running.length > 0;
        removed = await db.query(
          'delete from users where id = $1 and stripe_customer_id is not distinct from $2 returning id',
          [user.id, customerId]
        );
      } catch (error) {
        // The customer is gone at Stripe but the account is not: forget the dead id, or the
        // person could neither subscribe again nor delete (both would ask Stripe about it).
        if (customerId) {
          await db
            .query('update users set stripe_customer_id = null, updated_date = now() where id = $1 and stripe_customer_id = $2 returning id', [user.id, customerId])
            .catch(() => {});
        }
        throw error;
      }
      if (removed.length) return { appleSubscription };
      // The customer id changed while Stripe was being called (another server made one): go round again.
    }
    throw new StripeError(409, 'The account kept changing while it was being deleted.');
  });
}
