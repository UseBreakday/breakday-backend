import type { Db } from './db.js';
import { queue } from './outbox.js';
import { nudge } from './push.js';
import { dayIn, isDue, type Every } from './schedule.js';
import type { Secrets } from './secrets.js';
import type { Settings } from './settings.js';

/** Lines up reminders: once the day before, and once when the day comes. A vault that opened early gets none. */
export async function remind(db: Db, now = Math.floor(Date.now() / 1000)): Promise<void> {
  const add = (kind: string, from: number, to: number) => db.query(
    `insert into outbox (once_key, kind, owner, vault_id)
     select $1 || ':' || v.owner || ':' || v.id, $1, v.owner, v.id from vaults v join owners o on o.address = v.owner
     where not v.closed and o.email_verified_at is not null and v.open_at > $2 and v.open_at <= $3
     on conflict (once_key) do nothing`, [kind, from, to]);
  await add('owner_tomorrow', now + 3600, now + 86_400);
  await add('owner_today', now - 86_400, now);
  const tap = (kind: string, from: number, to: number) => db.query(
    `insert into pushes (once_key, kind, owner, vault_id)
     select $1 || ':' || v.owner || ':' || v.id, $1, v.owner, v.id from vaults v
     where not v.closed and exists (select 1 from devices d where d.owner = v.owner) and v.open_at > $2 and v.open_at <= $3
     on conflict (once_key) do nothing`, [kind, from, to]);
  await tap('tomorrow', now + 3600, now + 86_400);
  await tap('today', now - 86_400, now);
}

const MORNING = 9;
/** Lines up one reminder for each saving plan that is due today, from nine in the morning where the person is. */
export async function remindPlans(db: Db, secrets: Secrets, now = Date.now()): Promise<void> {
  const { rows } = await db.query<{ owner: string; vault_id: string; every: Every; gap: number; starts: string; settings_sealed: string | null; mailed: boolean }>(
    "select o.email_verified_at is not null as mailed, p.owner, p.vault_id, p.every, p.gap, to_char(p.starts, 'YYYY-MM-DD') as starts, o.settings_sealed from plans p left join owners o on o.address = p.owner join vaults v on v.owner = p.owner and v.id = p.vault_id where not p.paused and not v.closed and (o.email_verified_at is not null or exists (select 1 from devices d where d.owner = p.owner)) and p.starts <= $1::date + 1", [new Date(now)]);
  for (const p of rows) {
    const zone = p.settings_sealed ? (JSON.parse(secrets.open(p.settings_sealed)) as Settings).timezone : 'UTC', day = dayIn(zone, now);
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(now));
    if (hour < MORNING || !isDue(p, day)) continue;
    await nudge(db, { once: `plan:${p.owner}:${p.vault_id}:${day}`, kind: 'plan', owner: p.owner, vaultId: Number(p.vault_id), data: { day } });
    if (p.mailed) await queue(db, { once: `plan:${p.owner}:${p.vault_id}:${day}`, kind: 'owner_plan', owner: p.owner, vaultId: Number(p.vault_id), data: { day } });
  }
}

/** Forgets what is no longer needed. */
export async function tidy(db: Db): Promise<void> {
  await db.query('delete from sessions where expires_at < now()');
  await db.query('delete from used_challenges where expires_at < now()');
  await db.query("delete from outbox where coalesce(sent_at, next_at) < now() - interval '30 days' and (sent_at is not null or dropped_reason is not null) and kind not in ('owner_tomorrow', 'owner_today')");
  await db.query("delete from pushes where coalesce(sent_at, next_at) < now() - interval '30 days' and kind not in ('tomorrow', 'today')");
  await db.query('delete from plans p using vaults v where v.owner = p.owner and v.id = p.vault_id and v.closed');
  await db.query("delete from friends where (removed_at is not null or status in ('declined')) and coalesce(removed_at, created_at) < now() - interval '30 days'");
}
