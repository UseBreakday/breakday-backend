import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { Config } from './config.js';

/** Seals private text for the database, and makes tokens nobody can guess. */
export class Secrets {
  constructor(private readonly config: Pick<Config, 'encryptionKeys' | 'currentKey' | 'hashKey'>) {}

  seal(plain: string): string {
    const { currentKey, encryptionKeys } = this.config, iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKeys.get(currentKey)!, iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return `${currentKey}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
  }
  open(sealed: string): string {
    const dot = sealed.indexOf('.'), key = this.config.encryptionKeys.get(sealed.slice(0, dot));
    if (!key) throw new Error('No key for this data. Keep old versions in EMAIL_ENCRYPTION_KEY.');
    const all = Buffer.from(sealed.slice(dot + 1), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, all.subarray(0, 12));
    decipher.setAuthTag(all.subarray(12, 28));
    return Buffer.concat([decipher.update(all.subarray(28)), decipher.final()]).toString('utf8');
  }
  /** The purpose keeps a hash made for one thing from matching another. */
  hash(purpose: string, value: string): string {
    return createHmac('sha256', this.config.hashKey).update(`${purpose}\0${value}`).digest('base64url');
  }
  token(): string {
    return randomBytes(24).toString('base64url');
  }
}
