import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Admin } from './admin.js';
import type { CampaignPatch, Campaigns } from './campaigns.js';
import { GENDERS, TARGETABLE_GENDERS, type Gender } from './core/campaigns.js';
import { isSurveyProvider } from './core/surveys.js';
import { Bolt, BoltError } from './bolt.js';
import type { Config } from './config.js';
import type { PaymentEvent } from './core/subscription.js';
import { safeEqual } from './core/tokens.js';
import { EXPO_TOKEN } from './gateways/push.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { MolliePayments } from './gateways/mollie.js';
import type { Privacy } from './privacy.js';
import type { StaffAccounts } from './staff.js';
import { LIMITS, registerRateLimits, type RateLimiter } from './rate-limit.js';
import { pageCsp, registerSecurityHeaders } from './security-headers.js';
import type { TestAgeChecker } from './gateways/age-check.js';
import type { TestPayments } from './gateways/payments.js';
import { addOneMonth } from './gateways/mollie.js';
import { VIDEO_MAX_BYTES } from './core/video.js';
import { AGE_CHECK_PAGE_CSP, langOf, memberDonePage, testCheckPage } from './age-check/pages.js';
import { testPaymentDonePage, testPaymentPage } from './age-check/test-payment-pages.js';

export function buildApp(
  bolt: Bolt,
  config: Config,
  opts: {
    /** true, or a stream to write the log to (tests). */
    logger?: boolean | { stream: { write(line: string): void } };
    mollie?: MolliePayments;
    admin?: Admin;
    campaigns?: Campaigns;
    staffAccounts?: StaffAccounts;
    privacy?: Privacy;
    limiter?: RateLimiter;
    /** The test stand-in for the bank check (development and the test server). Its form is served only then. */
    testAgeChecker?: TestAgeChecker;
    /** The test stand-in for the payment provider (development and the test server). Its page is served only then. */
    testPayments?: TestPayments;
  } = {},
): FastifyInstance {
  const proxy = config.trustProxy;
  // A number means "trust this many proxy hops", given to Fastify as a trust function.
  const trustProxy = typeof proxy === 'number' ? (_address: string, hop: number) => hop < proxy : proxy;
  // Nothing BOLT accepts is bigger than a few kilobytes.
  const app = Fastify({ logger: loggerOptions(opts.logger), trustProxy, bodyLimit: 64 * 1024 });
  registerSecurityHeaders(app);
  registerRateLimits(app, opts.limiter);

  if (config.corsOrigins.length > 0) {
    app.addHook('onRequest', async (req, reply) => {
      const origin = req.headers.origin;
      if (!origin || !config.corsOrigins.includes(origin)) return;
      reply
        .header('access-control-allow-origin', origin)
        .header('vary', 'origin')
        .header('access-control-allow-headers', 'authorization, content-type')
        // Every method the app uses: PATCH changes the member's gender, PUT registers a phone for notifications.
        .header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') return reply.status(204).send();
    });
    app.options('/*', async (_req, reply) => reply.status(204).send());
  }

  // Staff upload a sponsor's video as the raw MP4 file (PUT /admin/api/campaigns/:id/video).
  app.addContentTypeParser('video/mp4', { parseAs: 'buffer', bodyLimit: VIDEO_MAX_BYTES }, (_req, body, done) => done(null, body));

  // Mollie posts webhooks as form fields.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof BoltError) return reply.status(err.status).send({ error: err.code, message: err.message });
    if (err.validation) return reply.status(400).send({ error: 'invalid_request', message: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: 'invalid_request', message: err.message });
    req.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong on our side.' });
  });

  const bearer = (req: FastifyRequest): string | null => {
    const h = req.headers.authorization;
    return h?.startsWith('Bearer ') ? h.slice(7).trim() : null;
  };

  const member = (req: FastifyRequest): string => {
    const token = bearer(req);
    const id = token ? bolt.authenticate(token) : null;
    if (!id) throw new BoltError('unauthorized', 401, 'Sign in again.');
    return id;
  };

  const internal = (req: FastifyRequest): void => {
    const token = bearer(req);
    if (!config.internalToken || !token || !safeEqual(token, config.internalToken)) {
      throw new BoltError('unauthorized', 401, 'Internal endpoint.');
    }
  };

  app.get('/health', async () => ({ ok: true }));

  app.get('/v1/pricing', async () => bolt.pricing());

  app.get('/v1/signup-options', async () => bolt.signupOptions());

  // ------------------------------------------------------------- member app

  app.post(
    '/v1/members',
    {
      config: { rateLimit: LIMITS.signup },
      schema: {
        body: {
          type: 'object',
          required: ['birthDate'],
          additionalProperties: false,
          properties: {
            birthDate: { type: 'string' },
            gender: { type: 'string', enum: [...GENDERS] },
            country: { type: 'string', pattern: '^[A-Za-z]{2}$' },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await bolt.signup(req.body as { birthDate: string; gender?: Gender; country?: string });
      return reply.status(201).send(result);
    },
  );

  app.get('/v1/me', async (req) => bolt.status(member(req)));

  app.patch(
    '/v1/me',
    { schema: { body: { type: 'object', required: ['gender'], additionalProperties: false, properties: { gender: { type: 'string', enum: [...GENDERS] } } } } },
    async (req) => bolt.updateProfile(member(req), req.body as { gender: Gender }),
  );

  // The static pages (staff console, sponsor portal, parent page), read once at start.
  const page = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

  const privacy = opts.privacy;
  if (privacy) {
    app.get('/v1/me/export', async (req, reply) => {
      const data = privacy.exportData(member(req));
      return reply.header('content-disposition', 'attachment; filename="bolt-my-data.json"').send(data);
    });

    app.delete(
      '/v1/me',
      {
        schema: {
          body: { type: 'object', required: ['confirm'], additionalProperties: false, properties: { confirm: { type: 'string', const: 'DELETE' } } },
        },
      },
      async (req) => privacy.deleteAccount(member(req)),
    );

    // ------------------------------------------------ parents (members under 16)

    // A link for a parent, which the app shares. Under 16 a parent has to agree before BOLT starts.
    app.post('/v1/me/parent-link', async (req, reply) => reply.status(201).send(bolt.parentLink(member(req))));

    // The parent page. Its token is in the URL fragment, which never reaches the server; the page sends it as a header.
    const parentPage = page('./parent/index.html');
    const parentCsp = pageCsp(parentPage);
    app.get('/parent', async (_req, reply) =>
      reply.header('content-security-policy', parentCsp).header('cache-control', 'no-store').type('text/html; charset=utf-8').send(parentPage),
    );
    const parentToken = (req: FastifyRequest): string => {
      const token = bearer(req);
      if (!token) throw new BoltError('invalid_parent_link', 404, 'This link is no longer valid. Ask your child to send a new one from the BOLT app.');
      return token;
    };
    app.get('/v1/parent', { config: { rateLimit: LIMITS.parentPage } }, async (req) => bolt.parentPage(parentToken(req)));
    // Agreeing starts a payment or a bank check, so it has the same limit as ordering an eSIM. The parent gives the
    // child's date of birth: BOLT goes by that, not by what the child typed.
    app.post(
      '/v1/parent/consent',
      {
        config: { rateLimit: LIMITS.esimOrder },
        schema: {
          body: {
            type: 'object',
            required: ['childBirthDate'],
            additionalProperties: false,
            properties: { childBirthDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, googleAds: { type: 'boolean' } },
          },
        },
      },
      async (req) => {
        const body = req.body as { childBirthDate: string; googleAds?: boolean };
        return bolt.parentConsent(parentToken(req), body.childBirthDate, body.googleAds ?? false);
      },
    );
    // After agreeing: whether the child may turn on ads from Google.
    app.post(
      '/v1/parent/google-ads',
      {
        config: { rateLimit: LIMITS.parentPage },
        schema: { body: { type: 'object', required: ['allow'], additionalProperties: false, properties: { allow: { type: 'boolean' } } } },
      },
      async (req) => bolt.parentGoogleAds(parentToken(req), (req.body as { allow: boolean }).allow),
    );
    // Withdrawing consent deletes the account: the line ends and personal data is erased, as when the member deletes it.
    app.post(
      '/v1/parent/withdraw',
      {
        config: { rateLimit: LIMITS.parentPage },
        schema: {
          body: { type: 'object', required: ['confirm'], additionalProperties: false, properties: { confirm: { type: 'string', const: 'DELETE' } } },
        },
      },
      async (req) => privacy.deleteAccount(bolt.memberForParentToken(parentToken(req))),
    );
  }

  const lang = { type: 'string', enum: ['en', 'nl'] } as const;
  // A WebAuthn answer from the phone. Checked in full by @simplewebauthn/server; this only bounds its size.
  const passkeyAnswer = {
    type: 'object',
    required: ['challengeId', 'response'],
    additionalProperties: false,
    properties: {
      challengeId: { type: 'string', minLength: 1, maxLength: 60 },
      response: { type: 'object', required: ['id', 'rawId', 'response', 'type'], properties: { id: { type: 'string', maxLength: 1500 } } },
    },
  } as const;

  // Which apps may use passkeys for this domain. Served from the passkey domain (PASSKEY_RP_ID) over HTTPS.
  app.get('/.well-known/apple-app-site-association', async (_req, reply) => {
    if (config.iosAppIds.length === 0) return reply.status(404).send({ error: 'not_found' });
    return reply.type('application/json').send({ webcredentials: { apps: config.iosAppIds } });
  });
  app.get('/.well-known/assetlinks.json', async (_req, reply) => {
    if (!config.androidPackage || config.androidCertSha256.length === 0) return reply.status(404).send({ error: 'not_found' });
    return reply.type('application/json').send([
      {
        relation: ['delegate_permission/common.get_login_creds', 'delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: config.androidPackage, sha256_cert_fingerprints: config.androidCertSha256 },
      },
    ]);
  });

  // Logging in without texts: a passkey, or the recovery code shown at sign-up. Either one logs the old phone out.
  app.post('/v1/login/passkey/options', { config: { rateLimit: LIMITS.loginStart } }, async () => bolt.access.loginOptions());
  app.post('/v1/login/passkey', { config: { rateLimit: LIMITS.loginVerify }, schema: { body: passkeyAnswer } }, async (req) => {
    const body = req.body as { challengeId: string; response: AuthenticationResponseJSON };
    return bolt.access.loginWithPasskey(body.challengeId, body.response);
  });
  app.post(
    '/v1/login/recovery-code',
    {
      config: { rateLimit: LIMITS.loginVerify },
      schema: { body: { type: 'object', required: ['code'], additionalProperties: false, properties: { code: { type: 'string', minLength: 1, maxLength: 40 } } } },
    },
    async (req) => bolt.access.loginWithRecoveryCode((req.body as { code: string }).code),
  );

  // Add a passkey to the account (while logged in), or get a new recovery code (the old one stops working).
  app.post('/v1/me/passkeys/options', async (req) => bolt.access.registrationOptions(member(req)));
  app.post('/v1/me/passkeys', { schema: { body: passkeyAnswer } }, async (req, reply) => {
    const body = req.body as { challengeId: string; response: RegistrationResponseJSON };
    return reply.status(201).send(await bolt.access.registerPasskey(member(req), body.challengeId, body.response));
  });
  app.post('/v1/me/recovery-code', async (req) => bolt.access.newRecoveryCode(member(req)));

  // Notifications instead of texts: the phone registers its push token (or null to stop them).
  app.put(
    '/v1/me/push-token',
    {
      schema: {
        body: {
          type: 'object',
          required: ['token'],
          additionalProperties: false,
          properties: { token: { type: ['string', 'null'], pattern: EXPO_TOKEN.source, maxLength: 200 }, lang },
        },
      },
    },
    async (req) => bolt.setPushToken(member(req), req.body as { token: string | null; lang?: 'en' | 'nl' }),
  );

  app.post('/v1/me/views', async (req, reply) => reply.status(201).send(bolt.startView(member(req))));

  // Sponsored weeks: a brand pays for a member's data for a week. Joining starts a view of the brand's message;
  // completing it (POST /v1/me/views/:viewId/complete) starts the week.
  app.get('/v1/me/offers', async (req) => bolt.offers(member(req)));

  // Sponsored polls: a few multiple-choice questions a brand pays for per answer. Answers only ever reach
  // the brand as totals per age group, gender and country, after the poll closes.
  app.get('/v1/me/polls', async (req) => bolt.polls(member(req)));
  app.post(
    '/v1/me/polls/:campaignId/start',
    {
      schema: {
        params: { type: 'object', required: ['campaignId'], properties: { campaignId: { type: 'string', maxLength: 60 } } },
        // The language of BOLT's check question; the app's language.
        querystring: { type: 'object', properties: { lang } },
      },
    },
    async (req, reply) =>
      reply.status(201).send(bolt.startPoll(member(req), (req.params as { campaignId: string }).campaignId, (req.query as { lang?: 'en' | 'nl' }).lang)),
  );
  app.post(
    '/v1/me/views/:viewId/answers',
    {
      schema: {
        params: { type: 'object', required: ['viewId'], properties: { viewId: { type: 'string', maxLength: 60 } } },
        // brief=1: just what changed, without the full status. For phones on the 32 kbit/s floor, where every byte counts.
        querystring: { type: 'object', properties: { brief: { type: 'boolean' } } },
        body: {
          type: 'object',
          required: ['viewToken', 'answers'],
          additionalProperties: false,
          properties: {
            viewToken: { type: 'string', minLength: 1 },
            answers: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 10 }, minItems: 1, maxItems: 10 },
          },
        },
      },
    },
    async (req) => {
      const { viewId } = req.params as { viewId: string };
      const { viewToken, answers } = req.body as { viewToken: string; answers: number[] };
      const result = await bolt.answerPoll(member(req), viewId, viewToken, answers);
      if (!(req.query as { brief?: boolean }).brief) return result;
      const { status } = result;
      return {
        outcome: result.outcome,
        mb: result.mb,
        keptMb: result.keptMb,
        strikesLeft: result.strikesLeft,
        blockedUntil: result.blockedUntil,
        profile: status.profile,
        bucketMb: status.bucketMb,
        floorOwedMb: status.floorOwedMb,
      };
    },
  );
  app.post(
    '/v1/me/offers/:campaignId/claim',
    { schema: { params: { type: 'object', required: ['campaignId'], properties: { campaignId: { type: 'string', maxLength: 60 } } } } },
    async (req, reply) => reply.status(201).send(bolt.claimOffer(member(req), (req.params as { campaignId: string }).campaignId)),
  );

  app.post(
    '/v1/me/views/:viewId/complete',
    {
      schema: {
        params: { type: 'object', required: ['viewId'], properties: { viewId: { type: 'string' } } },
        body: {
          type: 'object',
          required: ['viewToken'],
          additionalProperties: false,
          properties: { viewToken: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (req) => {
      const { viewId } = req.params as { viewId: string };
      const { viewToken } = req.body as { viewToken: string };
      return bolt.completeView(member(req), viewId, viewToken);
    },
  );

  app.post('/v1/me/esim-replacement', { config: { rateLimit: LIMITS.esimOrder } }, async (req, reply) =>
    reply.status(201).send(await bolt.requestReplacement(member(req))),
  );

  app.post('/v1/me/esim-replacement/cancel', async (req) => bolt.cancelReplacement(member(req)));

  app.post('/v1/me/esim-order', { config: { rateLimit: LIMITS.esimOrder } }, async (req, reply) => reply.status(201).send(await bolt.orderEsim(member(req))));

  // ------------------------------------------------ bank check of age (iDIN / itsme)

  // From 16, after paying the eSIM: the member proves their age with their bank. Returns the bank's page.
  app.post('/v1/me/age-check', { config: { rateLimit: LIMITS.ageCheck } }, async (req, reply) =>
    reply.status(201).send(await bolt.startMemberAgeCheck(member(req))),
  );

  // Where the bank sends the member or parent back. The query (state and code) is never logged.
  const short = { type: 'string', maxLength: 2048 } as const;
  app.get(
    '/v1/age-check/callback',
    {
      config: { rateLimit: LIMITS.parentPage },
      schema: { querystring: { type: 'object', properties: { state: short, code: short, error: short, error_description: short } } },
    },
    async (req, reply) => {
      const q = req.query as { state?: string; code?: string; error?: string };
      const { purpose, outcome } = await bolt.finishAgeCheck(q);
      // Parents go back to the parent page, which picks up where it was (its token is kept in the tab).
      if (purpose === 'parent') return reply.redirect(`/parent?check=${outcome}`);
      return reply.header('content-security-policy', AGE_CHECK_PAGE_CSP).type('text/html; charset=utf-8').send(memberDonePage(outcome, langOf(req.headers['accept-language'])));
    },
  );

  const testPay = opts.testPayments;
  if (testPay) {
    // Test server only: a page standing in for the payment provider, clearly marked as a test. No money moves.
    const tokenOnly = { type: 'object', required: ['t'], properties: { t: { type: 'string', maxLength: 64 } } } as const;
    app.get('/pay/test', { schema: { querystring: tokenOnly } }, async (req, reply) => {
      const { t } = req.query as { t: string };
      const c = testPay.checkout(t);
      const lang = langOf(req.headers['accept-language']);
      reply.header('content-security-policy', AGE_CHECK_PAGE_CSP).header('cache-control', 'no-store').type('text/html; charset=utf-8');
      return c ? reply.send(testPaymentPage(t, c, lang)) : reply.status(404).send(testPaymentDonePage(false, lang));
    });
    app.get(
      '/pay/test/answer',
      { schema: { querystring: { type: 'object', required: ['t', 'result'], properties: { t: { type: 'string', maxLength: 64 }, result: { type: 'string', enum: ['paid', 'cancelled'] } } } } },
      async (req, reply) => {
        const { t, result } = req.query as { t: string; result: 'paid' | 'cancelled' };
        const c = testPay.close(t);
        const paid = c !== null && result === 'paid';
        if (c?.kind === 'order') {
          await bolt.applyOrderEvent({ eventId: `test-pay:${t}`, orderId: c.orderId, type: paid ? 'order.paid' : 'order.failed', paymentRef: `test:${t}` });
          // A parent goes back to the parent page, for the next step.
          if (c.redirectUrl) return reply.redirect(paid ? c.redirectUrl : c.redirectUrl.replace('paid=1', 'paid=0'));
        }
        if (c?.kind === 'premium' && paid) {
          await bolt.applyPaymentEvent({ eventId: `test-pay:${t}`, memberId: c.memberId, event: { type: 'payment.succeeded', paidThrough: addOneMonth(new Date().toISOString()) } });
        }
        return reply
          .header('content-security-policy', AGE_CHECK_PAGE_CSP)
          .type('text/html; charset=utf-8')
          .send(testPaymentDonePage(paid, langOf(req.headers['accept-language'])));
      },
    );
  }

  const testChecker = opts.testAgeChecker;
  if (testChecker) {
    // Test server only: a form standing in for the bank, clearly marked as a test.
    app.get(
      '/age-check/test',
      { schema: { querystring: { type: 'object', required: ['state', 'purpose'], properties: { state: short, purpose: { type: 'string', enum: ['member', 'parent'] } } } } },
      async (req, reply) => {
        const q = req.query as { state: string; purpose: 'member' | 'parent' };
        return reply
          .header('content-security-policy', AGE_CHECK_PAGE_CSP)
          .header('cache-control', 'no-store')
          .type('text/html; charset=utf-8')
          .send(testCheckPage(q.state, q.purpose, langOf(req.headers['accept-language'])));
      },
    );
    app.get(
      '/age-check/test/answer',
      {
        schema: {
          querystring: {
            type: 'object',
            required: ['state'],
            properties: { state: short, birthDate: { type: 'string', maxLength: 10 }, person: { type: 'string', maxLength: 40 } },
          },
        },
      },
      async (req, reply) => {
        const q = req.query as { state: string; birthDate?: string; person?: string };
        const answer = { ...(q.birthDate ? { birthDate: q.birthDate } : {}), ...(q.person ? { person: q.person.trim().toLowerCase() } : {}) };
        return reply.redirect(testChecker.answer(q.state, answer, bolt.ageCheckRedirectUri));
      },
    );
  }

  app.post('/v1/me/premium', async (req, reply) => reply.status(201).send(await bolt.startPremium(member(req))));

  app.delete('/v1/me/premium', async (req) => bolt.cancelPremium(member(req)));

  // Rewarded surveys: open one company's survey wall (the app shows who runs them first), or turn them all off.
  // Which companies a member may open is in their status: it depends on their age.
  app.post('/v1/me/surveys/:provider', async (req) => {
    const { provider } = req.params as { provider: string };
    if (!isSurveyProvider(provider)) throw new BoltError('not_found', 404, 'No such survey company.');
    return bolt.openSurveys(member(req), provider);
  });

  // Each survey company separately: the member says yes to it (after the app shows who it is and what it sees), or
  // stops with it (it's asked to delete what it holds).
  const surveyCompany = (req: FastifyRequest) => {
    const { provider } = req.params as { provider: string };
    if (!isSurveyProvider(provider)) throw new BoltError('not_found', 404, 'No such survey company.');
    return provider;
  };
  app.post('/v1/me/surveys/:provider/opt-in', async (req) => bolt.optInSurveys(member(req), surveyCompany(req)));
  app.delete('/v1/me/surveys/:provider', async (req) => bolt.optOutSurveys(member(req), surveyCompany(req)));

  app.delete('/v1/me/surveys', async (req) => bolt.closeSurveys(member(req)));

  // Ads from Google (AdMob): off until the member turns them on. Under 16 a parent has to allow them first.
  app.put(
    '/v1/me/google-ads',
    { schema: { body: { type: 'object', required: ['on'], additionalProperties: false, properties: { on: { type: 'boolean' } } } } },
    async (req) => bolt.setGoogleAds(member(req), (req.body as { on: boolean }).on),
  );

  // A one-time ticket for the next AdMob ad: the app passes it to Google instead of the member id.
  app.post('/v1/me/ad-ticket', async (req, reply) => reply.status(201).send(bolt.newAdTicket(member(req))));

  // ------------------------------------------------------- ad network callback

  // AdMob server-side verification. The signature covers the raw query string, so read it unparsed.
  app.get('/v1/rewards/admob', async (req) => {
    const url = req.raw.url ?? '';
    const q = url.indexOf('?');
    return bolt.handleAdmobCallback(q < 0 ? '' : url.slice(q + 1));
  });

  // BitLabs survey callbacks. The signature covers the whole URL BitLabs called, so rebuild it exactly: the
  // callback URLs set in BitLabs' dashboard must start with PUBLIC_BASE_URL.
  app.get('/v1/rewards/bitlabs', async (req) => bolt.handleBitlabsCallback(`${config.publicBaseUrl}${req.raw.url ?? ''}`));

  app.get('/v1/rewards/bitlabs/ban', async (req) => bolt.handleBitlabsBan(`${config.publicBaseUrl}${req.raw.url ?? ''}`));

  // TapResearch reward postbacks. The signature covers the raw query string, so read it unparsed.
  app.get('/v1/rewards/tapresearch', async (req) => {
    const url = req.raw.url ?? '';
    const q = url.indexOf('?');
    return bolt.handleTapResearchPostback(q < 0 ? '' : url.slice(q + 1));
  });

  // TheoremReach reward callbacks. Signed over the whole URL, like BitLabs': it must start with PUBLIC_BASE_URL.
  app.get('/v1/rewards/theoremreach', async (req) => bolt.handleTheoremReachCallback(`${config.publicBaseUrl}${req.raw.url ?? ''}`));

  // ayeT-Studios Surveywall callbacks: the signature is in a header and covers every query parameter.
  app.get('/v1/rewards/ayet', async (req) => {
    const url = req.raw.url ?? '';
    const q = url.indexOf('?');
    return bolt.handleAyetCallback(q < 0 ? '' : url.slice(q + 1), req.headers['x-ayetstudios-security-hash']);
  });

  // Prime Surveys postbacks. Signed over the whole URL, like BitLabs': it must start with PUBLIC_BASE_URL.
  app.get('/v1/rewards/primeearn', async (req) => bolt.handlePrimeEarnPostback(`${config.publicBaseUrl}${req.raw.url ?? ''}`));

  // inBrain callbacks: a JSON POST, signed inside the body.
  app.post('/v1/rewards/inbrain', async (req) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BoltError('invalid_callback', 400, 'A JSON object is required.');
    return bolt.handleInBrainCallback(body as Record<string, unknown>);
  });

  // ------------------------------------------------------- payment provider

  const mollie = opts.mollie;
  if (mollie) {
    app.post('/v1/webhooks/mollie', async (req, reply) => {
      const id = (req.body as { id?: unknown } | undefined)?.id;
      const found = typeof id === 'string' ? await mollie.eventForWebhook(id) : null;
      if (found?.kind === 'subscription') await bolt.applyPaymentEvent(found);
      if (found?.kind === 'order') await bolt.applyOrderEvent(found);
      // 200 for unknown ids too, so the endpoint reveals nothing about which payments exist.
      return reply.status(200).send();
    });
  }

  // -------------------------------------------- internal: adapters and admin

  app.post(
    '/internal/payment-events',
    {
      schema: {
        body: {
          type: 'object',
          required: ['eventId', 'memberId', 'type'],
          additionalProperties: false,
          properties: {
            eventId: { type: 'string', minLength: 1 },
            memberId: { type: 'string', minLength: 1 },
            type: { type: 'string', enum: ['payment.succeeded', 'payment.failed', 'subscription.cancelled'] },
            paidThrough: { type: 'string' },
          },
        },
      },
    },
    async (req) => {
      internal(req);
      const body = req.body as { eventId: string; memberId: string; type: PaymentEvent['type']; paidThrough?: string };
      let event: PaymentEvent;
      if (body.type === 'payment.succeeded') {
        if (!body.paidThrough) throw new BoltError('invalid_request', 400, 'payment.succeeded needs paidThrough.');
        event = { type: 'payment.succeeded', paidThrough: body.paidThrough };
      } else {
        event = { type: body.type };
      }
      return bolt.applyPaymentEvent({ eventId: body.eventId, memberId: body.memberId, event });
    },
  );

  app.post(
    '/internal/order-events',
    {
      schema: {
        body: {
          type: 'object',
          required: ['eventId', 'orderId', 'type'],
          additionalProperties: false,
          properties: {
            eventId: { type: 'string', minLength: 1 },
            orderId: { type: 'string', minLength: 1 },
            type: { type: 'string', enum: ['order.paid', 'order.failed'] },
            paymentRef: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (req) => {
      internal(req);
      return bolt.applyOrderEvent(req.body as { eventId: string; orderId: string; type: 'order.paid' | 'order.failed'; paymentRef?: string });
    },
  );

  app.post(
    '/internal/network-events',
    {
      schema: {
        body: {
          type: 'object',
          required: ['simId', 'remainingMb', 'observedAt'],
          additionalProperties: false,
          properties: {
            simId: { type: 'string', minLength: 1 },
            remainingMb: { type: 'integer', minimum: 0 },
            observedAt: { type: 'string' },
            // kB used at the 32 kbit/s floor since the previous report: owed, and paid back from the member's next earned data.
            floorKb: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (req) => {
      internal(req);
      return bolt.applyNetworkBalance(req.body as { simId: string; remainingMb: number; observedAt: string; floorKb?: number });
    },
  );

  // ------------------------------------------------- shared by both consoles

  const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
  const range = { querystring: { type: 'object', additionalProperties: false, properties: { from: date, to: date } } } as const;
  const csvReply = (reply: FastifyReply, id: string, from: string | undefined, to: string | undefined, csv: string) =>
    reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="bolt-${id}-${from ?? 'start'}-${to ?? 'now'}.csv"`)
      .send(csv);

  // ------------------------------------------------------ staff console

  const admin = opts.admin;
  const campaigns = opts.campaigns;
  const staffAccounts = opts.staffAccounts;
  if (admin && campaigns && staffAccounts) {
    // Every staff member has their own token; what they do with member data or money is recorded.
    const staff = (req: FastifyRequest) => {
      const token = bearer(req);
      const who = token ? staffAccounts.authenticate(token) : null;
      if (!who) throw new BoltError('unauthorized', 401, 'Staff only.');
      return who;
    };
    const staffPage = page('./admin/index.html');
    const nullableDate = { type: ['string', 'null'] } as const;
    const campaignProps = {
      sponsor: { type: 'string', minLength: 1, maxLength: 120 },
      sponsorAccountId: { type: ['string', 'null'], minLength: 1, maxLength: 60 },
      creativeUrl: { type: 'string', minLength: 1, maxLength: 2000 },
      durationSec: { type: 'integer', minimum: 1, maximum: 120 },
      category: { type: 'string', minLength: 1, maxLength: 40 },
      minAge: { type: 'integer', minimum: 0, maximum: 99 },
      maxAge: { type: ['integer', 'null'], minimum: 0, maximum: 120 },
      countries: { type: ['array', 'null'], items: { type: 'string', pattern: '^[A-Za-z]{2}$' }, maxItems: 50 },
      genders: { type: ['array', 'null'], items: { type: 'string', enum: [...TARGETABLE_GENDERS] }, maxItems: 3 },
      cpmCents: { type: 'integer', minimum: 0, maximum: 1_000_000 },
      kind: { type: 'string', enum: ['views', 'week', 'poll'] },
      pollPriceCents: { type: ['integer', 'null'], minimum: 1, maximum: 100_000 },
      pollQuestions: {
        type: ['array', 'null'],
        maxItems: 10,
        items: {
          type: 'object',
          required: ['text', 'options'],
          additionalProperties: false,
          properties: {
            text: { type: 'string', minLength: 1, maxLength: 200 },
            options: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 100 } },
          },
        },
      },
      weekMb: { type: ['integer', 'null'], minimum: 100, maximum: 1_000_000 },
      weekPriceCents: { type: ['integer', 'null'], minimum: 1, maximum: 100_000 },
      startsAt: nullableDate,
      endsAt: nullableDate,
      maxViews: { type: ['integer', 'null'], minimum: 1 },
    } as const;

    // The page is public; everything it shows comes from /admin/api with the staff token.
    const staffCsp = pageCsp(staffPage);
    app.get('/admin', async (_req, reply) => reply.header('content-security-policy', staffCsp).type('text/html; charset=utf-8').send(staffPage));

    app.get('/admin/api/me', async (req) => {
      const { name } = staff(req);
      return { name };
    });

    app.get('/admin/api/dashboard', { schema: { querystring: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 365 } } } } }, async (req) => {
      staff(req);
      return admin.dashboard((req.query as { days?: number }).days ?? 30);
    });

    // Whether the free plan pays for itself over the last 30 days, and the prices campaigns need.
    app.get('/admin/api/free-plan', async (req) => {
      staff(req);
      return bolt.freePlan.report();
    });

    app.get('/admin/api/audit', async (req) => {
      staff(req);
      return staffAccounts.recent(200);
    });

    app.get('/admin/api/campaigns', async (req) => {
      staff(req);
      return campaigns.list();
    });

    app.post(
      '/admin/api/campaigns',
      // A poll has no video: creativeUrl and durationSec are only required for messages and sponsored weeks (checked in Campaigns.create).
      { schema: { body: { type: 'object', required: ['sponsor', 'category'], additionalProperties: false, properties: campaignProps } } },
      async (req, reply) => {
        const who = staff(req);
        const created = await campaigns.create(req.body as Parameters<Campaigns['create']>[0]);
        staffAccounts.record(who, 'campaign.created', created.id);
        return reply.status(201).send(created);
      },
    );

    app.patch(
      '/admin/api/campaigns/:id',
      { schema: { body: { type: 'object', additionalProperties: false, properties: { ...campaignProps, active: { type: 'boolean' } } } } },
      async (req) => {
        const who = staff(req);
        const { id } = req.params as { id: string };
        const updated = await campaigns.update(id, req.body as CampaignPatch);
        staffAccounts.record(who, 'campaign.updated', id);
        return updated;
      },
    );

    // A sponsor paid (part of) a campaign's invoice. A campaign waiting for payment runs again once it owes less than the limit.
    // A sponsored week's banner: the sponsor's ad on members' home screens for the week. The image comes as base64
    // in JSON, so this route takes more than the usual 64 kB.
    app.put(
      '/admin/api/campaigns/:id/banner',
      {
        bodyLimit: 256 * 1024,
        schema: {
          body: {
            type: 'object',
            required: ['dataBase64'],
            additionalProperties: false,
            properties: { dataBase64: { type: 'string', minLength: 1, maxLength: 210_000 }, text: { type: ['string', 'null'], maxLength: 200 } },
          },
        },
      },
      async (req) => {
        const who = staff(req);
        const { id } = req.params as { id: string };
        const body = req.body as { dataBase64: string; text?: string | null };
        const banner = campaigns.setBanner(id, { dataBase64: body.dataBase64, text: body.text ?? null });
        staffAccounts.record(who, 'campaign.banner_set', id);
        return banner;
      },
    );

    // A sponsor's video, uploaded as the MP4 file itself. BOLT serves its own copy, never the sponsor's link.
    app.put('/admin/api/campaigns/:id/video', { bodyLimit: VIDEO_MAX_BYTES }, async (req) => {
      const who = staff(req);
      const { id } = req.params as { id: string };
      if (!Buffer.isBuffer(req.body)) throw new BoltError('invalid_video', 400, 'Send the MP4 file itself, as video/mp4.');
      const video = campaigns.uploadVideo(id, req.body);
      staffAccounts.record(who, 'campaign.video_uploaded', id);
      return video;
    });

    app.delete('/admin/api/campaigns/:id/banner', async (req) => {
      const who = staff(req);
      const { id } = req.params as { id: string };
      campaigns.removeBanner(id);
      staffAccounts.record(who, 'campaign.banner_removed', id);
      return { removed: true };
    });

    app.post(
      '/admin/api/campaigns/:id/payments',
      {
        schema: {
          body: {
            type: 'object',
            required: ['amountCents', 'receivedOn'],
            additionalProperties: false,
            properties: { amountCents: { type: 'integer', minimum: 1, maximum: 100_000_000 }, receivedOn: date },
          },
        },
      },
      async (req) => {
        const who = staff(req);
        const { id } = req.params as { id: string };
        const body = req.body as { amountCents: number; receivedOn: string };
        bolt.recordCampaignPayment(id, body);
        staffAccounts.record(who, 'campaign.payment_recorded', `${id} ${body.amountCents} cents on ${body.receivedOn}`);
        return campaigns.get(id);
      },
    );

    app.get('/admin/api/campaigns/:id/report', { schema: range }, async (req) => {
      staff(req);
      return campaigns.report((req.params as { id: string }).id, req.query as { from?: string; to?: string });
    });

    app.get('/admin/api/campaigns/:id/report.csv', { schema: range }, async (req, reply) => {
      staff(req);
      const { id } = req.params as { id: string };
      const q = req.query as { from?: string; to?: string };
      return csvReply(reply, id, q.from, q.to, campaigns.reportCsv(id, q));
    });

    app.get('/admin/api/sponsors', async (req) => {
      staff(req);
      return campaigns.listSponsorAccounts();
    });

    app.post(
      '/admin/api/sponsors',
      { schema: { body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1, maxLength: 120 } } } } },
      async (req, reply) => {
        const who = staff(req);
        const created = campaigns.createSponsorAccount((req.body as { name: string }).name);
        staffAccounts.record(who, 'sponsor.created', created.id);
        return reply.status(201).send(created);
      },
    );

    app.post('/admin/api/sponsors/:id/disable', async (req) => {
      const who = staff(req);
      const { id } = req.params as { id: string };
      const result = campaigns.disableSponsorAccount(id);
      staffAccounts.record(who, 'sponsor.disabled', id);
      return result;
    });

    app.get('/admin/api/members', { schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', maxLength: 60 } } } } }, async (req) => {
      const who = staff(req);
      const found = admin.searchMembers((req.query as { q: string }).q);
      // Record which members it found.
      staffAccounts.record(who, 'members.searched', found.map((m) => m.memberId).join(',') || null);
      return found;
    });

    app.get('/admin/api/members/:id', async (req) => {
      const who = staff(req);
      const { id } = req.params as { id: string };
      const detail = admin.memberDetail(id);
      staffAccounts.record(who, 'member.viewed', id);
      return detail;
    });

    // Switch a member's polls back on before the day is over, after a block that was a mistake.
    app.post('/admin/api/members/:id/restore-polls', async (req) => {
      const who = staff(req);
      const { id } = req.params as { id: string };
      const status = bolt.restorePolls(id);
      staffAccounts.record(who, 'member.polls_restored', id);
      return status;
    });

    app.get('/admin/api/refunds', async (req) => {
      staff(req);
      return admin.refundsDue();
    });

    // Deletion requests to forward to the survey companies that have no API for it. Only random ids: nothing
    // here says who the member is.
    app.get('/admin/api/survey-deletions', async (req) => {
      staff(req);
      return bolt.surveyDeletionRequests();
    });

    app.post('/admin/api/survey-deletions/:uid/sent', async (req) => {
      const who = staff(req);
      const { uid } = req.params as { uid: string };
      const { provider } = bolt.markSurveyDeletionSent(uid);
      staffAccounts.record(who, 'survey.deletion_sent', provider);
      return bolt.surveyDeletionRequests();
    });

    app.post('/admin/api/orders/:id/refund', async (req) => {
      const who = staff(req);
      const { id } = req.params as { id: string };
      const result = await admin.refundOrder(id);
      staffAccounts.record(who, 'order.refunded', id);
      return result;
    });
  }

  // ----------------------------------------------------- sponsor portal

  // Advertisers see their own campaigns' totals by age group, gender and country. Nothing else
  // is reachable with a sponsor token: no member data, no other sponsors, no staff tools.
  if (campaigns) {
    // Sponsored week banners, served by BOLT itself: the sponsor never sees who looks at them. The hash in the path
    // changes with the image, so it can be cached for good. Only an image: nothing in it can run.
    // Sponsor videos, served by BOLT itself: a phone never contacts a sponsor's server, so no sponsor sees who watched
    // or when. Phones fetch videos in parts (HTTP ranges), which this answers from the stored copy.
    app.get('/videos/:id/:hash', async (req, reply) => {
      const { id, hash } = req.params as { id: string; hash: string };
      const file = campaigns.videoFile(id, hash);
      if (!file) return reply.status(404).send({ error: 'unknown_video', message: 'No such video.' });
      reply
        .type(file.contentType)
        .header('accept-ranges', 'bytes')
        .header('cache-control', 'public, max-age=31536000, immutable')
        .header('content-security-policy', "default-src 'none'; sandbox");
      const range = req.headers.range;
      if (!range) return reply.header('content-length', file.size).send(campaigns.videoBytes(id, 0, file.size));
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      let start = -1;
      let end = -1;
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          start = Math.max(0, file.size - Number(m[2]));
          end = file.size - 1;
        } else {
          start = Number(m[1]);
          end = m[2] === '' ? file.size - 1 : Math.min(Number(m[2]), file.size - 1);
        }
      }
      if (start < 0 || start > end || start >= file.size) {
        return reply.status(416).header('content-range', `bytes */${file.size}`).send();
      }
      return reply
        .status(206)
        .header('content-range', `bytes ${start}-${end}/${file.size}`)
        .header('content-length', end - start + 1)
        .send(campaigns.videoBytes(id, start, end - start + 1));
    });

    app.get('/banners/:id/:hash', async (req, reply) => {
      const { id, hash } = req.params as { id: string; hash: string };
      const image = campaigns.bannerImage(id, hash);
      if (!image) return reply.status(404).send({ error: 'unknown_banner', message: 'No such banner.' });
      return reply
        .type(image.contentType)
        .header('cache-control', 'public, max-age=31536000, immutable')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('content-disposition', 'inline')
        .send(image.data);
    });

    const sponsor = (req: FastifyRequest) => {
      const token = bearer(req);
      const account = token ? campaigns.authenticateSponsor(token) : null;
      if (!account) throw new BoltError('unauthorized', 401, 'Sign in with your sponsor token.');
      return account;
    };
    const sponsorPage = page('./sponsor/index.html');

    const sponsorCsp = pageCsp(sponsorPage);
    app.get('/sponsor', async (_req, reply) => reply.header('content-security-policy', sponsorCsp).type('text/html; charset=utf-8').send(sponsorPage));

    app.get('/sponsor/api/me', async (req) => {
      const { name } = sponsor(req);
      return { name };
    });

    app.get('/sponsor/api/campaigns', async (req) => campaigns.list({ sponsorAccountId: sponsor(req).id }).map(forSponsor));

    app.get('/sponsor/api/campaigns/:id/report', { schema: range }, async (req) => {
      const account = sponsor(req);
      const report = campaigns.report((req.params as { id: string }).id, { ...(req.query as { from?: string; to?: string }), sponsorAccountId: account.id });
      return { ...report, campaign: forSponsor(report.campaign) };
    });

    app.get('/sponsor/api/campaigns/:id/report.csv', { schema: range }, async (req, reply) => {
      const account = sponsor(req);
      const { id } = req.params as { id: string };
      const q = req.query as { from?: string; to?: string };
      return csvReply(reply, id, q.from, q.to, campaigns.reportCsv(id, { ...q, sponsorAccountId: account.id }));
    });
  }

  return app;
}

/**
 * Request logs carry the path but never the query string: a staff search can be a phone number, and
 * callbacks carry tickets and signatures. Tokens are in headers, which aren't logged at all.
 */
/**
 * What the request log keeps: the method and the path, never the query string (it can hold tokens or signatures)
 * and never the sender's IP address (personal data BOLT doesn't need to keep: rate limits work from memory).
 */
export function logRequest(req: { method?: string; url?: string }) {
  return { method: req.method, path: (req.url ?? '').split('?')[0] };
}

function loggerOptions(logger: boolean | { stream: { write(line: string): void } } | undefined) {
  if (!logger) return false;
  return { ...(logger === true ? {} : { stream: logger.stream }), serializers: { req: logRequest } };
}

/** The campaign as its sponsor sees it: no internal ids or switches. */
function forSponsor(c: import('./campaigns.js').CampaignSummary) {
  return {
    id: c.id,
    name: c.sponsor,
    category: c.category,
    targeting: c.targeting,
    durationSec: c.durationSec,
    kind: c.kind,
    cpmCents: c.cpmCents,
    weekMb: c.weekMb,
    weekPriceCents: c.weekPriceCents,
    pollPriceCents: c.pollPriceCents,
    // The brand's own questions. BOLT's check question is added per member and never shown here.
    questions: c.pollQuestions?.map((q) => ({ text: q.text, options: q.options })) ?? null,
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    maxViews: c.maxViews,
    state: c.state,
    started: c.started,
    finished: c.finished,
    // What the sponsor still owes BOLT for it, after the payments BOLT recorded.
    owedCents: c.owedCents,
  };
}
