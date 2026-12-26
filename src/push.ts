import { createECDH } from 'node:crypto';
import { sendNotification } from 'web-push';
import { transaction, type Db, type Q } from './db.js';
import type { Log } from './reader.js';
import { before, type Every } from './schedule.js';
import type { Secrets } from './secrets.js';
import { isQuiet, type Settings } from './settings.js';
import type { VaultRow } from './vaults.js';

export type PushKind = 'tomorrow' | 'today' | 'plan' | 'message' | 'added' | 'test';
export interface Subscription { endpoint: string; keys: { p256dh: string; auth: string } }
export interface Note { title: string; body: string; /** Where in the app a tap leads. */ to: string; tag: string }
/** `gone` means the person turned it off or removed the app, so it is never tried again. */
export type Delivered = 'ok' | 'gone' | 'later';
export interface PushKeys { publicKey: string; privateKey: string }
export type Deliver = (to: Subscription, note: Note) => Promise<Delivered>;

const HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/];
/** Only the push services browsers really use. Anything else could make this server call addresses it shouldn't. */
export function goodEndpoint(address: string): boolean {
  try { const u = new URL(address); return u.protocol === 'https:' && !u.port && !u.username && !u.password && HOSTS.some(h => h.test(u.hostname)); } catch { return false; }
}

/** Any 32 random bytes make a key, so a host can create one by itself and nobody has to copy it around. */
export function pushKeys(secret: Buffer): PushKeys {
  const pair = createECDH('prime256v1');
  pair.setPrivateKey(secret);
  return { publicKey: pair.getPublicKey('base64url'), privateKey: secret.toString('base64url') };
}

/** Sends through the browser's own push service, which can't read it: only the person's device can. */
export const deliverWith = (keys: PushKeys, webUrl: string): Deliver => async (to, note) => {
  if (!goodEndpoint(to.endpoint)) return 'gone';
  try {
    await sendNotification(to, JSON.stringify(note), { vapidDetails: { subject: webUrl.startsWith('https:') ? webUrl : 'mailto:hello@usedaybreak.org', ...keys }, TTL: 86_400, timeout: 10_000 });
    return 'ok';
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    return status === 404 || status === 410 ? 'gone' : 'later';
  }
};

/** Lines a notification up, if the person has a device for it. The same `once` key never sends twice. */
export async function nudge(q: Q, n: { once: string; kind: PushKind; owner: string; vaultId?: number; data?: Record<string, unknown> }): Promise<void> {
  await q.query(
    'insert into pushes (once_key, kind, owner, vault_id, data) select $1,$2,$3,$4,$5 where exists (select 1 from devices where owner = $3) on conflict (once_key) do nothing',
    [n.once, n.kind, n.owner, n.vaultId ?? null, JSON.stringify(n.data ?? {})]);
}

const MAX_TRIES = 5;
interface Row { id: string; kind: PushKind; owner: string; vault_id: string | null; data: Record<string, unknown>; attempts: number }

/** Sends waiting notifications, and checks at the last moment that each one is still true and still wanted. */
export class Pusher {
  constructor(private readonly db: Db, private readonly deliver: Deliver, private readonly secrets: Secrets, private readonly log: Log, private readonly clock = () => Date.now()) {}

  async run(limit = 100): Promise<number> {
    let sent = 0;
    for (let i = 0; i < limit; i++) {
      const result = await this.one();
      if (result === 'empty') break;
      if (result === 'sent') sent++;
    }
    return sent;
  }

