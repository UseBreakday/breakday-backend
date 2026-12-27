import type { Db } from './db.js';

export async function metrics(db: Db) {
  const { rows } = await db.query(`
    select count(*)::int as enrolled,
      count(*) filter(where vaults>0)::int as active,
      count(*) filter(where vaults>1)::int as repeat,
      count(*) filter(where topped)::int as topped,
      count(*) filter(where finished)::int as finished,
      count(*) filter(where asked)::int as asked,
      count(*) filter(where cancelled)::int as cancelled,
      count(*) filter(where invited)::int as invited,
      count(*) filter(where invited_by is not null and vaults>0)::int as referred,
      count(rating)::int as responses,
      case when count(rating)>=5 then round(avg(rating),1)::float end as rating,
      (select extract(epoch from synced_at)::bigint::float from reader) as synced,
      exists(select 1 from reader where gap_before_ledger is not null) as gap
    from founding_activity`);
  return rows[0];
}

export async function membership(db: Db, address: string) {
  const { rows } = await db.query(`
    select f.code, a.vaults, coalesce(a.finished,false) as finished,
      f.rating is not null as answered,
      (select count(*)::int from founding_activity where invited_by=f.address and vaults>0) as referrals
    from founding f join founding_activity a using(address) where f.address=$1`, [address]);
  return { address, member: rows[0] ?? null };
}
