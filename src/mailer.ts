import type { Config } from './config.js';

export interface Email { to: string; subject: string; text: string; html: string; once: string }
export interface Mailer { send(email: Email): Promise<void> }

/** Won't work however often we try, such as an address that can't exist. */
export class Refused extends Error {}

/** For local work and tests. Settings refuse it in production. */
export class LogMailer implements Mailer {
  async send(e: Email) { console.log(`\n--- Email to ${e.to}\n${e.subject}\n\n${e.text}\n---`); }
}

export class ResendMailer implements Mailer {
  constructor(private readonly apiKey: string, private readonly from: string, private readonly fetcher: typeof fetch = fetch) {}
  async send(e: Email) {
    const res = await this.fetcher('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      // The provider ignores a repeat of the same key, which covers a crash between sending and saving that we sent it.
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json', 'idempotency-key': e.once },
      body: JSON.stringify({ from: this.from, to: [e.to], subject: e.subject, text: e.text, html: e.html }),
    });
    if (res.ok) return;
    await res.body?.cancel();
    if (res.status === 400 || res.status === 422) throw new Refused(`The email provider refused it (${res.status})`);
    throw new Error(`The email provider answered ${res.status}`);
  }
}
export const mailerFor = (c: Pick<Config, 'mail'>): Mailer => (c.mail.provider === 'resend' ? new ResendMailer(c.mail.apiKey, c.mail.from) : new LogMailer());
