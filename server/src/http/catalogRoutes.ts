import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/pool.js';
import { notFound } from '../domain/errors.js';
import { VAT_RATE_BPS, type Country } from '../domain/money.js';
import { emailQuery, productsQuery } from './schemas.js';

/** Read-only views over the existing customer and product modules, as the Orders UI needs them. */
export function registerCatalogRoutes(app: FastifyInstance, db: Db) {
  app.get('/api/products', async (req) => {
    const { currency } = productsQuery.parse(req.query);
    const { rows } = await db.query(
      `SELECT id, name, short_description, category, in_stock, allow_selling_when_out_of_stock,
              price_gbp_minor, price_eur_minor FROM products ORDER BY category NULLS LAST, name`,
    );
    return rows.map((p) => {
      const priceMinor = currency ? (currency === 'GBP' ? p.price_gbp_minor : p.price_eur_minor) : null;
      const available = Math.max(0, p.in_stock);
      return {
        id: p.id,
        name: p.name,
        shortDescription: p.short_description,
        category: p.category,
        inStock: available,
        allowSellingWhenOutOfStock: p.allow_selling_when_out_of_stock,
        availability:
          available > 0 ? (available <= 3 ? 'low_stock' : 'in_stock') : p.allow_selling_when_out_of_stock ? 'backorder' : 'out_of_stock',
        priceList: {
          ...(p.price_gbp_minor !== null && { gbpMinor: p.price_gbp_minor }),
          ...(p.price_eur_minor !== null && { eurMinor: p.price_eur_minor }),
        },
        ...(currency && { currency, priceMinor, purchasable: priceMinor !== null }),
      };
    });
  });

  // No authentication in scope: the email acts as the customer's identity (see Known limitations).
  app.get('/api/customers/lookup', async (req) => {
    const { email } = emailQuery.parse(req.query);
    const { rows } = await db.query(
      'SELECT id, name, email, delivery_country, order_currency FROM customers WHERE lower(email) = lower($1)',
      [email],
    );
    const c = rows[0];
    if (!c) throw notFound('CUSTOMER_NOT_FOUND', 'No customer is registered with this email address.');
    const { rows: coupons } = await db.query(
      `SELECT c.code, c.discount_bps, c.category, c.expired, c.status,
              (c.status = 'reserved' AND o.payment_status IN ('pending', 'failed') AND o.expires_at <= now()) AS lapsed
       FROM coupons c LEFT JOIN orders o ON o.id = c.reserved_order_id
       WHERE c.customer_id = $1 ORDER BY c.code`,
      [c.id],
    );
    return {
      id: c.id,
      name: c.name,
      email: c.email,
      deliveryCountry: c.delivery_country,
      orderCurrency: c.order_currency,
      vatRateBps: VAT_RATE_BPS[c.delivery_country as Country],
      coupons: coupons.map((k) => {
        const status = k.lapsed ? 'available' : k.status;
        return {
          code: k.code,
          discountBps: k.discount_bps,
          category: k.category,
          expired: k.expired,
          status,
          usable: !k.expired && status === 'available',
        };
      }),
    };
  });
}
