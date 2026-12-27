import type { Q } from './db.js';

export type Kind = 'confirm_email' | 'invite' | 'friend_early' | 'friend_cancelled' | 'friend_opened' | 'owner_message' | 'owner_tomorrow' | 'owner_today' | 'owner_plan' | 'owner_receipt' | 'welcome' | 'feedback';
export interface Mail { once: string; kind: Kind; owner: string; vaultId?: number; friendId?: string; data?: Record<string, unknown> }

/** Lines an email up. The same `once` key never sends twice. Call it inside the transaction that caused it. */
export async function queue(q: Q, m: Mail): Promise<void> {
  await q.query(
    'insert into outbox (once_key, kind, owner, vault_id, friend_id, data) values ($1,$2,$3,$4,$5,$6) on conflict (once_key) do nothing',
    [m.once, m.kind, m.owner, m.vaultId ?? null, m.friendId ?? null, JSON.stringify(m.data ?? {})],
  );
}
