import { Type as T } from 'typebox';
import type { buildApp, Parts } from './app.js';
import { transaction } from './db.js';
import type { Tools } from './groups.js';
import { goodEndpoint, nudge } from './push.js';

const MOST = 10;
type App = Awaited<ReturnType<typeof buildApp>>;
const Endpoint = T.String({ minLength: 12, maxLength: 1000 });
const Key = (bytes: number) => T.String({ minLength: Math.floor(bytes * 4 / 3), maxLength: Math.ceil(bytes * 4 / 3) + 2, pattern: '^[A-Za-z0-9_=-]+$' });

/** Turning notifications on and off for one phone or browser. */
export function deviceRoutes(app: App, { config, db, secrets }: Parts, { owner, problem, tight, done }: Tools): void {
  app.put('/v1/devices', { ...tight(10), schema: { body: T.Object({ endpoint: Endpoint, keys: T.Object({ p256dh: Key(65), auth: Key(16) }, { additionalProperties: false }) }, { additionalProperties: false }), response: done } }, async (req, reply) => {
    const address = await owner(req), { endpoint, keys } = req.body;
    if (!config.push) throw problem(503, 'push_off', 'Notifications aren\'t available right now.');
    if (!goodEndpoint(endpoint)) throw problem(400, 'unknown_push_service', 'This browser\'s notifications aren\'t supported yet.');
    const hash = secrets.hash('device', endpoint);
    await transaction(db, async q => {
      // A phone that changes wallets only hears about the newest one.
      const r = await q.query<{ fresh: boolean }>(
        `insert into devices (owner, endpoint_hash, subscription_sealed) values ($1,$2,$3)
         on conflict (endpoint_hash) do update set owner = excluded.owner, subscription_sealed = excluded.subscription_sealed returning (xmax = 0) as fresh`,
        [address, hash, secrets.seal(JSON.stringify({ endpoint, keys }))]);
      await q.query('delete from devices where owner = $1 and id not in (select id from devices where owner = $1 order by id desc limit $2)', [address, MOST]);
      if (r.rows[0]!.fresh) await nudge(q, { once: `test:${hash}:${Date.now()}`, kind: 'test', owner: address });
    });
    return reply.code(204).send(null);
  });
  // Knowing the endpoint is enough, so signing out can always stop them.
  app.post('/v1/devices/forget', { ...tight(20), schema: { body: T.Object({ endpoint: Endpoint }, { additionalProperties: false }), response: done } }, async (req, reply) => {
    await db.query('delete from devices where endpoint_hash = $1', [secrets.hash('device', req.body.endpoint)]);
    return reply.code(204).send(null);
  });
}
