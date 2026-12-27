const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string) => s.replace(/[&<>"']/g, c => ENTITIES[c]!);
/** Names go in subjects too, where a line break could add a header. */
const line = (s: string) => s.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
/** Everyone reads email in their own place, so the time zone is always written. */
export const when = (at: number) => new Date(at * 1000).toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }) + ' UTC';

export interface Draft { subject: string; text: string; html: string }
interface Parts { subject: string; hello?: string; body: string[]; quote?: string; button?: [string, string]; more?: [string, string]; foot: string; stop?: string }

function build(p: Parts): Draft {
  const body = [p.hello ? `Hi ${line(p.hello)},` : 'Hello,', ...p.body];
  const text = [...body, ...(p.quote ? [`"${p.quote}"`] : []), ...(p.button ? [`${p.button[0]}: ${p.button[1]}`] : []), ...(p.more ? [`${p.more[0]}: ${p.more[1]}`] : []), '--', p.foot, ...(p.stop ? [`Stop these emails: ${p.stop}`] : [])].join('\n\n');
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f2f2f7;padding:32px 16px;font:17px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#000"><div style="max-width:520px;margin:auto;background:#fff;border-radius:24px;padding:32px">${body.map(t => `<p style="margin:0 0 16px">${esc(t)}</p>`).join('')}${p.quote ? `<p style="margin:0 0 16px;background:#efeff4;border-radius:16px;padding:14px 18px;white-space:pre-line">${esc(p.quote)}</p>` : ''}${p.button ? `<p style="margin:24px 0 8px"><a href="${esc(p.button[1])}" style="display:inline-block;background:#000;color:#fff;text-decoration:none;font-weight:600;border-radius:99px;padding:14px 26px">${esc(p.button[0])}</a></p>` : ''}${p.more ? `<p style="margin:16px 0 0"><a href="${esc(p.more[1])}" style="color:#000">${esc(p.more[0])}</a></p>` : ''}</div><p style="max-width:520px;margin:20px auto 0;font-size:14px;color:#636369">${esc(p.foot)}${p.stop ? ` <a href="${esc(p.stop)}" style="color:#636369">Stop these emails</a>.` : ''}</p></body></html>`;
  return { subject: line(p.subject), text, html };
}

const FOOT = 'Breakday helps people save until a day they choose. It runs on a test network for now, with test money.';
const stopLink = (link: string) => link.replace('#friend-', '#stop-');
export interface Names { friend: string; owner: string | null; vault: string }
const who = (n: Names) => line(n.owner ?? '') || 'Someone you know';

