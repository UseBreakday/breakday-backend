import type { FastifyRequest } from 'fastify';
import { Type as T, type TSchema } from 'typebox';
import type { buildApp, Parts } from './app.js';
import { transaction, type Q } from './db.js';
import { saveVault } from './vaults.js';

const MOST_MEMBERS = 20, MOST_GROUPS = 20, REACTIONS_A_DAY = 30, QUARTERS = [25, 50, 75, 100];
type App = Awaited<ReturnType<typeof buildApp>>;
export interface Tools {
  owner(req: FastifyRequest): Promise<string>;
  problem(status: number, code: string, message: string): Error;
  tight(max: number): object;
  answers<S extends TSchema>(ok: S): object;
  done: object;
}
const Id = T.Object({ id: T.String({ pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }) });
const Token = T.Object({ token: T.String({ minLength: 32, maxLength: 32, pattern: '^[A-Za-z0-9_-]{32}$' }) });
const Name = (max: number) => T.String({ minLength: 1, maxLength: max, pattern: '\\S' });
const About = { name: Name(40), cover: T.Integer({ minimum: 0, maximum: 11 }), target: T.String({ maxLength: 18, pattern: '^[1-9][0-9]*$' }), deadline: T.String({ pattern: '^20\\d\\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$' }) };
const Mine = { displayName: Name(30), vaultId: T.Integer({ minimum: 0, maximum: 4_294_967_295 }), showAmount: T.Boolean() };
const Kind = T.Union([T.Literal('clap'), T.Literal('fire'), T.Literal('heart'), T.Literal('star')]);
const Group = T.Object({
  id: T.String(), ...About, mine: T.Boolean(), saved: T.String(), link: T.Union([T.String(), T.Null()]),
  members: T.Array(T.Object({ id: T.String(), name: T.String(), me: T.Boolean(), saved: T.Union([T.String(), T.Null()]), vaultId: T.Union([T.Integer(), T.Null()]), showAmount: T.Boolean() })),
  reactions: T.Array(T.Object({ from: T.String(), to: T.String(), kind: Kind, at: T.Integer() })), milestones: T.Array(T.Object({ percent: T.Integer(), at: T.Integer() })),
});
interface GroupRow { id: string; owner: string; name_sealed: string; cover: number; target: string; deadline: string; token_sealed: string }

