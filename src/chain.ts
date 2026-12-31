import { Account, Address, BASE_FEE, Contract, Keypair, nativeToScVal, rpc, scValToNative, StrKey, TransactionBuilder } from '@stellar/stellar-sdk';
import type { Config } from './config.js';

/**
 * There are two contracts, and each counts its vaults up from 0. Everywhere outside the contracts, a vault in the
 * second one is known by its id plus this, so one number always means one vault.
 */
export const SECOND = 1_000_000_000;
export interface Rule { tag: string; percent: number | null }
export interface Gift { id: number; recipient: string; name: string; amount: bigint; openAt: number; rule: Rule; state: string }
export interface Vault {
  id: number; name: string; kind: number; target: bigint; balance: bigint; totalSaved: bigint;
  createdAt: number; openAt: number; earlyAt: number | null; closed: boolean; rule: Rule; accepting: boolean;
}
export const EVENT_TYPES = ['created', 'deposited', 'early_asked', 'early_cancelled', 'opened', 'contributed', 'taken'] as const;
/** Real, but nothing we keep. The gift that matters arrives as a vault, with its own events. */
const OTHERS = ['accepting_set', 'given', 'accepted', 'taken_back', 'auto_started', 'auto_stopped'];
export type EventType = (typeof EVENT_TYPES)[number];
export interface VaultEvent {
  id: string; type: EventType; owner: string; vaultId: number; amount: bigint | null; earlyAt: number | null; sender: string | null;
  at: number; ledger: number; txHash: string;
}
export interface RawEvent { id: string; contractId: string; topics: unknown[]; data: unknown; at: number; ledger: number; txHash: string }
export interface Page { events: RawEvent[]; cursor: string; latestLedger: number; oldestLedger: number; full: boolean }

/** When the next automatic saving on a vault may be made. */
export interface AutoSave { next: number }

/**
 * The only things this service asks Stellar for. It reads, and sends one kind of transaction: making an automatic
 * saving the owner set up, which the contract only allows from their wallet into their own vault.
 */
export interface Chain {
  events(from: { cursor: string } | { ledger: number }): Promise<Page>;
  ledgers(): Promise<{ latest: number; oldest: number }>;
  vault(owner: string, id: number): Promise<Vault | null>;
  gift(giver: string, id: number): Promise<Gift | null>;
  passphrase(): Promise<string>;
  autoSave(owner: string, id: number): Promise<AutoSave | null>;
  runAuto(owner: string, id: number): Promise<void>;
}

const PAGE = 100;
const READER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const big = (x: unknown): bigint | null => (typeof x === 'bigint' ? x : null);
const seconds = (x: unknown): number | null => (typeof x === 'bigint' && x >= 0n && x <= 9_007_199_254_740_991n ? Number(x) : null);

export type Contracts = Pick<Config, 'contractId' | 'vaultsContractId'>;
const someone = (x: unknown): x is string => typeof x === 'string' && (StrKey.isValidEd25519PublicKey(x) || StrKey.isValidContract(x));
export const ignored = (raw: RawEvent, { vaultsContractId }: Contracts): boolean => raw.contractId === vaultsContractId && OTHERS.includes(String(raw.topics[0]));
/** A rule as the contract writes it: its name, then the emergency share if it has one. */
const ruleOf = (x: unknown): Rule => { const [tag, percent] = Array.isArray(x) ? x as unknown[] : []; return { tag: String(tag ?? 'Wait'), percent: percent === undefined ? null : Number(percent) }; };

/** Trusts nothing about an event until every part is what the contract would write. */
export function decode(raw: RawEvent, contracts: Contracts): VaultEvent | null {
  const [type, owner, vaultId] = raw.topics, data = (raw.data ?? {}) as Record<string, unknown>;
  const second = raw.contractId === contracts.vaultsContractId;
  if ((!second && raw.contractId !== contracts.contractId) || raw.topics.length !== 3) return null;
  if (typeof type !== 'string' || !(EVENT_TYPES as readonly string[]).includes(type) || (!second && (type === 'contributed' || type === 'taken'))) return null;
  if (!someone(owner)) return null;
  if (typeof vaultId !== 'number' || !Number.isInteger(vaultId) || vaultId < 0) return null;
  const amount = big(data.amount), earlyAt = seconds(data.early_at), sender = type === 'contributed' && someone(data.from) ? data.from : null;
  if (!['created', 'early_asked', 'early_cancelled'].includes(type) && (amount === null || amount < 0n)) return null;
  // Only a flexible vault can be finished when it is already empty.
  if (amount === 0n && !(second && type === 'opened')) return null;
  if (type === 'contributed' && !sender) return null;
  if (type === 'early_asked' && earlyAt === null) return null;
  return { id: raw.id, type: type as EventType, owner, vaultId: second ? vaultId + SECOND : vaultId, amount, earlyAt, sender, at: raw.at, ledger: raw.ledger, txHash: raw.txHash };
}

