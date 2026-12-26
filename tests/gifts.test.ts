import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { decode, SECOND } from '../src/chain.js';
import { readConfig } from '../src/config.js';
import { CONTRACT, env, nowSeconds, VAULTS, world, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const ID = SECOND, hash = () => randomBytes(32).toString('hex');
const saver = async (more = {}) => { const p = await w.signIn(); w.chain.put(p.address, ID, { accepting: true, target: 1_000_000_000n, ...more }); return p; };
const pot = async (p: { cookie: string }, showProgress = false) => (await w.call('PUT', `/v1/vaults/${ID}/pot`, { cookie: p.cookie, body: { ownerName: 'Ada', showProgress } }));

test('the same number in both contracts is two different vaults', async () => {
  const me = await w.signIn();
  w.chain.put(me.address, 0, { name: 'Old' });
  w.chain.put(me.address, ID, { name: 'New' });
  w.chain.emit('deposited', me.address, 0, { amount: 5n });
  w.chain.emit2('deposited', me.address, ID, { amount: 7n });
  w.chain.emit2('taken', me.address, ID, { amount: 2n });
  w.chain.emit2('opened', me.address, ID, { amount: 0n });
  await w.work();
  const { items } = (await w.call('GET', '/v1/activity', { cookie: me.cookie })).body;
  expect(items.map((i: { vaultId: number; type: string; amount: string }) => [i.vaultId, i.type, i.amount])).toEqual([[0, 'deposited', '5'], [ID, 'deposited', '7'], [ID, 'taken', '2'], [ID, 'opened', '0']]);
  expect((await w.call('GET', '/v1/vaults', { cookie: me.cookie })).body.vaults.map((v: { id: number }) => v.id)).toEqual([0, ID]);
});

test('events are only believed from the contract that writes them', async () => {
  const me = await w.signIn(), both = { contractId: CONTRACT, vaultsContractId: VAULTS };
  const raw = (contractId: string, type: string, data: object) => ({ id: '1', contractId, topics: [type, me.address, 0], data, at: 1, ledger: 1, txHash: 'x' });
  expect(decode(raw(CONTRACT, 'taken', { amount: 5n }), both)).toBeNull();
  expect(decode(raw(CONTRACT, 'opened', { amount: 0n }), both)).toBeNull();
  expect(decode(raw(VAULTS, 'taken', { amount: 0n }), both)).toBeNull();
  expect(decode(raw(VAULTS, 'contributed', { amount: 5n }), both)).toBeNull();
  expect(decode(raw(VAULTS, 'contributed', { amount: 5n, from: me.address }), both)).toMatchObject({ vaultId: ID, sender: me.address });
  expect(decode(raw(VAULTS, 'deposited', { amount: 5n }), { contractId: CONTRACT, vaultsContractId: '' })).toBeNull();
});

test('gift events pass quietly, because the vault that follows has its own', async () => {
  const me = await w.signIn(), you = await w.signIn();
  w.chain.list.push({ ...w.chain.emit2('given', me.address, ID, {}), id: `${'9'.repeat(19)}-1`, topics: ['given', me.address, 0, you.address] });
  await w.work();
  expect(w.logs.filter(l => l.includes('Skipped an event'))).toHaveLength(0);
});

test('a link shows whose vault it is, and progress only if the owner says so', async () => {
  const me = await saver(), { link } = (await pot(me)).body;
  expect((await w.call('GET', `/v1/pot/${link}`)).body).toMatchObject({ owner: me.address, vaultId: ID, ownerName: 'Ada', name: 'Rent', accepting: true, progress: null, rule: { tag: 'Wait' } });
  expect((await pot(me, true)).body.link).toBe(link);
  expect((await w.call('GET', `/v1/pot/${link}`)).body.progress).toBe(25);
  expect((await w.call('GET', '/v1/pots', { cookie: me.cookie })).body.pots).toEqual([{ vaultId: ID, link, ownerName: 'Ada', showProgress: true }]);
  for (const change of [{ accepting: false }, { accepting: true, earlyAt: nowSeconds() + 99 }, { earlyAt: null, openAt: nowSeconds() - 1 }, { openAt: nowSeconds() + 99, closed: true }]) {
    w.chain.put(me.address, ID, change);
    expect((await w.call('GET', `/v1/pot/${link}`)).body.accepting).toBe(false);
  }
  await w.call('DELETE', `/v1/vaults/${ID}/pot`, { cookie: me.cookie });
  expect((await w.call('GET', `/v1/pot/${link}`)).status).toBe(404);
});

test('only the owner of a real vault in the second contract gets a link', async () => {
  const me = await w.signIn(), body = { ownerName: 'Ada', showProgress: false };
  w.chain.put(me.address, 0);
  expect((await w.call('PUT', '/v1/vaults/0/pot', { cookie: me.cookie, body })).status).toBe(400);
  expect((await w.call('PUT', `/v1/vaults/${ID}/pot`, { cookie: me.cookie, body })).status).toBe(404);
  expect((await w.call('PUT', `/v1/vaults/${ID}/pot`, { body })).status).toBe(401);
});

test('a message shows only with a confirmed payment from the wallet that wrote it', async () => {
  const me = await saver(), tobi = await w.signIn(), eve = await w.signIn(), txHash = hash();
  const added = async () => (await w.call('GET', '/v1/added', { cookie: me.cookie })).body.items;
  const note = (p: { cookie: string }, name: string) => w.call('POST', '/v1/notes', { cookie: p.cookie, body: { txHash, name, text: 'Well done' } });
  expect((await note(eve, 'Not Tobi')).status).toBe(204);
  expect((await note(tobi, 'Uncle T')).status).toBe(204);
  expect(await added()).toEqual([]);
  w.chain.emit('contributed', me.address, 0, { amount: 30_000_000n, from: tobi.address }, { contractId: VAULTS, txHash });
  await w.work();
  expect(await added()).toMatchObject([{ vaultId: ID, from: tobi.address, amount: '30000000', name: 'Uncle T', text: 'Well done' }]);
  expect((await w.call('GET', '/v1/added', { cookie: eve.cookie })).body.items).toEqual([]);
  // Erasing takes the words away, and leaves the public payment.
  await w.call('DELETE', '/v1/me', { cookie: tobi.cookie });
  expect(await added()).toMatchObject([{ amount: '30000000', name: null, text: null }]);
  const kept = JSON.stringify((await w.db.query('select * from notes')).rows);
  expect(kept).not.toContain('Well done');
});

test('a card goes with a real gift and always tells what Stellar says now', async () => {
  const ada = await w.signIn(), tobi = await w.signIn(), body = { giftId: 0, fromName: 'Ada', text: 'Happy birthday', occasion: 'birthday' };
  expect((await w.call('POST', '/v1/cards', { cookie: ada.cookie, body })).status).toBe(404);
  const gift = { id: 0, recipient: tobi.address, name: 'Birthday', amount: 500_000_000n, openAt: nowSeconds() + 99, rule: { tag: 'Strict', percent: null }, state: 'Waiting' };
  w.chain.gifts.set(`${ada.address}/0`, gift);
  const { link } = (await w.call('POST', '/v1/cards', { cookie: ada.cookie, body })).body;
  expect((await w.call('GET', `/v1/card/${link}`)).body).toMatchObject({ giver: ada.address, recipient: tobi.address, amount: '500000000', state: 'Waiting', rule: { tag: 'Strict' }, fromName: 'Ada', text: 'Happy birthday' });
  gift.state = 'Accepted';
  expect((await w.call('GET', `/v1/card/${link}`)).body.state).toBe('Accepted');
  expect((await w.call('GET', '/v1/cards', { cookie: ada.cookie })).body.cards).toMatchObject([{ giftId: 0, link, occasion: 'birthday' }]);
  expect((await w.call('POST', '/v1/cards', { cookie: ada.cookie, body: { ...body, occasion: 'ransom' } })).status).toBe(400);
  await w.call('DELETE', '/v1/me', { cookie: ada.cookie });
  expect((await w.call('GET', `/v1/card/${link}`)).status).toBe(404);
});

test('the second contract can be left out, but not mistyped', () => {
  expect(readConfig(env({ VAULTS_CONTRACT_ID: '' })).vaultsContractId).toBe('');
  expect(() => readConfig(env({ VAULTS_CONTRACT_ID: 'nope' }))).toThrow(/VAULTS_CONTRACT_ID/);
  expect(() => readConfig(env({ VAULTS_CONTRACT_ID: CONTRACT }))).toThrow(/VAULTS_CONTRACT_ID/);
});
