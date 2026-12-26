-- Everything here is a copy or an extra. The contract is the only truth about money.

create table owners (
  address text primary key,
  email_sealed text,
  email_verified_at timestamptz,
  email_token_hash text unique,
  email_token_expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table sessions (
  token_hash text primary key,
  address text not null,
  expires_at timestamptz not null
);
create index sessions_address on sessions (address);

-- A sign-in challenge works once. Its hash stays here until it would have expired anyway.
create table used_challenges (
  tx_hash text primary key,
  expires_at timestamptz not null
);

-- Ids count up from 0 for each owner, so a vault is always owner and id together.
create table vaults (
  owner text not null,
  id bigint not null,
  name text not null,
  kind bigint not null,
  target numeric(39, 0) not null,
  balance numeric(39, 0) not null,
  total_saved numeric(39, 0) not null,
  created_at bigint not null,
  open_at bigint not null,
  early_at bigint,
  closed boolean not null,
  primary key (owner, id)
);
create index vaults_open on vaults (open_at) where not closed;

create table events (
  id text primary key,
  owner text not null,
  vault_id bigint not null,
  type text not null,
  amount numeric(39, 0),
  at bigint not null,
  ledger bigint not null,
  tx_hash text not null
);
create index events_vault on events (owner, vault_id, id desc);

create table reader (
  one boolean primary key default true check (one),
  cursor text not null,
  last_ledger bigint not null,
  synced_at timestamptz not null,
  -- Set when the network no longer had events we needed. History before it may be incomplete.
  gap_before_ledger bigint
);

create table friends (
  id uuid primary key default gen_random_uuid(),
  owner text not null,
  vault_id bigint not null,
  first_name_sealed text not null,
  owner_name_sealed text,
  email_sealed text not null,
  email_hash text not null,
  token_sealed text not null,
  token_hash text not null unique,
  status text not null default 'invited' check (status in ('invited', 'accepted', 'declined', 'stopped')),
  removed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index friends_one_per_vault on friends (owner, vault_id) where removed_at is null;
create index friends_recent on friends (owner, created_at);

create table messages (
  id bigint generated always as identity primary key,
  friend_id uuid not null references friends (id) on delete cascade,
  owner text not null,
  vault_id bigint not null,
  text_sealed text not null,
  at timestamptz not null default now()
);
create index messages_vault on messages (owner, vault_id, id desc);

-- Emails to send. A row is written in the same transaction as what caused it.
create table outbox (
  id bigint generated always as identity primary key,
  once_key text not null unique,
  kind text not null,
  owner text not null,
  vault_id bigint,
  friend_id uuid references friends (id) on delete cascade,
  data jsonb not null default '{}',
  attempts int not null default 0,
  next_at timestamptz not null default now(),
  sent_at timestamptz,
  dropped_reason text
);
create index outbox_waiting on outbox (next_at) where sent_at is null and dropped_reason is null;
