import { decode, ignored, type Chain, type Vault, type VaultEvent } from './chain.js';
import type { Config } from './config.js';
import { transaction, type Db, type Q } from './db.js';
import { queue } from './outbox.js';
import { nudge } from './push.js';
import { saveVault } from './vaults.js';

export interface Log { info(o: object, m: string): void; warn(o: object, m: string): void; error(o: object, m: string): void }

/** Follows the contract's events, keeps history, and lines up messages about them. */
export class Reader {
  constructor(private readonly db: Db, private readonly chain: Chain, private readonly config: Pick<Config, 'contractId' | 'vaultsContractId' | 'startLedger'> & { autoContractId?: string }, private readonly log: Log) {}

  /** Reads until it has caught up. Returns how many new events it saved. */
  async run(): Promise<number> {
    let saved = 0;
    for (let i = 0; i < 1000; i++) {
      const { added, more } = await this.page();
      saved += added;
      if (!more) break;
    }
    return saved;
  }

  private async page(): Promise<{ added: number; more: boolean }> {
    const last = (await this.db.query<{ cursor: string; last_ledger: string }>('select cursor, last_ledger from reader')).rows[0];
    let from: { cursor: string } | { ledger: number }, gap: number | null = null;
    const { oldest, latest } = await this.chain.ledgers();
    if (last && latest + 100 < Number(last.last_ledger)) throw new Error('The network is behind what we already read. Testnet may have been reset, which needs a new contract and an empty database.');
    if (last && Number(last.last_ledger) + 1 >= oldest) from = { cursor: last.cursor };
    else {
      const wanted = last ? Number(last.last_ledger) + 1 : this.config.startLedger;
      if (oldest > wanted) {
        gap = oldest;
        this.log.warn({ wanted, oldest }, 'Stellar no longer has some events we needed, so older history may be incomplete');
      }
      from = { ledger: Math.min(Math.max(wanted, oldest), latest) };
    }
    const page = await this.chain.events(from);

    const events: VaultEvent[] = [];
    for (const raw of page.events) {
      const event = decode(raw, this.config);
      if (event) events.push(event);
      else if (!ignored(raw, this.config)) this.log.warn({ eventId: raw.id }, 'Skipped an event that does not look like ours');
    }
    // The contract's own answer is the state we keep. Events only add history and messages.
    const touched = new Map(events.map(e => [`${e.owner}/${e.vaultId}`, { owner: e.owner, id: e.vaultId }]));
    if (gap) for (const v of (await this.db.query<{ owner: string; id: string }>('select owner, id from vaults where not closed')).rows) touched.set(`${v.owner}/${v.id}`, { owner: v.owner, id: Number(v.id) });
    const now = new Map<string, Vault | null>();
    for (const [key, v] of touched) now.set(key, await this.chain.vault(v.owner, v.id));

    const added = await transaction(this.db, async q => {
      let count = 0;
      for (const [key, v] of touched) { const vault = now.get(key); if (vault) await saveVault(q, v.owner, vault); }
      // An automatic saving reaches the vault as a contribution, but it is the owner's own money going in.
      const own = (e: VaultEvent): VaultEvent => (e.type === 'contributed' && e.sender === this.config.autoContractId ? { ...e, type: 'deposited', sender: null } : e);
      for (const event of events) if (await this.save(q, own(event))) count++;
      const ledger = events.length && page.full ? events.at(-1)!.ledger : page.latestLedger;
      await q.query(
        `insert into reader (cursor, last_ledger, synced_at, gap_before_ledger) values ($1, $2, now(), $3)
         on conflict (one) do update set cursor = excluded.cursor, last_ledger = excluded.last_ledger,
           synced_at = case when $4 then reader.synced_at else now() end, gap_before_ledger = coalesce(excluded.gap_before_ledger, reader.gap_before_ledger)`,
        [page.cursor, ledger, gap, page.full],
      );
      return count;
    });
    return { added, more: page.full };
  }

  private async save(q: Q, e: VaultEvent): Promise<boolean> {
    const r = await q.query(
      'insert into events (id, owner, vault_id, type, amount, at, ledger, tx_hash, sender) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (id) do nothing',
      [e.id, e.owner, e.vaultId, e.type, e.amount?.toString() ?? null, e.at, e.ledger, e.txHash, e.sender],
    );
    if (!r.rowCount) return false;
    // Whether they want receipts is checked when it is sent, where their choices can be read.
    if (e.type === 'deposited' && (await q.query('select 1 from owners where address = $1 and email_verified_at is not null', [e.owner])).rowCount) await queue(q, { once: `receipt:${e.id}`, kind: 'owner_receipt', owner: e.owner, vaultId: e.vaultId, data: { eventId: e.id } });
    if (e.type === 'contributed') await nudge(q, { once: `added:${e.id}`, kind: 'added', owner: e.owner, vaultId: e.vaultId });
    const friend = (await q.query<{ id: string }>("select id from friends where owner = $1 and vault_id = $2 and removed_at is null and status = 'accepted'", [e.owner, e.vaultId])).rows[0];
    if (friend) {
      const mail = { owner: e.owner, vaultId: e.vaultId, friendId: friend.id };
      if (e.type === 'early_asked') await queue(q, { ...mail, once: `early:${e.id}`, kind: 'friend_early', data: { earlyAt: e.earlyAt } });
      if (e.type === 'early_cancelled') await queue(q, { ...mail, once: `cancelled:${e.id}`, kind: 'friend_cancelled' });
      if (e.type === 'opened') await queue(q, { ...mail, once: `opened:${e.id}`, kind: 'friend_opened' });
    }
    return true;
  }
}
