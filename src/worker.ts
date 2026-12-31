import type { Chain } from './chain.js';
import { remind, remindPlans, tidy } from './chores.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import type { Mailer } from './mailer.js';
import { deliverWith, Pusher } from './push.js';
import { refreshRates } from './rates.js';
import { saveDue } from './saver.js';
import { Reader, type Log } from './reader.js';
import { Sender } from './sender.js';
import type { Secrets } from './secrets.js';

/** Reads, reminds and sends, over and over. Only one worker does it at a time. */
export function startWorker(parts: { db: Db; chain: Chain; mailer: Mailer; secrets: Secrets; config: Config; log: Log }): () => Promise<void> {
  const { db, chain, mailer, secrets, config, log } = parts;
  const reader = new Reader(db, chain, config, log), sender = new Sender(db, mailer, secrets, config, log);
  const pusher = config.push && new Pusher(db, deliverWith(config.push, config.webUrl), secrets, log);
  const stop = new AbortController();
  let tidied = 0, planned = 0;
  const rest = (ms: number) => new Promise<void>(done => {
    const t = setTimeout(done, ms);
    stop.signal.addEventListener('abort', () => { clearTimeout(t); done(); }, { once: true });
  });
  const attempt = async (name: string, work: () => Promise<unknown>) => {
    try { await work(); return true; } catch (error) { log.error({ job: name, reason: error instanceof Error ? error.message : 'unknown' }, 'A job failed and will be tried again'); return false; }
  };
  const round = async (): Promise<boolean> => {
    const lock = await db.connect();
    try {
      const { rows } = await lock.query<{ mine: boolean }>("select pg_try_advisory_lock(hashtext('breakday:worker')) as mine");
      if (!rows[0]?.mine) return true;
      try {
        const read = await attempt('read events', () => reader.run());
        const mails = config.mail.provider !== 'off';
        if (config.keeper && config.autoContractId) await attempt('automatic savings', () => saveDue(db, chain, log));
        if ((mails || pusher) && Date.now() - planned > 300_000 && await attempt('plan reminders', () => remindPlans(db, secrets))) planned = Date.now();
        // With both off, nothing is lined up either, so old ones can't all go out the day they are turned on.
        if (mails || pusher) await attempt('reminders', () => remind(db));
        const sent = !mails || await attempt('send emails', () => sender.run());
        if (pusher) await attempt('send notifications', () => pusher.run());
        // Rates are only for showing, so a problem with them never slows the rest down.
        await attempt('exchange rates', () => refreshRates(db));
        if (Date.now() - tidied > 3_600_000) { await attempt('tidy', () => tidy(db)); tidied = Date.now(); }
        return read && sent;
      } finally { await lock.query("select pg_advisory_unlock(hashtext('breakday:worker'))"); }
    } finally { lock.release(); }
  };
  const loop = (async () => {
    let failures = 0;
    while (!stop.signal.aborted) {
      failures = (await round().catch(() => false)) ? 0 : failures + 1;
      await rest(Math.min(5000 * 2 ** failures, 60_000));
    }
  })();
  return async () => { stop.abort(); await loop; };
}
