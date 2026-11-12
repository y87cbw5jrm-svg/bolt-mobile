import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { Bolt, BoltError } from './bolt.js';
import type { Config } from './config.js';
import type { PaymentEvent } from './core/subscription.js';
import { safeEqual } from './core/tokens.js';
import type { MolliePayments } from './gateways/mollie.js';

export function buildApp(bolt: Bolt, config: Config, opts: { logger?: boolean; mollie?: MolliePayments } = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false });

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

  app.post('/v1/login/verify', { schema: { body: codeBody } }, async (req) => bolt.verifyLogin(req.body as { challengeId: string; code: string }));

  app.post(
    '/v1/me/recovery-phone',
    {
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

  app.post('/v1/me/recovery-phone/verify', { schema: { body: codeBody } }, async (req) =>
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

  app.post('/v1/me/esim-order', async (req, reply) => reply.status(201).send(await bolt.orderEsim(member(req))));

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
          },
        },
      },
    },
    async (req) => {
      internal(req);
      return bolt.applyOrderEvent(req.body as { eventId: string; orderId: string; type: 'order.paid' | 'order.failed' });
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

  app.post(
    '/internal/campaigns',
    {
      schema: {
        body: {
          type: 'object',
          required: ['sponsor', 'creativeUrl', 'durationSec', 'category'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', minLength: 1 },
            sponsor: { type: 'string', minLength: 1 },
            creativeUrl: { type: 'string', minLength: 1 },
            durationSec: { type: 'integer', minimum: 1, maximum: 120 },
            category: { type: 'string', minLength: 1 },
            minAge: { type: 'integer', minimum: 0, maximum: 99 },
          },
        },
      },
    },
    async (req, reply) => {
      internal(req);
      return reply.status(201).send(bolt.addCampaign(req.body as Parameters<Bolt['addCampaign']>[0]));
    },
  );

  return app;
}
