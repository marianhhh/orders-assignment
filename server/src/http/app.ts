import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyServerOptions } from 'fastify';
import { ZodError } from 'zod';
import type { Db } from '../db/pool.js';
import { AppError } from '../domain/errors.js';
import { registerCatalogRoutes } from './catalogRoutes.js';
import { problem } from './idempotency.js';
import { registerOrderRoutes } from './orderRoutes.js';

export interface AppDeps {
  db: Db;
  orderTtlSeconds: number;
  logger?: FastifyServerOptions['logger'];
}

export function buildApp({ db, orderTtlSeconds, logger = false }: AppDeps) {
  const app = Fastify({
    logger,
    // Correlate logs across services: honour an incoming X-Request-Id, otherwise generate one.
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && /^[\w.-]{1,128}$/.test(incoming) ? incoming : randomUUID();
    },
    bodyLimit: 64 * 1024,
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).type('application/problem+json').send(problem(err.status, err.code, err.message, err.details));
    }
    if (err instanceof ZodError) {
      return reply
        .code(400)
        .type('application/problem+json')
        .send(
          problem(400, 'VALIDATION_ERROR', 'The request is invalid.', {
            issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          }),
        );
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).type('application/problem+json').send(problem(status, 'BAD_REQUEST', (err as Error).message));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).type('application/problem+json').send(problem(500, 'INTERNAL_ERROR', 'Something went wrong.'));
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).type('application/problem+json').send(problem(404, 'ROUTE_NOT_FOUND', `${req.method} ${req.url} does not exist.`)),
  );

  app.get('/health/live', async () => ({ status: 'ok' }));
  // The API depends only on Postgres: jobs go through the outbox, so orders and payments keep working while
  // Redis is down (the worker catches up afterwards).
  app.get('/health/ready', async (_req, reply) => {
    try {
      await db.query('SELECT 1');
      return { status: 'ok', postgres: 'up' };
    } catch {
      return reply.code(503).send({ status: 'unavailable', postgres: 'down' });
    }
  });

  registerCatalogRoutes(app, db);
  registerOrderRoutes(app, { db, orderTtlSeconds });
  return app;
}
