import type { OrderDto } from '../orders/orderRepository.js';

const money = (minor: number, currency: string) =>
  new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(minor / 100);

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export type NotificationType = 'order_confirmation' | 'refund_confirmation';

export function renderEmail(type: NotificationType, order: OrderDto): { subject: string; html: string; text: string } {
  const m = (minor: number) => money(minor, order.currency);
  const vatPct = `${order.vatRateBps / 100}%`;

  if (type === 'refund_confirmation') {
    const subject = `Refund processed for order ${order.number}`;
    const text = `Hi ${order.customer.name},\n\nWe have refunded ${m(order.totals.totalMinor)} for order ${order.number}.\n`;
    const html = `<h1>${escape(subject)}</h1><p>Hi ${escape(order.customer.name)},</p>
<p>We have refunded <strong>${m(order.totals.totalMinor)}</strong> for order ${order.number}.</p>`;
    return { subject, html, text };
  }

  const subject = `Order ${order.number} confirmed`;
  const rows = order.items
    .map(
      (i) => `<tr><td>${escape(i.name)}</td><td align="right">${i.quantity}</td>
<td align="right">${m(i.unitPriceMinor)}</td><td align="right">${m(i.netMinor - i.discountMinor)}</td></tr>`,
    )
    .join('');
  const discountRow = order.totals.discountMinor
    ? `<tr><td colspan="3">Discount (${escape(order.coupon?.code ?? '')})</td><td align="right">−${m(order.totals.discountMinor)}</td></tr>`
    : '';
  const html = `<h1>Thank you for your order, ${escape(order.customer.name)}!</h1>
<p>Order <strong>${order.number}</strong> has been paid and confirmed. Delivery country: ${order.deliveryCountry}.</p>
<table cellpadding="6" border="1" style="border-collapse:collapse">
<thead><tr><th align="left">Product</th><th>Qty</th><th>Unit price (excl. VAT)</th><th>Line (excl. VAT)</th></tr></thead>
<tbody>${rows}</tbody>
<tfoot>
<tr><td colspan="3">Subtotal</td><td align="right">${m(order.totals.subtotalMinor)}</td></tr>
${discountRow}
<tr><td colspan="3">VAT ${vatPct}</td><td align="right">${m(order.totals.vatMinor)}</td></tr>
<tr><td colspan="3"><strong>Total paid</strong></td><td align="right"><strong>${m(order.totals.totalMinor)}</strong></td></tr>
</tfoot></table>`;
  const text = [
    `Thank you for your order, ${order.customer.name}!`,
    `Order ${order.number} has been paid and confirmed.`,
    '',
    ...order.items.map((i) => `${i.quantity} × ${i.name} @ ${m(i.unitPriceMinor)}`),
    '',
    `Subtotal: ${m(order.totals.subtotalMinor)}`,
    order.totals.discountMinor ? `Discount: −${m(order.totals.discountMinor)}` : '',
    `VAT ${vatPct}: ${m(order.totals.vatMinor)}`,
    `Total paid: ${m(order.totals.totalMinor)}`,
  ]
    .filter((l) => l !== '')
    .join('\n');
  return { subject, html, text };
}
