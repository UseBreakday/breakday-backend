import type { Vault } from './chain.js';
import type { Q } from './db.js';

export interface VaultRow { owner: string; id: string; name: string; open_at: string; early_at: string | null; closed: boolean }
export type State = 'shut' | 'asked' | 'openable' | 'opened';

/** Keeps our copy of a vault the same as the contract's. */
export async function saveVault(q: Q, owner: string, v: Vault): Promise<void> {
  await q.query(
    `insert into vaults (owner, id, name, kind, target, balance, total_saved, created_at, open_at, early_at, closed)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     on conflict (owner, id) do update set balance = excluded.balance, total_saved = excluded.total_saved, early_at = excluded.early_at, closed = excluded.closed`,
    [owner, v.id, v.name, v.kind, v.target.toString(), v.balance.toString(), v.totalSaved.toString(), v.createdAt, v.openAt, v.earlyAt, v.closed],
  );
}

/** For showing only. The contract decides whether a vault really opens. */
export function stateOf(v: Pick<VaultRow, 'open_at' | 'early_at' | 'closed'>, now: number): State {
  if (v.closed) return 'opened';
  if (now >= Number(v.open_at) || (v.early_at !== null && now >= Number(v.early_at))) return 'openable';
  return v.early_at === null ? 'shut' : 'asked';
}
