import { Bolt } from './bolt.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { FakeNetwork } from './gateways/network.js';
import { FakePayments } from './gateways/payments.js';
import { buildApp } from './http.js';
import { HttpAdmobKeyStore } from './verify/admob.js';

if (process.env.NODE_ENV === 'production') {
  // Nothing real is wired in yet: an MVNE adapter and a payment adapter must replace the fakes below.
  throw new Error('No MVNE or payment adapter is configured. The fakes are for development only.');
}

const config = loadConfig();
const db = openDatabase(config.databasePath);
const bolt = new Bolt({
  db,
  config,
  network: new FakeNetwork(),
  payments: new FakePayments(),
  admobKeys: new HttpAdmobKeyStore(config.admobKeysUrl),
});
const app = buildApp(bolt, config, { logger: true });

const TICK_MS = 30_000;
const timer = setInterval(() => {
  bolt.tick().catch((err: unknown) => app.log.error({ err }, 'tick failed'));
}, TICK_MS);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(timer);
    void app.close().then(() => {
      db.close();
      process.exit(0);
    });
  });
}

await app.listen({ port: config.port, host: config.host });
app.log.info('Running with development fakes for the network and payments.');
