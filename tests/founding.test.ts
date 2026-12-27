import { expect, test } from 'vitest';
import { world, nowSeconds } from './helpers.js';

test('signed enrolment, verified conversions, private feedback and erasure', async () => {
  const w = await world();
  try {
    const a = await w.signIn(), b = await w.signIn(), path = '/v1/me/founding';
    const enroll = (who: typeof a, referral?: string) => w.call('POST', path, { cookie: who.cookie, body: { address: who.address, referral } });
    const stats = async () => (await w.call('GET', '/v1/founding')).body;
    expect((await w.call('GET', path)).status).toBe(401);
    expect((await w.call('POST', path, { cookie: b.cookie, body: { address: a.address } })).status).toBe(403);
    const { body } = await enroll(a);
    expect(body.member.code).toHaveLength(32);
    await enroll(b, body.member.code);
    await enroll(b);
    await enroll(a, body.member.code);
    expect(await stats()).toMatchObject({ enrolled: 2, active: 0 });
    w.chain.put(b.address, 0, { openAt: nowSeconds() - 1 });
    w.chain.emit('created', b.address, 0);
    w.chain.emit('deposited', a.address, 1, { amount: 10n });
    await w.reader.run();
    expect((await stats()).active).toBe(0);
    for (const type of ['deposited','deposited','early_asked','early_cancelled','opened']) {
      w.chain.emit(type, b.address, 0, { amount: 10n, early_at: 123n });
    }
    await w.reader.run();
    expect(await stats()).toMatchObject({ active: 1, topped: 1, referred: 1, asked: 1, cancelled: 1, finished: 1 });
    expect((await w.call('GET', path, { cookie: a.cookie })).body.member.referrals).toBe(1);
    const submit = (rating: number) => w.call('PUT', path + '/feedback', { cookie: b.cookie, body: { address: b.address, rating, comment: 'Very private' } });
    expect((await submit(6)).status).toBe(400);
    expect((await submit(4)).status).toBe(204);
    await submit(5);
    expect(await stats()).toMatchObject({ responses: 1, rating: null });
    expect(JSON.stringify(await stats())).not.toContain(b.address);
    expect(JSON.stringify((await w.db.query('select * from founding')).rows)).not.toContain('Very private');
    await w.call('DELETE', '/v1/me', { cookie: b.cookie });
    expect(await stats()).toMatchObject({ enrolled: 1, active: 0, responses: 0 });
  } finally { await w.end(); }
});

test('the current vault contract counts once per wallet and excludes earlier vaults', async () => {
  const { VAULTS } = await import('./helpers.js');
  const { SECOND } = await import('../src/chain.js');
  const w = await world({ VAULTS_CONTRACT_ID: VAULTS });
  try {
    const { address, cookie } = await w.signIn();
    await w.call('POST', '/v1/me/founding', { cookie, body: { address } });
    w.chain.emit('created', address, 0, {}, { at: nowSeconds() - 3600 });
    w.chain.emit('deposited', address, 0, { amount: 10n });
    for (const id of [SECOND, SECOND + 1]) {
      w.chain.put(address, id);
      w.chain.emit2('created', address, id);
      w.chain.emit2('deposited', address, id, { amount: 10n });
    }
    await w.reader.run();
    expect((await w.call('GET', '/v1/founding')).body).toMatchObject({ active: 1, repeat: 1, topped: 0 });
    expect((await w.call('GET', '/v1/me/founding', { cookie })).body.member.vaults).toBe(2);
  } finally { await w.end(); }
});
