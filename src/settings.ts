import { Type as T, type Static } from 'typebox';

export const CURRENCIES = ['USD', 'NGN', 'GHS', 'KES', 'ZAR', 'GBP', 'EUR', 'CAD', 'INR'] as const;
const Hour = T.Integer({ minimum: 0, maximum: 23 });
/** Everything a person can set. The app keeps the same shape, and works without it. */
export const Settings = T.Object({
  displayName: T.String({ maxLength: 40 }),
  avatar: T.Integer({ minimum: 0, maximum: 11 }),
  currency: T.Union(CURRENCIES.map(c => T.Literal(c))),
  theme: T.Union([T.Literal('auto'), T.Literal('light'), T.Literal('dark')]),
  timezone: T.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_+/-]+$' }),
  hideBalance: T.Boolean(),
  /** USDC's smallest unit, or empty for none. */
  monthlyGoal: T.String({ maxLength: 20, pattern: '^[0-9]*$' }),
  archived: T.Array(T.Integer({ minimum: 0, maximum: 4_294_967_295 }), { maxItems: 500 }),
  noticesSeenAt: T.Integer({ minimum: 0, maximum: 9_999_999_999 }),
  toured: T.Boolean(),
  /** Badges already celebrated, so each one is only celebrated once. */
  badges: T.Optional(T.Array(T.String({ maxLength: 24, pattern: '^[a-z0-9-]+$' }), { maxItems: 60 })),
  notify: T.Object({ before: T.Boolean(), day: T.Boolean(), messages: T.Boolean(), plans: T.Optional(T.Boolean()), added: T.Optional(T.Boolean()), receipts: T.Optional(T.Boolean()), quiet: T.Union([T.Object({ from: Hour, to: Hour }, { additionalProperties: false }), T.Null()]) }, { additionalProperties: false }),
}, { additionalProperties: false });
export type Settings = Static<typeof Settings>;

export const goodTimezone = (zone: string): boolean => { try { return !!new Intl.DateTimeFormat('en', { timeZone: zone }); } catch { return false; } };

/** Whether it is someone's quiet time. 22 to 7 runs over midnight. */
export function isQuiet(s: Pick<Settings, 'notify' | 'timezone'>, at: number): boolean {
  const q = s.notify.quiet;
  if (!q || q.from === q.to) return false;
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: s.timezone, hour: '2-digit', hourCycle: 'h23' }).format(at));
  return q.from < q.to ? hour >= q.from && hour < q.to : hour >= q.from || hour < q.to;
}