  private one(): Promise<'empty' | 'sent' | 'other'> {
    return transaction(this.db, async q => {
      const row = (await q.query<Row>('select id, kind, owner, vault_id, data, attempts from pushes where sent_at is null and dropped_reason is null and next_at <= $1 order by id for update skip locked limit 1', [new Date(this.clock())])).rows[0];
      if (!row) return 'empty';
      const drop = async (reason: string) => { await q.query("update pushes set dropped_reason = $2, data = '{}' where id = $1", [row.id, reason]); return 'other' as const; };
      const wait = async (until: number, tries = row.attempts) => { await q.query('update pushes set next_at = $2, attempts = $3 where id = $1', [row.id, new Date(until), tries]); return 'other' as const; };
      const note = await this.prepare(q, row);
      if ('wait' in note) return wait(note.wait);
      if ('drop' in note) return drop(note.drop);
      const { rows: devices } = await q.query<{ id: string; subscription_sealed: string }>('select id, subscription_sealed from devices where owner = $1 order by id', [row.owner]);
      let ok = 0, later = 0;
      for (const d of devices) {
        const result = await this.deliver(JSON.parse(this.secrets.open(d.subscription_sealed)) as Subscription, note);
        if (result === 'ok') ok++;
        if (result === 'later') later++;
        if (result === 'gone') await q.query('delete from devices where id = $1', [d.id]);
      }
      // One device is enough. Trying again would buzz the others twice.
      if (ok) { await q.query("update pushes set sent_at = $2, data = '{}' where id = $1", [row.id, new Date(this.clock())]); return 'sent'; }
      if (!later) return drop('no device');
      const tries = row.attempts + 1;
      this.log.warn({ pushId: row.id, kind: row.kind, tries }, 'A notification could not be sent');
      return tries >= MAX_TRIES ? drop('failed') : wait(this.clock() + 2 ** tries * 30_000, tries);
    });
  }

  /** What to say. Never an amount, because a phone shows this while it is locked. */
  private async prepare(q: Q, row: Row): Promise<Note | { drop: string } | { wait: number }> {
    if (row.kind === 'test') return { title: 'Notifications are on', body: 'This is how Breakday will reach you.', to: '#profile', tag: 'test' };
    const now = Math.floor(this.clock() / 1000), s = this.secrets;
    const owner = (await q.query<{ settings_sealed: string | null }>('select settings_sealed from owners where address = $1', [row.owner])).rows[0];
    const settings = owner?.settings_sealed ? JSON.parse(s.open(owner.settings_sealed)) as Settings : null;
    if (settings) {
      const n = settings.notify, wanted = { tomorrow: n.before, today: n.day, plan: n.plans !== false, message: n.messages, added: n.added !== false }[row.kind];
      if (!wanted) return { drop: 'turned off' };
      if (isQuiet(settings, this.clock())) return { wait: this.clock() + 15 * 60_000 };
    }
    const vault = (await q.query<VaultRow>('select owner, id, name, open_at, early_at, closed from vaults where owner = $1 and id = $2', [row.owner, row.vault_id])).rows[0];
    if (!vault) return { drop: 'no vault' };
    const to = `#vault-${vault.id}`, tag = `${row.kind}-${vault.id}`;
    if (row.kind === 'message') {
      const m = (await q.query<{ first_name_sealed: string }>('select f.first_name_sealed from messages m join friends f on f.id = m.friend_id where m.id = $1', [row.data.messageId])).rows[0];
      return m ? { title: `${s.open(m.first_name_sealed)} wrote to you`, body: `About “${vault.name}”.`, to, tag } : { drop: 'erased' };
    }
    if (row.kind === 'added') return { title: 'Someone added money', body: `It’s in “${vault.name}”, and it’s yours.`, to, tag };
    if (vault.closed) return { drop: 'already opened' };
    if (row.kind === 'tomorrow') return now >= Number(vault.open_at) ? { drop: 'too late' } : { title: 'Almost the day', body: `“${vault.name}” opens within a day.`, to, tag };
    if (row.kind === 'today') return { title: 'Today is the day', body: `“${vault.name}” is ready to open.`, to, tag };
    const day = String(row.data.day), start = Date.parse(`${day}T00:00:00Z`) / 1000;
    const p = (await q.query<{ every: Every; gap: number; starts: string; paused: boolean }>("select every, gap, to_char(starts, 'YYYY-MM-DD') as starts, paused from plans where owner = $1 and vault_id = $2", [row.owner, row.vault_id])).rows[0];
    const done = await q.query("select 1 from events where owner = $1 and vault_id = $2 and type = 'deposited' and at >= $3", [row.owner, row.vault_id, start - 86_400]);
    if (!p || p.paused || done.rowCount || now > start + 2 * 86_400 || now >= Number(vault.open_at) || (vault.early_at !== null && now >= Number(vault.early_at))) return { drop: 'not needed' };
    return { title: before(p, day) ? 'Time to add a little' : 'Your first one', body: `Your plan for “${vault.name}” is due today.`, to: `${to}-add`, tag };
  }
}
