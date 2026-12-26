import { Keypair, Networks, Account, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { world, WEB, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { vi.useRealTimers(); await w.end(); });

test('signing in with a wallet', async () => {
  const me = await w.signIn();
  expect(me.status).toBe(200);
  expect((await w.call('GET', '/v1/me', { cookie: me.cookie })).body).toEqual({ address: me.address, email: null, emailVerified: false });
  expect((await w.call('GET', '/v1/me')).status).toBe(401);
  expect((await w.call('POST', '/v1/auth/signout', { cookie: me.cookie })).status).toBe(204);
  expect((await w.call('GET', '/v1/me', { cookie: me.cookie })).status).toBe(401);
});
test('a challenge works once', async () => {
  const me = await w.signIn();
  expect((await w.call('POST', '/v1/auth/verify', { body: { transaction: me.signed } })).status).toBe(401);
});
test('refuses the wrong signer, the wrong network, an old challenge and a home-made one', async () => {
  const ada = Keypair.random(), thief = Keypair.random();
  const get = async () => (await w.call('GET', `/v1/auth/challenge?address=${ada.publicKey()}`)).body.transaction as string;
  const verify = async (transaction: string) => (await w.call('POST', '/v1/auth/verify', { body: { transaction } })).status;
  const signed = async (key: Keypair, network: string) => { const tx = TransactionBuilder.fromXDR(await get(), network); tx.sign(key); return tx.toXDR(); };
  expect(await verify(await get())).toBe(401);
  expect(await verify(await signed(thief, Networks.TESTNET))).toBe(401);
  expect(await verify(await signed(ada, Networks.PUBLIC))).toBe(401);
  expect(await verify('nonsense')).toBe(401);

  const own = new TransactionBuilder(new Account(ada.publicKey(), '-1'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(Operation.manageData({ name: 'localhost:5173 auth', value: 'x'.repeat(64) })).setTimeout(300).build();
  own.sign(ada);
  expect(await verify(own.toXDR())).toBe(401);

  const old = await signed(ada, Networks.TESTNET);
  vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ['Date'] });
  expect(await verify(old)).toBe(401);
});
test('refuses requests that come from other sites', async () => {
  const me = await w.signIn(), body = { email: 'ada@example.com' };
  for (const origin of ['https://evil.example', 'null', null]) expect((await w.call('PUT', '/v1/me/email', { cookie: me.cookie, body, origin })).status).toBe(403);
  const r = await w.call('GET', '/v1/me', { cookie: me.cookie, origin: 'https://evil.example' });
  expect(r.headers['access-control-allow-origin']).toBeUndefined();
  expect((await w.call('GET', '/v1/me', { cookie: me.cookie })).headers).toMatchObject({ 'access-control-allow-origin': WEB, 'access-control-allow-credentials': 'true' });
});
test('one owner can never see or change another\'s vault, even with the same id', async () => {
  const ada = await w.pair(0), bola = await w.signIn();
  w.chain.put(bola.address, 0, { name: 'Bola only' });
  w.chain.emit('deposited', ada.address, 0, { amount: 5n });
  await w.work();
  await w.call('POST', `/v1/friend/${ada.token}/messages`, { body: { text: 'For Ada' } });
  expect((await w.call('GET', '/v1/vaults', { cookie: bola.cookie })).body.vaults).toEqual([]);
  expect((await w.call('GET', '/v1/vaults/0/history', { cookie: bola.cookie })).body.items).toEqual([]);
  expect((await w.call('GET', '/v1/vaults/0/messages', { cookie: bola.cookie })).body.messages).toEqual([]);
  await w.call('DELETE', '/v1/vaults/0/friend', { cookie: bola.cookie });
  expect((await w.call('GET', '/v1/vaults', { cookie: ada.cookie })).body.vaults).toMatchObject([{ id: 0, friend: { firstName: 'Tobi', status: 'accepted' } }]);
  expect((await w.call('GET', '/v1/vaults/0/messages', { cookie: ada.cookie })).body.messages).toMatchObject([{ text: 'For Ada', from: 'Tobi' }]);
  for (const path of ['history', 'messages']) expect((await w.call('GET', `/v1/vaults/0/${path}`)).status).toBe(401);
});
test('a friend can only be invited to a real, unopened vault', async () => {
  const me = await w.signIn(), body = { firstName: 'Tobi', email: 'tobi@example.com' };
  expect((await w.call('PUT', '/v1/vaults/7/friend', { cookie: me.cookie, body })).body.error.code).toBe('vault_not_found');
  w.chain.put(me.address, 7, { closed: true });
  expect((await w.call('PUT', '/v1/vaults/7/friend', { cookie: me.cookie, body })).body.error.code).toBe('vault_opened');
  w.chain.put(me.address, 7, { closed: false });
  for (const bad of [{ ...body, email: 'nope' }, { ...body, email: 'a@b.co\nBcc: x@y.co' }, { ...body, firstName: '  ' }, { email: body.email }]) expect((await w.call('PUT', '/v1/vaults/7/friend', { cookie: me.cookie, body: bad })).status).toBe(400);
  expect((await w.call('PUT', '/v1/vaults/7/friend', { cookie: me.cookie, body })).status).toBe(204);
});
test('invitations are limited, for owners and for the person invited', async () => {
  const me = await w.signIn();
  w.chain.put(me.address, 0);
  for (let i = 0; i < 5; i++) expect((await w.call('PUT', '/v1/vaults/0/friend', { cookie: me.cookie, body: { firstName: 'F', email: `f${i}@example.com` } })).status).toBe(204);
  expect((await w.call('PUT', '/v1/vaults/0/friend', { cookie: me.cookie, body: { firstName: 'F', email: 'f9@example.com' } })).status).toBe(429);
  const results = [];
  for (let i = 0; i < 4; i++) { const o = await w.signIn(); w.chain.put(o.address, 0); results.push((await w.call('PUT', '/v1/vaults/0/friend', { cookie: o.cookie, body: { firstName: 'T', email: 'one@example.com' } })).status); }
  expect(results).toEqual([204, 204, 204, 429]);
});
test('the friend\'s page never shows money or the wallet', async () => {
  const p = await w.pair(), r = await w.call('GET', `/v1/friend/${p.token}`);
  expect(r.body).toMatchObject({ status: 'accepted', friendFirstName: 'Tobi', vault: { name: 'Rent', state: 'shut', earlyAt: null } });
  expect(Object.keys(r.body.vault).toSorted()).toEqual(['amount', 'earlyAt', 'name', 'openAt', 'progress', 'state']);
  expect([r.body.vault.amount, r.body.vault.progress]).toEqual([null, null]);
  expect(JSON.stringify(r.body)).not.toContain(p.address);
});
test('reading a friend\'s link changes nothing, and wrong links all look the same', async () => {
  const me = await w.signIn();
  w.chain.put(me.address, 0);
  await w.call('PUT', '/v1/vaults/0/friend', { cookie: me.cookie, body: { firstName: 'Tobi', email: 'tobi@example.com' } });
  await w.work();
  const token = w.tokenIn(w.sent[0]!);
  for (let i = 0; i < 3; i++) expect((await w.call('GET', `/v1/friend/${token}`)).body.status).toBe('invited');
  expect((await w.call('POST', `/v1/friend/${token}/messages`, { body: { text: 'hi' } })).status).toBe(403);
  await w.call('DELETE', '/v1/vaults/0/friend', { cookie: me.cookie });
  const gone = await w.call('GET', `/v1/friend/${token}`), wrong = await w.call('GET', `/v1/friend/${'a'.repeat(32)}`);
  expect([gone.status, gone.body]).toEqual([wrong.status, wrong.body]);
});
test('someone who said stop can\'t be invited to that vault again', async () => {
  const p = await w.pair();
  expect((await w.call('POST', `/v1/friend/${p.token}/stop`)).status).toBe(204);
  expect((await w.call('POST', `/v1/friend/${p.token}/accept`)).status).toBe(409);
  const again = await w.call('PUT', '/v1/vaults/0/friend', { cookie: p.cookie, body: { firstName: 'Tobi', email: 'TOBI@example.com' } });
  expect(again.body.error.code).toBe('friend_said_no');
});
test('history is newest first, in pages, with exact amounts', async () => {
  const me = await w.signIn(), huge = 90_071_992_547_409_930_001n;
  w.chain.put(me.address, 0, { balance: huge, totalSaved: huge });
  w.chain.emit('created', me.address, 0, { open_at: 5n, target: 5n });
  for (let i = 1; i <= 60; i++) w.chain.emit('deposited', me.address, 0, { amount: BigInt(i), balance: 1n });
  w.chain.emit('deposited', me.address, 0, { amount: huge, balance: huge });
  await w.work();
  const one = (await w.call('GET', '/v1/vaults/0/history', { cookie: me.cookie })).body, two = (await w.call('GET', `/v1/vaults/0/history?cursor=${one.nextCursor}`, { cookie: me.cookie })).body;
  expect(one.items).toHaveLength(50);
  expect(one.items[0]).toMatchObject({ type: 'deposited', amount: huge.toString() });
  expect(two).toMatchObject({ nextCursor: null });
  expect(two.items).toHaveLength(12);
  expect(two.items.at(-1)).toMatchObject({ type: 'created', amount: null });
});
test('erasing removes everything private', async () => {
  const p = await w.pair();
  await w.call('PUT', '/v1/me/email', { cookie: p.cookie, body: { email: 'ada@example.com' } });
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: 'hello' } });
  expect((await w.call('DELETE', '/v1/me', { cookie: p.cookie })).status).toBe(204);
  for (const t of ['owners', 'friends', 'messages', 'sessions']) expect((await w.db.query(`select 1 from ${t}`)).rowCount).toBe(0);
  expect((await w.call('GET', '/v1/me', { cookie: p.cookie })).status).toBe(401);
  expect(await w.work()).toBe(0);
});
test('private things are never stored or logged in plain text', async () => {
  const p = await w.pair();
  await w.call('PUT', '/v1/me/email', { cookie: p.cookie, body: { email: 'ada@example.com' } });
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: 'a private hello' } });
  await w.work();
  let stored = '';
  for (const t of ['owners', 'friends', 'messages', 'sessions', 'outbox', 'used_challenges']) stored += JSON.stringify((await w.db.query(`select * from ${t}`)).rows);
  const cookie = p.cookie.split('=')[1]!, confirm = w.tokenIn(w.sent.find(e => e.subject.startsWith('Confirm'))!);
  expect(w.logs.length).toBeGreaterThan(10);
  for (const secret of ['ada@example.com', 'tobi@example.com', 'a private hello', 'Tobi', p.token, confirm, cookie]) {
    expect(stored).not.toContain(secret);
    expect(w.logs.join('\n')).not.toContain(secret);
  }
});
test('too many requests are slowed down', async () => {
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await w.call('POST', '/v1/auth/verify', { body: { transaction: 'x' }, ip: '10.9.9.9' })).status);
  expect(codes.slice(0, 10)).toEqual(Array(10).fill(401));
  expect(codes.at(-1)).toBe(429);
});
test('health tells the truth', async () => {
  expect((await w.call('GET', '/healthz')).status).toBe(200);
  expect((await w.call('GET', '/readyz')).status).toBe(503);
  await w.work();
  expect((await w.call('GET', '/readyz')).body).toMatchObject({ ok: true, lastLedger: 200, gapBeforeLedger: null });
  await w.db.query("update reader set synced_at = now() - interval '3 minutes'");
  expect((await w.call('GET', '/readyz')).status).toBe(503);
});
test('describes itself', async () => {
  const doc = (await w.call('GET', '/openapi.json')).body;
  expect(Object.keys(doc.paths)).toContain('/v1/friend/{token}/messages');
});
test('with emails off, nobody is promised one', async () => {
  const off = await world({ MAIL_PROVIDER: 'off' });
  try {
    expect([(await w.call('GET', '/v1/features')).body, (await off.call('GET', '/v1/features')).body]).toMatchObject([{ emails: true }, { emails: false }]);
    const me = await off.signIn();
    off.chain.put(me.address, 0);
    for (const [path, body] of [['/v1/vaults/0/friend', { firstName: 'Tobi', email: 'tobi@example.com' }], ['/v1/me/email', { email: 'ada@example.com' }]] as const) {
      const r = await off.call('PUT', path, { cookie: me.cookie, body });
      expect([r.status, r.body.error.code]).toEqual([503, 'emails_off']);
    }
    expect((await off.db.query('select 1 from outbox')).rowCount).toBe(0);
  } finally { await off.end(); }
});
