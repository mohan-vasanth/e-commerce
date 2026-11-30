// Price rules for COD testing. COD is only ever exercised for products priced STRICTLY BELOW ₹10,000.
export const PRICE_LIMIT_INR = 10000;

/** "₹9,999", "Rs. 1,499.50", "Price: ₹12.25" -> number; null when no currency amount is present. Struck-through MRP handling is done by the caller. */
export function parsePrice(text) {
  const m = String(text || '').replace(/ /g, ' ').match(/(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d+)?)/i);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Strictly below the limit (₹10,000 itself is NOT eligible). The limit can only be lowered, never raised above ₹10,000. */
export function eligiblePrice(price, limit = PRICE_LIMIT_INR) {
  const cap = Math.min(Number(limit) || PRICE_LIMIT_INR, PRICE_LIMIT_INR);
  return typeof price === 'number' && Number.isFinite(price) && price > 0 && price < cap;
}
