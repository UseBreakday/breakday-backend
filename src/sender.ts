import type { Config } from './config.js';
import { transaction, type Db, type Q } from './db.js';
import * as emails from './emails.js';
import { Refused, type Mailer } from './mailer.js';
import type { Kind } from './outbox.js';
import type { Log } from './reader.js';
import type { Secrets } from './secrets.js';
import { before, type Every } from './schedule.js';
import { isQuiet, type Settings } from './settings.js';
import type { VaultRow } from './vaults.js';

const MAX_TRIES = 10;
/** Receipts for one person in a day. Saving is cheap on Stellar, and a flood would use up everyone's emails. */
export const MOST_RECEIPTS = 20;
/** Feedback emails in a day: from one person, and from everyone. The answers themselves are always kept. */
export const MOST_FEEDBACK = { person: 3, all: 40 };
interface Row { id: string; once_key: string; kind: Kind; owner: string; vault_id: string | null; friend_id: string | null; data: Record<string, unknown>; attempts: number }
type Ready = { to: string; draft: emails.Draft } | { drop: string } | { wait: number };

/** Sends what is waiting. Checks again, at the last moment, that each email should still go. */
export class Sender {
  constructor(private readonly db: Db, private readonly mailer: Mailer, private readonly secrets: Secrets, private readonly config: Pick<Config, 'webUrl' | 'feedbackEmail'>, private readonly log: Log, private readonly clock = () => Date.now()) {}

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
      const row = (await q.query<Row>('select id, once_key, kind, owner, vault_id, friend_id, data, attempts from outbox where sent_at is null and dropped_reason is null and next_at <= $1 order by id for update skip locked limit 1', [new Date(this.clock())])).rows[0];
      if (!row) return 'empty';
      const drop = (reason: string) => q.query("update outbox set dropped_reason = $2, data = '{}' where id = $1", [row.id, reason]);
      const ready = await this.prepare(q, row);
      if ('wait' in ready) { await q.query('update outbox set next_at = $2 where id = $1', [row.id, new Date(ready.wait)]); return 'other'; }
      if ('drop' in ready) { await drop(ready.drop); return 'other'; }
      try {
        await this.mailer.send({ to: ready.to, ...ready.draft, once: row.once_key });
      } catch (error) {
        const tries = row.attempts + 1, over = error instanceof Refused || tries >= MAX_TRIES;
        this.log.warn({ outboxId: row.id, kind: row.kind, tries, givingUp: over }, 'An email could not be sent');
        if (over) await drop('failed');
        else await q.query('update outbox set attempts = $2, next_at = $3 where id = $1', [row.id, tries, new Date(this.clock() + Math.min(2 ** tries * 15_000, 3_600_000))]);
        return 'other';
      }
      await q.query("update outbox set sent_at = $2, attempts = attempts + 1, data = data - 'token' where id = $1", [row.id, new Date(this.clock())]);
      return 'sent';
    });
  }

  private async prepare(q: Q, row: Row): Promise<Ready> {
    const { webUrl } = this.config, s = this.secrets, now = Math.floor(this.clock() / 1000);
    const owner = (await q.query<{ email_sealed: string | null; email_verified_at: Date | null; email_token_hash: string | null; settings_sealed: string | null }>('select email_sealed, email_verified_at, email_token_hash, settings_sealed from owners where address = $1', [row.owner])).rows[0];
    if (row.kind === 'confirm_email') {
      const token = s.open(String(row.data.token));
      if (!owner?.email_sealed || owner.email_token_hash !== s.hash('email', token)) return { drop: 'replaced' };
      return { to: s.open(owner.email_sealed), draft: emails.confirmEmail(`${webUrl}/#confirm-${token}`) };
    }
    if (row.kind === 'welcome') return owner?.email_sealed && owner.email_verified_at ? { to: s.open(owner.email_sealed), draft: emails.welcome(`${webUrl}/#vaults`, `${webUrl}/#profile`) } : { drop: 'no confirmed email' };
    if (row.kind === 'feedback') {
      const to = this.config.feedbackEmail;
      const f = (await q.query<{ rating: number; comment_sealed: string | null }>('select rating, comment_sealed from founding where address = $1 and answered_at::text = $2', [row.owner, row.data.at])).rows[0];
      if (!to || !f) return { drop: to ? 'replaced or erased' : 'nowhere to send' };
      const day = (await q.query<{ mine: number; everyone: number }>("select count(*) filter (where owner = $1)::int as mine, count(*)::int as everyone from outbox where kind = 'feedback' and sent_at > $2", [row.owner, new Date(this.clock() - 86_400_000)])).rows[0]!;
      if (day.mine >= MOST_FEEDBACK.person) return { drop: 'too many today' };
      if (day.everyone >= MOST_FEEDBACK.all) return { wait: this.clock() + 3_600_000 };
      const again = await q.query("select 1 from outbox where owner = $1 and kind = 'feedback' and sent_at is not null limit 1", [row.owner]);
      return { to, draft: emails.feedback(f.rating, f.comment_sealed ? s.open(f.comment_sealed) : '', !!again.rowCount) };
    }
    const vault = (await q.query<VaultRow>('select owner, id, name, open_at, early_at, closed from vaults where owner = $1 and id = $2', [row.owner, row.vault_id])).rows[0];
    if (!vault) return { drop: 'no vault' };

    if (row.kind.startsWith('owner_')) {
      if (!owner?.email_sealed || !owner.email_verified_at) return { drop: 'no confirmed email' };
      const settings = owner.settings_sealed ? JSON.parse(s.open(owner.settings_sealed)) as Settings : null;
      // The only one of these that is off until someone asks for it.
      if (row.kind === 'owner_receipt' && !settings?.notify.receipts) return { drop: 'turned off' };
      if (settings) {
        const { notify } = settings;
        if (!(row.kind === 'owner_message' ? notify.messages : row.kind === 'owner_tomorrow' ? notify.before : row.kind === 'owner_plan' ? notify.plans !== false : row.kind === 'owner_receipt' ? notify.receipts : notify.day)) return { drop: 'turned off' };
        if (isQuiet(settings, this.clock())) return { wait: this.clock() + 15 * 60_000 };
      }
      const to = s.open(owner.email_sealed), link = `${webUrl}/#vault-${vault.id}`;
      if (row.kind === 'owner_message') {
        const m = (await q.query<{ text_sealed: string; first_name_sealed: string }>('select m.text_sealed, f.first_name_sealed from messages m join friends f on f.id = m.friend_id where m.id = $1', [row.data.messageId])).rows[0];
        return m ? { to, draft: emails.ownerMessage(s.open(m.first_name_sealed), vault.name, s.open(m.text_sealed), link) } : { drop: 'erased' };
      }
      if (row.kind === 'owner_receipt') {
        const e = (await q.query<{ amount: string; at: string; tx_hash: string }>("select amount, at, tx_hash from events where id = $1 and type = 'deposited'", [row.data.eventId])).rows[0];
        if (!e || now > Number(e.at) + 7 * 86_400) return { drop: 'too late' };
        const today = await q.query("select 1 from outbox where owner = $1 and kind = 'owner_receipt' and sent_at > $2", [row.owner, new Date(this.clock() - 86_400_000)]);
        if ((today.rowCount ?? 0) >= MOST_RECEIPTS) return { drop: 'too many today' };
        return { to, draft: emails.ownerReceipt({ vault: vault.name, amount: BigInt(e.amount), at: Number(e.at), openAt: Number(vault.open_at), tx: e.tx_hash, zone: settings!.timezone }, link) };
      }
      if (vault.closed) return { drop: 'already opened' };
      if (row.kind === 'owner_plan') {
        const day = String(row.data.day), p = (await q.query<{ amount: string; step: string; every: Every; gap: number; starts: string; paused: boolean }>("select amount, step, every, gap, to_char(starts, 'YYYY-MM-DD') as starts, paused from plans where owner = $1 and vault_id = $2", [row.owner, row.vault_id])).rows[0];
        const start = Date.parse(`${day}T00:00:00Z`) / 1000, done = await q.query("select 1 from events where owner = $1 and vault_id = $2 and type = 'deposited' and at >= $3", [row.owner, row.vault_id, start - 86_400]);
        if (!p || p.paused || done.rowCount || now > start + 2 * 86_400 || now >= Number(vault.open_at) || (vault.early_at !== null && now >= Number(vault.early_at))) return { drop: 'not needed' };
        return { to, draft: emails.ownerPlan(vault.name, BigInt(p.amount) + BigInt(p.step) * BigInt(before(p, day)), `${link}-add`) };
      }
      if (row.kind === 'owner_tomorrow') return now >= Number(vault.open_at) ? { drop: 'too late' } : { to, draft: emails.ownerTomorrow(vault.name, Number(vault.open_at), link) };
      return { to, draft: emails.ownerToday(vault.name, link) };
    }

    const friend = (await q.query<{ status: string; removed_at: Date | null; email_sealed: string | null; first_name_sealed: string; owner_name_sealed: string | null; token_sealed: string }>('select status, removed_at, email_sealed, first_name_sealed, owner_name_sealed, token_sealed from friends where id = $1', [row.friend_id])).rows[0];
    if (!friend || friend.removed_at) return { drop: 'friend removed' };
    if (friend.status !== (row.kind === 'invite' ? 'invited' : 'accepted')) return { drop: `friend ${friend.status}` };
    if (!friend.email_sealed) return { drop: 'no email' };
    const to = s.open(friend.email_sealed), link = `${webUrl}/#friend-${s.open(friend.token_sealed)}`;
    const names = { friend: s.open(friend.first_name_sealed), owner: friend.owner_name_sealed && s.open(friend.owner_name_sealed), vault: vault.name };
    switch (row.kind) {
      case 'invite': return vault.closed ? { drop: 'already opened' } : { to, draft: emails.invite(names, link) };
      case 'friend_early': {
        const at = Number(row.data.earlyAt);
        if (vault.closed || Number(vault.early_at) !== at || now >= at) return { drop: 'out of date' };
        return { to, draft: emails.friendEarly(names, at, link) };
      }
      case 'friend_cancelled': {
        // Only worth saying to someone who heard about it, and only if it is still true.
        const heard = await q.query("select 1 from outbox where friend_id = $1 and kind = 'friend_early' and sent_at is not null and id < $2", [row.friend_id, row.id]);
        return !heard.rowCount || vault.closed || vault.early_at !== null ? { drop: 'out of date' } : { to, draft: emails.friendCancelled(names, link) };
      }
      case 'friend_opened': return { to, draft: emails.friendOpened(names, link) };
      default: return { drop: 'unknown' };
    }
  }
}