/** People saving towards one goal, each in a vault of their own. Nothing here can hold or move money. */
export function groupRoutes(app: App, { db, chain, secrets }: Parts, { owner, problem, tight, answers, done }: Tools): void {
  const gone = () => problem(404, 'group_not_found', 'We couldn\'t find that group.');
  const goodDay = (day: string) => { if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) throw problem(400, 'check_input', 'Check the date.'); };
  const own = async (address: string, vaultId: number) => {
    const v = await chain.vault(address, vaultId);
    if (!v || v.closed) throw problem(409, 'vault_needed', 'Pick one of your own vaults that is still shut.');
    return v;
  };
  const member = async (q: Q, id: string, address: string): Promise<string> => {
    const r = (await q.query<{ id: string }>('select id from members where group_id = $1 and address = $2', [id, address])).rows[0];
    // The same answer whether the group is private or doesn't exist.
    if (!r) throw gone();
    return r.id;
  };
  const SELECT = "select id, owner, name_sealed, cover, target, to_char(deadline, 'YYYY-MM-DD') as deadline, token_sealed from groups";

  const read = async (address: string) => {
    const groups = (await db.query<GroupRow>(`${SELECT} where id in (select group_id from members where address = $1) order by created_at desc`, [address])).rows, ids = groups.map(g => g.id);
    if (!ids.length) return [];
    const members = (await db.query<{ id: string; group_id: string; address: string; name_sealed: string; vault_id: string; show_amount: boolean; saved: string | null }>(
      'select m.id, m.group_id, m.address, m.name_sealed, m.vault_id, m.show_amount, case when v.closed then v.total_saved else v.balance end as saved from members m left join vaults v on v.owner = m.address and v.id = m.vault_id where m.group_id = any($1) order by m.joined_at', [ids])).rows;
    const reactions = (await db.query<{ group_id: string; from_member: string; to_member: string; kind: 'clap'; at: Date }>('select group_id, from_member, to_member, kind, at from (select *, row_number() over (partition by group_id order by id desc) as n from reactions where group_id = any($1)) r where n <= 40 order by id desc', [ids])).rows;
    const totals = new Map(ids.map(id => [id, members.filter(m => m.group_id === id).reduce((a, m) => a + BigInt(m.saved ?? 0), 0n)]));
    for (const g of groups) for (const p of QUARTERS) if (totals.get(g.id)! * 100n >= BigInt(g.target) * BigInt(p)) await db.query('insert into milestones (group_id, percent) values ($1, $2) on conflict do nothing', [g.id, p]);
    const milestones = (await db.query<{ group_id: string; percent: number; at: Date }>('select group_id, percent, at from milestones where group_id = any($1) order by percent', [ids])).rows, seconds = (d: Date) => Math.floor(d.getTime() / 1000);
    return groups.map(g => ({
      id: g.id, name: secrets.open(g.name_sealed), cover: g.cover, target: g.target, deadline: g.deadline, mine: g.owner === address, saved: totals.get(g.id)!.toString(), link: g.owner === address ? secrets.open(g.token_sealed) : null,
      members: members.filter(m => m.group_id === g.id).map(m => { const me = m.address === address; return { id: m.id, name: secrets.open(m.name_sealed), me, saved: me || m.show_amount ? m.saved ?? '0' : null, vaultId: me ? Number(m.vault_id) : null, showAmount: m.show_amount }; }),
      reactions: reactions.filter(r => r.group_id === g.id).map(r => ({ from: r.from_member, to: r.to_member, kind: r.kind, at: seconds(r.at) })), milestones: milestones.filter(m => m.group_id === g.id).map(m => ({ percent: m.percent, at: seconds(m.at) })),
    }));
  };

  app.get('/v1/groups', { schema: { response: answers(T.Object({ groups: T.Array(Group) })) } }, async req => ({ groups: await read(await owner(req)) }));
  app.post('/v1/groups', { ...tight(10), schema: { body: T.Object({ ...About, ...Mine }, { additionalProperties: false }), response: answers(T.Object({ id: T.String() })) } }, async req => {
    const address = await owner(req), b = req.body, token = secrets.token();
    goodDay(b.deadline);
    const vault = await own(address, b.vaultId);
    return transaction(db, async q => {
      await q.query('select pg_advisory_xact_lock(hashtext($1))', [`groups:${address}`]);
      if (((await q.query('select 1 from members where address = $1', [address])).rowCount ?? 0) >= MOST_GROUPS) throw problem(429, 'group_limit', `You can be in ${MOST_GROUPS} groups at once.`);
      await saveVault(q, address, vault);
      const id = (await q.query<{ id: string }>('insert into groups (owner, name_sealed, cover, target, deadline, token_sealed, token_hash) values ($1,$2,$3,$4,$5,$6,$7) returning id', [address, secrets.seal(b.name.trim()), b.cover, b.target, b.deadline, secrets.seal(token), secrets.hash('group', token)])).rows[0]!.id;
      await q.query('insert into members (group_id, address, name_sealed, vault_id, show_amount) values ($1,$2,$3,$4,$5)', [id, address, secrets.seal(b.displayName.trim()), b.vaultId, b.showAmount]);
      return { id };
    });
  });
  app.put('/v1/groups/:id', { ...tight(20), schema: { params: Id, body: T.Object(About, { additionalProperties: false }), response: done } }, async (req, reply) => {
    goodDay(req.body.deadline);
    const b = req.body, r = await db.query('update groups set name_sealed = $3, cover = $4, target = $5, deadline = $6 where id = $1 and owner = $2', [req.params.id, await owner(req), secrets.seal(b.name.trim()), b.cover, b.target, b.deadline]);
    if (!r.rowCount) throw gone();
    return reply.code(204).send(null);
  });
  /** Makes a new link. The old one stops working. */
  app.post('/v1/groups/:id/link', { ...tight(10), schema: { params: Id, response: answers(T.Object({ link: T.String() })) } }, async req => {
    const token = secrets.token(), r = await db.query('update groups set token_sealed = $3, token_hash = $4 where id = $1 and owner = $2', [req.params.id, await owner(req), secrets.seal(token), secrets.hash('group', token)]);
    if (!r.rowCount) throw gone();
    return { link: token };
  });

  /* Joining. The link shows the plan, and never who is in it or how much they have. */
  const byToken = async (q: Q, token: string) => {
    const g = (await q.query<GroupRow>(`${SELECT} where token_hash = $1`, [secrets.hash('group', token)])).rows[0];
    if (!g) throw problem(404, 'link_not_valid', 'This link doesn\'t work any more.');
    return g;
  };
  app.get('/v1/groups/join/:token', { ...tight(30), schema: { params: Token, response: answers(T.Object({ ...About, people: T.Integer() })) } }, async req => {
    const g = await byToken(db, req.params.token);
    return { name: secrets.open(g.name_sealed), cover: g.cover, target: g.target, deadline: g.deadline, people: (await db.query('select 1 from members where group_id = $1', [g.id])).rowCount ?? 0 };
  });
  app.post('/v1/groups/join/:token', { ...tight(10), schema: { params: Token, body: T.Object(Mine, { additionalProperties: false }), response: answers(T.Object({ id: T.String() })) } }, async req => {
    const address = await owner(req), b = req.body, vault = await own(address, b.vaultId);
    return transaction(db, async q => {
      const g = await byToken(q, req.params.token);
      await q.query('select 1 from groups where id = $1 for update', [g.id]);
      const people = (await q.query<{ address: string }>('select address from members where group_id = $1', [g.id])).rows;
      if (people.some(p => p.address === address)) throw problem(409, 'already_in', 'You\'re already in this group.');
      if (people.length >= MOST_MEMBERS) throw problem(409, 'group_full', 'This group is full.');
      if (((await q.query('select 1 from members where address = $1', [address])).rowCount ?? 0) >= MOST_GROUPS) throw problem(429, 'group_limit', `You can be in ${MOST_GROUPS} groups at once.`);
      await saveVault(q, address, vault);
      await q.query('insert into members (group_id, address, name_sealed, vault_id, show_amount) values ($1,$2,$3,$4,$5)', [g.id, address, secrets.seal(b.displayName.trim()), b.vaultId, b.showAmount]);
      return { id: g.id };
    });
  });
  app.put('/v1/groups/:id/me', { ...tight(20), schema: { params: Id, body: T.Object(Mine, { additionalProperties: false }), response: done } }, async (req, reply) => {
    const address = await owner(req), b = req.body, me = await member(db, req.params.id, address), vault = await own(address, b.vaultId);
    await transaction(db, async q => {
      await saveVault(q, address, vault);
      await q.query('update members set name_sealed = $2, vault_id = $3, show_amount = $4 where id = $1', [me, secrets.seal(b.displayName.trim()), b.vaultId, b.showAmount]);
    });
    return reply.code(204).send(null);
  });
  app.delete('/v1/groups/:id/me', { schema: { params: Id, response: done } }, async (req, reply) => {
    const address = await owner(req);
    await transaction(db, async q => { await member(q, req.params.id, address); await leave(q, address, req.params.id); });
    return reply.code(204).send(null);
  });
  app.delete('/v1/groups/:id/members/:member', { schema: { params: T.Object({ ...Id.properties, member: Id.properties.id }), response: done } }, async (req, reply) => {
    const address = await owner(req), r = await db.query('delete from members m using groups g where g.id = m.group_id and g.id = $1 and g.owner = $2 and m.id = $3 and m.address <> $2', [req.params.id, address, req.params.member]);
    if (!r.rowCount) throw gone();
    return reply.code(204).send(null);
  });
  app.post('/v1/groups/:id/react', { ...tight(30), schema: { params: Id, body: T.Object({ to: Id.properties.id, kind: Kind }, { additionalProperties: false }), response: done } }, async (req, reply) => {
    const { id } = req.params, me = await member(db, id, await owner(req));
    if (((await db.query("select 1 from reactions where from_member = $1 and at > now() - interval '1 day'", [me])).rowCount ?? 0) >= REACTIONS_A_DAY) throw problem(429, 'slow_down', 'That\'s a lot of cheering for one day. Try again tomorrow.');
    const r = await db.query('insert into reactions (group_id, from_member, to_member, kind) select $1, $2, id, $4 from members where id = $3 and group_id = $1 and id <> $2', [id, me, req.body.to, req.body.kind]);
    if (!r.rowCount) throw gone();
    return reply.code(204).send(null);
  });
}

/** Takes someone out. The group passes to whoever joined next, and ends when nobody is left. */
export async function leave(q: Q, address: string, group?: string): Promise<void> {
  await q.query('delete from members where address = $1 and ($2::uuid is null or group_id = $2)', [address, group ?? null]);
  await q.query('update groups g set owner = (select address from members m where m.group_id = g.id order by joined_at limit 1) where g.owner = $1 and ($2::uuid is null or g.id = $2) and exists (select 1 from members m where m.group_id = g.id)', [address, group ?? null]);
  await q.query('delete from groups g where g.owner = $1 and ($2::uuid is null or g.id = $2) and not exists (select 1 from members m where m.group_id = g.id)', [address, group ?? null]);
}
