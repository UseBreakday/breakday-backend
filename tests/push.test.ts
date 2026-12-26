import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { generateRequestDetails } from 'web-push';
import { remind, remindPlans } from '../src/chores.js';
import { readConfig } from '../src/config.js';
import { deliverWith, goodEndpoint, pushKeys } from '../src/push.js';
import { env, nowSeconds, WEB, world, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const device = (host = 'fcm.googleapis.com') => {
  const pair = createECDH('prime256v1'), auth = randomBytes(16).toString('base64url');
  return { pair, endpoint: `https://${host}/fcm/send/${randomBytes(12).toString('hex')}`, keys: { p256dh: pair.generateKeys('base64url'), auth } };
};
const on = (p: { cookie: string }, d = device()) => w.call('PUT', '/v1/devices', { cookie: p.cookie, body: { endpoint: d.endpoint, keys: d.keys } }).then(r => ({ ...d, status: r.status }));
/** An owner with a vault and a phone that has had its first notification. */
const phoned = async (id = 0) => { const p = await w.pair(id), d = await on(p); await w.pusher.run(); w.taps.length = 0; return { ...p, ...d }; };
const settings = (notify: object) => ({ displayName: 'Ada', avatar: 0, currency: 'USD', theme: 'auto', timezone: 'UTC', hideBalance: false, monthlyGoal: '', archived: [], noticesSeenAt: 0, toured: true, notify: { before: true, day: true, messages: true, plans: true, added: true, quiet: null, ...notify } });

test('a new device hears that it worked, once', async () => {
  const p = await w.signIn(), d = await on(p);
  expect(d.status).toBe(204);
  expect((await on(p, d)).status).toBe(204);
  await w.pusher.run();
  expect(w.taps).toMatchObject([{ title: 'Notifications are on', endpoint: d.endpoint }]);
});

test('only real push services are ever contacted', async () => {
  const p = await w.signIn();
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x', 'https://a:b@fcm.googleapis.com/x', 'https://169.254.169.254/latest/meta', 'https://localhost/xxxxxxx', 'https://notify.windows.com.evil.example/']) {
    expect(goodEndpoint(bad)).toBe(false);
    expect((await w.call('PUT', '/v1/devices', { cookie: p.cookie, body: { endpoint: bad, keys: device().keys } })).status).toBe(400);
  }
  for (const good of ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'wns2-by3p.notify.windows.com']) expect(goodEndpoint(`https://${good}/abc`)).toBe(true);
  expect((await w.call('PUT', '/v1/devices', { body: { endpoint: device().endpoint, keys: device().keys } })).status).toBe(401);
});

test('a friend’s message and someone’s money each buzz once, without showing amounts or the message', async () => {
  const p = await phoned();
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: 'Leave the $250 where it is' } });
  w.chain.emit('contributed', p.address, 0, { amount: 30_000_000n, from: p.address });
  w.chain.put(p.address, 1_000_000_000, { name: 'Trip' });
  w.chain.emit2('contributed', p.address, 1_000_000_000, { amount: 30_000_000n, from: p.address });
  await w.reader.run();
  await w.db.query("insert into vaults (owner, id, name, open_at, closed) values ($1, 1000000000, 'Trip', $2, false) on conflict do nothing", [p.address, nowSeconds() + 9e5]).catch(() => {});
  await w.pusher.run();
  await w.db.query('delete from reader');
  await w.reader.run();
  await w.pusher.run();
  expect(w.taps.map(t => [t.title, t.to])).toEqual([['Tobi wrote to you', '#vault-0'], ['Someone added money', '#vault-1000000000']]);
  expect(JSON.stringify(w.taps)).not.toMatch(/\$|250|Leave/);
});

test('opening days are announced to phones without an email address', async () => {
  const p = await phoned(), now = nowSeconds();
  await w.db.query('update vaults set open_at = $1', [now + 7200]);
  await remind(w.db);
  await remind(w.db);
  await w.pusher.run();
  w.later(7300_000);
  await remind(w.db, now + 7300);
  await w.pusher.run();
  expect(w.taps.map(t => t.title)).toEqual(['Almost the day', 'Today is the day']);
  expect((await w.db.query("select 1 from outbox where kind like 'owner_%' and owner = $1", [p.address])).rowCount).toBe(0);
});

test('a plan reminds a phone, and stays quiet if the money is already in', async () => {
  const p = await phoned(), day = new Date().toISOString().slice(0, 10), noon = Date.parse(`${day}T12:00:00Z`);
  await w.db.query("insert into plans (owner, vault_id, amount, every, starts) values ($1, 0, 50000000, 'day', $2)", [p.address, day]);
  await remindPlans(w.db, w.secrets, noon);
  await w.db.query("update pushes set next_at = now() - interval '1 minute' where kind = 'plan'");
  await w.pusher.run();
  expect(w.taps).toMatchObject([{ to: '#vault-0-add' }]);
  await w.db.query("delete from pushes where kind = 'plan'");
  w.chain.emit('deposited', p.address, 0, { amount: 5n });
  await w.reader.run();
  await remindPlans(w.db, w.secrets, noon);
  await w.pusher.run();
  expect(w.taps).toHaveLength(1);
});

