create table chat_users (
 address text primary key references owners(address) on delete cascade,
 handle text unique not null check(handle ~ '^[a-z][a-z0-9_]{2,19}$'),
 photo text
);
create table chat_pairs (
 id bigint generated always as identity primary key,
 inviter text not null references chat_users on delete cascade,
 invited text not null references chat_users on delete cascade,
 state text not null default 'pending' check(state in ('pending','accepted','blocked')),
 blocker text,
 created timestamptz not null default now(),
 check(inviter <> invited)
);
create unique index chat_pair on chat_pairs(least(inviter,invited),greatest(inviter,invited));
create index chat_incoming on chat_pairs(invited);
create index chat_outgoing on chat_pairs(inviter);
create table chat_posts (
 id bigint generated always as identity primary key,
 pair bigint not null references chat_pairs on delete cascade,
 author text not null, sealed text not null, sent timestamptz not null default now(),
 seen boolean not null default false, reaction text
);
create index chat_thread on chat_posts(pair,id);
create table chat_reports (
 reporter text references chat_users on delete cascade,
 subject text references chat_users on delete cascade,
 evidence text not null, created timestamptz not null default now(),
 primary key(reporter,subject)
);
