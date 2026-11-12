import { Admin } from './admin.js';
import { Bolt } from './bolt.js';
import { Privacy } from './privacy.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { MolliePayments } from './gateways/mollie.js';
import { FakeNetwork } from './gateways/network.js';
import { FakePayments } from './gateways/payments.js';
import { FakeSms } from './gateways/sms.js';
import { buildApp } from './http.js';
import { HttpAdmobKeyStore } from './verify/admob.js';

if (process.env.NODE_ENV === 'production') {
  // No MVNE adapter exists yet: the fake network below must be replaced before going live.
  throw new Error('No MVNE adapter is configured. The fake network is for development only.');
}

/** Development: texts to recovery numbers go to the log instead of a phone. */
class LoggingSms extends FakeSms {
  override async send(to: string, text: string) {
    await super.send(to, text);
    console.log(`[sms to ${to}] ${text}`);
  }
}

const config = loadConfig();
const db = openDatabase(config.databasePath);
const mollie = config.mollieApiKey
  ? new MolliePayments({
      apiKey: config.mollieApiKey,
      db,
      webhookUrl: `${config.publicBaseUrl}/v1/webhooks/mollie`,
      redirectUrl: config.premiumReturnUrl,
      timezone: config.timezone,
    })
  : undefined;
const payments = mollie ?? new FakePayments();
const network = new FakeNetwork();
const bolt = new Bolt({
  db,
  config,
  network,
  payments,
  sms: new LoggingSms(),
  admobKeys: new HttpAdmobKeyStore(config.admobKeysUrl),
});
const admin = new Admin({ db, config, bolt, payments });
const privacy = new Privacy({ db, bolt, network, payments });
const app = buildApp(bolt, config, { logger: true, mollie, admin, privacy });

const TICK_MS = 30_000;
const timer = setInterval(() => {
  bolt.tick().catch((err: unknown) => app.log.error({ err }, 'tick failed'));
}, TICK_MS);

// Retention: at start and every six hours.
const RETENTION_MS = 6 * 3_600_000;
const sweep = () => {
  try {
    app.log.info({ removed: privacy.runRetention() }, 'retention');
  } catch (err) {
    app.log.error({ err }, 'retention failed');
  }
};
sweep();
const retention = setInterval(sweep, RETENTION_MS);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(timer);
    clearInterval(retention);
    void app.close().then(() => {
      db.close();
      process.exit(0);
    });
  });
}

await app.listen({ port: config.port, host: config.host });
app.log.info(`Running with a fake network and ${mollie ? 'Mollie' : 'fake'} payments.`);
