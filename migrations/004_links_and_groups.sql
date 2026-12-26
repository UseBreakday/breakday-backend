-- A friend can be invited with a link, and only gives an email if they want alerts.
alter table friends alter column email_sealed drop not null;
alter table friends alter column email_hash drop not null;
-- What the owner lets this friend see. Off unless they choose it.
alter table friends add column share_progress boolean not null default false;
alter table friends add column share_amount boolean not null default false;

-- Everyone in a group keeps their own vault. A group never holds money.
create table groups (
  id uuid primary key default gen_random_uuid(),
  owner text not null,
  name_sealed text not null,
  cover smallint not null,
  target numeric(39, 0) not null,
  deadline date not null,
  token_sealed text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now()
);
create table members (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references groups (id) on delete cascade,
  address text not null,
  name_sealed text not null,
  vault_id bigint not null,
  show_amount boolean not null default false,
  joined_at timestamptz not null default now(),
  unique (group_id, address)
);
create index members_address on members (address);
create table reactions (
  id bigint generated always as identity primary key,
  group_id uuid not null references groups (id) on delete cascade,
  from_member uuid not null references members (id) on delete cascade,
  to_member uuid not null references members (id) on delete cascade,
  kind text not null check (kind in ('clap', 'fire', 'heart', 'star')),
  at timestamptz not null default now()
);
create index reactions_group on reactions (group_id, id desc);
-- The first time a group passed each quarter of its goal.
create table milestones (
  group_id uuid not null references groups (id) on delete cascade,
  percent smallint not null,
  at timestamptz not null default now(),
  primary key (group_id, percent)
);
