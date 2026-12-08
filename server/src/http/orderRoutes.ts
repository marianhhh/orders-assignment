import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { notFound } from '../domain/errors.js';
import { findOrderDto, listOrdersByEmail } from '../orders/orderRepository.js';
import { createOrder, payOrder, quoteOrder, requestRefund, type OrdersContext } from '../orders/orderService.js';
import type { HttpResult } from './idempotency.js';
import { idempotencyKeySchema, listOrdersQuery, orderIdParams, orderInputSchema, paymentInputSchema } from './schemas.js';

const idempotencyKey = (req: FastifyRequest) => idempotencyKeySchema.parse(req.headers['idempotency-key']);

function send(reply: FastifyReply, result: HttpResult) {
  if (result.replayed) reply.header('Idempotent-Replayed', 'true');
  if (result.status >= 400) reply.type('application/problem+json');
  return reply.code(result.status).send(result.body);
}

export function registerOrderRoutes(app: FastifyInstance, ctx: OrdersContext) {
  // Price preview for the checkout page; reserves nothing.
  app.post('/api/orders/quote', async (req) => quoteOrder(ctx, orderInputSchema.parse(req.body)));

  app.post('/api/orders', async (req, reply) =>
    send(reply, await createOrder(ctx, orderInputSchema.parse(req.body), idempotencyKey(req))),
  );

  app.get('/api/orders', async (req) => {
    const q = listOrdersQuery.parse(req.query);
    const { orders, total } = await listOrdersByEmail(ctx.db, q.email, q.limit, q.offset);
    return { orders, total, limit: q.limit, offset: q.offset };
  });

  app.get('/api/orders/:id', async (req) => {
    const { id } = orderIdParams.parse(req.params);
    const order = await findOrderDto(ctx.db, id);
    if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found.');
    return order;
  });

  app.post('/api/orders/:id/payments', async (req, reply) => {
    const { id } = orderIdParams.parse(req.params);
    return send(reply, await payOrder(ctx, id, paymentInputSchema.parse(req.body ?? {}), idempotencyKey(req)));
  });

  app.post('/api/orders/:id/refund', async (req, reply) => {
    const { id } = orderIdParams.parse(req.params);
    return send(reply, await requestRefund(ctx, id, idempotencyKey(req)));
  });
}