test('choices and quiet hours are followed at the last moment', async () => {
  const p = await phoned(), hour = new Date().getUTCHours();
  const say = async (text: string, notify: object) => {
    await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text } });
    expect((await w.call('PUT', '/v1/me/settings', { cookie: p.cookie, body: settings(notify) })).status).toBe(204);
    await w.pusher.run();
  };
  await say('one', { messages: false });
  expect(w.taps).toHaveLength(0);
  await say('two', { quiet: { from: hour, to: (hour + 2) % 24 } });
  expect(w.taps).toHaveLength(0);
  w.later(3 * 3600_000);
  await w.pusher.run();
  expect(w.taps).toHaveLength(1);
});

test('a phone that turned them off is forgotten, and a busy service is tried again', async () => {
  const p = await phoned(), other = await on(p);
  await w.pusher.run();
  w.taps.length = 0;
  w.phone.answer = to => (to.endpoint === p.endpoint ? 'gone' : 'later');
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: 'Hi' } });
  await w.pusher.run();
  expect((await w.db.query('select 1 from devices')).rowCount).toBe(1);
  w.phone.answer = () => 'ok';
  await w.pusher.run();
  expect(w.taps).toHaveLength(0);
  w.later(120_000);
  await w.pusher.run();
  expect(w.taps).toMatchObject([{ endpoint: other.endpoint }]);
});

test('a device follows the wallet that signed in last, and signing out or erasing stops it', async () => {
  const p = await phoned(), next = await w.signIn();
  await on(next, p);
  await w.call('POST', `/v1/friend/${p.token}/messages`, { body: { text: 'Hi' } });
  await w.pusher.run();
  expect(w.taps).toHaveLength(0);
  await w.call('POST', '/v1/devices/forget', { body: { endpoint: p.endpoint } });
  expect((await w.db.query('select 1 from devices')).rowCount).toBe(0);
  await on(next);
  await w.call('DELETE', '/v1/me', { cookie: next.cookie });
  expect((await w.db.query('select 1 from devices union all select 1 from pushes where owner = $1', [next.address])).rowCount).toBe(0);
});

test('addresses from push services are sealed in the database', async () => {
  const p = await phoned();
  expect(JSON.stringify((await w.db.query('select * from devices')).rows)).not.toContain(p.endpoint);
  expect(w.logs.join()).not.toContain(p.endpoint);
});

test('without a key, notifications are off and say so', async () => {
  expect((await w.call('GET', '/v1/features')).body.push).toMatch(/^[\w-]{87}$/);
  expect(readConfig(env({ PUSH_KEY: '' })).push).toBeNull();
  expect(() => readConfig(env({ PUSH_KEY: 'short' }))).toThrow(/PUSH_KEY/);
  const off = await world({ PUSH_KEY: '' });
  try {
    const p = await off.signIn(), d = device();
    expect((await off.call('GET', '/v1/features')).body.push).toBeNull();
    expect((await off.call('PUT', '/v1/devices', { cookie: p.cookie, body: { endpoint: d.endpoint, keys: d.keys } })).status).toBe(503);
  } finally { await off.end(); }
});

test('what leaves here can be read by that one device, and by nobody on the way', async () => {
  const d = device(), keys = pushKeys(randomBytes(32));
  const r = generateRequestDetails(d, JSON.stringify({ title: 'Hello' }), { vapidDetails: { subject: 'mailto:hello@usedaybreak.org', ...keys }, TTL: 60 }), body = r.body as Buffer;
  expect(body.toString('latin1')).not.toContain('Hello');
  // The device's side, as RFC 8291 describes it.
  const salt = body.subarray(0, 16), size = body[20]!, sender = body.subarray(21, 21 + size), secret = d.pair.computeSecret(sender);
  const ikm = Buffer.from(hkdfSync('sha256', secret, Buffer.from(d.keys.auth, 'base64url'), Buffer.concat([Buffer.from('WebPush: info\0'), d.pair.getPublicKey(), sender]), 32));
  const part = (info: string, n: number) => Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(`Content-Encoding: ${info}\0`), n));
  const sealed = body.subarray(21 + size), open = createDecipheriv('aes-128-gcm', part('aes128gcm', 16), part('nonce', 12));
  open.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
  expect(plain.subarray(0, plain.lastIndexOf(2)).toString()).toBe('{"title":"Hello"}');
  expect(await deliverWith(keys, WEB)({ ...d, endpoint: 'https://evil.example/x' }, { title: '', body: '', to: '', tag: '' })).toBe('gone');
});
