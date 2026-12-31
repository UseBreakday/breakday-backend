import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { pushKeys, type PushKeys } from './push.js';

const TESTNET = 'Test SDF Network ; September 2015';

export type Role = 'all' | 'web' | 'worker';
export interface Config {
  turn?: {url:string;secret:string};
  production: boolean;
  role: Role;
  port: number;
  databaseUrl: string;
  webUrl: string;
  apiDomain: string;
  allowedOrigins: string[];
  passphrase: string;
  rpcUrl: string;
  contractId: string;
  /** The second contract, with more rules and gifts. Empty leaves it out. */
  vaultsContractId: string;
  /** The contract that does automatic saving. Empty leaves it out. */
  autoContractId: string;
  startLedger: number;
  signer: Keypair;
  /** Pays the fee to make automatic savings. Without it, none are made. It can move nobody's money anywhere else. */
  keeper: Keypair | null;
  homeDomain: string;
  encryptionKeys: Map<string, Buffer>;
  currentKey: string;
  hashKey: Buffer;
  sameSite: 'lax' | 'strict' | 'none';
  trustedProxies: number;
  /** Signs notifications for phones and browsers. Without a key there are none. */
  push: PushKeys | null;
  /** Where the team reads feedback. Empty keeps it in the database only. */
  feedbackEmail: string;
  mail: { provider: 'log' } | { provider: 'off' } | { provider: 'resend'; apiKey: string; from: string };
}

