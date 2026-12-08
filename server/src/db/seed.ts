import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { config } from '../config.js';
import { createPool, withTx, type Db } from './pool.js';

// Seed files use the exact data structures of the existing customer / product modules (spec §6.1, §6.2).
const category = z.enum(['furniture', 'electronics']).nullable();

const customerSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().email(),
  deliveryCountry: z.enum(['GB', 'IE']),
  orderCurrency: z.enum(['GBP', 'EUR']),
  completedOrdersCount: z.number().int().nonnegative(),
  abandonedOrdersCount: z.number().int().nonnegative(),
  discountCoupons: z.array(
    z.object({
      code: z.string().min(1),
      expired: z.boolean(),
      discountPercentage: z
        .number()
        .gt(0)
        .lte(100)
        .refine((p) => Math.abs(p * 100 - Math.round(p * 100)) < 1e-9, 'at most two decimal places'),
      category,
    }),
  ),
});

const productSchema = z.object({
  id: z.string(),
  name: z.string(),
  shortDescription: z.string(),
  inStock: z.number().int(),
  allowSellingWhenOutOfStock: z.boolean(),
  category,
  priceList: z.object({
    gbpMinor: z.number().int().nonnegative().optional(),
    eurMinor: z.number().int().nonnegative().optional(),
  }),
});

async function loadJson<T>(file: string, schema: z.ZodType<T>): Promise<T[]> {
  const raw = JSON.parse(await readFile(new URL(`../../seed/${file}`, import.meta.url), 'utf8'));
  return z.array(schema).parse(raw);
}

/**
 * Inserts the initial data; rows that already exist are left untouched (re-running never resets stock,
 * counters or coupon usage that orders have changed). Use `pnpm db:reset` for a clean slate.
 */
export async function seed(db: Db): Promise<{ customers: number; products: number }> {
  const customers = await loadJson('customers.json', customerSchema);
  const products = await loadJson('products.json', productSchema);

  await withTx(db, async (tx) => {
    for (const c of customers) {
      await tx.query(
        `INSERT INTO customers (id, name, email, delivery_country, order_currency,
                                completed_orders_count, abandoned_orders_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [c.id, c.name, c.email, c.deliveryCountry, c.orderCurrency, c.completedOrdersCount, c.abandonedOrdersCount],
      );
      for (const coupon of c.discountCoupons) {
        await tx.query(
          `INSERT INTO coupons (customer_id, code, expired, discount_bps, category)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (customer_id, lower(code)) DO NOTHING`,
          // 12.5% is stored as 1250 basis points
          [c.id, coupon.code, coupon.expired, Math.round(coupon.discountPercentage * 100), coupon.category],
        );
      }
    }
    for (const p of products) {
      await tx.query(
        `INSERT INTO products (id, name, short_description, in_stock, allow_selling_when_out_of_stock,
                               category, price_gbp_minor, price_eur_minor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [
          p.id, p.name, p.shortDescription, p.inStock, p.allowSellingWhenOutOfStock, p.category,
          p.priceList.gbpMinor ?? null, p.priceList.eurMinor ?? null,
        ],
      );
    }
  });
  return { customers: customers.length, products: products.length };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const db = createPool(config.DATABASE_URL);
  seed(db)
    .then((r) => console.log(`seeded ${r.customers} customers, ${r.products} products`))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => db.end());
}
