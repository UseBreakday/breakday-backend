import type { Db } from './db.js';

/** Lines up reminders: once the day before, and once when the day comes. A vault that opened early gets none. */
export async function remind(db: Db, now = Math.floor(Date.now() / 1000)): Promise<void> {
  const add = (kind: string, from: number, to: number) => db.query(
    `insert into outbox (once_key, kind, owner, vault_id)
     select $1 || ':' || v.owner || ':' || v.id, $1, v.owner, v.id from vaults v join owners o on o.address = v.owner
     where not v.closed and o.email_verified_at is not null and v.open_at > $2 and v.open_at <= $3
     on conflict (once_key) do nothing`, [kind, from, to]);
  await add('owner_tomorrow', now + 3600, now + 86_400);
  await add('owner_today', now - 86_400, now);
}

/** Forgets what is no longer needed. */
export async function tidy(db: Db): Promise<void> {
  await db.query('delete from sessions where expires_at < now()');
  await db.query('delete from used_challenges where expires_at < now()');
  await db.query("delete from outbox where coalesce(sent_at, next_at) < now() - interval '30 days' and (sent_at is not null or dropped_reason is not null) and kind not in ('owner_tomorrow', 'owner_today')");
  await db.query("delete from friends where (removed_at is not null or status in ('declined')) and coalesce(removed_at, created_at) < now() - interval '30 days'");
}