export const confirmEmail = (link: string) => build({ subject: 'Confirm your email for Breakday', body: ['Press the button to get a reminder when your vaults are about to open. The link works for one day.', "If you didn't ask for this, you can ignore it."], button: ['Confirm my email', link], foot: FOOT });
/** For the team. It never says whose wallet it came from. */
export const feedback = (rating: number, comment: string, again: boolean) => build({
  subject: `Feedback: ${rating} out of 5${again ? ', changed' : ''}`,
  body: [`Someone in the Founding 100 gave Breakday ${rating} out of 5 for how easy it is to use.`, ...(again ? ['This replaces an answer they sent before.'] : []), comment ? 'They wrote:' : "They didn't leave a comment."],
  ...(comment ? { quote: comment } : {}), foot: 'This is private. Ask before you share it, and never publish it as a testimonial without their permission.',
});
export const invite = (n: Names, link: string) => build({
  subject: `${who(n)} chose you as their Breakday friend`, hello: n.friend,
  body: [`${who(n)} is saving for "${line(n.vault)}" and has locked the money away until a day they chose.`, 'If they ask to open it early, we would like to tell you, so you can check in with them. You can never see or touch the money.', "We won't email you again unless you say yes."],
  button: ['Answer', link], foot: FOOT, stop: stopLink(link),
});
export const friendEarly = (n: Names, earlyAt: number, link: string) => build({
  subject: `${who(n)} wants to open their vault early`, hello: n.friend,
  body: [`${who(n)} asked to open "${line(n.vault)}" early. It opens on ${when(earlyAt)}, unless they change their mind.`, 'You might want to check that everything is okay. You can send them a message, but you can\'t stop them.'],
  button: ['Send a message', link], foot: FOOT, stop: stopLink(link),
});
export const friendCancelled = (n: Names, link: string) => build({ subject: `${who(n)} is keeping their vault shut`, hello: n.friend, body: [`${who(n)} changed their mind. "${line(n.vault)}" stays shut.`], button: ['See more', link], foot: FOOT, stop: stopLink(link) });
export const friendOpened = (n: Names, link: string) => build({ subject: `${who(n)} opened their vault`, hello: n.friend, body: [`${who(n)} just opened "${line(n.vault)}" and has their savings back.`, "That's the last email about this one. Thank you for being there."], button: ['Send a message', link], foot: FOOT, stop: stopLink(link) });
export const ownerMessage = (friend: string, vault: string, text: string, link: string) => build({ subject: `A message from ${line(friend)}`, body: [`${line(friend)} sent you this about "${line(vault)}":`], quote: text, button: ['Open Breakday', link], foot: FOOT });
export const ownerTomorrow = (vault: string, openAt: number, link: string) => build({ subject: `"${line(vault)}" opens tomorrow`, body: [`Your vault "${line(vault)}" opens on ${when(openAt)}.`], button: ['See it', link], foot: FOOT });
const usd = (amount: bigint) => `$${(amount / 10_000_000n).toString().replace(/\B(?=(\d{3})+$)/g, ',')}${amount % 10_000_000n ? `.${(amount % 10_000_000n / 100_000n).toString().padStart(2, '0')}` : ''}`;
export const ownerPlan = (vault: string, amount: bigint, link: string) => build({ subject: `Time to save for "${line(vault)}"`, body: [`Your plan says ${usd(amount)} goes into "${line(vault)}" today. Nothing moves until you approve it in your wallet.`, 'If today isn\'t a good day, that\'s fine. You can change or pause the plan on the same page.'], button: ['Add it now', link], foot: `${FOOT} You can turn these off in your profile.` });
export const ownerToday = (vault: string, link: string) => build({ subject: `"${line(vault)}" is ready to open`, body: [`The day has come. You can open "${line(vault)}" whenever you like, and there's no rush.`], button: ['Open it', link], foot: FOOT });

/** A receipt has to say exactly what moved, so it never drops the smaller digits. */
const exact = (amount: bigint) => { const small = (amount % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, ''); return `$${(amount / 10_000_000n).toString().replace(/\B(?=(\d{3})+$)/g, ',')}${small ? `.${small.padEnd(2, '0')}` : ''}`; };
const local = (at: number, zone: string, time: boolean) => new Date(at * 1000).toLocaleString('en-GB', { timeZone: zone, day: 'numeric', month: 'long', year: 'numeric', ...(time ? { hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' } as const : {}) });
export interface Receipt { vault: string; amount: bigint; at: number; openAt: number; tx: string; zone: string }
/** The amount stays out of the subject, because phones show that while they are locked. */
export const ownerReceipt = (r: Receipt, link: string) => build({
  subject: `Your receipt for "${line(r.vault)}"`,
  body: [`You put ${exact(r.amount)} in test USDC into "${line(r.vault)}".`, `Saved: ${local(r.at, r.zone, true)}`, `Opening date: ${local(r.openAt, r.zone, false)}`],
  button: ['See your vault', link], more: ["See Stellar's public record", `https://stellar.expert/explorer/testnet/tx/${r.tx}`], foot: `${FOOT} You asked for receipts, and can turn them off in your profile.`,
});
export const welcome = (vaults: string, profile: string) => build({
  subject: 'Welcome to Breakday',
  body: [
    'Your email is confirmed. Here is what helps to know before you save.',
    'You choose the day and what happens if you need the money sooner. A strict vault has no way out before its day, for any reason.',
    'Only your own wallet can open your vaults. We can\'t open them, and we can\'t get a lost key back. If you joined with your face, fingerprint or screen lock, keep a copy of your key somewhere safe.',
    'We will never ask for your key or secret words, in an email or anywhere else.',
    `We'll write when a vault is about to open. You can choose what we send, and ask for a receipt each time you save, in your profile.`,
  ],
  button: ['See your vaults', vaults], more: ['Choose what we send', profile], foot: FOOT,
});
