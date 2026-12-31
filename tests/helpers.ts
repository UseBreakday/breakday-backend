import { randomBytes } from 'node:crypto';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { buildApp } from '../src/app.js';
import { SECOND, type Chain, type Gift, type Page, type RawEvent, type Vault } from '../src/chain.js';
import { readConfig } from '../src/config.js';
import { connect, migrate } from '../src/db.js';
import type { Email } from '../src/mailer.js';
import { Pusher, type Delivered, type Note, type Subscription } from '../src/push.js';
import { Reader, type Log } from '../src/reader.js';
import { Secrets } from '../src/secrets.js';
import { Sender } from '../src/sender.js';

export const CONTRACT = 'CDNW44BQFC3Z2P3C4VS66YCPOQME3M32WVJF7ZFL3LKDFUNAJFGIBGAV';
export const VAULTS = 'CCILSO3W3TLQHSCKO23IOR75WZUMI7ALKVVWF55ZIRI7PXABMOZHVT5G';
export const AUTO = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
export const WEB = 'http://localhost:5173';
export const env = (more: Record<string, string> = {}) => ({
  NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres', WEB_URL: WEB, API_URL: 'http://localhost:8080',
  RPC_URL: 'http://localhost:1', CONTRACT_ID: CONTRACT, VAULTS_CONTRACT_ID: VAULTS, AUTO_CONTRACT_ID: AUTO, CONTRACT_START_LEDGER: '100', SEP10_SIGNING_SECRET: Keypair.random().secret(),
  EMAIL_ENCRYPTION_KEY: `1:${randomBytes(32).toString('base64')}`, HASH_KEY: randomBytes(32).toString('base64'), PUSH_KEY: randomBytes(32).toString('base64'), ...more,
});
export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A stand-in for Stellar that follows the same rules. */
export class FakeChain implements Chain {
  latest = 200;
  oldest = 1;
  size = 100;
  list: RawEvent[] = [];
  vaults = new Map<string, Vault>();
  gifts = new Map<string, Gift>();
  autos = new Map<string, number>();
  ran: string[] = [];
  refuse = false;
  async autoSave(owner: string, id: number) { const next = this.autos.get(`${owner}/${id}`); return next === undefined ? null : { next }; }
  async runAuto(owner: string, id: number) {
    if (this.refuse) throw new Error('not enough in the wallet');
    this.ran.push(`${owner}/${id}`);
    this.autos.set(`${owner}/${id}`, nowSeconds() + 86_400);
  }
  async gift(giver: string, id: number) { return this.gifts.get(`${giver}/${id}`) ?? null; }
  async passphrase() { return Networks.TESTNET; }
  async ledgers() { return { latest: this.latest, oldest: this.oldest }; }
  async vault(owner: string, id: number) { return this.vaults.get(`${owner}/${id}`) ?? null; }
  async events(from: { cursor: string } | { ledger: number }): Promise<Page> {
    const after = 'cursor' in from ? this.list.filter(e => e.id > from.cursor) : this.list.filter(e => e.ledger >= from.ledger), events = after.slice(0, this.size), full = events.length >= this.size;
    return { events, full, latestLedger: this.latest, oldestLedger: this.oldest, cursor: full ? events.at(-1)!.id : `${String(this.latest).padStart(19, '0')}-9999999999` };
  }
  put(owner: string, id: number, more: Partial<Vault> = {}): Vault {
    const v: Vault = { id, name: 'Rent', kind: 0, target: 9_000_000_000n, balance: 250_000_000n, totalSaved: 250_000_000n, createdAt: nowSeconds() - 86_400, openAt: nowSeconds() + 60 * 86_400, earlyAt: null, closed: false, rule: { tag: 'Wait', percent: null }, accepting: false, ...this.vaults.get(`${owner}/${id}`), ...more };
    this.vaults.set(`${owner}/${id}`, v);
    return v;
  }
  emit(type: string, owner: unknown, id: unknown, data: Record<string, unknown> = {}, more: Partial<RawEvent> = {}): RawEvent {
    this.latest++;
    const e: RawEvent = { id: `${String(this.latest).padStart(19, '0')}-0000000001`, contractId: CONTRACT, topics: [type, owner, id], data, at: nowSeconds(), ledger: this.latest, txHash: randomBytes(32).toString('hex'), ...more };
    this.list.push(e);
    return e;
  }
  /** The same, from the second contract, which counts its own ids. */
  emit2(type: string, owner: unknown, id: number, data: Record<string, unknown> = {}) { return this.emit(type, owner, id - SECOND, data, { contractId: VAULTS }); }
  ask(owner: string, id: number) { const earlyAt = nowSeconds() + 2 * 86_400; this.put(owner, id, { earlyAt }); this.emit('early_asked', owner, id, { early_at: BigInt(earlyAt) }); return earlyAt; }
  cancel(owner: string, id: number) { this.put(owner, id, { earlyAt: null }); this.emit('early_cancelled', owner, id); }
  open(owner: string, id: number) { const v = this.put(owner, id); this.put(owner, id, { closed: true, balance: 0n }); this.emit('opened', owner, id, { amount: v.totalSaved }); }
}

