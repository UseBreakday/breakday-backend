-- A plan only reminds. It can never move money: the person approves each deposit in their wallet.
create table plans (
  owner text not null,
  vault_id bigint not null,
  amount numeric(39, 0) not null,
  -- Added each time, for challenges that grow.
  step numeric(39, 0) not null default 0,
  every text not null check (every in ('day', 'week', '2weeks', 'month', 'days')),
  gap int not null default 1 check (gap between 1 and 90),
  starts date not null,
  paused boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (owner, vault_id)
);

-- Why a deposit was made. It only counts once the same transaction shows up in the contract's events.
create table skips (
  owner text not null,
  tx_hash text not null,
  category text not null check (category in ('food', 'shopping', 'transport', 'fun', 'subscriptions', 'other')),
  created_at timestamptz not null default now(),
  primary key (owner, tx_hash)
);
