import { afterEach, beforeEach, expect, test } from 'vitest';
import { decode } from '../src/chain.js';
import { remind } from '../src/chores.js';
import { Refused } from '../src/mailer.js';
import { CONTRACT, nowSeconds, world, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const subjects = () => w.sent.map(e => e.subject);

test('tells the friend when an early opening is asked for, cancelled and done', async () => {
  const p = await w.pair();
  w.chain.ask(p.address, 0);
  await w.work();
  w.chain.cancel(p.address, 0);
  await w.work();
  w.chain.open(p.address, 0);
  await w.work();
  expect(subjects()).toEqual(['Ada wants to open their vault early', 'Ada is keeping their vault shut', 'Ada opened their vault']);
  expect(w.sent.every(e => e.to === 'tobi@example.com' && e.text.includes('Stop these emails') && !/\$|USDC/.test(e.subject))).toBe(true);
});
test('reading the same events twice sends one email', async () => {
  const p = await w.pair();
  w.chain.ask(p.address, 0);
  await w.work();
  await w.db.query('delete from reader');
  expect(await w.reader.run()).toBe(0);
  await w.sender.run();
  expect(subjects()).toHaveLength(1);
});
test('a crash before sending still sends it once, and one after sending repeats the same key', async () => {
  const p = await w.pair();
  w.chain.ask(p.address, 0);
  await w.reader.run();
  expect(w.sent).toHaveLength(0);
  expect(await w.sender.run()).toBe(1);
  expect(await w.sender.run()).toBe(0);
  const key = w.sent[0]!.once;
  await w.db.query("update outbox set sent_at = null where kind = 'friend_early'");
  await w.sender.run();
  expect(w.sent.map(e => e.once)).toEqual([key, key]);
});
test('if saving fails, neither the event nor the email is kept', async () => {
  const p = await w.pair();
  w.chain.ask(p.address, 0);
  await w.db.query('alter table outbox add constraint broken check (kind <> \'friend_early\') not valid');
  await expect(w.reader.run()).rejects.toThrow();
  expect((await w.db.query('select 1 from events')).rowCount).toBe(0);
  await w.db.query('alter table outbox drop constraint broken');
  await w.work();
  expect(subjects()).toHaveLength(1);
});
test('says nothing to a friend who hasn\'t said yes, or who said stop', async () => {
  const me = await w.signIn();
  w.chain.put(me.address, 0);
  await w.call('PUT', '/v1/vaults/0/friend', { cookie: me.cookie, body: { firstName: 'Kemi', email: 'kemi@example.com' } });
  await w.work();
  expect(subjects()).toEqual(['Someone you know chose you as their Breakday friend']);
  w.chain.ask(me.address, 0);
  await w.work();
  expect(w.sent).toHaveLength(1);
  expect((await w.db.query("select 1 from outbox where kind = 'friend_early'")).rowCount).toBe(0);

  const p = await w.pair();
  w.chain.ask(p.address, 0);
  await w.reader.run();
  await w.call('POST', `/v1/friend/${p.token}/stop`);
  await w.sender.run();
  expect(w.sent).toHaveLength(0);
});
test('a friend who says yes during the wait still hears about it', async () => {
  const me = await w.signIn();
  w.chain.put(me.address, 0);
  await w.call('PUT', '/v1/vaults/0/friend', { cookie: me.cookie, body: { firstName: 'Kemi', email: 'kemi@example.com' } });
  w.chain.ask(me.address, 0);
  await w.work();
  await w.call('POST', `/v1/friend/${w.tokenIn(w.sent[0]!)}/accept`);
  await w.work();
  expect(subjects()[1]).toMatch(/wants to open their vault early/);
});
test('a late alert that is no longer true is never sent', async () => {
  const p = await w.pair();
  w.chain.ask(p.address, 0);
  w.chain.cancel(p.address, 0);
  await w.work();
  expect(w.sent).toHaveLength(0);
  w.chain.ask(p.address, 0);
  await w.reader.run();
  w.later(3 * 86_400_000);
  await w.sender.run();
  expect(w.sent).toHaveLength(0);
});
test('tries again when the email service is down, and gives up on a refusal', async () => {
  const p = await w.pair();
  w.chain.ask(p.address, 0);
  w.mail.fail = 2;
  await w.work();
  expect(w.sent).toHaveLength(0);
  await w.sender.run();
  expect(w.mail.fail).toBe(1);
  w.later(60_000); await w.sender.run();
  w.later(120_000); await w.sender.run();
  expect(w.sent).toHaveLength(1);
  w.mail.send = async () => { throw new Refused('no such address'); };
  w.chain.cancel(p.address, 0);
  await w.work();
  expect((await w.db.query("select dropped_reason from outbox where kind = 'friend_cancelled'")).rows).toEqual([{ dropped_reason: 'failed' }]);
});
test('skips events that aren\'t what the contract writes, and carries on', async () => {
  const me = await w.signIn();
  w.chain.put(me.address, 0);
  w.chain.emit('deposited', me.address, 0, { amount: 5n }, { contractId: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' });
  w.chain.emit('drained', me.address, 0, { amount: 5n });
  w.chain.emit('deposited', 'not an address', 0, { amount: 5n });
  w.chain.emit('deposited', me.address, -1, { amount: 5n });
  w.chain.emit('deposited', me.address, 0, { amount: 'five' });
  w.chain.emit('early_asked', me.address, 0, {});
  w.chain.emit('deposited', me.address, 0, { amount: 5n }, { topics: ['deposited', me.address, 0, 'extra'] });
  w.chain.emit('deposited', me.address, 0, { amount: 7n });
  await w.reader.run();
  expect((await w.db.query('select amount from events')).rows).toEqual([{ amount: '7' }]);
  expect(w.logs.filter(l => l.includes('does not look like ours'))).toHaveLength(7);
  expect(decode({ id: '1', contractId: CONTRACT, topics: ['opened', me.address, 3], data: null, at: 1, ledger: 1, txHash: 'x' }, { contractId: CONTRACT, vaultsContractId: '' })).toBeNull();
});
test('reads many pages', async () => {
  const me = await w.signIn();
  w.chain.size = 3;
  w.chain.put(me.address, 0);
  for (let i = 1; i <= 10; i++) w.chain.emit('deposited', me.address, 0, { amount: 1n });
  expect(await w.reader.run()).toBe(10);
  expect(await w.reader.run()).toBe(0);
});
test('admits a gap, and repairs what it knows from the contract', async () => {
  const p = await w.pair();
  await w.reader.run();
  w.chain.open(p.address, 0);
  w.chain.latest += 5000; w.chain.oldest = w.chain.latest - 10;
  await w.reader.run();
  expect((await w.db.query('select closed from vaults')).rows).toEqual([{ closed: true }]);
  expect((await w.db.query('select 1 from events')).rowCount).toBe(0);
  expect((await w.call('GET', '/readyz')).body.gapBeforeLedger).toBe(w.chain.oldest);
});
test('stops if the network was reset', async () => {
  await w.reader.run();
  w.chain.latest = 5;
  await expect(w.reader.run()).rejects.toThrow(/reset/);
});
test('reminds the owner once the day before and once on the day', async () => {
  const me = await w.signIn(), now = nowSeconds();
  await w.call('PUT', '/v1/me/email', { cookie: me.cookie, body: { email: 'Ada@Example.com' } });
  w.chain.put(me.address, 0, { openAt: now + 20 * 3600 });
  w.chain.emit('created', me.address, 0, { open_at: 1n, target: 1n });
  await w.work();
  await remind(w.db, now);
  await w.sender.run();
  expect(subjects()).toEqual(['Confirm your email for Breakday']);
  expect((await w.call('POST', '/v1/email/confirm', { body: { token: w.tokenIn(w.sent[0]!) } })).status).toBe(204);
  await w.sender.run();
  expect((await w.call('GET', '/v1/me', { cookie: me.cookie })).body).toMatchObject({ email: 'ada@example.com', emailVerified: true });
  for (let i = 0; i < 2; i++) { await remind(w.db, now); await w.sender.run(); }
  w.later(21 * 3_600_000);
  for (let i = 0; i < 2; i++) { await remind(w.db, now + 21 * 3600); await w.sender.run(); }
  expect(subjects().slice(1)).toEqual(['Welcome to Breakday', '"Rent" opens tomorrow', '"Rent" is ready to open']);
});
test('names and messages can\'t become code or extra headers', async () => {
  const p = await w.pair();
  await w.call('PUT', '/v1/me/email', { cookie: p.cookie, body: { email: 'ada@example.com' } });
  await w.work();
  await w.call('POST', '/v1/email/confirm', { body: { token: w.tokenIn(w.sent[0]!) } });
  await w.sender.run();
  w.sent.length = 0;
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: '<script>alert(1)</script>' } });
  await w.sender.run();
  expect(w.sent[0]!.html).toContain('&lt;script&gt;');
  expect(w.sent[0]!.html).not.toContain('<script');
  w.chain.put(p.address, 1, { name: '<b>Rent</b>\r\nBcc: x@example.com' });
  await w.call('PUT', '/v1/vaults/1/friend', { cookie: p.cookie, body: { firstName: 'T', email: 't@example.com', ownerName: 'Ada\r\nBcc: y@example.com' } });
  await w.sender.run();
  expect(w.sent.at(-1)!.subject).not.toMatch(/[\r\n]/);
  expect(w.sent.at(-1)!.html).not.toContain('<b>Rent');
});
