import { afterEach, beforeEach, expect, test } from 'vitest';
import { nowSeconds, world, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.end(); });
const future = '2027-12-01', about = { name: 'Lagos to Accra', cover: 2, target: '1000000000', deadline: future };
const saver = async (dollars: number, id = 0) => { const p = await w.signIn(); w.chain.put(p.address, id, { balance: BigInt(dollars) * 10_000_000n, target: 1_000_000_000n }); return p; };
const mine = (displayName: string, showAmount = false, vaultId = 0) => ({ displayName, vaultId, showAmount });
const group = async (dollars = 20, showAmount = false) => {
  const ada = await saver(dollars), { body } = await w.call('POST', '/v1/groups', { cookie: ada.cookie, body: { ...about, ...mine('Ada', showAmount) } }), g = (await w.call('GET', '/v1/groups', { cookie: ada.cookie })).body.groups[0];
  return { ada, id: body.id as string, link: g.link as string };
};
const groups = async (p: { cookie: string }) => (await w.call('GET', '/v1/groups', { cookie: p.cookie })).body.groups;

test('a shared link invites without any email, and shows only what the owner allows', async () => {
  const me = await saver(25), path = '/v1/vaults/0/friend';
  const { link } = (await w.call('POST', `${path}/link`, { cookie: me.cookie, body: { firstName: 'Tobi', ownerName: 'Ada' } })).body;
  expect((await w.call('GET', '/v1/vaults', { cookie: me.cookie })).body.vaults[0].friend).toMatchObject({ status: 'invited', link, alerts: false, shareAmount: false });
  await w.call('PUT', `${path}/share`, { cookie: me.cookie, body: { progress: true, amount: false } });
  expect((await w.call('GET', `/v1/friend/${link}`)).body.vault).toMatchObject({ progress: null, amount: null });
  await w.call('POST', `/v1/friend/${link}/accept`);
  expect((await w.call('GET', `/v1/friend/${link}`)).body).toMatchObject({ alerts: false, vault: { progress: 25, amount: null } });
  await w.call('PUT', `${path}/share`, { cookie: me.cookie, body: { progress: false, amount: true } });
  expect((await w.call('GET', `/v1/friend/${link}`)).body.vault).toMatchObject({ progress: null, amount: '250000000' });
  w.chain.ask(me.address, 0);
  await w.work();
  expect(w.sent).toHaveLength(0);
  expect((await w.call('GET', '/v1/vaults', { cookie: me.cookie })).body.vaults[0].friend.link).toBeNull();
});
test('alerts need a yes from the address itself, not just from whoever has the link', async () => {
  const me = await saver(25), { link } = (await w.call('POST', '/v1/vaults/0/friend/link', { cookie: me.cookie, body: { firstName: 'Tobi', ownerName: 'Ada' } })).body, email = { email: 'tobi@example.com' };
  expect((await w.call('POST', `/v1/friend/${link}/email`, { body: email })).status).toBe(409);
  await w.call('POST', `/v1/friend/${link}/accept`);
  expect((await w.call('POST', `/v1/friend/${link}/email`, { body: email })).status).toBe(204);
  expect((await w.call('GET', `/v1/friend/${link}`)).status).toBe(404);
  w.chain.ask(me.address, 0);
  await w.work();
  expect(w.sent.map(e => e.subject)).toEqual(['Ada chose you as their Breakday friend']);
  const next = w.tokenIn(w.sent[0]!);
  expect(next).not.toBe(link);
  await w.call('POST', `/v1/friend/${next}/accept`);
  await w.work();
  expect(w.sent[1]!.subject).toMatch(/wants to open their vault early/);
});
test('a group adds up, and amounts stay private unless someone shows theirs', async () => {
  const { ada, id, link } = await group(20), ben = await saver(30), chi = await saver(10);
  expect((await w.call('GET', `/v1/groups/join/${link}`)).body).toEqual({ ...about, people: 1 });
  for (const [p, name, show] of [[ben, 'Ben', false], [chi, 'Chi', true]] as const) expect((await w.call('POST', `/v1/groups/join/${link}`, { cookie: p.cookie, body: mine(name, show) })).body).toEqual({ id });
  const [g] = await groups(ada);
  expect([g.saved, g.mine, g.milestones.map((m: { percent: number }) => m.percent)]).toEqual(['600000000', true, [25, 50]]);
  expect(g.members.map((m: { name: string; saved: string | null; vaultId: number | null }) => [m.name, m.saved, m.vaultId])).toEqual([['Ada', '200000000', 0], ['Ben', null, null], ['Chi', '100000000', null]]);
  const [b] = await groups(ben);
  expect([b.mine, b.link, b.members[0].saved]).toEqual([false, null, null]);
  expect(JSON.stringify(b)).not.toContain(ada.address);
  expect((await w.call('POST', `/v1/groups/join/${link}`, { cookie: ben.cookie, body: mine('Ben') })).body.error.code).toBe('already_in');
});
test('nobody outside a group can see or change it', async () => {
  const { id, ada } = await group(), out = await saver(5), first = (await groups(ada))[0].members[0].id;
  expect(await groups(out)).toEqual([]);
  for (const [method, path, body] of [['PUT', '', about], ['POST', '/link', undefined], ['PUT', '/me', mine('X')], ['DELETE', '/me', undefined], ['DELETE', `/members/${first}`, undefined], ['POST', '/react', { to: first, kind: 'fire' }]] as const) {
    expect((await w.call(method, `/v1/groups/${id}${path}`, { cookie: out.cookie, ...(body ? { body } : {}) })).status, `${method} ${path}`).toBe(404);
    expect((await w.call(method, `/v1/groups/${id}${path}`, body ? { body } : {})).status).toBe(401);
  }
});
test('only the owner edits, renews the link and removes people', async () => {
  const { ada, id, link } = await group(), ben = await saver(30);
  await w.call('POST', `/v1/groups/join/${link}`, { cookie: ben.cookie, body: mine('Ben') });
  expect((await w.call('PUT', `/v1/groups/${id}`, { cookie: ben.cookie, body: about })).status).toBe(404);
  expect((await w.call('PUT', `/v1/groups/${id}`, { cookie: ada.cookie, body: { ...about, name: 'New name' } })).status).toBe(204);
  const next = (await w.call('POST', `/v1/groups/${id}/link`, { cookie: ada.cookie })).body.link;
  expect([(await w.call('GET', `/v1/groups/join/${link}`)).status, (await w.call('GET', `/v1/groups/join/${next}`)).body.name]).toEqual([404, 'New name']);
  const them = (await groups(ada))[0].members[1].id, self = (await groups(ada))[0].members[0].id;
  expect((await w.call('DELETE', `/v1/groups/${id}/members/${self}`, { cookie: ada.cookie })).status).toBe(404);
  expect((await w.call('DELETE', `/v1/groups/${id}/members/${them}`, { cookie: ada.cookie })).status).toBe(204);
  expect(await groups(ben)).toEqual([]);
});
test('a group needs a real vault of your own that is still shut', async () => {
  const { link } = await group(), ben = await saver(30), other = await saver(1, 5);
  w.chain.put(ben.address, 1, { closed: true });
  for (const [p, id] of [[ben, 1], [ben, 5], [other, 0]] as const) expect((await w.call('POST', `/v1/groups/join/${link}`, { cookie: p.cookie, body: mine('X', false, id) })).body.error.code).toBe('vault_needed');
  expect((await w.call('POST', '/v1/groups', { cookie: ben.cookie, body: { ...about, deadline: '2027-02-30', ...mine('Ben') } })).status).toBe(400);
});
test('cheering, leaving and erasing', async () => {
  const { ada, id, link } = await group(), ben = await saver(30);
  await w.call('POST', `/v1/groups/join/${link}`, { cookie: ben.cookie, body: mine('Ben') });
  const [a, b] = (await groups(ada))[0].members;
  expect((await w.call('POST', `/v1/groups/${id}/react`, { cookie: ada.cookie, body: { to: b.id, kind: 'fire' } })).status).toBe(204);
  expect((await w.call('POST', `/v1/groups/${id}/react`, { cookie: ada.cookie, body: { to: a.id, kind: 'fire' } })).status).toBe(404);
  expect((await groups(ben))[0].reactions).toMatchObject([{ from: a.id, to: b.id, kind: 'fire' }]);
  await w.call('DELETE', '/v1/me', { cookie: ada.cookie });
  const [left] = await groups(ben);
  expect([left.mine, left.members.length, left.reactions]).toEqual([true, 1, []]);
  await w.call('DELETE', `/v1/groups/${id}/me`, { cookie: ben.cookie });
  expect((await w.db.query('select 1 from groups')).rowCount).toBe(0);
});
test('money already taken out still counts for the group', async () => {
  const { ada } = await group(20);
  w.chain.put(ada.address, 0, { totalSaved: 200_000_000n, openAt: nowSeconds() - 5 });
  w.chain.open(ada.address, 0);
  await w.work();
  expect((await groups(ada))[0].saved).toBe('200000000');
});
