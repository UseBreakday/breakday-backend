-- Who paid, when it wasn't the owner. It is public on Stellar.
alter table events add column sender text;

-- A link that lets other people add to one vault. The contract decides whether they really can.
create table pots (
  owner text not null,
  vault_id bigint not null,
  owner_name_sealed text not null,
  show_progress boolean not null,
  token_sealed text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  primary key (owner, vault_id)
);

-- A name and message left with a payment. It only shows once Stellar confirms that payment, from that wallet.
create table notes (
  sender text not null,
  tx_hash text not null,
  name_sealed text not null,
  text_sealed text,
  created_at timestamptz not null default now(),
  primary key (sender, tx_hash)
);

-- The card that goes with a gift. The gift itself is on Stellar.
create table cards (
  giver text not null,
  gift_id bigint not null,
  from_name_sealed text not null,
  text_sealed text,
  occasion text not null,
  token_sealed text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  primary key (giver, gift_id)
);
