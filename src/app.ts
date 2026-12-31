import { chat, ChatError } from "./chat.js";
import { metrics, membership } from './founding.js';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { StrKey } from '@stellar/stellar-sdk';
import Fastify, { type FastifyReply, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { Type as T } from 'typebox';
import type { Chain } from './chain.js';
import type { Config } from './config.js';
import { transaction, type Db } from './db.js';
import { deviceRoutes } from './devices.js';
import { giftRoutes } from './gifts.js';
import { groupRoutes, leave } from './groups.js';
import { queue } from './outbox.js';
import { nudge } from './push.js';
import { readRates } from './rates.js';
import type { Every } from './schedule.js';
import type { Secrets } from './secrets.js';
import { goodTimezone, Settings } from './settings.js';
import { SESSION_SECONDS, SignIn } from './signin.js';
import { saveVault, stateOf, type VaultRow } from './vaults.js';

const INVITES_A_DAY = 5, INVITES_PER_PERSON = 3, MESSAGES_A_DAY = 10, PAGE = 50, MAX_LAG_SECONDS = 120;

class Problem extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const noVault = () => new Problem(404, 'vault_not_found', 'We couldn\'t find that vault.');
const badLink = () => new Problem(404, 'link_not_valid', 'This link doesn\'t work any more.');

const Fail = T.Object({ error: T.Object({ code: T.String(), message: T.String() }) });
const Empty = T.Null({ description: 'Done' });
const answers = <S extends Parameters<typeof T.Object>[0] | ReturnType<typeof T.Object>>(ok: S) => ({ 200: ok, '4xx': Fail, '5xx': Fail });
const done = { 204: Empty, '4xx': Fail, '5xx': Fail };
const Address = T.String({ minLength: 56, maxLength: 56, pattern: '^G[A-Z2-7]{55}$' });
const Email = T.String({ minLength: 3, maxLength: 254, pattern: '^[^\\s@<>"\',;:\\\\()\\[\\]]+@[^\\s@<>"\',;:\\\\()\\[\\]]+\\.[^\\s@<>"\',;:\\\\()\\[\\]]{2,}$' });
const VaultId = T.Object({ id: T.Integer({ minimum: 0, maximum: 4_294_967_295 }) });
const Token = T.Object({ token: T.String({ minLength: 32, maxLength: 32, pattern: '^[A-Za-z0-9_-]{32}$' }) });
const Status = T.Union([T.Literal('invited'), T.Literal('accepted'), T.Literal('declined'), T.Literal('stopped')]);
type Status = 'invited' | 'accepted' | 'declined' | 'stopped';

export interface Parts { config: Config; db: Db; chain: Chain; secrets: Secrets; logger?: FastifyServerOptions['logger'] }

export async function buildApp({ config, db, chain, secrets, logger = false }: Parts) {
  const app = Fastify({
    logger, bodyLimit: 16_384, requestTimeout: 20_000, trustProxy: (_address, hop) => hop < config.trustedProxies,
    routerOptions: { maxParamLength: 100 },
  }).withTypeProvider<TypeBoxTypeProvider>();
  app.setValidatorCompiler(TypeBoxValidatorCompiler);
  const signIn = new SignIn(db, secrets, config);
  // Browsers only accept the __Host- name over https, and it stops other subdomains from setting it.
  const cookieName = config.production ? '__Host-breakday' : 'breakday';
  const cookieOptions = { httpOnly: true, secure: config.production || config.sameSite === 'none', sameSite: config.sameSite, path: '/' };

  await app.register(cookie);
  await app.register(cors, { origin: config.allowedOrigins, credentials: true, methods: ['GET', 'POST', 'PUT', 'DELETE'], maxAge: 600 });
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute', errorResponseBuilder: () => new Problem(429, 'slow_down', 'That\'s a lot of requests. Wait a minute and try again.') });
  await app.register(swagger, { openapi: { info: { title: 'Breakday', version: '1', description: 'Messages, reminders and history for Breakday vaults. It never holds or moves money.' } } });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer').header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    // A browser always sends Origin on these, so another site can't use someone's session.
    if (!req.headers.origin || !config.allowedOrigins.includes(req.headers.origin)) throw new Problem(403, 'wrong_origin', 'This request didn\'t come from Breakday.');
  });
  app.setErrorHandler((error, req, reply) => {
    const known = error instanceof Problem ? error : (error as { validation?: unknown }).validation ? new Problem(400, 'check_input', 'Something in that request isn\'t right. Check it and try again.')
      : (error as { statusCode?: number }).statusCode === 413 ? new Problem(413, 'too_large', 'That\'s too long.')
      : ((error as { statusCode?: number }).statusCode ?? 500) < 500 ? new Problem(400, 'bad_request', 'We couldn\'t read that request.') : null;
    if (!known) req.log.error({ route: req.routeOptions.url, reason: error instanceof Error ? error.name : 'unknown', code: (error as { code?: string }).code }, 'A request failed');
    const p = known ?? new Problem(500, 'our_problem', 'Something went wrong on our side. Your money isn\'t affected. Please try again.');
    return reply.code(p.status).send({ error: { code: p.code, message: p.message } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found', message: 'There\'s nothing here.' } }));

  const owner = async (req: FastifyRequest): Promise<string> => {
    const address = await signIn.whose(req.cookies[cookieName]);
    if (!address) throw new Problem(401, 'sign_in', 'Please sign in with your wallet.');
    return address;
  };
  /** Nobody is told that an email is on its way when it isn't. */
  const needsMail = () => { if (config.mail.provider === 'off') throw new Problem(503, 'emails_off', 'Emails aren\'t turned on yet, so this has to wait.'); };
  const tight = (max: number, timeWindow = '1 minute') => ({ config: { rateLimit: { max, timeWindow } } });
  // Stream only change hints. Message contents still require an authorized thread read.
  const listeners=new Map<string,Set<(who:string,event:string)=>void>>();
  app.get('/v1/chat/events/:pair',{...tight(12),schema:{params:T.Object({pair:T.String({pattern:'^[1-9][0-9]{0,17}$'})})}},async(req,reply)=>{
    const me=await owner(req), pair=req.params.pair;
    if(!(await db.query("select 1 from chat_pairs where id=$1 and state='accepted' and $2 in (inviter,invited)",[pair,me])).rowCount)
      throw new Problem(403,'chat','Conversation unavailable.');
    const group=listeners.get(pair)??new Set<(who:string,event:string)=>void>();
    if(group.size>=12)throw new Problem(429,'chat','Too many open tabs.');
    listeners.set(pair,group);
    reply.hijack();
    const out=reply.raw;
    out.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no',
      ...(req.headers.origin&&config.allowedOrigins.includes(req.headers.origin)?{'Access-Control-Allow-Origin':req.headers.origin,'Access-Control-Allow-Credentials':'true'}:{})});
    out.write(': ready\n\n');
    const hint=(who:string,event:string)=>{
      if(who!==me&&!out.writableNeedDrain)out.write('data: '+event+'\n\n');
      if(event==='closed')out.end();
    };
    group.add(hint);
    const keep=setInterval(()=>{if(!out.writableNeedDrain)out.write(': ping\n\n')},18000);
    const expire=setTimeout(()=>out.end(),240000);
    out.on('close',()=>{clearInterval(keep);clearTimeout(expire);group.delete(hint);if(!group.size)listeners.delete(pair)});
  });
  app.post('/v1/chat', { bodyLimit:1_350_000, ...tight(60), schema: { body: T.Object({
    clientId:T.Optional(T.String({format:'uuid'})),
    data:T.Optional(T.String({maxLength:1333336})), mime:T.Optional(T.String({maxLength:32})),
    action:T.String({maxLength:16}), handle:T.Optional(T.String({maxLength:20})),
    photo:T.Optional(T.String({maxLength:9216})), text:T.Optional(T.String({maxLength:1000})),
    pair:T.Optional(T.String({pattern:'^[1-9][0-9]{0,17}$'})), post:T.Optional(T.String({pattern:'^[1-9][0-9]{0,17}$'}))
  }) } }, async (req,reply) => {
    const me = await owner(req);
    reply.header('Cache-Control','no-store');
    try {
      const result=await transaction(db,q=>chat(q,secrets,me,req.body,config.turn));
      const {pair,action}=req.body;
      if(pair&&['typing','send','attach','read','delete','react','block','remove','offer','answer','hangup'].includes(action)){
        const hint=action==='typing'?'typing':['block','remove'].includes(action)?'closed':'changed';
        listeners.get(pair)?.forEach(fn=>fn(me,hint));
      }
      return result;
    }
    catch (e) { if (e instanceof ChatError) throw new Problem(400,'chat',e.message); throw e; }
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  app.get('/healthz', { schema: { response: { 200: T.Object({ ok: T.Boolean() }) } } }, async () => ({ ok: true }));
  const Ready = T.Object({ ok: T.Boolean(), lastLedger: T.Union([T.Integer(), T.Null()]), lagSeconds: T.Union([T.Integer(), T.Null()]), gapBeforeLedger: T.Union([T.Integer(), T.Null()]) });
  app.get('/readyz', { schema: { response: { 200: Ready, 503: Ready } } }, async (_req, reply) => {
    try {
      const r = (await db.query<{ last_ledger: string; gap: string | null; lag: string }>('select last_ledger, gap_before_ledger as gap, extract(epoch from now() - synced_at)::bigint as lag from reader')).rows[0];
      const lag = r ? Math.max(0, Number(r.lag)) : null, ok = lag !== null && lag < MAX_LAG_SECONDS;
      return reply.code(ok ? 200 : 503).send({ ok, lastLedger: r ? Number(r.last_ledger) : null, lagSeconds: lag, gapBeforeLedger: r?.gap ? Number(r.gap) : null });
    } catch {
      return reply.code(503).send({ ok: false, lastLedger: null, lagSeconds: null, gapBeforeLedger: null });
    }
  });

  /* Signing in */
  app.get('/v1/auth/challenge', { ...tight(20), schema: { querystring: T.Object({ address: Address }), response: answers(T.Object({ transaction: T.String(), networkPassphrase: T.String() })) } }, async req => {
    if (!StrKey.isValidEd25519PublicKey(req.query.address)) throw new Problem(400, 'check_input', 'That isn\'t a Stellar address.');
    return { transaction: signIn.challenge(req.query.address), networkPassphrase: config.passphrase };
  });
  app.post('/v1/auth/verify', { ...tight(10), schema: { body: T.Object({ transaction: T.String({ minLength: 1, maxLength: 8000 }) }), response: answers(T.Object({ address: T.String(), expiresAt: T.Integer() })) } }, async (req, reply) => {
    const session = await signIn.verify(req.body.transaction);
    if (!session) throw new Problem(401, 'not_verified', 'We couldn\'t confirm that wallet. Please try signing in again.');
    reply.setCookie(cookieName, session.token, { ...cookieOptions, maxAge: SESSION_SECONDS });
    return { address: session.address, expiresAt: session.expiresAt };
  });
  app.post('/v1/auth/signout', { schema: { response: done } }, async (req, reply) => {
    const token = req.cookies[cookieName];
    if (token) await signIn.end(token);
    reply.clearCookie(cookieName, cookieOptions);
    return reply.code(204).send(null);
  });

  /* The owner */
  app.get('/v1/me', { schema: { response: answers(T.Object({ address: T.String(), email: T.Union([T.String(), T.Null()]), emailVerified: T.Boolean() })) } }, async req => {
    const address = await owner(req);
    const r = (await db.query<{ email_sealed: string | null; email_verified_at: Date | null }>('select email_sealed, email_verified_at from owners where address = $1', [address])).rows[0];
    return { address, email: r?.email_sealed ? secrets.open(r.email_sealed) : null, emailVerified: !!r?.email_verified_at };
  });
  app.put('/v1/me/email', { ...tight(5, '10 minutes'), schema: { body: T.Object({ email: Email }), response: done } }, async (req, reply) => {
    needsMail();
    const address = await owner(req), token = secrets.token(), hash = secrets.hash('email', token);
    await transaction(db, async q => {
      await q.query(
        `insert into owners (address, email_sealed, email_token_hash, email_token_expires_at) values ($1, $2, $3, now() + interval '1 day')
         on conflict (address) do update set email_sealed = excluded.email_sealed, email_verified_at = null, email_token_hash = excluded.email_token_hash, email_token_expires_at = excluded.email_token_expires_at`,
        [address, secrets.seal(req.body.email.toLowerCase()), hash]);
      await queue(q, { once: `confirm:${hash}`, kind: 'confirm_email', owner: address, data: { token: secrets.seal(token) } });
    });
    return reply.code(204).send(null);
  });
  app.delete('/v1/me/email', { schema: { response: done } }, async (req, reply) => {
    await db.query('update owners set email_sealed = null, email_verified_at = null, email_token_hash = null where address = $1', [await owner(req)]);
    return reply.code(204).send(null);
  });
  app.post('/v1/email/confirm', { ...tight(10), schema: { body: Token, response: done } }, async (req, reply) => {
    const known = await transaction(db, async q => {
      const hash = secrets.hash('email', req.body.token);
      const r = (await q.query<{ address: string }>('update owners set email_verified_at = coalesce(email_verified_at, now()) where email_token_hash = $1 and email_token_expires_at > now() returning address', [hash])).rows[0];
      if (!r) return false;
      const first = await q.query('update owners set welcomed_at = now() where address = $1 and welcomed_at is null', [r.address]);
      if (first.rowCount) await queue(q, { once: `welcome:${hash}`, kind: 'welcome', owner: r.address });
      return true;
    });
    if (!known) throw badLink();
    return reply.code(204).send(null);
  });
  app.delete('/v1/me', { schema: { response: done, description: 'Erases everything we hold about the owner that isn\'t on the public ledger.' } }, async (req, reply) => {
    const address = await owner(req);
    await transaction(db, async q => {
      await q.query('delete from outbox where owner = $1 and sent_at is null', [address]);
      for (const table of ['messages', 'friends', 'plans', 'auto_saves', 'skips', 'sessions'] as const) await q.query(`delete from ${table} where ${table === 'sessions' ? 'address' : 'owner'} = $1`, [address]);
      await leave(q, address);
      await q.query('delete from pots where owner = $1', [address]);
      await q.query('delete from notes where sender = $1', [address]);
      await q.query('delete from cards where giver = $1', [address]);
      await q.query('delete from devices where owner = $1', [address]);
      await q.query('delete from pushes where owner = $1', [address]);
      await q.query('delete from owners where address = $1', [address]);
    });
    reply.clearCookie(cookieName, cookieOptions);
    return reply.code(204).send(null);
  });

  /* Preferences. The app keeps its own copy, and this one follows people to other devices. */
  const Count = T.Integer({ minimum: 0 });
  const Member = T.Object({ address: Address, member: T.Union([T.Null(), T.Object({
    code: Token.properties.token, vaults: Count, referrals: Count, answered: T.Boolean(), finished: T.Boolean(),
  })]) });
  app.get('/v1/founding', { schema: { response: answers(T.Object({
    enrolled: Count, active: Count, repeat: Count, topped: Count, finished: Count,
    asked: Count, cancelled: Count, invited: Count, referred: Count, responses: Count,
    rating: T.Union([T.Number(), T.Null()]), synced: T.Union([T.Number(), T.Null()]), gap: T.Boolean(),
  })) } }, async () => metrics(db));
  app.get('/v1/me/founding', { schema: { response: answers(Member) } }, async req => membership(db, await owner(req)));
  app.post('/v1/me/founding', { ...tight(10), schema: {
    body: T.Object({ address: Address, referral: T.Optional(Token.properties.token) }, { additionalProperties: false }),
    response: answers(Member),
  } }, async req => {
    const address = await owner(req);
    if (address !== req.body.address) throw new Problem(403, 'wallet_changed', 'Sign in again with this wallet.');
    await transaction(db, async q => {
      await q.query('insert into owners(address) values ($1) on conflict do nothing', [address]);
      await q.query(`insert into founding(address,code,invited_by)
        values ($1,$2,(select address from founding where code=$3 and address<>$1))
        on conflict(address) do nothing`, [address, secrets.token(), req.body.referral ?? null]);
    });
    return membership(db, address);
  });
  app.put('/v1/me/founding/feedback', { ...tight(10), schema: {
    body: T.Object({ address: Address, rating: T.Integer({ minimum: 1, maximum: 5 }), comment: T.String({ maxLength: 1000 }) }, { additionalProperties: false }),
    response: done,
  } }, async (req, reply) => {
    const address = await owner(req);
    const { comment, rating } = req.body;
    if (address !== req.body.address) throw new Problem(403, 'wallet_changed', 'Sign in again with this wallet.');
    await transaction(db, async q => {
      const saved = (await q.query<{ at: string }>('update founding set rating=$2,comment_sealed=$3,answered_at=clock_timestamp() where address=$1 returning answered_at::text as at',
        [address, rating, comment.trim() ? secrets.seal(comment.trim()) : null])).rows[0];
      if (!saved) throw new Problem(403, 'join_first', 'Join the Founding 100 first.');
      if (config.feedbackEmail) await queue(q, { once: `feedback:${secrets.token()}`, kind: 'feedback', owner: address, data: { at: saved.at } });
    });
    return reply.code(204).send(null);
  });

  app.get('/v1/me/settings', { schema: { response: answers(T.Object({ settings: T.Union([Settings, T.Null()]) })) } }, async req => {
    const r = (await db.query<{ settings_sealed: string | null }>('select settings_sealed from owners where address = $1', [await owner(req)])).rows[0];
    return { settings: r?.settings_sealed ? JSON.parse(secrets.open(r.settings_sealed)) as Settings : null };
  });
  app.put('/v1/me/settings', { ...tight(30), schema: { body: Settings, response: done } }, async (req, reply) => {
    const address = await owner(req);
    if (!goodTimezone(req.body.timezone)) throw new Problem(400, 'check_input', 'We don\'t know that time zone.');
    await db.query('insert into owners (address, settings_sealed) values ($1, $2) on conflict (address) do update set settings_sealed = excluded.settings_sealed', [address, secrets.seal(JSON.stringify(req.body))]);
    return reply.code(204).send(null);
  });

  /** What is switched on, so the app never offers something that can't happen yet. */
  app.get('/v1/features', { schema: { response: answers(T.Object({ emails: T.Boolean(), push: T.Union([T.String(), T.Null()]), auto: T.Boolean() })) } }, async () => ({ emails: config.mail.provider !== 'off', push: config.push?.publicKey ?? null, auto: Boolean(config.keeper && config.autoContractId) }));

  /** For showing amounts in other currencies. Savings are always USDC. */
  app.get('/v1/rates', { schema: { response: answers(T.Object({ perUsd: T.Record(T.String(), T.Number()), sourceAt: T.Integer() })) } }, async () => {
    const rates = await readRates(db);
    if (!rates) throw new Problem(503, 'no_rates', 'Exchange rates aren\'t available right now.');
    return rates;
  });

  /* The owner's vaults */
  app.get('/v1/vaults', { schema: { response: answers(T.Object({ vaults: T.Array(T.Object({ id: T.Integer(), friend: T.Union([T.Object({ firstName: T.String(), status: Status, shareProgress: T.Boolean(), shareAmount: T.Boolean(), alerts: T.Boolean(), link: T.Union([T.String(), T.Null()]) }), T.Null()]) })) })) } }, async req => {
    const address = await owner(req);
    const r = await db.query<{ id: string; first_name_sealed: string | null; status: Status | null; share_progress: boolean; share_amount: boolean; email_sealed: string | null; token_sealed: string }>(
      'select v.id, f.first_name_sealed, f.status, f.share_progress, f.share_amount, f.email_sealed, f.token_sealed from vaults v left join friends f on f.owner = v.owner and f.vault_id = v.id and f.removed_at is null where v.owner = $1 order by v.id limit 1000', [address]);
    return { vaults: r.rows.map(v => ({ id: Number(v.id), friend: v.first_name_sealed && v.status ? { firstName: secrets.open(v.first_name_sealed), status: v.status, shareProgress: v.share_progress, shareAmount: v.share_amount, alerts: v.email_sealed !== null, link: v.email_sealed === null && v.status === 'invited' ? secrets.open(v.token_sealed) : null } : null })) };
  });
  const Name = (max: number) => T.String({ minLength: 1, maxLength: max, pattern: '\\S' });
  app.put('/v1/vaults/:id/friend', { ...tight(10), schema: { params: VaultId, body: T.Object({ firstName: Name(40), email: Email, ownerName: T.Optional(Name(40)) }), response: done } }, async (req, reply) => {
    needsMail();
    const address = await owner(req), { id } = req.params, vault = await chain.vault(address, id);
    if (!vault) throw noVault();
    if (vault.closed) throw new Problem(409, 'vault_opened', 'This vault has already been opened.');
    const email = req.body.email.toLowerCase(), emailHash = secrets.hash('friend-email', email), token = secrets.token();
    await transaction(db, async q => {
      await q.query('select pg_advisory_xact_lock(hashtext($1))', [`friends:${address}`]);
      const recent = await q.query("select 1 from friends where owner = $1 and created_at > now() - interval '1 day'", [address]);
      if ((recent.rowCount ?? 0) >= INVITES_A_DAY) throw new Problem(429, 'invite_limit', `You can invite ${INVITES_A_DAY} friends a day. Try again tomorrow.`);
      const crowd = await q.query("select 1 from friends where email_hash = $1 and created_at > now() - interval '1 day'", [emailHash]);
      if ((crowd.rowCount ?? 0) >= INVITES_PER_PERSON) throw new Problem(429, 'invite_limit', 'That person has had enough invitations for today. Try again tomorrow.');
      const no = await q.query("select 1 from friends where owner = $1 and vault_id = $2 and email_hash = $3 and status in ('declined', 'stopped')", [address, id, emailHash]);
      if (no.rowCount) throw new Problem(409, 'friend_said_no', 'That person asked not to get messages about this vault. Please choose someone else.');
      await saveVault(q, address, vault);
      await q.query('update friends set removed_at = now() where owner = $1 and vault_id = $2 and removed_at is null', [address, id]);
      const f = await q.query<{ id: string }>(
        'insert into friends (owner, vault_id, first_name_sealed, owner_name_sealed, email_sealed, email_hash, token_sealed, token_hash) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id',
        [address, id, secrets.seal(req.body.firstName.trim()), req.body.ownerName ? secrets.seal(req.body.ownerName.trim()) : null, secrets.seal(email), emailHash, secrets.seal(token), secrets.hash('friend', token)]);
      const friendId = f.rows[0]!.id;
      await queue(q, { once: `invite:${friendId}`, kind: 'invite', owner: address, vaultId: id, friendId });
    });
    return reply.code(204).send(null);
  });
  /** An invitation the owner shares themselves, by WhatsApp or any other way. We learn no email from it. */
  app.post('/v1/vaults/:id/friend/link', { ...tight(10), schema: { params: VaultId, body: T.Object({ firstName: Name(40), ownerName: Name(40) }, { additionalProperties: false }), response: answers(T.Object({ link: T.String() })) } }, async req => {
    const address = await owner(req), { id } = req.params, vault = await chain.vault(address, id), token = secrets.token();
    if (!vault) throw noVault();
    if (vault.closed) throw new Problem(409, 'vault_opened', 'This vault has already been opened.');
    await transaction(db, async q => {
      await q.query('select pg_advisory_xact_lock(hashtext($1))', [`friends:${address}`]);
      if (((await q.query("select 1 from friends where owner = $1 and created_at > now() - interval '1 day'", [address])).rowCount ?? 0) >= INVITES_A_DAY) throw new Problem(429, 'invite_limit', `You can invite ${INVITES_A_DAY} friends a day. Try again tomorrow.`);
      await saveVault(q, address, vault);
      await q.query('update friends set removed_at = now() where owner = $1 and vault_id = $2 and removed_at is null', [address, id]);
      await q.query('insert into friends (owner, vault_id, first_name_sealed, owner_name_sealed, token_sealed, token_hash) values ($1,$2,$3,$4,$5,$6)', [address, id, secrets.seal(req.body.firstName.trim()), secrets.seal(req.body.ownerName.trim()), secrets.seal(token), secrets.hash('friend', token)]);
    });
    return { link: token };
  });
  app.put('/v1/vaults/:id/friend/share', { ...tight(30), schema: { params: VaultId, body: T.Object({ progress: T.Boolean(), amount: T.Boolean() }, { additionalProperties: false }), response: done } }, async (req, reply) => {
    const r = await db.query('update friends set share_progress = $3, share_amount = $4 where owner = $1 and vault_id = $2 and removed_at is null', [await owner(req), req.params.id, req.body.progress, req.body.amount]);
    if (!r.rowCount) throw new Problem(404, 'no_friend', 'This vault has no friend yet.');
    return reply.code(204).send(null);
  });
  app.delete('/v1/vaults/:id/friend', { schema: { params: VaultId, response: done } }, async (req, reply) => {
    await db.query('update friends set removed_at = now() where owner = $1 and vault_id = $2 and removed_at is null', [await owner(req), req.params.id]);
    return reply.code(204).send(null);
  });
  /* Saving plans. They remind, and that is all they can do. */
  const Amount = T.String({ maxLength: 18, pattern: '^(0|[1-9][0-9]*)$' });
  const Plan = T.Object({ amount: Amount, step: Amount, every: T.Union([T.Literal('day'), T.Literal('week'), T.Literal('2weeks'), T.Literal('month'), T.Literal('days')]), gap: T.Integer({ minimum: 1, maximum: 90 }), starts: T.String({ pattern: '^20\\d\\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$' }), paused: T.Boolean() }, { additionalProperties: false });
  app.get('/v1/plans', { schema: { response: answers(T.Object({ plans: T.Array(T.Object({ vaultId: T.Integer(), ...Plan.properties })) })) } }, async req => {
    const { rows } = await db.query<{ vault_id: string; amount: string; step: string; every: Every; gap: number; starts: string; paused: boolean }>("select vault_id, amount, step, every, gap, to_char(starts, 'YYYY-MM-DD') as starts, paused from plans where owner = $1 order by vault_id limit 1000", [await owner(req)]);
    return { plans: rows.map(({ vault_id, ...p }) => ({ vaultId: Number(vault_id), ...p })) };
  });
  app.put('/v1/vaults/:id/plan', { ...tight(30), schema: { params: VaultId, body: Plan, response: done } }, async (req, reply) => {
    const address = await owner(req), { id } = req.params, p = req.body, vault = await chain.vault(address, id);
    if (!vault) throw noVault();
    if (vault.closed) throw new Problem(409, 'vault_opened', 'This vault has already been opened.');
    if (p.amount === '0' || new Date(`${p.starts}T00:00:00Z`).toISOString().slice(0, 10) !== p.starts) throw new Problem(400, 'check_input', 'Check the amount and the date.');
    await transaction(db, async q => {
      await saveVault(q, address, vault);
      await q.query('insert into plans (owner, vault_id, amount, step, every, gap, starts, paused) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (owner, vault_id) do update set amount = excluded.amount, step = excluded.step, every = excluded.every, gap = excluded.gap, starts = excluded.starts, paused = excluded.paused', [address, id, p.amount, p.step, p.every, p.gap, p.starts, p.paused]);
    });
    return reply.code(204).send(null);
  });
  // Called after the owner starts or stops automatic saving in their wallet. What the contract says is what counts.
  app.put('/v1/vaults/:id/auto', { ...tight(30), schema: { params: VaultId, response: done } }, async (req, reply) => {
    const address = await owner(req), { id } = req.params, auto = await chain.autoSave(address, id);
    if (auto) await db.query('insert into auto_saves (owner, vault_id, next_at) values ($1,$2,$3) on conflict (owner, vault_id) do update set next_at = excluded.next_at', [address, id, auto.next]);
    else await db.query('delete from auto_saves where owner = $1 and vault_id = $2', [address, id]);
    return reply.code(204).send(null);
  });
  app.delete('/v1/vaults/:id/plan', { schema: { params: VaultId, response: done } }, async (req, reply) => {
    await db.query('delete from plans where owner = $1 and vault_id = $2', [await owner(req), req.params.id]);
    return reply.code(204).send(null);
  });

  /* "I didn't spend it": a label on a real deposit. The amount always comes from Stellar. */
  const Category = T.Union([T.Literal('food'), T.Literal('shopping'), T.Literal('transport'), T.Literal('fun'), T.Literal('subscriptions'), T.Literal('other')]);
  app.post('/v1/skips', { ...tight(30), schema: { body: T.Object({ txHash: T.String({ pattern: '^[0-9a-f]{64}$' }), category: Category }), response: done } }, async (req, reply) => {
    const address = await owner(req);
    await db.query('insert into skips (owner, tx_hash, category) values ($1, $2, $3) on conflict do nothing', [address, req.body.txHash, req.body.category]);
    return reply.code(204).send(null);
  });
  app.get('/v1/skips', { schema: { response: answers(T.Object({ items: T.Array(T.Object({ category: Category, vaultId: T.Integer(), amount: T.String(), at: T.Integer(), txHash: T.String() })) })) } }, async req => {
    const { rows } = await db.query<{ category: 'food'; vault_id: string; amount: string; at: string; tx_hash: string }>("select s.category, e.vault_id, e.amount, e.at, e.tx_hash from skips s join events e on e.owner = s.owner and e.tx_hash = s.tx_hash and e.type = 'deposited' where s.owner = $1 order by e.id desc limit 2000", [await owner(req)]);
    return { items: rows.map(r => ({ category: r.category, vaultId: Number(r.vault_id), amount: r.amount, at: Number(r.at), txHash: r.tx_hash })) };
  });

  const Item = T.Object({ type: T.String(), amount: T.Union([T.String(), T.Null()]), at: T.Integer(), txHash: T.String() });
  app.get('/v1/vaults/:id/history', { schema: { params: VaultId, querystring: T.Object({ cursor: T.Optional(T.String({ maxLength: 40, pattern: '^[0-9-]+$' })) }), response: answers(T.Object({ items: T.Array(Item), nextCursor: T.Union([T.String(), T.Null()]) })) } }, async req => {
    const address = await owner(req);
    const { rows } = await db.query<{ id: string; type: string; amount: string | null; at: string; tx_hash: string }>(
      'select id, type, amount, at, tx_hash from events where owner = $1 and vault_id = $2 and ($3::text is null or id < $3) order by id desc limit $4', [address, req.params.id, req.query.cursor ?? null, PAGE + 1]);
    const items = rows.slice(0, PAGE);
    return { items: items.map(e => ({ type: e.type, amount: e.amount, at: Number(e.at), txHash: e.tx_hash })), nextCursor: rows.length > PAGE ? items.at(-1)!.id : null };
  });
  /** Everything, oldest first, for the dashboard and exports. */
  app.get('/v1/activity', { ...tight(30), schema: { response: answers(T.Object({ items: T.Array(T.Object({ id: T.String(), vaultId: T.Integer(), ...Item.properties })), complete: T.Boolean(), gap: T.Boolean() })) } }, async req => {
    const address = await owner(req), most = 5000;
    const { rows } = await db.query<{ id: string; vault_id: string; type: string; amount: string | null; at: string; tx_hash: string }>('select id, vault_id, type, amount, at, tx_hash from events where owner = $1 order by id desc limit $2', [address, most + 1]);
    const gap = !!(await db.query('select 1 from reader where gap_before_ledger is not null')).rowCount;
    return { items: rows.slice(0, most).toReversed().map(e => ({ id: e.id, vaultId: Number(e.vault_id), type: e.type, amount: e.amount, at: Number(e.at), txHash: e.tx_hash })), complete: rows.length <= most, gap };
  });
  app.get('/v1/vaults/:id/messages', { schema: { params: VaultId, response: answers(T.Object({ messages: T.Array(T.Object({ text: T.String(), at: T.Integer(), from: T.String() })) })) } }, async req => {
    const { rows } = await db.query<{ text_sealed: string; at: Date; first_name_sealed: string }>(
      'select m.text_sealed, m.at, f.first_name_sealed from messages m join friends f on f.id = m.friend_id where m.owner = $1 and m.vault_id = $2 order by m.id desc limit 100', [await owner(req), req.params.id]);
    return { messages: rows.map(m => ({ text: secrets.open(m.text_sealed), at: Math.floor(m.at.getTime() / 1000), from: secrets.open(m.first_name_sealed) })) };
  });

  /* The friend, who has a private link and no account */
  interface FriendRow { id: string; owner: string; vault_id: string; status: Status; first_name_sealed: string; email_sealed: string | null; share_progress: boolean; share_amount: boolean }
  const friendBy = async (token: string): Promise<FriendRow> => {
    const r = (await db.query<FriendRow>('select id, owner, vault_id, status, first_name_sealed, email_sealed, share_progress, share_amount from friends where token_hash = $1 and removed_at is null', [secrets.hash('friend', token)])).rows[0];
    if (!r) throw badLink();
    return r;
  };
  const vaultRow = async (f: FriendRow) => {
    const v = (await db.query<VaultRow>('select owner, id, name, open_at, early_at, closed from vaults where owner = $1 and id = $2', [f.owner, f.vault_id])).rows[0];
    if (!v) throw badLink();
    return v;
  };
  const State = T.Union([T.Literal('shut'), T.Literal('asked'), T.Literal('openable'), T.Literal('opened')]);
  app.get('/v1/friend/:token', { ...tight(30), schema: { params: Token, response: answers(T.Object({ status: Status, friendFirstName: T.String(), alerts: T.Boolean(), vault: T.Object({ progress: T.Union([T.Integer(), T.Null()]), amount: T.Union([T.String(), T.Null()]), name: T.String(), openAt: T.Integer(), earlyAt: T.Union([T.Integer(), T.Null()]), state: State }) })) } }, async req => {
    const f = await friendBy(req.params.token), v = await vaultRow(f);
    // Only what the owner chose, and only once the friend has said yes.
    const m = f.status === 'accepted' && (f.share_progress || f.share_amount) ? (await db.query<{ target: string; saved: string }>('select target, case when closed then total_saved else balance end as saved from vaults where owner = $1 and id = $2', [f.owner, f.vault_id])).rows[0]! : null;
    return { status: f.status, friendFirstName: secrets.open(f.first_name_sealed), alerts: f.email_sealed !== null, vault: { progress: m && f.share_progress ? Math.min(100, Number(BigInt(m.saved) * 100n / BigInt(m.target))) : null, amount: m && f.share_amount ? m.saved : null, name: v.name, openAt: Number(v.open_at), earlyAt: v.early_at === null ? null : Number(v.early_at), state: stateOf(v, Math.floor(Date.now() / 1000)) } };
  });
  const answer = async (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply, to: Status, from: Status[]) => {
    const f = await friendBy(req.params.token);
    await transaction(db, async q => {
      const r = await q.query('update friends set status = $2 where id = $1 and status = any($3)', [f.id, to, from]);
      if (!r.rowCount && f.status !== to) throw new Problem(409, 'already_answered', 'You\'ve already answered this one.');
      const v = await vaultRow(f), now = Math.floor(Date.now() / 1000);
      // They said yes while an early opening was already waiting, so they should still hear about it.
      if (r.rowCount && to === 'accepted' && stateOf(v, now) === 'asked') await queue(q, { once: `early:${f.id}:${v.early_at}`, kind: 'friend_early', owner: f.owner, vaultId: Number(f.vault_id), friendId: f.id, data: { earlyAt: Number(v.early_at) } });
    });
    return reply.code(204).send(null);
  };
  const friendRoute = { ...tight(10), schema: { params: Token, response: done } };
  app.post('/v1/friend/:token/accept', friendRoute, (req, reply) => answer(req, reply, 'accepted', ['invited']));
  app.post('/v1/friend/:token/decline', friendRoute, (req, reply) => answer(req, reply, 'declined', ['invited']));
  app.post('/v1/friend/:token/stop', friendRoute, (req, reply) => answer(req, reply, 'stopped', ['invited', 'accepted', 'declined']));
  /**
   * Someone who came by a shared link can ask for alerts. The owner knows that link too, so the address has to
   * prove itself: the invitation goes there with a new private link, and nothing more is sent without a yes from it.
   */
  app.post('/v1/friend/:token/email', { ...tight(5), schema: { params: Token, body: T.Object({ email: Email }, { additionalProperties: false }), response: done } }, async (req, reply) => {
    needsMail();
    const f = await friendBy(req.params.token), email = req.body.email.toLowerCase(), hash = secrets.hash('friend-email', email), token = secrets.token();
    if (f.email_sealed !== null || f.status !== 'accepted') throw new Problem(409, 'already_answered', 'Say yes to the invitation first.');
    await transaction(db, async q => {
      await q.query('select pg_advisory_xact_lock(hashtext($1))', [`friend-email:${hash}`]);
      if (((await q.query("select 1 from friends where email_hash = $1 and created_at > now() - interval '1 day'", [hash])).rowCount ?? 0) >= INVITES_PER_PERSON) throw new Problem(429, 'invite_limit', 'That address has had enough invitations for today. Try again tomorrow.');
      if ((await q.query("select 1 from friends where owner = $1 and vault_id = $2 and email_hash = $3 and status in ('declined', 'stopped')", [f.owner, f.vault_id, hash])).rowCount) throw new Problem(409, 'friend_said_no', 'That address asked not to get messages about this vault.');
      await q.query("update friends set email_sealed = $2, email_hash = $3, token_sealed = $4, token_hash = $5, status = 'invited' where id = $1 and email_sealed is null", [f.id, secrets.seal(email), hash, secrets.seal(token), secrets.hash('friend', token)]);
      await queue(q, { once: `invite:${f.id}`, kind: 'invite', owner: f.owner, vaultId: Number(f.vault_id), friendId: f.id });
    });
    return reply.code(204).send(null);
  });
  app.post('/v1/friend/:token/messages', { ...tight(5), schema: { params: Token, body: T.Object({ text: Name(280) }), response: done } }, async (req, reply) => {
    const f = await friendBy(req.params.token);
    if (f.status !== 'accepted') throw new Problem(403, 'not_a_friend_yet', 'Say yes to the invitation first.');
    await transaction(db, async q => {
      await q.query('select pg_advisory_xact_lock(hashtext($1))', [`messages:${f.id}`]);
      const recent = await q.query("select 1 from messages where friend_id = $1 and at > now() - interval '1 day'", [f.id]);
      if ((recent.rowCount ?? 0) >= MESSAGES_A_DAY) throw new Problem(429, 'message_limit', 'You\'ve sent a lot of messages today. Try again tomorrow, or give them a call.');
      const m = await q.query<{ id: string }>('insert into messages (friend_id, owner, vault_id, text_sealed) values ($1,$2,$3,$4) returning id', [f.id, f.owner, f.vault_id, secrets.seal(req.body.text.trim())]);
      await queue(q, { once: `message:${m.rows[0]!.id}`, kind: 'owner_message', owner: f.owner, vaultId: Number(f.vault_id), friendId: f.id, data: { messageId: m.rows[0]!.id } });
      await nudge(q, { once: `message:${m.rows[0]!.id}`, kind: 'message', owner: f.owner, vaultId: Number(f.vault_id), data: { messageId: m.rows[0]!.id } });
    });
    return reply.code(204).send(null);
  });
  const tools = { owner, problem: (status: number, code: string, message: string) => new Problem(status, code, message), tight, answers: answers as never, done };
  groupRoutes(app as never, { config, db, chain, secrets }, tools);
  giftRoutes(app as never, { config, db, chain, secrets }, tools);
  deviceRoutes(app as never, { config, db, chain, secrets }, tools);
  return app;
}
