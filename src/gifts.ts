import { Type as T } from 'typebox';
import type { buildApp, Parts } from './app.js';
import { SECOND, type Vault } from './chain.js';
import { transaction, type Q } from './db.js';
import type { Tools } from './groups.js';
import { saveVault } from './vaults.js';

const LINKS_A_DAY = 20, NOTES_A_DAY = 50;
type App = Awaited<ReturnType<typeof buildApp>>;
const Token = T.Object({ token: T.String({ minLength: 32, maxLength: 32, pattern: '^[A-Za-z0-9_-]{32}$' }) });
const VaultId = T.Object({ id: T.Integer({ minimum: SECOND, maximum: 4_294_967_295 }) });
const Name = T.String({ minLength: 1, maxLength: 40, pattern: '\\S' }), Text = T.String({ maxLength: 280 });
const Occasion = T.Union((['birthday', 'graduation', 'wedding', 'christmas', 'child', 'anniversary', 'other'] as const).map(o => T.Literal(o)));
const Maybe = <S extends Parameters<typeof T.Union>[0][number]>(s: S) => T.Union([s, T.Null()]);
const Rule = T.Object({ tag: T.String(), percent: Maybe(T.Integer()) });

/** Links for adding to someone's vault, and cards for gifts. Money only ever moves on Stellar, between wallets and the contract. */
export function giftRoutes(app: App, { db, chain, secrets }: Parts, { owner, problem, tight, answers, done }: Tools): void {
  const gone = () => problem(404, 'link_not_valid', 'This link doesn\'t work any more.');
  const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
  const own = async (address: string, id: number): Promise<Vault> => {
    const v = await chain.vault(address, id);
    if (!v) throw problem(404, 'vault_not_found', 'We couldn\'t find that vault.');
    if (v.closed) throw problem(409, 'vault_opened', 'This vault has already been opened.');
    return v;
  };
  const limit = async (q: Q, table: 'pots' | 'cards' | 'notes', who: 'owner' | 'giver' | 'sender', address: string, most: number) => {
    await q.query('select pg_advisory_xact_lock(hashtext($1))', [`${table}:${address}`]);
    if (((await q.query(`select 1 from ${table} where ${who} = $1 and created_at > now() - interval '1 day'`, [address])).rowCount ?? 0) >= most) throw problem(429, 'slow_down', 'That\'s a lot for one day. Try again tomorrow.');
  };

  /* A link for adding to a vault */
  app.put('/v1/vaults/:id/pot', { ...tight(20), schema: { params: VaultId, body: T.Object({ ownerName: Name, showProgress: T.Boolean() }, { additionalProperties: false }), response: answers(T.Object({ link: T.String() })) } }, async req => {
    const address = await owner(req), { id } = req.params, b = req.body, vault = await own(address, id), token = secrets.token();
    return transaction(db, async q => {
      await limit(q, 'pots', 'owner', address, LINKS_A_DAY);
      await saveVault(q, address, vault);
      const r = await q.query<{ token_sealed: string }>(
        `insert into pots (owner, vault_id, owner_name_sealed, show_progress, token_sealed, token_hash) values ($1,$2,$3,$4,$5,$6)
         on conflict (owner, vault_id) do update set owner_name_sealed = excluded.owner_name_sealed, show_progress = excluded.show_progress returning token_sealed`,
        [address, id, secrets.seal(b.ownerName.trim()), b.showProgress, secrets.seal(token), secrets.hash('pot', token)]);
      return { link: secrets.open(r.rows[0]!.token_sealed) };
    });
  });
  app.delete('/v1/vaults/:id/pot', { schema: { params: VaultId, response: done } }, async (req, reply) => {
    await db.query('delete from pots where owner = $1 and vault_id = $2', [await owner(req), req.params.id]);
    return reply.code(204).send(null);
  });
  const Pot = T.Object({ vaultId: T.Integer(), link: T.String(), ownerName: T.String(), showProgress: T.Boolean() });
  app.get('/v1/pots', { schema: { response: answers(T.Object({ pots: T.Array(Pot) })) } }, async req => {
    const { rows } = await db.query<{ vault_id: string; token_sealed: string; owner_name_sealed: string; show_progress: boolean }>('select vault_id, token_sealed, owner_name_sealed, show_progress from pots where owner = $1 limit 1000', [await owner(req)]);
    return { pots: rows.map(p => ({ vaultId: Number(p.vault_id), link: secrets.open(p.token_sealed), ownerName: secrets.open(p.owner_name_sealed), showProgress: p.show_progress })) };
  });
  app.get('/v1/pot/:token', { ...tight(30), schema: { params: Token, response: answers(T.Object({ owner: T.String(), vaultId: T.Integer(), ownerName: T.String(), name: T.String(), openAt: T.Integer(), rule: Rule, accepting: T.Boolean(), progress: Maybe(T.Integer()) })) } }, async req => {
    const p = (await db.query<{ owner: string; vault_id: string; owner_name_sealed: string; show_progress: boolean }>('select owner, vault_id, owner_name_sealed, show_progress from pots where token_hash = $1', [secrets.hash('pot', req.params.token)])).rows[0];
    if (!p) throw gone();
    // Asked fresh, because someone is about to pay because of the answer.
    const v = await chain.vault(p.owner, Number(p.vault_id));
    if (!v) throw gone();
    const now = Math.floor(Date.now() / 1000);
    return { owner: p.owner, vaultId: v.id, ownerName: secrets.open(p.owner_name_sealed), name: v.name, openAt: v.openAt, rule: v.rule, accepting: v.accepting && !v.closed && v.earlyAt === null && now < v.openAt, progress: p.show_progress ? Math.min(100, Number(v.balance * 100n / v.target)) : null };
  });

  /* A name and message with a payment */
  app.post('/v1/notes', { ...tight(10), schema: { body: T.Object({ txHash: T.String({ pattern: '^[0-9a-f]{64}$' }), name: Name, text: Text }, { additionalProperties: false }), response: done } }, async (req, reply) => {
    const address = await owner(req), b = req.body, text = b.text.trim();
    await transaction(db, async q => {
      await limit(q, 'notes', 'sender', address, NOTES_A_DAY);
      await q.query('insert into notes (sender, tx_hash, name_sealed, text_sealed) values ($1,$2,$3,$4) on conflict do nothing', [address, b.txHash, secrets.seal(b.name.trim()), text ? secrets.seal(text) : null]);
    });
    return reply.code(204).send(null);
  });
  const Added = T.Object({ vaultId: T.Integer(), from: T.String(), amount: T.String(), at: T.Integer(), txHash: T.String(), name: Maybe(T.String()), text: Maybe(T.String()) });
  app.get('/v1/added', { schema: { response: answers(T.Object({ items: T.Array(Added) })) } }, async req => {
    const { rows } = await db.query<{ vault_id: string; sender: string; amount: string; at: string; tx_hash: string; name_sealed: string | null; text_sealed: string | null }>(
      `select e.vault_id, e.sender, e.amount, e.at, e.tx_hash, n.name_sealed, n.text_sealed from events e left join notes n on n.tx_hash = e.tx_hash and n.sender = e.sender
       where e.owner = $1 and e.type = 'contributed' order by e.id desc limit 500`, [await owner(req)]);
    return { items: rows.map(r => ({ vaultId: Number(r.vault_id), from: r.sender, amount: r.amount, at: Number(r.at), txHash: r.tx_hash, name: r.name_sealed && secrets.open(r.name_sealed), text: r.text_sealed && secrets.open(r.text_sealed) })) };
  });

  /* The card with a gift */
  const Card = { fromName: Name, text: Text, occasion: Occasion };
  app.post('/v1/cards', { ...tight(10), schema: { body: T.Object({ giftId: T.Integer({ minimum: 0, maximum: 4_294_967_295 }), ...Card }, { additionalProperties: false }), response: answers(T.Object({ link: T.String() })) } }, async req => {
    const address = await owner(req), b = req.body, token = secrets.token(), text = b.text.trim();
    if (!(await chain.gift(address, b.giftId))) throw problem(404, 'gift_not_found', 'We couldn\'t find that gift.');
    return transaction(db, async q => {
      await limit(q, 'cards', 'giver', address, LINKS_A_DAY);
      const r = await q.query<{ token_sealed: string }>(
        `insert into cards (giver, gift_id, from_name_sealed, text_sealed, occasion, token_sealed, token_hash) values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (giver, gift_id) do update set from_name_sealed = excluded.from_name_sealed, text_sealed = excluded.text_sealed, occasion = excluded.occasion returning token_sealed`,
        [address, b.giftId, secrets.seal(b.fromName.trim()), text ? secrets.seal(text) : null, b.occasion, secrets.seal(token), secrets.hash('card', token)]);
      return { link: secrets.open(r.rows[0]!.token_sealed) };
    });
  });
  app.get('/v1/cards', { schema: { response: answers(T.Object({ cards: T.Array(T.Object({ giftId: T.Integer(), link: T.String(), at: T.Integer(), ...Card })) })) } }, async req => {
    const { rows } = await db.query<{ gift_id: string; from_name_sealed: string; text_sealed: string | null; occasion: 'other'; token_sealed: string; created_at: Date }>('select * from cards where giver = $1 order by gift_id desc limit 200', [await owner(req)]);
    return { cards: rows.map(c => ({ giftId: Number(c.gift_id), link: secrets.open(c.token_sealed), at: seconds(c.created_at), fromName: secrets.open(c.from_name_sealed), text: c.text_sealed ? secrets.open(c.text_sealed) : '', occasion: c.occasion })) };
  });
  app.get('/v1/card/:token', { ...tight(30), schema: { params: Token, response: answers(T.Object({ giver: T.String(), giftId: T.Integer(), recipient: T.String(), name: T.String(), amount: T.String(), openAt: T.Integer(), rule: Rule, state: T.String(), ...Card })) } }, async req => {
    const c = (await db.query<{ giver: string; gift_id: string; from_name_sealed: string; text_sealed: string | null; occasion: 'other' }>('select giver, gift_id, from_name_sealed, text_sealed, occasion from cards where token_hash = $1', [secrets.hash('card', req.params.token)])).rows[0];
    const g = c && await chain.gift(c.giver, Number(c.gift_id));
    if (!c || !g) throw gone();
    return { giver: c.giver, giftId: g.id, recipient: g.recipient, name: g.name, amount: g.amount.toString(), openAt: g.openAt, rule: g.rule, state: g.state, fromName: secrets.open(c.from_name_sealed), text: c.text_sealed ? secrets.open(c.text_sealed) : '', occasion: c.occasion };
  });
}
