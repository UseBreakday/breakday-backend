create table chat_media (
 post bigint primary key references chat_posts on delete cascade,
 mime text not null, payload text not null
);
create index chat_author_time on chat_posts(author,sent);
create table chat_calls (
 pair bigint primary key references chat_pairs on delete cascade,
 id bigint generated always as identity unique,
 invitation bigint references chat_posts on delete set null, caller text not null, video boolean not null, offer text not null, answer text,
 expires timestamptz not null
);
create index chat_expiry on chat_calls(expires);
alter table chat_posts add column reply_to bigint references chat_posts on delete set null;
alter table chat_posts add column client_id uuid;
create unique index chat_once on chat_posts(pair,author,client_id);
