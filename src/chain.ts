import { Account, Address, BASE_FEE, Contract, nativeToScVal, rpc, scValToNative, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import type { Config } from './config.js';

export interface Vault {
  id: number; name: string; kind: number; target: bigint; balance: bigint; totalSaved: bigint;
  createdAt: number; openAt: number; earlyAt: number | null; closed: boolean;
}
export const EVENT_TYPES = ['created', 'deposited', 'early_asked', 'early_cancelled', 'opened'] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export interface VaultEvent {
  id: string; type: EventType; owner: string; vaultId: number; amount: bigint | null; earlyAt: number | null;
  at: number; ledger: number; txHash: string;
}
export interface RawEvent { id: string; contractId: string; topics: unknown[]; data: unknown; at: number; ledger: number; txHash: string }
export interface Page { events: RawEvent[]; cursor: string; latestLedger: number; oldestLedger: number; full: boolean }

/** The only things this service asks Stellar for. It can read, and has no way to send. */
export interface Chain {
  events(from: { cursor: string } | { ledger: number }): Promise<Page>;
  ledgers(): Promise<{ latest: number; oldest: number }>;
  vault(owner: string, id: number): Promise<Vault | null>;
  passphrase(): Promise<string>;
}

const PAGE = 100;
const READER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const big = (x: unknown): bigint | null => (typeof x === 'bigint' ? x : null);
const seconds = (x: unknown): number | null => (typeof x === 'bigint' && x >= 0n && x <= 9_007_199_254_740_991n ? Number(x) : null);

/** Trusts nothing about an event until every part is what the contract would write. */
export function decode(raw: RawEvent, contractId: string): VaultEvent | null {
  const [type, owner, vaultId] = raw.topics, data = (raw.data ?? {}) as Record<string, unknown>;
  if (raw.contractId !== contractId || raw.topics.length !== 3) return null;
  if (typeof type !== 'string' || !(EVENT_TYPES as readonly string[]).includes(type)) return null;
  if (typeof owner !== 'string' || !(StrKey.isValidEd25519PublicKey(owner) || StrKey.isValidContract(owner))) return null;
  if (typeof vaultId !== 'number' || !Number.isInteger(vaultId) || vaultId < 0) return null;
  const amount = big(data.amount), earlyAt = seconds(data.early_at);
  if ((type === 'deposited' || type === 'opened') && (amount === null || amount <= 0n)) return null;
  if (type === 'early_asked' && earlyAt === null) return null;
  return { id: raw.id, type: type as EventType, owner, vaultId, amount, earlyAt, at: raw.at, ledger: raw.ledger, txHash: raw.txHash };
}

export class StellarChain implements Chain {
  private readonly server: rpc.Server;
  constructor(private readonly config: Pick<Config, 'rpcUrl' | 'contractId' | 'passphrase'>) {
    this.server = new rpc.Server(config.rpcUrl, { timeout: 15_000, allowHttp: config.rpcUrl.startsWith('http://') });
  }
  async passphrase() { return (await this.server.getNetwork()).passphrase; }
  async ledgers() {
    const h = await this.server.getHealth();
    return { latest: h.latestLedger, oldest: h.oldestLedger };
  }
  async events(from: { cursor: string } | { ledger: number }): Promise<Page> {
    const filters = [{ type: 'contract' as const, contractIds: [this.config.contractId] }];
    const r = await this.server.getEvents('cursor' in from ? { cursor: from.cursor, filters, limit: PAGE } : { startLedger: from.ledger, filters, limit: PAGE });
    return {
      cursor: r.cursor, latestLedger: r.latestLedger, oldestLedger: r.oldestLedger, full: r.events.length >= PAGE,
      events: r.events.filter(e => e.inSuccessfulContractCall !== false).map(e => ({
        id: e.id, contractId: e.contractId?.toString() ?? '', topics: e.topic.map(t => scValToNative(t) as unknown), data: scValToNative(e.value) as unknown,
        at: Math.floor(Date.parse(e.ledgerClosedAt) / 1000), ledger: e.ledger, txHash: e.txHash,
      })),
    };
  }
  async vault(owner: string, id: number): Promise<Vault | null> {
    const tx = new TransactionBuilder(new Account(READER, '0'), { fee: BASE_FEE, networkPassphrase: this.config.passphrase })
      .addOperation(new Contract(this.config.contractId).call('get', new Address(owner).toScVal(), nativeToScVal(id, { type: 'u32' }))).setTimeout(60).build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      if (/Error\(Contract, #1\)/.test(sim.error)) return null;
      throw new Error('Could not read the vault');
    }
    if (!sim.result) throw new Error('Stellar sent an empty answer');
    const v = scValToNative(sim.result.retval) as Record<string, unknown>;
    return {
      id: Number(v.id), name: String(v.name), kind: Number(v.kind), target: v.target as bigint, balance: v.balance as bigint, totalSaved: v.total_saved as bigint,
      createdAt: Number(v.created_at), openAt: Number(v.open_at), earlyAt: v.early_at === undefined || v.early_at === null ? null : Number(v.early_at), closed: Boolean(v.closed),
    };
  }
}
