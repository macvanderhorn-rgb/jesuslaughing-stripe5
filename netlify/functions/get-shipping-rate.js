// netlify/functions/get-shipping-rate.js
//
// Netlify Function that takes a cart + destination address and returns
// shipping options: standard (flat price, free on bigger orders) and
// Priority Mail (real-time USPS cost from EasyPost plus a markup).
//
// Deploy path: this file goes in your repo's `netlify/functions/` folder.
// Netlify auto-detects and deploys anything in that folder as an endpoint,
// callable from your frontend at: /.netlify/functions/get-shipping-rate
//
// EASYPOST_API_KEY should be set as an environment variable in the Netlify
// dashboard (Site settings > Environment variables) — test key while
// developing, production key when you go live. Never hardcode the key here
// or expose it to the frontend, and never commit it to GitHub.

const EASYPOST_API_KEY = process.env.EASYPOST_API_KEY;

const { cleanItems, makeQuote } = require("../lib/quote");
const { calcSubtotal } = require("../lib/catalog");

// ---- Standard shipping price ----
// If you change these, also change the matching numbers at the top of
// js/main.js on your website (those only control what the cart page says).
const STANDARD_PRICE = 4.95; // dollars
const FREE_SHIPPING_MIN = 50; // orders of this many dollars or more ship free

// Where you ship from, and where undeliverable packages go back to. These are
// Netlify environment variables so your addresses aren't in this public repo.
// Reads SHIP_FROM_STREET1, SHIP_FROM_CITY, etc. (or RETURN_STREET1, ...).
function addressFromEnv(prefix) {
  const env = process.env;
  const needed = ["STREET1", "CITY", "STATE", "ZIP"].map((part) => `${prefix}_${part}`);
  const missing = needed.filter((key) => !env[key]);
  if (missing.length) {
    throw new Error(`Missing Netlify environment variables: ${missing.join(", ")}`);
  }
  return {
    name: env[`${prefix}_NAME`] || "Jesus Laughing",
    street1: env[`${prefix}_STREET1`],
    street2: env[`${prefix}_STREET2`] || "",
    city: env[`${prefix}_CITY`],
    state: env[`${prefix}_STATE`],
    zip: env[`${prefix}_ZIP`],
    country: "US",
  };
}

// Markup added on top of EasyPost's real-time USPS Priority Mail rate to
// get the customer-facing Priority Mail price. E.g. if Priority actually costs
// $9.40, the customer sees $12.40. This scales with distance/weight instead
// of being a fixed price regardless of the real cost.
const EXPRESS_MARKUP = 3.0;

// Needed because your site (jesuslaughing.shop) and this function
// (jesuslaughing.netlify.app) are on different domains — without these
// headers, the browser blocks the response before your frontend ever sees it.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// ---- Product -> package mapping ----
// Keyed by the real product IDs from products.js. Products with pack-size
// variants (postcards, pocket cards) are keyed as "id::variantLabel".
// weight is in ounces, dimensions in inches (length, width, height).
// These recorded weights are the PACKED item weight WITHOUT the shipping
// label. A small buffer is added below (LABEL_WEIGHT_BUFFER_OZ) to cover the
// label/tape so we never under-quote a customer.
// Add new products/quantities here as your catalog grows.
const LABEL_WEIGHT_BUFFER_OZ = 0.2;

const PACKAGE_MAP = {
  "jesus-laughing-5x7":            { length: 6,  width: 9,  height: 0.2, weight: 1.2 },
  "jesus-laughing-original-8x11":  { length: 9,  width: 12, height: 0.2, weight: 2.5 },
  "jesus-laughing-12x16":          { length: 13, width: 18, height: 0.2, weight: 8   },

  "jesus-laughing-pocket-cards-3x4::5":  { length: 6, width: 9, height: 0.3, weight: 1.0 },
  "jesus-laughing-pocket-cards-3x4::10": { length: 6, width: 9, height: 0.3, weight: 1.2 },
  "jesus-laughing-pocket-cards-3x4::20": { length: 6, width: 9, height: 0.3, weight: 1.8 },
  "jesus-laughing-pocket-cards-3x4::50": { length: 6, width: 9, height: 0.5, weight: 3.4 },

  "jesus-laughing-postcards-3x6::5":  { length: 6, width: 9, height: 0.2, weight: 1.4 },
  "jesus-laughing-postcards-3x6::10": { length: 6, width: 9, height: 0.3, weight: 2.0 },
  "jesus-laughing-postcards-3x6::20": { length: 6, width: 9, height: 0.4, weight: 3.3 },
  "jesus-laughing-postcards-3x6::50": { length: 6, width: 9, height: 0.8, weight: 7.1 },

  // "tshirt-...": { length: __, width: __, height: __, weight: __ }, // add once measured
};

function packageKeyFor(item) {
  return item.variant ? `${item.id}::${item.variant}` : item.id;
}