export async function world(settings: Record<string, string> = {}) {
  const config = readConfig(env(settings)), schema = `t_${randomBytes(8).toString('hex')}`;
  const admin = connect(config.databaseUrl);
  await admin.query(`create schema ${schema}`);
  const db = connect(`${config.databaseUrl}?options=-c%20search_path%3D${schema}`);
  await migrate(db);
  const chain = new FakeChain(), secrets = new Secrets(config), sent: Email[] = [], logs: string[] = [], mail = { fail: 0, async send(e: Email) { if (this.fail > 0) { this.fail--; throw new Error('down'); } sent.push(e); } };
  const write = (o: object, m: string) => { logs.push(JSON.stringify(o) + m); }, log: Log = { info: write, warn: write, error: write };
  let shift = 0;
  const app = await buildApp({ config, db, chain, secrets, logger: { level: 'trace', stream: { write: (s: string) => { logs.push(s); } }, serializers: { req: (r: { method: string; routeOptions?: { url?: string } }) => ({ method: r.method, route: r.routeOptions?.url ?? 'unknown' }) } } as never });
  const reader = new Reader(db, chain, config, log), sender = new Sender(db, mail, secrets, config, log, () => Date.now() + 1000 + shift);

  const taps: (Note & { endpoint: string })[] = [], phone = { answer: (_to: Subscription): Delivered => 'ok' };
  const pusher = new Pusher(db, async (to, note) => { const r = phone.answer(to); if (r === 'ok') taps.push({ ...note, endpoint: to.endpoint }); return r; }, secrets, log, () => Date.now() + 1000 + shift);

  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, o: { body?: object; cookie?: string; origin?: string | null; ip?: string } = {}) => {
    const r = await app.inject({ method, url, ...(o.body ? { payload: o.body } : {}), remoteAddress: o.ip ?? `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.1`, headers: { ...(o.origin === null ? {} : { origin: o.origin ?? WEB }), ...(o.cookie ? { cookie: o.cookie } : {}) } });
    return { status: r.statusCode, body: r.body ? r.json() : null, headers: r.headers, cookie: String(r.headers['set-cookie'] ?? '').split(';')[0]! };
  };
  const signIn = async (key = Keypair.random()) => {
    const c = (await call('GET', `/v1/auth/challenge?address=${key.publicKey()}`)).body, tx = TransactionBuilder.fromXDR(c.transaction, c.networkPassphrase);
    tx.sign(key);
    const r = await call('POST', '/v1/auth/verify', { body: { transaction: tx.toXDR() } });
    return { address: key.publicKey(), cookie: r.cookie, status: r.status, signed: tx.toXDR(), key };
  };
  const work = async () => { await reader.run(); return sender.run(); };
  const tokenIn = (e: Email) => /#(?:friend|confirm)-([\w-]{32})/.exec(e.text)![1]!;
  /** An owner with a vault and a friend who said yes. */
  const pair = async (id = 0) => {
    const owner = await signIn();
    chain.put(owner.address, id);
    await call('PUT', `/v1/vaults/${id}/friend`, { cookie: owner.cookie, body: { firstName: 'Tobi', email: 'tobi@example.com', ownerName: 'Ada' } });
    await work();
    const token = tokenIn(sent.at(-1)!);
    await call('POST', `/v1/friend/${token}/accept`);
    sent.length = 0;
    return { ...owner, id, token };
  };
  const end = async () => { await app.close(); await db.end(); await admin.query(`drop schema ${schema} cascade`); await admin.end(); };
  return { taps, phone, pusher, config, db, chain, secrets, sent, logs, mail, app, reader, sender, call, signIn, work, tokenIn, pair, end, later: (ms: number) => { shift += ms; } };
}
export type World = Awaited<ReturnType<typeof world>>;
