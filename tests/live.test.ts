/** Reads the real contract on Testnet: npm run test:live */
import { expect, test } from 'vitest';
import { StellarChain } from '../src/chain.js';
import { Reader } from '../src/reader.js';
import { CONTRACT, VAULTS, world } from './helpers.js';

const OWNER = 'GCF3W2OBMTWJ5GRVD4FXP2CQIVEIZLZR2JZSUFTBTMQBWSN3GPKAUVPN';

test('saves a real vault and its history', { timeout: 120_000 }, async ctx => {
  const w = await world({ RPC_URL: 'https://soroban-testnet.stellar.org', CONTRACT_START_LEDGER: '6447502' }), chain = new StellarChain(w.config);
  try {
    expect(await chain.passphrase()).toBe(w.config.passphrase);
    expect(await chain.vault(OWNER, 0)).toMatchObject({ name: 'Smoke test', kind: 4, balance: 0n, totalSaved: 15_000_000n, closed: true });
    expect(await chain.vault(OWNER, 4_000_000)).toBeNull();
    if ((await chain.ledgers()).oldest > 6447502) return ctx.skip('Testnet no longer keeps events that old');
    await new Reader(w.db, chain, { contractId: CONTRACT, vaultsContractId: VAULTS, startLedger: 6447502 }, { info() {}, warn(o, m) { throw new Error(m + JSON.stringify(o)); }, error() {} }).run();
    const { rows } = await w.db.query('select type, amount from events where owner = $1 and vault_id = 0 order by id', [OWNER]);
    expect(rows).toEqual([{ type: 'created', amount: null }, { type: 'deposited', amount: '10000000' }, { type: 'deposited', amount: '5000000' }, { type: 'early_asked', amount: null }, { type: 'early_cancelled', amount: null }, { type: 'opened', amount: '15000000' }]);
  } finally { await w.end(); }
});

test('reads the second contract too', { timeout: 120_000 }, async ctx => {
  const w = await world({ RPC_URL: 'https://soroban-testnet.stellar.org' }), chain = new StellarChain(w.config), from = 6455148;
  try {
    if ((await chain.ledgers()).oldest > from) return ctx.skip('Testnet no longer keeps events that old');
    await new Reader(w.db, chain, { contractId: CONTRACT, vaultsContractId: VAULTS, startLedger: from }, { info() {}, warn(o, m) { throw new Error(m + JSON.stringify(o)); }, error() {} }).run();
    const { rows } = await w.db.query("select owner, vault_id, sender from events where type = 'contributed' and vault_id = 1000000001 order by id limit 1");
    expect(rows[0].sender).toMatch(/^G/);
    expect(await chain.vault(rows[0].owner, 1_000_000_001)).toMatchObject({ id: 1_000_000_001, name: 'Wait', rule: { tag: 'Wait', percent: null }, accepting: true, balance: 50_000_000n });
    expect(await chain.vault(rows[0].owner, 1_000_000_002)).toMatchObject({ rule: { tag: 'Emergency', percent: 25 } });
    expect(await chain.gift(rows[0].owner, 1)).toMatchObject({ name: 'Birthday', state: 'Accepted', amount: 10_000_000n });
    expect(await chain.gift(rows[0].owner, 99)).toBeNull();
  } finally { await w.end(); }
});
