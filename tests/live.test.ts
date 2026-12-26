/** Reads the real contract on Testnet: npm run test:live */
import { expect, test } from 'vitest';
import { StellarChain } from '../src/chain.js';
import { Reader } from '../src/reader.js';
import { CONTRACT, world } from './helpers.js';

const OWNER = 'GCF3W2OBMTWJ5GRVD4FXP2CQIVEIZLZR2JZSUFTBTMQBWSN3GPKAUVPN';

test('saves a real vault and its history', { timeout: 120_000 }, async ctx => {
  const w = await world({ RPC_URL: 'https://soroban-testnet.stellar.org', CONTRACT_START_LEDGER: '6447502' }), chain = new StellarChain(w.config);
  try {
    expect(await chain.passphrase()).toBe(w.config.passphrase);
    expect(await chain.vault(OWNER, 0)).toMatchObject({ name: 'Smoke test', kind: 4, balance: 0n, totalSaved: 15_000_000n, closed: true });
    expect(await chain.vault(OWNER, 4_000_000)).toBeNull();
    if ((await chain.ledgers()).oldest > 6447502) return ctx.skip('Testnet no longer keeps events that old');
    await new Reader(w.db, chain, { contractId: CONTRACT, startLedger: 6447502 }, { info() {}, warn(o, m) { throw new Error(m + JSON.stringify(o)); }, error() {} }).run();
    const { rows } = await w.db.query('select type, amount from events where owner = $1 and vault_id = 0 order by id', [OWNER]);
    expect(rows).toEqual([{ type: 'created', amount: null }, { type: 'deposited', amount: '10000000' }, { type: 'deposited', amount: '5000000' }, { type: 'early_asked', amount: null }, { type: 'early_cancelled', amount: null }, { type: 'opened', amount: '15000000' }]);
  } finally { await w.end(); }
});
