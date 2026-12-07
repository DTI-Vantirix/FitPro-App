-- Subscriptions bought in the iPhone app (Apple). Nothing about a payment is stored
-- beyond Apple's original transaction id (entitlements.external_id), which of Apple's
-- two environments it belongs to, and the ids of notices already handled.

-- 'Production' or 'Sandbox'. Every apple row says which: a sandbox (test) purchase
-- opens an account only where the server allows it (APPLE_SANDBOX_EMAILS).
alter table entitlements add column environment text check (environment in ('Production', 'Sandbox'));
alter table entitlements add constraint entitlements_apple_has_environment check (source <> 'apple' or environment is not null);

-- App Store Server Notifications already handled, so a repeat delivery changes nothing.
-- `id` is Apple's notificationUUID. Rows older than 30 days are removed as new ones
-- arrive (Apple stops retrying after about six days).
create table apple_notifications (
  id          text primary key,
  type        text not null,
  subtype     text,
  environment text,
  received_at timestamptz not null default now()
);
create index apple_notifications_received_idx on apple_notifications (received_at);
