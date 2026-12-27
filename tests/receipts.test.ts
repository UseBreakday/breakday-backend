import { afterEach, beforeEach, expect, test } from 'vitest';
import { MOST_RECEIPTS } from '../src/sender.js';
import { SECOND } from '../src/chain.js';
import { nowSeconds, world, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const settings = (notify: object = {}) => ({ displayName: 'Ada', avatar: 0, currency: 'USD', theme: 'auto', timezone: 'Africa/Lagos', hideBalance: false, monthlyGoal: '', archived: [], noticesSeenAt: 0, toured: true, notify: { before: true, day: true, messages: true, quiet: null, ...notify } });
const confirm = async (cookie: string, email = 'ada@example.com') => {
  await w.call('PUT', '/v1/me/email', { cookie, body: { email } });
  await w.sender.run();
  const token = w.tokenIn(w.sent.findLast(e => e.subject.startsWith('Confirm'))!);
  expect((await w.call('POST', '/v1/email/confirm', { body: { token } })).status).toBe(204);
  return token;
};
const saver = async (notify?: object) => {
  const p = await w.signIn();
  w.chain.put(p.address, 0);
  await confirm(p.cookie);
  await w.sender.run();
  w.sent.length = 0;
  if (notify) expect((await w.call('PUT', '/v1/me/settings', { cookie: p.cookie, body: settings(notify) })).status).toBe(204);
  return p;
};
const save = (address: string, amount = 50_000_000n, more = {}) => w.chain.emit('deposited', address, 0, { amount, balance: amount }, more);

test('a receipt says exactly what was saved, and keeps the amount out of the subject', async () => {
  const p = await saver({ receipts: true }), e = save(p.address, 1_234_500_001n);
  await w.work();
  expect(w.sent).toHaveLength(1);
  const mail = w.sent[0]!;
  expect(mail).toMatchObject({ to: 'ada@example.com', subject: 'Your receipt for "Rent"' });
  expect(mail.text).toContain('You put $123.4500001 in test USDC into "Rent".');
  expect(mail.text).toContain(`https://stellar.expert/explorer/testnet/tx/${e.txHash}`);
  expect(mail.text).toContain('GMT+1');
  expect(mail.text).toContain('turn them off in your profile');
});
test('works for the second contract, and only once for each save', async () => {
  const p = await saver({ receipts: true }), id = SECOND + 3;
  w.chain.put(p.address, id, { name: 'School' });
  w.chain.emit2('deposited', p.address, id, { amount: 20_000_000n, balance: 20_000_000n });
  await w.work();
  await w.db.query('delete from reader');
  await w.work();
  expect(w.sent.map(e => e.subject)).toEqual(['Your receipt for "School"']);
  expect(w.sent[0]!.text).toContain('You put $2 in');
});
test.each([['never chose anything', undefined], ['left receipts off', {}], ['turned receipts off', { receipts: false }]])('no receipt for someone who %s', async (_, notify) => {
  const p = await saver(notify);
  save(p.address);
  await w.work();
  expect(w.sent).toEqual([]);
});
test('no receipt without a confirmed email, for someone else’s money, or after erasing', async () => {
  const p = await w.signIn();
  w.chain.put(p.address, 0);
  await w.call('PUT', '/v1/me/settings', { cookie: p.cookie, body: settings({ receipts: true }) });
  save(p.address);
  await w.work();
  expect(w.sent).toEqual([]);

  const q = await saver({ receipts: true });
  w.chain.put(q.address, SECOND);
  w.chain.emit2('contributed', q.address, SECOND, { from: p.address, amount: 10_000_000n, balance: 60_000_000n });
  await w.work();
  expect(w.sent).toEqual([]);
  save(q.address);
  await w.reader.run();
  await w.call('DELETE', '/v1/me', { cookie: q.cookie });
  await w.sender.run();
  expect(w.sent).toEqual([]);
});
test('a flood of tiny saves cannot use up everyone’s emails, and old saves are left alone', async () => {
  const p = await saver({ receipts: true });
  save(p.address, 1n, { at: nowSeconds() - 8 * 86_400 });
  for (let i = 0; i < MOST_RECEIPTS + 5; i++) save(p.address, 1n);
  await w.work();
  expect(w.sent).toHaveLength(MOST_RECEIPTS);
});
test('the welcome comes once, after the email is confirmed', async () => {
  const p = await w.signIn();
  await w.call('PUT', '/v1/me/email', { cookie: p.cookie, body: { email: 'ada@example.com' } });
  await w.sender.run();
  expect(w.sent.map(e => e.subject)).toEqual(['Confirm your email for Breakday']);
  const token = w.tokenIn(w.sent[0]!);
  await w.call('POST', '/v1/email/confirm', { body: { token } });
  await w.call('POST', '/v1/email/confirm', { body: { token } });
  await w.sender.run();
  await confirm(p.cookie, 'new@example.com');
  await w.sender.run();
  const welcomes = w.sent.filter(e => e.subject === 'Welcome to Breakday');
  expect(welcomes).toHaveLength(1);
  expect(welcomes[0]).toMatchObject({ to: 'ada@example.com' });
  expect(welcomes[0]!.text).toContain('never ask for your key');
});
