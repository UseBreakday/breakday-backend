import type { Db } from './db.js';
import { CURRENCIES } from './settings.js';

const SOURCE = 'https://open.er-api.com/v6/latest/USD', EVERY = 12 * 3_600_000, RETRY = 30 * 60_000;
export interface Rates { perUsd: Record<string, number>; sourceAt: number }

let triedAt = 0;
/** Gets new rates twice a day. The source changes them once a day, and asks for a link wherever they are shown. */
export async function refreshRates(db: Db, now = Date.now(), fetcher: typeof fetch = fetch, force = false): Promise<boolean> {
  if (!force && now - triedAt < RETRY) return false;
  const last = (await db.query<{ fetched_at: Date }>('select fetched_at from rates')).rows[0];
  if (last && now - last.fetched_at.getTime() < EVERY) return false;
  triedAt = now;
  const res = await fetcher(SOURCE, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`The exchange rate service answered ${res.status}`);
  const body = await res.json() as { result?: unknown; base_code?: unknown; time_last_update_unix?: unknown; rates?: Record<string, unknown> };
  const perUsd: Record<string, number> = {};
  for (const c of CURRENCIES) {
    const rate = c === 'USD' ? 1 : body.rates?.[c];
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > 1e6) throw new Error(`The exchange rate service sent no usable rate for ${c}`);
    perUsd[c] = rate;
  }
  const at = body.time_last_update_unix;
  if (body.result !== 'success' || body.base_code !== 'USD' || typeof at !== 'number' || at * 1000 > now + 86_400_000) throw new Error('The exchange rate service sent something unexpected');
  await db.query('insert into rates (per_usd, source_at, fetched_at) values ($1, to_timestamp($2), $3) on conflict (one) do update set per_usd = excluded.per_usd, source_at = excluded.source_at, fetched_at = excluded.fetched_at', [JSON.stringify(perUsd), at, new Date(now)]);
  return true;
}
export async function readRates(db: Db): Promise<Rates | null> {
  const r = (await db.query<{ per_usd: Record<string, number>; source_at: Date }>('select per_usd, source_at from rates')).rows[0];
  return r ? { perUsd: r.per_usd, sourceAt: Math.floor(r.source_at.getTime() / 1000) } : null;
}
