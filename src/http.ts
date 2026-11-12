import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Admin, CampaignPatch } from './admin.js';
import { Bolt, BoltError, type CampaignInput } from './bolt.js';
import type { Config } from './config.js';
import type { PaymentEvent } from './core/subscription.js';
import { safeEqual } from './core/tokens.js';
import type { MolliePayments } from './gateways/mollie.js';
import type { Privacy } from './privacy.js';
import { LIMITS, registerRateLimits, type RateLimiter } from './rate-limit.js';

export function buildApp(
  bolt: Bolt,
  config: Config,
  opts: { logger?: boolean; mollie?: MolliePayments; admin?: Admin; privacy?: Privacy; limiter?: RateLimiter } = {},
): FastifyInstance {
  const proxy = config.trustProxy;
  // A number means "trust this many proxy hops", given to Fastify as a trust function.
  const trustProxy = typeof proxy === 'number' ? (_address: string, hop: number) => hop < proxy : proxy;
  const app = Fastify({ logger: opts.logger ?? false, trustProxy });
  registerRateLimits(app, opts.limiter);

  if (config.corsOrigins.length > 0) {
    app.addHook('onRequest', async (req, reply) => {
      const origin = req.headers.origin;
      if (!origin || !config.corsOrigins.includes(origin)) return;
      reply
        .header('access-control-allow-origin', origin)
        .header('vary', 'origin')
        .header('access-control-allow-headers', 'authorization, content-type')
        .header('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') return reply.status(204).send();
    });
    app.options('/*', async (_req, reply) => reply.status(204).send());
  }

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
            parentalConsentRef: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (req, reply) => {
      const result = await bolt.signup(req.body as { birthDate: string; parentalConsentRef?: string });
      return reply.status(201).send(result);
    },
  );

  app.get('/v1/me', async (req) => bolt.status(member(req)));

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
  }

  const lang = { type: 'string', enum: ['en', 'nl'] } as const;
  const codeBody = {
    type: 'object',
    required: ['challengeId', 'code'],
    additionalProperties: false,
    properties: { challengeId: { type: 'string', minLength: 1 }, code: { type: 'string', minLength: 1, maxLength: 12 } },
  } as const;

  app.post(
    '/v1/login/start',
    {
      config: { rateLimit: LIMITS.loginStart },
      schema: {
        body: {
          type: 'object',
          required: ['boltNumber', 'via'],
          additionalProperties: false,
          properties: { boltNumber: { type: 'string', maxLength: 40 }, via: { type: 'string', enum: ['bolt', 'recovery'] }, lang },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { boltNumber: string; via: 'bolt' | 'recovery'; lang?: 'en' | 'nl' };
      return reply.status(202).send(await bolt.startLogin({ ...body, lang: body.lang ?? 'en' }));
    },
  );

  app.post('/v1/login/verify', { config: { rateLimit: LIMITS.loginVerify }, schema: { body: codeBody } }, async (req) => bolt.verifyLogin(req.body as { challengeId: string; code: string }));

  app.post(
    '/v1/me/recovery-phone',
    {
      config: { rateLimit: LIMITS.recoveryPhone },
      schema: {
        body: {
          type: 'object',
          required: ['phoneNumber'],
          additionalProperties: false,
          properties: { phoneNumber: { type: 'string', maxLength: 40 }, lang },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { phoneNumber: string; lang?: 'en' | 'nl' };
      return reply.status(202).send(await bolt.startRecoveryPhone(member(req), { phoneNumber: body.phoneNumber, lang: body.lang ?? 'en' }));
    },
  );

  app.post('/v1/me/recovery-phone/verify', { config: { rateLimit: LIMITS.loginVerify }, schema: { body: codeBody } }, async (req) =>
    bolt.verifyRecoveryPhone(member(req), req.body as { challengeId: string; code: string }),
  );

  app.post('/v1/me/views', async (req, reply) => reply.status(201).send(bolt.startView(member(req))));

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

  app.post('/v1/me/premium', async (req, reply) => reply.status(201).send(await bolt.startPremium(member(req))));

  app.delete('/v1/me/premium', async (req) => bolt.cancelPremium(member(req)));

  // ------------------------------------------------------- ad network callback

  // AdMob server-side verification. The signature covers the raw query string, so read it unparsed.
  app.get('/v1/rewards/admob', async (req) => {
    const url = req.raw.url ?? '';
    const q = url.indexOf('?');
    return bolt.handleAdmobCallback(q < 0 ? '' : url.slice(q + 1));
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
          },
        },
      },
    },
    async (req) => {
      internal(req);
      return bolt.applyNetworkBalance(req.body as { simId: string; remainingMb: number; observedAt: string });
    },
  );

  // ------------------------------------------------------ staff console

  const admin = opts.admin;
  if (admin) {
    const staff = (req: FastifyRequest): void => {
      const token = bearer(req);
      if (!config.adminToken || !token || !safeEqual(token, config.adminToken)) {
        throw new BoltError('unauthorized', 401, 'Staff only.');
      }
    };
    const page = readFileSync(new URL('./admin/index.html', import.meta.url), 'utf8');
    const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
    const nullableDate = { type: ['string', 'null'] } as const;
    const campaignProps = {
      sponsor: { type: 'string', minLength: 1, maxLength: 120 },
      creativeUrl: { type: 'string', minLength: 1, maxLength: 2000 },
      durationSec: { type: 'integer', minimum: 1, maximum: 120 },
      category: { type: 'string', minLength: 1, maxLength: 40 },
      minAge: { type: 'integer', minimum: 0, maximum: 99 },
      cpmCents: { type: 'integer', minimum: 0, maximum: 1_000_000 },
      startsAt: nullableDate,
      endsAt: nullableDate,
      maxViews: { type: ['integer', 'null'], minimum: 1 },
    } as const;

    // The page is public; everything it shows comes from /admin/api with the staff token.
    app.get('/admin', async (_req, reply) => reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(page));

    app.get('/admin/api/dashboard', { schema: { querystring: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 365 } } } } }, async (req) => {
      staff(req);
      return admin.dashboard((req.query as { days?: number }).days ?? 30);
    });

    app.get('/admin/api/campaigns', async (req) => {
      staff(req);
      return admin.listCampaigns();
    });

    app.post(
      '/admin/api/campaigns',
      { schema: { body: { type: 'object', required: ['sponsor', 'creativeUrl', 'durationSec', 'category'], additionalProperties: false, properties: campaignProps } } },
      async (req, reply) => {
        staff(req);
        return reply.status(201).send(admin.createCampaign(req.body as CampaignInput));
      },
    );

    app.patch(
      '/admin/api/campaigns/:id',
      { schema: { body: { type: 'object', additionalProperties: false, properties: { ...campaignProps, active: { type: 'boolean' } } } } },
      async (req) => {
        staff(req);
        return admin.updateCampaign((req.params as { id: string }).id, req.body as CampaignPatch);
      },
    );

    const range = { querystring: { type: 'object', properties: { from: date, to: date } } };
    app.get('/admin/api/campaigns/:id/report', { schema: range }, async (req) => {
      staff(req);
      const { from, to } = req.query as { from?: string; to?: string };
      return admin.campaignReport((req.params as { id: string }).id, from, to);
    });

    app.get('/admin/api/campaigns/:id/report.csv', { schema: range }, async (req, reply) => {
      staff(req);
      const { id } = req.params as { id: string };
      const { from, to } = req.query as { from?: string; to?: string };
      const csv = admin.campaignReportCsv(id, from, to);
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="bolt-${id}-${from ?? 'start'}-${to ?? 'now'}.csv"`)
        .send(csv);
    });

    app.get('/admin/api/members', { schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', maxLength: 60 } } } } }, async (req) => {
      staff(req);
      return admin.searchMembers((req.query as { q: string }).q);
    });

    app.get('/admin/api/members/:id', async (req) => {
      staff(req);
      return admin.memberDetail((req.params as { id: string }).id);
    });

    app.get('/admin/api/refunds', async (req) => {
      staff(req);
      return admin.refundsDue();
    });

    app.post('/admin/api/orders/:id/refund', async (req) => {
      staff(req);
      return admin.refundOrder((req.params as { id: string }).id);
    });
  }

  return app;
}
