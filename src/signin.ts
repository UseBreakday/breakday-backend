import { TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';
import type { Config } from './config.js';
import type { Db } from './db.js';
import type { Secrets } from './secrets.js';

const CHALLENGE_SECONDS = 300;
export const SESSION_SECONDS = 7 * 86_400;

/** Proves someone owns a wallet, the SEP-10 way: they sign a transaction that can never be sent. */
export class SignIn {
  constructor(private readonly db: Db, private readonly secrets: Secrets, private readonly config: Pick<Config, 'signer' | 'homeDomain' | 'apiDomain' | 'passphrase'>) {}

  challenge(address: string): string {
    const c = this.config;
    return WebAuth.buildChallengeTx(c.signer, address, c.homeDomain, CHALLENGE_SECONDS, c.passphrase, c.apiDomain);
  }

  /** Answers with a session token, or null for any problem at all. */
  async verify(signed: string): Promise<{ address: string; token: string; expiresAt: number } | null> {
    const c = this.config, server = c.signer.publicKey();
    let address: string, hash: string;
    try {
      const read = WebAuth.readChallengeTx(signed, server, c.passphrase, c.homeDomain, c.apiDomain);
      address = read.clientAccountID;
      WebAuth.verifyChallengeTxSigners(signed, server, c.passphrase, [address], c.homeDomain, c.apiDomain);
      hash = Buffer.from(TransactionBuilder.fromXDR(signed, c.passphrase).hash()).toString('hex');
    } catch {
      return null;
    }
    const first = await this.db.query('insert into used_challenges (tx_hash, expires_at) values ($1, now() + interval \'1 hour\') on conflict do nothing', [hash]);
    if (!first.rowCount) return null;
    const token = this.secrets.token(), expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    await this.db.query('insert into sessions (token_hash, address, expires_at) values ($1, $2, to_timestamp($3))', [this.secrets.hash('session', token), address, expiresAt]);
    return { address, token, expiresAt };
  }
  async whose(token: string | undefined): Promise<string | null> {
    if (!token) return null;
    const r = await this.db.query<{ address: string }>('select address from sessions where token_hash = $1 and expires_at > now()', [this.secrets.hash('session', token)]);
    return r.rows[0]?.address ?? null;
  }
  async end(token: string): Promise<void> {
    await this.db.query('delete from sessions where token_hash = $1', [this.secrets.hash('session', token)]);
  }
}
