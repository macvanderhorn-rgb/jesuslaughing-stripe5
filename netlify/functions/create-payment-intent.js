// netlify/functions/create-payment-intent.js
//
// This is the ONLY place your Stripe SECRET key is used.
// It runs on Netlify's servers, never in the browser.
//
// Prices are in netlify/lib/catalog.js. Never trust a price, discount, or tax amount sent from the browser.
//
// TAX: 6% Michigan sales tax on orders shipping to Michigan, $0 elsewhere.
// Shipping is not taxed: Michigan exempts delivery charges that are listed
// separately for the customer (Public Act 20 of 2023).
//
// PROMO CODES: edit the PROMO_CODES list below to add/remove/change codes.
// type: 'percent' -> value is a whole-number percent off (e.g. 10 = 10% off)
// type: 'fixed'    -> value is a flat discount IN CENTS (e.g. 500 = $5.00 off)

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { cleanItems, checkQuote } = require('../lib/quote');
const { PRODUCTS, calcSubtotal } = require('../lib/catalog');

const MI_TAX_RATE = 0.06;

// No codes are active right now. To add one:
//   'WELCOME10': { type: 'percent', value: 10 },
// Remember this repo is public, so anyone can read the codes listed here.
const PROMO_CODES = {};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Plain-English list of what was bought, e.g. "2 x Print 5x7, 1 x Postcards 3x6 (pack of 10)".
// This is how you know what to pack, so it goes on the payment in Stripe.
function describeItems(items) {
  return items
    .map((i) => `${i.qty} x ${PRODUCTS[i.id].name}${i.variant ? ` (pack of ${i.variant})` : ''}`)
    .join(', ');
}

function dollars(cents) {
  return '$' + (cents / 100).toFixed(2);
}

function clip(text, max) {
  return String(text).trim().slice(0, max);
}

// Validates a promo code against the subtotal.
// Returns { code, valid, discountCents }. valid is null if no code was given.
function getPromoDiscount(subtotalCents, rawCode) {
  if (!rawCode) return { code: null, valid: null, discountCents: 0 };
  const code = String(rawCode).trim().toUpperCase();
  const promo = PROMO_CODES[code];
  if (!promo) return { code, valid: false, discountCents: 0 };

  let discountCents = promo.type === 'percent'
    ? Math.round(subtotalCents * (promo.value / 100))
    : promo.value;

  // Never let a discount exceed the subtotal.
  discountCents = Math.min(discountCents, subtotalCents);
  return { code, valid: true, discountCents };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: 'Method Not Allowed' };
  }

  try {
    const body = JSON.parse(event.body);
    const { address, name, email, promoCode, validateOnly, shipping } = body;
    const items = cleanItems(body.items);

    if (!items) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'There is a problem with your cart. Please go back to your cart and check it.' }),
      };
    }

    const subtotalResult = calcSubtotal(items);
    if (subtotalResult.error) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: subtotalResult.error }),
      };
    }
    const { subtotalCents } = subtotalResult;

    const promoResult = getPromoDiscount(subtotalCents, promoCode);

    // Promo-only check: used when the customer clicks "Apply" before
    // they've entered a shipping address. No PaymentIntent is created yet.
    if (validateOnly) {
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          subtotal: subtotalCents,
          promoCode: promoResult.code,
          promoValid: promoResult.valid,
          discount: promoResult.discountCents,
        }),
      };
    }

    if (!address || !address.line1 || !address.city || !address.state || !address.postal_code) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'A complete shipping address is required.' }),
      };
    }

    if (!shipping || typeof shipping.price !== 'number') {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'A shipping method must be selected.' }),
      };
    }

    // Only accept a shipping price that get-shipping-rate really quoted for
    // this exact cart and address.
    if (!checkQuote(items, address, shipping)) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: 'Your shipping quote has expired. Please click "Edit shipping address" and continue again.',
        }),
      };
    }

    const shippingCents = Math.round(shipping.price * 100);

    const discountedSubtotal = subtotalCents - promoResult.discountCents;

    // 6% Michigan sales tax only — $0 for every other state until you
    // register elsewhere. Charged on the post-discount subtotal, not on
    // shipping (see the TAX note at the top of this file).
    const state = String(address.state || '').trim().toUpperCase();
    const tax = state === 'MI' ? Math.round(discountedSubtotal * MI_TAX_RATE) : 0;
    const total = discountedSubtotal + tax + shippingCents;

    const itemList = describeItems(items);
    const description =
      `Jesus Laughing order: ${itemList}. Items ${dollars(subtotalCents)}` +
      (promoResult.discountCents ? `, discount -${dollars(promoResult.discountCents)}` : '') +
      `, shipping ${dollars(shippingCents)}, sales tax ${dollars(tax)}`;

    const paymentIntent = await stripe.paymentIntents.create({
      amount: total,
      currency: 'usd',
      automatic_payment_methods: { enabled: true },
      // Shows on the payment in your Stripe dashboard and on the customer's receipt.
      description: clip(description, 1000),
      // Where to send the order.
      shipping: {
        name: clip(name || 'Customer', 200),
        address: {
          line1: clip(address.line1, 200),
          line2: clip(address.line2 || '', 200),
          city: clip(address.city, 100),
          state,
          postal_code: clip(address.postal_code, 20),
          country: 'US',
        },
      },
      // Stripe emails a receipt here (live mode only).
      ...(email ? { receipt_email: clip(email, 200) } : {}),
      metadata: {
        items: clip(itemList, 500),
        shipping_state: state,
        subtotal_cents: String(subtotalCents),
        promo_code: promoResult.code || '',
        discount_cents: String(promoResult.discountCents),
        tax_cents: String(tax),
        shipping_cents: String(shippingCents),
        shipping_service: clip(shipping.service || '', 100),
      },
    });

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        clientSecret: paymentIntent.client_secret,
        subtotal: subtotalCents,
        promoCode: promoResult.code,
        promoValid: promoResult.valid,
        discount: promoResult.discountCents,
        shipping: shippingCents,
        tax,
        total,
      }),
    };
  } catch (err) {
    console.error(err);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'Something went wrong creating the payment.' }),
    };
  }
};
