// netlify/lib/quote.js
//
// Shared by both functions. It lives outside netlify/functions/ so Netlify
// doesn't publish it as its own endpoint.

const crypto = require('crypto');

const MAX_QTY = 99;
const QUOTE_LIFETIME_MS = 2 * 60 * 60 * 1000; // a shipping quote is good for 2 hours

// Throws out anything that isn't a whole number from 1 to 99, so nobody can
// send a negative or fractional quantity to lower their total.
// Returns a cleaned-up list, or null if anything is wrong with it.
function cleanItems(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) return null;
  const cleaned = [];
  for (const item of items) {
    if (!item || typeof item.id !== 'string') return null;
    if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > MAX_QTY) return null;
    cleaned.push({
      id: item.id,
      variant: item.variant == null ? null : String(item.variant),
      qty: item.qty,
    });
  }
  return cleaned;
}

function sign(items, address, shipping, expires) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  const field = (name) => String((address && address[name]) || '').trim();
  const payload = JSON.stringify([
    'shipping-quote-v1',
    items.map((i) => [i.id, i.variant, i.qty]),
    ['line1', 'line2', 'city', 'state', 'postal_code'].map(field),
    Math.round(shipping.price * 100),
    String(shipping.service),
    expires,
  ]);
  return crypto.createHmac('sha256', key).update(payload).digest('hex');
}

// get-shipping-rate stamps each shipping price with one of these...
function makeQuote(items, address, shipping) {
  const expires = Date.now() + QUOTE_LIFETIME_MS;
  return `${expires}.${sign(items, address, shipping, expires)}`;
}

// ...and create-payment-intent checks it, so a price, cart, or address that
// was changed in the browser after the quote is rejected.
function checkQuote(items, address, shipping) {
  const [expiresText, signature] = String((shipping && shipping.quote) || '').split('.');
  const expires = Number(expiresText);
  if (!signature || !(expires > Date.now())) return false;
  const expected = Buffer.from(sign(items, address, shipping, expires));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

module.exports = { cleanItems, makeQuote, checkQuote };
