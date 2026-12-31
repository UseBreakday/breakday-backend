import type { Chain } from './chain.js';
import type { Db } from './db.js';
import type { Log } from './reader.js';

/** How long to wait after a saving that didn't go through, such as for too little in the wallet. */
const AGAIN = 6 * 3600;

/** Makes the automatic savings that are due. The contract decides whether each one is allowed. */
export async function saveDue(db: Db, chain: Chain, log: Log, now = Math.floor(Date.now() / 1000)): Promise<void> {
  const { rows } = await db.query<{ owner: string; vault_id: string }>('select owner, vault_id from auto_saves where next_at <= $1 order by next_at limit 10', [now]);
  for (const { owner, vault_id } of rows) {
    const id = Number(vault_id);
    const later = (at: number) => db.query('update auto_saves set next_at = $3 where owner = $1 and vault_id = $2', [owner, id, at]);
    try {
      const auto = await chain.autoSave(owner, id), vault = auto && await chain.vault(owner, id);
      if (!auto || !vault || vault.closed || vault.openAt <= now) await db.query('delete from auto_saves where owner = $1 and vault_id = $2', [owner, id]);
      else if (auto.next > now) await later(auto.next);
      // Nothing is saved while they have asked to open early, or while the vault takes nothing from outside it.
      else if (vault.earlyAt !== null || !vault.accepting) await later(now + 3600);
      else {
        await chain.runAuto(owner, id);
        // Soon after, so the next time is read from the contract.
        await later(now + 60);
      }
    } catch (error) {
      log.warn({ job: 'auto save', vaultId: id, reason: error instanceof Error ? error.message : 'unknown' }, 'An automatic saving did not go through and will be tried again');
      await later(now + AGAIN);
    }
  }
}
