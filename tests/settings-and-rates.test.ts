import { afterEach, beforeEach, expect, test } from 'vitest';
import { readRates, refreshRates } from '../src/rates.js';
import { isQuiet } from '../src/settings.js';
import { nowSeconds, world, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const settings = { displayName: 'Ada', avatar: 3, currency: 'NGN', theme: 'auto', timezone: 'Africa/Lagos', hideBalance: true, monthlyGoal: '500000000', archived: [2], noticesSeenAt: 0, toured: true, notify: { before: true, day: true, messages: true, quiet: null as { from: number; to: number } | null } };
const good = { NGN: 1500, GHS: 15, KES: 129, ZAR: 18, GBP: 0.75, EUR: 0.9, CAD: 1.4, INR: 88 };
const answer = (rates: object, more = {}) => (async () => Response.json({ result: 'success', base_code: 'USD', time_last_update_unix: nowSeconds() - 60, rates, ...more })) as never;

test('preferences are saved privately, for one owner, and erased', async () => {
  const me = await w.signIn(), other = await w.signIn();
  expect((await w.call('GET', '/v1/me/settings', { cookie: me.cookie })).body).toEqual({ settings: null });
  expect((await w.call('PUT', '/v1/me/settings', { cookie: me.cookie, body: settings })).status).toBe(204);
  expect((await w.call('GET', '/v1/me/settings', { cookie: me.cookie })).body).toEqual({ settings });
  expect((await w.call('GET', '/v1/me/settings', { cookie: other.cookie })).body).toEqual({ settings: null });
  expect(JSON.stringify((await w.db.query('select * from owners')).rows)).not.toContain('Ada');
  await w.call('DELETE', '/v1/me', { cookie: me.cookie });
  expect((await w.db.query('select 1 from owners')).rowCount).toBe(0);
});
test.each([{ currency: 'XXX' }, { timezone: 'Mars/Base' }, { displayName: 'x'.repeat(41) }, { monthlyGoal: '-5' }, { extra: 1 }, { avatar: 99 }])('refuses %o', async wrong => {
  const me = await w.signIn();
  expect((await w.call('PUT', '/v1/me/settings', { cookie: me.cookie, body: { ...settings, ...wrong } })).status).toBe(400);
});
test('preferences and activity need a sign-in, and activity is only your own', async () => {
  for (const path of ['/v1/me/settings', '/v1/activity']) expect((await w.call('GET', path)).status).toBe(401);
  const p = await w.pair(), other = await w.signIn();
  w.chain.emit('created', p.address, 0, { open_at: 1n, target: 1n });
  w.chain.emit('deposited', p.address, 0, { amount: 250_000_000n, balance: 250_000_000n });
  await w.reader.run();
  const { body } = await w.call('GET', '/v1/activity', { cookie: p.cookie });
  expect(body).toMatchObject({ complete: true, gap: false, items: [{ type: 'created', vaultId: 0 }, { type: 'deposited', amount: '250000000' }] });
  expect((await w.call('GET', '/v1/activity', { cookie: other.cookie })).body.items).toEqual([]);
});
test('quiet hours can run over midnight, in the person\'s own time zone', () => {
  const at = (time: string) => Date.parse(`2026-12-26T${time}:00Z`), s = { timezone: 'Africa/Lagos', notify: { ...settings.notify, quiet: { from: 22, to: 7 } } };
  expect([at('20:59'), at('21:00'), at('05:59'), at('06:00')].map(t => isQuiet(s, t))).toEqual([false, true, true, false]);
});
test('reminders wait for quiet hours to end, and stop when turned off', async () => {
  const p = await w.pair(), hour = new Date().getUTCHours(), notify = { ...settings.notify, quiet: { from: hour, to: (hour + 2) % 24 } };
  await w.call('PUT', '/v1/me/email', { cookie: p.cookie, body: { email: 'ada@example.com' } });
  await w.sender.run();
  await w.call('POST', '/v1/email/confirm', { body: { token: w.tokenIn(w.sent[0]!) } });
  await w.sender.run();
  w.sent.length = 0;
  await w.call('PUT', '/v1/me/settings', { cookie: p.cookie, body: { ...settings, timezone: 'UTC', notify } });
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: 'Hold on' } });
  await w.sender.run();
  expect(w.sent).toHaveLength(0);
  w.later(2 * 3_600_000);
  await w.sender.run();
  expect(w.sent.map(e => e.subject)).toEqual(['A message from Tobi']);
  await w.call('PUT', '/v1/me/settings', { cookie: p.cookie, body: { ...settings, notify: { ...settings.notify, messages: false } } });
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: 'Again' } });
  await w.sender.run();
  expect(w.sent).toHaveLength(1);
});
test('exchange rates are kept, and a bad answer never replaces good ones', async () => {
  expect((await w.call('GET', '/v1/rates')).status).toBe(503);
  const now = Date.now();
  expect(await refreshRates(w.db, now, answer(good), true)).toBe(true);
  expect(await refreshRates(w.db, now + 3_600_000, answer({ ...good, NGN: 9 }), true)).toBe(false);
  for (const bad of [answer({ ...good, NGN: 0 }), answer({ ...good, KES: undefined }), answer({ ...good, EUR: 'x' }), answer(good, { base_code: 'EUR' }), (async () => new Response('', { status: 429 })) as never]) await expect(refreshRates(w.db, now + 86_400_000, bad, true)).rejects.toThrow();
  expect((await readRates(w.db))!.perUsd.NGN).toBe(1500);
  expect((await w.call('GET', '/v1/rates')).body.perUsd).toEqual({ USD: 1, ...good });
});
