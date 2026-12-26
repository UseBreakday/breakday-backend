-- Preferences are private, so they are sealed like names and emails.
alter table owners add column settings_sealed text;

-- One row: the newest exchange rates, kept so a failed update never leaves people without any.
create table rates (
  one boolean primary key default true check (one),
  per_usd jsonb not null,
  source_at timestamptz not null,
  fetched_at timestamptz not null
);

create index events_owner on events (owner, id);
