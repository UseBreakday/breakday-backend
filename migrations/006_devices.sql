-- Phones and browsers that asked for notifications. The address a push service gives out is private, so it is sealed.
create table devices (
  id bigserial primary key,
  owner text not null,
  endpoint_hash text not null unique,
  subscription_sealed text not null,
  created_at timestamptz not null default now()
);
create index devices_owner on devices (owner);

-- Notifications waiting to go. Kept apart from emails, because someone can want one and not the other.
create table pushes (
  id bigserial primary key,
  once_key text not null unique,
  owner text not null,
  vault_id bigint,
  kind text not null check (kind in ('tomorrow', 'today', 'plan', 'message', 'added', 'test')),
  data jsonb not null default '{}',
  attempts int not null default 0,
  next_at timestamptz not null default now(),
  sent_at timestamptz,
  dropped_reason text
);
create index pushes_waiting on pushes (next_at) where sent_at is null and dropped_reason is null;