// Combine multiple cart line items into ONE parcel by summing weight and
// using the largest single-item dimensions as a stand-in "box" size.
// This is a simple approximation — good enough for small/flat items like
// yours that mostly nest together. If you start shipping bulkier mixed
// orders, this may need to get smarter (actual box-packing logic).
function buildParcelFromCart(cartItems) {
  let totalWeight = 0;
  let maxLength = 0;
  let maxWidth = 0;
  let totalHeight = 0; // stack heights as a rough approximation

  for (const item of cartItems) {
    const key = packageKeyFor(item);
    const pkg = PACKAGE_MAP[key];
    if (!pkg) {
      throw new Error(`No package info found for product: ${key}`);
    }
    const qty = item.qty;
    totalWeight += pkg.weight * qty;
    maxLength = Math.max(maxLength, pkg.length);
    maxWidth = Math.max(maxWidth, pkg.width);
    totalHeight += pkg.height * qty;
  }

  return {
    length: Math.ceil(maxLength),
    width: Math.ceil(maxWidth),
    height: Math.ceil(totalHeight) || 1, // never send 0
    // add the one-time label/tape buffer, then round up to nearest 0.1 oz
    weight: Math.ceil((totalWeight + LABEL_WEIGHT_BUFFER_OZ) * 10) / 10,
  };
}

exports.handler = async function (event, context) {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: CORS_HEADERS, body: "" };
  }

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: "Method not allowed" }),
    };
  }

  try {
    // Matches the same request shape checkout.js already sends to
    // create-payment-intent.js: { items, address, name }
    // items: [{ id, variant, qty }], address: { line1, line2, city, state, postal_code }
    const body = JSON.parse(event.body);
    const { address, name } = body;
    const items = cleanItems(body.items);

    if (!items || !address) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: "There is a problem with your cart or address. Please check both and try again." }),
      };
    }

    const toAddress = {
      name: name || "Customer",
      street1: address.line1,
      street2: address.line2 || "",
      city: address.city,
      state: address.state,
      zip: address.postal_code,
      country: "US",
      // Ask EasyPost to actually verify this address is a real, deliverable
      // USPS location — not just calculate a rate for whatever ZIP was typed.
      verify: ["delivery"],
    };

    const subtotal = calcSubtotal(items);
    if (subtotal.error) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: subtotal.error }) };
    }
    const freeShipping = subtotal.subtotalCents >= FREE_SHIPPING_MIN * 100;

    const parcel = buildParcelFromCart(items);
    const fromAddress = addressFromEnv("SHIP_FROM");
    const returnAddress = addressFromEnv("RETURN");

    const response = await fetch("https://api.easypost.com/v2/shipments", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization:
          "Basic " + Buffer.from(EASYPOST_API_KEY + ":").toString("base64"),
      },
      body: JSON.stringify({
        shipment: {
          from_address: fromAddress,
          return_address: returnAddress,
          to_address: toAddress,
          parcel: parcel,
        },
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error("EasyPost error:", data);
      return {
        statusCode: 500,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: "Failed to fetch rates" }),
      };
    }

    // Check whether the destination address actually verified as a real,
    // deliverable location — not just a valid-looking ZIP/state combo.
    const deliveryCheck = data.to_address?.verifications?.delivery;
    if (deliveryCheck && deliveryCheck.success === false) {
      const reasons = (deliveryCheck.errors || [])
        .map((e) => e.message)
        .filter(Boolean)
        .join(" ");
      return {
        statusCode: 422,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          error: reasons
            ? `We couldn't verify that address: ${reasons} Please double-check it and try again.`
            : "We couldn't verify that address. Please double-check it and try again.",
        }),
      };
    }

    // Priority Mail option (NOT overnight, and not Priority Mail Express),
    // priced as the real EasyPost Priority rate plus your flat markup.
    const priorityRate = data.rates.find(
      (r) => r.carrier === "USPS" && r.service === "Priority"
    );

    if (!priorityRate) {
      return {
        statusCode: 404,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: "Priority Mail isn't available for this address", rates: data.rates }),
      };
    }

    const expressPrice = Math.round((parseFloat(priorityRate.rate) + EXPRESS_MARKUP) * 100) / 100;

    // Each option gets a signed quote so create-payment-intent can tell the
    // price wasn't changed in the browser.
    const withQuote = (option) => ({ ...option, quote: makeQuote(items, address, option) });

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        shipmentId: data.id, // needed later if you want to buy a label
        options: {
          standard: withQuote({
            label: "Standard Shipping",
            service: "GroundAdvantage",
            price: freeShipping ? 0 : STANDARD_PRICE,
            currency: "USD",
          }),
          express: withQuote({
            label: "Priority Mail",
            service: priorityRate.service,
            price: expressPrice, // real Priority rate + markup
            currency: "USD",
          }),
        },
      }),
    };
  } catch (err) {
    console.error(err);
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: "We couldn't calculate shipping right now. Please try again or contact us." }),
    };
  }
};
