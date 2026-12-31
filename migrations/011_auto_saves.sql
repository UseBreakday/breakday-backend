-- Which vaults have an automatic saving, and when to look next. The contract holds the terms.
create table auto_saves (
  owner text not null,
  vault_id bigint not null,
  next_at bigint not null,
  primary key (owner, vault_id)
);
create index auto_saves_due on auto_saves (next_at);
