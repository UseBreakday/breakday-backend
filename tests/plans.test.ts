import { afterEach, beforeEach, expect, test } from 'vitest';
import { remindPlans, tidy } from '../src/chores.js';
import { before, dayIn, isDue, occurrence, type Schedule } from '../src/schedule.js';
import { world, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const settings = { displayName: '', avatar: 0, currency: 'USD', theme: 'auto', timezone: 'UTC', hideBalance: false, monthlyGoal: '', archived: [], noticesSeenAt: 0, toured: true, badges: ['first-vault'], notify: { before: true, day: true, messages: true, plans: true, quiet: null } };
const day = dayIn('UTC', Date.now()), noon = Date.parse(`${day}T12:00:00Z`), plan = { amount: '50000000', step: '10000000', every: 'week', gap: 1, starts: day, paused: false };
const confirmed = async () => {
  const p = await w.pair();
  await w.call('PUT', '/v1/me/email', { cookie: p.cookie, body: { email: 'ada@example.com' } });
  await w.sender.run();
  await w.call('POST', '/v1/email/confirm', { body: { token: w.tokenIn(w.sent[0]!) } });
  await w.sender.run();
  w.sent.length = 0;
  return p;
};

test('schedules keep their day, across short months, leap years and gaps', () => {
  const s = (every: Schedule['every'], starts: string, gap = 1): Schedule => ({ every, starts, gap });
  expect([0, 1, 2, 3].map(n => occurrence(s('month', '2027-12-31'), n))).toEqual(['2027-12-31', '2028-01-31', '2028-02-29', '2028-03-31']);
  expect([occurrence(s('week', '2026-12-26'), 1), occurrence(s('days', '2026-12-26', 10), 2)]).toEqual(['2027-01-02', '2027-01-15']);
  for (const x of [s('day', '2026-12-26'), s('2weeks', '2026-12-26'), s('month', '2026-10-31'), s('days', '2026-12-26', 5)]) {
    for (let n = 0; n < 40; n++) { const d = occurrence(x, n); expect([before(x, d), isDue(x, d)]).toEqual([n, true]); }
  }
  expect([isDue(s('week', '2026-12-26'), '2026-12-25'), isDue(s('week', '2026-12-26'), '2027-01-01'), isDue(s('month', '2026-10-31'), '2027-02-27')]).toEqual([false, false, false]);
});
test('a plan is saved, changed, private and removed', async () => {
  const p = await w.pair(), other = await w.signIn(), path = '/v1/vaults/0/plan';
  expect((await w.call('PUT', path, { cookie: p.cookie, body: plan })).status).toBe(204);
  await w.call('PUT', path, { cookie: p.cookie, body: { ...plan, paused: true } });
  expect((await w.call('GET', '/v1/plans', { cookie: p.cookie })).body.plans).toEqual([{ vaultId: 0, ...plan, paused: true }]);
  expect((await w.call('GET', '/v1/plans', { cookie: other.cookie })).body.plans).toEqual([]);
  expect((await w.call('PUT', path, { cookie: other.cookie, body: plan })).status).toBe(404);
  for (const bad of [{ amount: '0' }, { amount: '-1' }, { starts: '2027-02-30' }, { every: 'hour' }, { gap: 0 }]) expect((await w.call('PUT', path, { cookie: p.cookie, body: { ...plan, ...bad } })).status).toBe(400);
  await w.call('DELETE', path, { cookie: p.cookie });
  expect((await w.call('GET', '/v1/plans', { cookie: p.cookie })).body.plans).toEqual([]);
});
test('one reminder on the day, after nine, with the amount growing', async () => {
  const p = await confirmed(), starts = new Date(noon - 14 * 86_400_000).toISOString().slice(0, 10);
  await w.call('PUT', '/v1/vaults/0/plan', { cookie: p.cookie, body: { ...plan, starts } });
  await remindPlans(w.db, w.secrets, Date.parse(`${day}T08:59:00Z`));
  expect((await w.db.query("select 1 from outbox where kind = 'owner_plan'")).rowCount).toBe(0);
  await remindPlans(w.db, w.secrets, noon);
  await remindPlans(w.db, w.secrets, noon + 3_600_000);
  await w.sender.run();
  expect(w.sent.map(e => e.subject)).toEqual(['Time to save for "Rent"']);
  expect(w.sent[0]!.text).toContain('$7 goes into');
  expect(w.sent[0]!.text).toContain('#vault-0-add');
});
test.each([
  ['it is paused', async (p: { cookie: string }) => { await w.call('PUT', '/v1/vaults/0/plan', { cookie: p.cookie, body: { ...plan, paused: true } }); }],
  ['the money is already in', async (p: { address: string }) => { w.chain.emit('deposited', p.address, 0, { amount: 1n, balance: 1n }); await w.reader.run(); }],
  ['they turned these off', async (p: { cookie: string }) => { await w.call('PUT', '/v1/me/settings', { cookie: p.cookie, body: { ...settings, notify: { ...settings.notify, plans: false } } }); }],
  ['the vault was opened', async (p: { address: string }) => { w.chain.open(p.address, 0); await w.reader.run(); await w.sender.run(); w.sent.length = 0; }],
])('no reminder when %s', async (_why, change) => {
  const p = await confirmed();
  await w.call('PUT', '/v1/vaults/0/plan', { cookie: p.cookie, body: plan });
  await remindPlans(w.db, w.secrets, noon);
  await change(p as never);
  w.sent.splice(0, w.sent.length);
  await w.sender.run();
  expect(w.sent.filter(e => e.subject.startsWith('Time to save'))).toEqual([]);
  await tidy(w.db);
});
test('"I didn\'t spend it" only counts deposits Stellar confirmed, at their real amount', async () => {
  const p = await w.pair(), other = await w.signIn(), body = (txHash: string) => ({ txHash, category: 'food' });
  const e = w.chain.emit('deposited', p.address, 0, { amount: 70_000_000n, balance: 1n }), asked = w.chain.emit('early_asked', p.address, 0, { early_at: 1n });
  await w.reader.run();
  for (const h of [e.txHash, e.txHash, asked.txHash, 'f'.repeat(64)]) expect((await w.call('POST', '/v1/skips', { cookie: p.cookie, body: body(h) })).status).toBe(204);
  await w.call('POST', '/v1/skips', { cookie: other.cookie, body: body(e.txHash) });
  expect((await w.call('GET', '/v1/skips', { cookie: p.cookie })).body.items).toMatchObject([{ category: 'food', amount: '70000000', txHash: e.txHash }]);
  expect((await w.call('GET', '/v1/skips', { cookie: other.cookie })).body.items).toEqual([]);
  await w.call('DELETE', '/v1/me', { cookie: p.cookie });
  expect((await w.db.query('select 1 from skips where owner = $1', [p.address])).rowCount).toBe(0);
});