/** Reads every setting once. Lists all the problems together, and never repeats a value. */
export function readConfig(env: Record<string, string | undefined>): Config {
  const wrong: string[] = [];
  const text = (name: string, fallback?: string): string => {
    const value = env[name]?.trim() || fallback;
    if (value === undefined) wrong.push(`${name} is missing`);
    return value ?? '';
  };
  const number = (name: string, fallback: string, max: number): number => {
    const raw = text(name, fallback), n = Number(raw);
    if (!/^\d+$/.test(raw) || n > max) wrong.push(`${name} must be a whole number up to ${max}`);
    return n;
  };
  const one = <T extends string>(name: string, options: readonly T[], fallback?: T): T => {
    const value = text(name, fallback) as T;
    if (value && !options.includes(value)) wrong.push(`${name} must be one of: ${options.join(', ')}`);
    return value;
  };
  const url = (name: string, web = true): string => {
    const value = text(name);
    try {
      const u = new URL(value);
      if (web && !['http:', 'https:'].includes(u.protocol)) throw new Error();
      if (web && production && u.protocol !== 'https:') wrong.push(`${name} must start with https://`);
      return value.replace(/\/$/, '');
    } catch {
      if (value) wrong.push(`${name} isn't a valid address`);
      return 'http://invalid';
    }
  };
  const bytes = (name: string, value: string): Buffer => {
    const b = Buffer.from(value, 'base64');
    if (value && b.length !== 32) wrong.push(`${name} must be 32 random bytes in base64`);
    return b;
  };

  const production = one('NODE_ENV', ['development', 'test', 'production'], 'development') === 'production';
  const passphrase = text('NETWORK_PASSPHRASE', TESTNET);
  if (passphrase !== TESTNET) wrong.push('NETWORK_PASSPHRASE must be Testnet: the contract has not been audited');
  const contractId = text('CONTRACT_ID');
  if (contractId && !StrKey.isValidContract(contractId)) wrong.push("CONTRACT_ID isn't a contract address");

  const vaultsContractId = env.VAULTS_CONTRACT_ID?.trim() ?? '';
  if (vaultsContractId && (!StrKey.isValidContract(vaultsContractId) || vaultsContractId === contractId)) wrong.push("VAULTS_CONTRACT_ID isn't the address of the second contract");

  const autoContractId = env.AUTO_CONTRACT_ID?.trim() ?? '';
  if (autoContractId && (!StrKey.isValidContract(autoContractId) || [contractId, vaultsContractId].includes(autoContractId))) wrong.push("AUTO_CONTRACT_ID isn't the address of the auto-save contract");

  let signer = Keypair.random();
  const secret = text('SEP10_SIGNING_SECRET');
  if (secret) {
    const raw = Buffer.from(secret, 'base64');
    if (StrKey.isValidEd25519SecretSeed(secret)) signer = Keypair.fromSecret(secret);
    // 32 random bytes are a key too, and hosts can make those by themselves so nobody has to copy one around.
    else if (raw.length === 32 && raw.toString('base64') === secret) signer = Keypair.fromRawEd25519Seed(raw);
    else wrong.push("SEP10_SIGNING_SECRET must be a Stellar secret key, or 32 random bytes in base64");
  }

  let keeper: Keypair | null = null;
  const keeperSecret = env.KEEPER_SECRET?.trim();
  if (keeperSecret) {
    if (StrKey.isValidEd25519SecretSeed(keeperSecret)) keeper = Keypair.fromSecret(keeperSecret);
    else wrong.push('KEEPER_SECRET must be a Stellar secret key');
  }

  // "2:newkey,1:oldkey". The first one locks new data, and the rest can still unlock old data.
  const encryptionKeys = new Map<string, Buffer>();
  for (const part of text('EMAIL_ENCRYPTION_KEY').split(',').filter(Boolean)) {
    const [, version = '1', key = ''] = /^(?:(\w{1,8}):)?(.+)$/.exec(part.trim()) ?? [];
    encryptionKeys.set(version, bytes('EMAIL_ENCRYPTION_KEY', key));
  }

  const webUrl = url('WEB_URL'), apiUrl = env.API_URL?.trim() ? url('API_URL') : webUrl;
  const allowedOrigins = text('ALLOWED_ORIGINS', webUrl).split(',').map(o => o.trim()).filter(Boolean);
  for (const origin of allowedOrigins) {
    let clean = '';
    try { clean = new URL(origin).origin; } catch { /* reported below */ }
    if (clean !== origin) wrong.push('ALLOWED_ORIGINS must be full origins such as https://example.com, with no path and no *');
  }
  const sameSite = one('COOKIE_SAME_SITE', ['lax', 'strict', 'none'], 'lax');
  const provider = one('MAIL_PROVIDER', ['log', 'resend', 'off'], 'log');
  if (production && provider === 'log') wrong.push('MAIL_PROVIDER can\'t be "log" in production, because it writes emails to the log');

  const feedbackEmail = env.FEEDBACK_EMAIL?.trim() ?? '';
  if (feedbackEmail && !/^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/.test(feedbackEmail)) wrong.push('FEEDBACK_EMAIL must be one email address');

  let push: PushKeys | null = null;
  const pushSecret = env.PUSH_KEY?.trim();
  if (pushSecret) try { push = pushKeys(bytes('PUSH_KEY', pushSecret)); } catch { wrong.push('PUSH_KEY must be 32 random bytes in base64'); }

  const relay = env.CHAT_TURN_URL?.trim(), key = env.CHAT_TURN_SECRET?.trim();
  if ((relay || key) && (!relay || !/^turns?:[^@\s]+$/.test(relay) || !key || key.length<32))
    throw Error('Configure both CHAT_TURN_URL and a strong CHAT_TURN_SECRET.');
  const config: Config = {
    ...(relay&&key?{turn:{url:relay,secret:key}}:{}),
    production,
    role: one('ROLE', ['all', 'web', 'worker'], 'all'),
    port: number('PORT', '8080', 65_535),
    databaseUrl: url('DATABASE_URL', false),
    webUrl,
    apiDomain: new URL(apiUrl).host,
    allowedOrigins,
    passphrase,
    rpcUrl: url('RPC_URL'),
    contractId,
    vaultsContractId,
    autoContractId,
    startLedger: number('CONTRACT_START_LEDGER', '1', 4_294_967_295),
    signer,
    keeper,
    homeDomain: text('HOME_DOMAIN', new URL(webUrl).host),
    encryptionKeys,
    currentKey: encryptionKeys.keys().next().value ?? '1',
    hashKey: bytes('HASH_KEY', text('HASH_KEY')),
    sameSite,
    trustedProxies: number('TRUSTED_PROXIES', '0', 10),
    push,
    feedbackEmail,
    mail: provider === 'resend' ? { provider, apiKey: text('MAIL_API_KEY'), from: text('MAIL_FROM') } : { provider },
  };
  if (wrong.length) throw new Error(`These settings need fixing:\n- ${[...new Set(wrong)].join('\n- ')}`);
  return config;
}
