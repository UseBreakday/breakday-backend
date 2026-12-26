import { buildApp } from './app.js';
import { StellarChain } from './chain.js';
import { readConfig } from './config.js';
import { connect, migrate } from './db.js';
import { mailerFor } from './mailer.js';
import { Secrets } from './secrets.js';
import { startWorker } from './worker.js';

const config = readConfig(process.env);
const db = connect(config.databaseUrl), chain = new StellarChain(config), secrets = new Secrets(config);
await migrate(db);

const app = await buildApp({
  config, db, chain, secrets,
  logger: {
    level: 'info',
    // The route's pattern, never the real address: friends' links carry a private token.
    serializers: { req: r => ({ method: r.method, route: (r as { routeOptions?: { url?: string } }).routeOptions?.url ?? 'unknown' }) },
  },
});
const network = await chain.passphrase().catch(() => null);
if (network !== null && network !== config.passphrase) throw new Error('RPC_URL is on a different network from NETWORK_PASSPHRASE');
if (network === null) app.log.warn('Stellar did not answer at startup. The worker will keep trying.');

const stopWorker = config.role === 'web' ? undefined : startWorker({ db, chain, mailer: mailerFor(config), secrets, config, log: app.log });
if (config.role !== 'worker') await app.listen({ host: '0.0.0.0', port: config.port });
app.log.info({ role: config.role }, 'Breakday backend is running');

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, async () => {
  if (stopping) return;
  stopping = true;
  await app.close();
  await stopWorker?.();
  await db.end();
  process.exit(0);
});
