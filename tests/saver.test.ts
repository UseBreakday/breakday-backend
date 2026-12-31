import { Keypair } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { SECOND } from '../src/chain.js';
import { saveDue } from '../src/saver.js';
import { AUTO, nowSeconds, world, type World } from './helpers.js';

const ID = SECOND;
let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const log = { info() {}, warn() {}, error() {} };
const run = (at = nowSeconds()) => saveDue(w.db, w.chain, log, at);
const rows = async () => (await w.db.query<{ next_at: string }>('select next_at from auto_saves')).rows.map(r => Number(r.next_at));
async function started() {
  const me = await w.signIn();
  w.chain.put(me.address, ID, { accepting: true });
  w.chain.autos.set(`${me.address}/${ID}`, nowSeconds());
  expect((await w.call('PUT', `/v1/vaults/${ID}/auto`, { cookie: me.cookie })).status).toBe(204);
  return me;
}

test('makes the saving that is due, once', async () => {
  const me = await started();
  await run();
  await run();
  await run(nowSeconds() + 120);
  expect(w.chain.ran).toEqual([`${me.address}/${ID}`]);
});
test('waits and tries again when it does not go through', async () => {
  await started();
  w.chain.refuse = true;
  const now = nowSeconds();
  await run(now);
  expect(await rows()).toEqual([now + 6 * 3600]);
});
test('saves nothing while an early opening is waiting', async () => {
  const me = await started();
  w.chain.put(me.address, ID, { earlyAt: nowSeconds() + 3600 });
  await run();
  expect(w.chain.ran).toEqual([]);
});
test('saves nothing while the vault takes no money from outside', async () => {
  const me = await started();
  w.chain.put(me.address, ID, { accepting: false });
  await run();
  expect(w.chain.ran).toEqual([]);
});
test('forgets it once stopped or the vault is opened', async () => {
  const me = await started();
  w.chain.autos.clear();
  await w.call('PUT', `/v1/vaults/${ID}/auto`, { cookie: me.cookie });
  expect(await rows()).toEqual([]);
  const other = await started();
  w.chain.put(other.address, ID, { closed: true });
  await run();
  expect(await rows()).toEqual([]);
});
test('asks for a signed-in owner', async () => {
  expect((await w.call('PUT', `/v1/vaults/${ID}/auto`)).status).toBe(401);
});
test('records an automatic saving as their own money going in', async () => {
  const me = await started();
  w.chain.emit2('contributed', me.address, ID, { from: AUTO, amount: 10_000_000n, balance: 260_000_000n });
  await w.reader.run();
  expect((await w.db.query('select type, sender from events')).rows).toEqual([{ type: 'deposited', sender: null }]);
});
test('offers automatic saving only when it can be run', async () => {
  expect((await w.call('GET', '/v1/features')).body.auto).toBe(false);
  const on = await world({ KEEPER_SECRET: Keypair.random().secret() });
  try { expect((await on.call('GET', '/v1/features')).body.auto).toBe(true); } finally { await on.end(); }
});