export class StellarChain implements Chain {
  private readonly server: rpc.Server;
  constructor(private readonly config: Pick<Config, 'rpcUrl' | 'contractId' | 'vaultsContractId' | 'passphrase'> & { keeper?: Keypair | null }) {
    this.server = new rpc.Server(config.rpcUrl, { timeout: 15_000, allowHttp: config.rpcUrl.startsWith('http://') });
  }
  async passphrase() { return (await this.server.getNetwork()).passphrase; }
  async ledgers() {
    const h = await this.server.getHealth();
    return { latest: h.latestLedger, oldest: h.oldestLedger };
  }
  async events(from: { cursor: string } | { ledger: number }): Promise<Page> {
    const filters = [{ type: 'contract' as const, contractIds: [this.config.contractId, this.config.vaultsContractId].filter(Boolean) }];
    const r = await this.server.getEvents('cursor' in from ? { cursor: from.cursor, filters, limit: PAGE } : { startLedger: from.ledger, filters, limit: PAGE });
    return {
      cursor: r.cursor, latestLedger: r.latestLedger, oldestLedger: r.oldestLedger, full: r.events.length >= PAGE,
      events: r.events.filter(e => e.inSuccessfulContractCall !== false).map(e => ({
        id: e.id, contractId: e.contractId?.toString() ?? '', topics: e.topic.map(t => scValToNative(t) as unknown), data: scValToNative(e.value) as unknown,
        at: Math.floor(Date.parse(e.ledgerClosedAt) / 1000), ledger: e.ledger, txHash: e.txHash,
      })),
    };
  }
  /** Asks a contract about one record. `missing` is the code it answers with when there is none. */
  private async one(contract: string, method: string, who: string, id: number, missing: number): Promise<Record<string, unknown> | null> {
    const tx = new TransactionBuilder(new Account(READER, '0'), { fee: BASE_FEE, networkPassphrase: this.config.passphrase })
      .addOperation(new Contract(contract).call(method, new Address(who).toScVal(), nativeToScVal(id, { type: 'u32' }))).setTimeout(60).build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      if (sim.error.includes(`Error(Contract, #${missing})`)) return null;
      throw new Error('Could not read that from Stellar');
    }
    if (!sim.result) throw new Error('Stellar sent an empty answer');
    return scValToNative(sim.result.retval) as Record<string, unknown>;
  }
  async autoSave(owner: string, id: number): Promise<AutoSave | null> {
    if (id < SECOND || !this.config.vaultsContractId) return null;
    const a = await this.one(this.config.vaultsContractId, 'get_auto', owner, id - SECOND, 0);
    return a ? { next: Number(a.next) } : null;
  }
  /** Sends `run_auto`, paying the network fee from the keeper's own account. */
  async runAuto(owner: string, id: number): Promise<void> {
    const { keeper, vaultsContractId, passphrase } = this.config;
    if (!keeper || !vaultsContractId) throw new Error('Automatic saving is not set up here');
    const tx = new TransactionBuilder(await this.server.getAccount(keeper.publicKey()), { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(new Contract(vaultsContractId).call('run_auto', new Address(owner).toScVal(), nativeToScVal(id - SECOND, { type: 'u32' }))).setTimeout(60).build();
    const ready = await this.server.prepareTransaction(tx);
    ready.sign(keeper);
    const sent = await this.server.sendTransaction(ready);
    if (sent.status !== 'PENDING') throw new Error(`Stellar did not take the transaction: ${sent.status}`);
    const done = await this.server.pollTransaction(sent.hash, { attempts: 15 });
    if (done.status !== 'SUCCESS') throw new Error(`The saving did not go through: ${done.status}`);
  }
  async gift(giver: string, id: number): Promise<Gift | null> {
    if (!this.config.vaultsContractId) return null;
    const g = await this.one(this.config.vaultsContractId, 'get_gift', giver, id, 18);
    if (!g) return null;
    const plan = g.plan as Record<string, unknown>;
    return { id: Number(g.id), recipient: String(g.recipient), name: String(plan.name), amount: g.amount as bigint, openAt: Number(plan.open_at), rule: ruleOf(plan.rule), state: String((g.state as unknown[])[0]) };
  }
  async vault(owner: string, id: number): Promise<Vault | null> {
    const second = id >= SECOND;
    if (second && !this.config.vaultsContractId) return null;
    const v = await this.one(second ? this.config.vaultsContractId : this.config.contractId, 'get', owner, second ? id - SECOND : id, 1);
    if (!v) return null;
    const plan = (second ? v.plan : v) as Record<string, unknown>;
    return {
      id, name: String(plan.name), kind: Number(plan.kind), target: plan.target as bigint, rule: ruleOf(plan.rule), accepting: Boolean(v.accepting), balance: v.balance as bigint, totalSaved: v.total_saved as bigint,
      createdAt: Number(v.created_at), openAt: Number(plan.open_at), earlyAt: v.early_at === undefined || v.early_at === null ? null : Number(v.early_at), closed: Boolean(v.closed),
    };
  }
}
