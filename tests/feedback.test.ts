import { expect, test } from 'vitest';
import { readConfig } from '../src/config.js';
import { MOST_FEEDBACK } from '../src/sender.js';
import { world } from './helpers.js';

const TEAM = 'team@example.com';
const open = async (settings: Record<string, string> = { FEEDBACK_EMAIL: TEAM }) => {
  const w = await world(settings), path = '/v1/me/founding';
  const join = async () => { const p = await w.signIn(); await w.call('POST', path, { cookie: p.cookie, body: { address: p.address } }); return p; };
  const say = (p: { address: string; cookie: string }, rating: number, comment = '') => w.call('PUT', `${path}/feedback`, { cookie: p.cookie, body: { address: p.address, rating, comment } });
  return { w, join, say };
};

test('an answer reaches the team once, without saying whose it is', async () => {
  const { w, join, say } = await open();
  try {
    const p = await join();
    expect((await say(p, 4, '<b>Easy</b>\nbut slow')).status).toBe(204);
    await w.sender.run();
    await w.sender.run();
    expect(w.sent).toHaveLength(1);
    const mail = w.sent[0]!;
    expect(mail).toMatchObject({ to: TEAM, subject: 'Feedback: 4 out of 5' });
    expect(mail.text).toContain('<b>Easy</b>\nbut slow');
    expect(mail.html).toContain('&lt;b&gt;Easy');
    expect(JSON.stringify(mail)).not.toContain(p.address);
    expect(JSON.stringify((await w.db.query("select data from outbox where kind = 'feedback'")).rows)).not.toContain('Easy');
  } finally { await w.end(); }
});
test('only the newest answer goes, and a later change says so', async () => {
  const { w, join, say } = await open();
  try {
    const p = await join();
    await say(p, 1, 'Wrong button');
    await say(p, 5);
    await w.sender.run();
    expect(w.sent.map(m => m.subject)).toEqual(['Feedback: 5 out of 5']);
    expect(w.sent[0]!.text).toContain("They didn't leave a comment.");
    await say(p, 3, 'Thought again');
    await w.sender.run();
    expect(w.sent.at(-1)!.subject).toBe('Feedback: 3 out of 5, changed');
  } finally { await w.end(); }
});
test('one person can’t flood the inbox, and the answer is still kept', async () => {
  const { w, join, say } = await open();
  try {
    const p = await join();
    for (let i = 0; i <= MOST_FEEDBACK.person; i++) { await say(p, 2, `Number ${i}`); await w.sender.run(); }
    expect(w.sent).toHaveLength(MOST_FEEDBACK.person);
    const other = await join();
    await say(other, 5);
    await w.sender.run();
    expect(w.sent).toHaveLength(MOST_FEEDBACK.person + 1);
    expect((await w.db.query('select 1 from founding where rating is not null')).rowCount).toBe(2);
  } finally { await w.end(); }
});
test('past the daily limit for everyone, an answer waits and then goes', async () => {
  const { w, join, say } = await open();
  try {
    await w.db.query("insert into outbox (once_key, kind, owner, sent_at) select 'old' || n, 'feedback', 'x', now() from generate_series(1, $1::int) n", [MOST_FEEDBACK.all]);
    await say(await join(), 4);
    await w.sender.run();
    expect(w.sent).toEqual([]);
    await w.db.query("update outbox set sent_at = now() - interval '2 days' where once_key like 'old%'");
    await w.db.query('update outbox set next_at = now() where sent_at is null');
    await w.sender.run();
    expect(w.sent).toHaveLength(1);
  } finally { await w.end(); }
});
test('erasing first means nothing is sent, and no address set means no email', async () => {
  const { w, join, say } = await open();
  try {
    const p = await join();
    await say(p, 4, 'Forget me');
    await w.call('DELETE', '/v1/me', { cookie: p.cookie });
    await w.sender.run();
    expect(w.sent).toEqual([]);
  } finally { await w.end(); }
  const off = await open({});
  try {
    await off.say(await off.join(), 4);
    await off.w.sender.run();
    expect(off.w.sent).toEqual([]);
    expect((await off.w.db.query('select 1 from outbox')).rowCount).toBe(0);
  } finally { await off.w.end(); }
});
test.each(['nobody', 'a@b.com, c@d.com', 'A <a@b.com>'])('refuses %s as the address', bad => {
  expect(() => readConfig({ FEEDBACK_EMAIL: bad })).toThrow('FEEDBACK_EMAIL must be one email address');
});
