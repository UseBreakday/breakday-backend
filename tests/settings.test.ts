import { randomBytes } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { Refused, ResendMailer } from '../src/mailer.js';
import { Secrets } from '../src/secrets.js';
import { env } from './helpers.js';

const why = (more: Record<string, string>) => { try { readConfig(env(more)); return ''; } catch (e) { return (e as Error).message; } };

test('good settings are accepted', () => expect(why({})).toBe(''));
test('lists everything wrong at once', () => {
  let said = '';
  try { readConfig({}); } catch (e) { said = (e as Error).message; }
  for (const name of ['DATABASE_URL', 'WEB_URL', 'CONTRACT_ID', 'SEP10_SIGNING_SECRET', 'EMAIL_ENCRYPTION_KEY', 'HASH_KEY']) expect(said).toContain(`${name} is missing`);
});
test.each([
  ['NETWORK_PASSPHRASE', 'Public Global Stellar Network ; September 2015', /Testnet/], ['ALLOWED_ORIGINS', '*', /ALLOWED_ORIGINS/], ['ALLOWED_ORIGINS', 'https://a.co/path', /ALLOWED_ORIGINS/],
  ['HASH_KEY', 'short', /32 random bytes/], ['CONTRACT_ID', 'CABC', /contract address/], ['PORT', '80a', /whole number/], ['COOKIE_SAME_SITE', 'maybe', /one of/],
])('refuses %s=%s', (name, value, message) => expect(why({ [name]: value })).toMatch(message));
test('the sign-in key can be 32 random bytes, and gives the same address every time', () => {
  const settings = env({ SEP10_SIGNING_SECRET: randomBytes(32).toString('base64') });
  expect(readConfig(settings).signer.publicKey()).toBe(readConfig(settings).signer.publicKey());
  expect(why({ SEP10_SIGNING_SECRET: randomBytes(16).toString('base64') })).toMatch(/SEP10_SIGNING_SECRET/);
});
test('without API_URL, it is reached through the app', () => {
  expect(readConfig(env({ WEB_URL: 'https://app.example', API_URL: '' })).apiDomain).toBe('app.example');
});
test('never repeats a secret in a message', () => {
  expect(why({ SEP10_SIGNING_SECRET: 'SNOTAREALSECRET' })).not.toContain('SNOTAREALSECRET');
});
test('production needs https and a real email service', () => {
  const said = why({ NODE_ENV: 'production' });
  expect(said).toMatch(/WEB_URL must start with https/);
  expect(said).toMatch(/MAIL_PROVIDER/);
});
test('production can start with emails off', () => {
  expect(why({ NODE_ENV: 'production', WEB_URL: 'https://app.example', API_URL: '', RPC_URL: 'https://rpc.example', MAIL_PROVIDER: 'off' })).toBe('');
});
test('old encryption keys still open old data', () => {
  const a = randomBytes(32).toString('base64'), b = randomBytes(32).toString('base64');
  const before = new Secrets(readConfig(env({ EMAIL_ENCRYPTION_KEY: `1:${a}` }))).seal('ada@example.com'), after = new Secrets(readConfig(env({ EMAIL_ENCRYPTION_KEY: `2:${b},1:${a}` })));
  expect(after.open(before)).toBe('ada@example.com');
  expect(after.seal('x')).toMatch(/^2\./);
  expect(() => after.open(before.slice(0, -4) + 'AAA=')).toThrow();
});
test('talks to the email provider, and tells a refusal from an outage', async () => {
  const fetcher = vi.fn(async () => new Response('{}', { status: 200 })), mail = { to: 'a@b.co', subject: 's', text: 't', html: 'h', once: 'k1' };
  await new ResendMailer('key', 'Breakday <hi@example.com>', fetcher as never).send(mail);
  expect(fetcher).toHaveBeenCalledWith('https://api.resend.com/emails', expect.objectContaining({ headers: expect.objectContaining({ 'idempotency-key': 'k1' }) }));
  await expect(new ResendMailer('key', 'f', (async () => new Response('', { status: 422 })) as never).send(mail)).rejects.toThrow(Refused);
  await expect(new ResendMailer('key', 'f', (async () => new Response('', { status: 500 })) as never).send(mail)).rejects.not.toThrow(Refused);
});
