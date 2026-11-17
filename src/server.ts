import { Admin } from './admin.js';
import { Bolt } from './bolt.js';
import { Campaigns } from './campaigns.js';
import { StaffAccounts } from './staff.js';
import { Privacy } from './privacy.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { MolliePayments } from './gateways/mollie.js';
import { FakeNetwork } from './gateways/network.js';
import { SignicatAgeChecker, TestAgeChecker } from './gateways/age-check.js';
import { safeVideoFetcher } from './gateways/video-fetch.js';
import { VIDEO_MAX_BYTES } from './core/video.js';
import { BitLabsApi, FakeSurveyNetwork } from './gateways/surveys.js';
import { TestPayments } from './gateways/payments.js';
import { ExpoPush, FakePush } from './gateways/push.js';
import { fundingProblems } from './free-plan.js';
import { buildApp } from './http.js';
import { developmentVault, Vault } from './vault.js';
import { HttpAdmobKeyStore } from './verify/admob.js';

if (process.env.NODE_ENV === 'production') {
  // No MVNE adapter exists yet: the fake network below must be replaced before going live.
  throw new Error('No MVNE adapter is configured. The fake network is for development only.');
}

/** Development: notifications go to the log instead of a phone, unless PUSH=expo. */
class LoggingPush extends FakePush {
  override async send(token: string, message: { title: string; body: string }) {
    await super.send(token, message);
    console.log(`[notification to ${token}] ${message.title}: ${message.body}`);
  }
}

const config = loadConfig();
if (process.env.NODE_ENV === 'production' && (!config.dataEncryptionKey || !config.dataIndexKey)) {
  throw new Error('DATA_ENCRYPTION_KEY and DATA_INDEX_KEY are required in production.');
}
if (process.env.NODE_ENV === 'production' && config.passkeyRpId === 'localhost') {
  throw new Error('PASSKEY_RP_ID must be the app\'s domain in production (the one in the app\'s associated domains).');
}
if (process.env.NODE_ENV === 'production' && !config.mollieApiKey) {
  throw new Error('MOLLIE_API_KEY is required in production: without it, payments are a test page.');
}
// The bank check of age: real (Signicat) in production; a test form only in development and on the test server.
if (process.env.NODE_ENV === 'production' && !config.signicat) {
  throw new Error('SIGNICAT_DOMAIN, SIGNICAT_CLIENT_ID and SIGNICAT_CLIENT_SECRET are required in production: they run the bank check of age.');
}
const ageChecker = config.signicat
  ? new SignicatAgeChecker({ ...config.signicat, production: process.env.NODE_ENV === 'production' })
  : new TestAgeChecker(config.publicBaseUrl);
if (!config.signicat) console.warn('SIGNICAT_* not set: the age check is a test form. Never use this with real members.');
// The free plan has to pay for itself. Prices that can't, by construction, stop a production start.
const problems = fundingProblems(config);
if (problems.length > 0) {
  const text = `The free plan can't pay for itself with these settings:\n- ${problems.join('\n- ')}`;
  if (process.env.NODE_ENV === 'production') throw new Error(text);
  console.warn(text);
}
const vault =
  config.dataEncryptionKey && config.dataIndexKey ? Vault.fromBase64(config.dataEncryptionKey, config.dataIndexKey) : developmentVault();
if (!config.dataEncryptionKey || !config.dataIndexKey) {
  console.warn('DATA_ENCRYPTION_KEY / DATA_INDEX_KEY not set: using fixed development keys. Never use these with real data.');
}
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
// Without Mollie: a test page stands in for the payment provider (development and the test server only).
const testPayments = mollie ? undefined : new TestPayments(config.publicBaseUrl);
const payments = mollie ?? testPayments!;
const network = new FakeNetwork({ firstNumber: Math.floor(Math.random() * 9_000_000) });
// The test server's eSIMs have no phone number (BOLT works with or without one; see NetworkGateway).
network.numbers = false;
const bolt = new Bolt({
  db,
  config,
  network,
  payments,
  push: process.env.PUSH === 'expo' ? new ExpoPush({ accessToken: process.env.EXPO_ACCESS_TOKEN }) : new LoggingPush(),
  admobKeys: new HttpAdmobKeyStore(config.admobKeysUrl),
  surveys: config.bitlabs ? new BitLabsApi(config.bitlabs.s2sToken) : new FakeSurveyNetwork(),
  vault,
  ageChecker,
});
const admin = new Admin({ db, config, bolt, payments, vault });
const privacy = new Privacy({ db, bolt, network, payments, vault });
// Sponsor videos are downloaded once, from staff's links, and served by BOLT itself (src/gateways/video-fetch.ts).
const campaigns = new Campaigns({ db, bolt, fetchVideo: safeVideoFetcher({ maxBytes: VIDEO_MAX_BYTES }) });
const staffAccounts = new StaffAccounts({ db });
const app = buildApp(bolt, config, {
  logger: true,
  mollie,
  admin,
  campaigns,
  staffAccounts,
  privacy,
  testAgeChecker: ageChecker instanceof TestAgeChecker ? ageChecker : undefined,
  testPayments,
});

const TICK_MS = 30_000;
let ticking = false;
const timer = setInterval(() => {
  // One at a time: if the network or the payment provider is slow, the next round waits for this one.
  if (ticking) return;
  ticking = true;
  bolt
    .tick()
    .catch((err: unknown) => app.log.error({ err }, 'tick failed'))
    .finally(() => {
      ticking = false;
    });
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
app.log.info(`Running with a fake network, ${mollie ? 'Mollie' : 'test'} payments and ${config.signicat ? 'the bank check of age (Signicat)' : 'the test age check'}.`);
