// netlify/lib/catalog.js
//
// The prices customers are actually charged, in cents. Both functions use this.
// IMPORTANT: keep it in sync with js/products.js on your site.

const PRODUCTS = {
  'jesus-laughing-5x7': { name: 'Print 5x7', price: 1800 },
  'jesus-laughing-postcards-3x6': {
    name: 'Postcards 3x6',
    variants: { '5': 1500, '10': 2200, '20': 3800, '50': 7900 },
  },
  'jesus-laughing-original-8x11': { name: 'Print 8.5x11', price: 2800 },
  'jesus-laughing-12x16': { name: 'Print 12x16', price: 4500 },
  'jesus-laughing-pocket-cards-3x4': {
    name: 'Pocket Cards 3x4',
    variants: { '5': 1500, '10': 2200, '20': 3800, '50': 7900 },
  },
};

// Looks up unit price for a cart item, returns null if unknown.
function unitPriceFor(item) {
  if (!Object.hasOwn(PRODUCTS, item.id)) return null;
  const product = PRODUCTS[item.id];
  if (product.variants) {
    return Object.hasOwn(product.variants, String(item.variant))
      ? product.variants[item.variant]
      : null;
  }
  return product.price;
}

// Sums cart items into a subtotal in cents. Returns { error } or { subtotalCents }.
function calcSubtotal(items) {
  let subtotalCents = 0;
  for (const item of items) {
    const unitPrice = unitPriceFor(item);
    if (unitPrice == null) {
      const label = item.variant ? `${item.id} (${item.variant})` : item.id;
      return { error: `Unknown item: ${label}` };
    }
    subtotalCents += unitPrice * item.qty;
  }
  return { subtotalCents };
}

module.exports = { PRODUCTS, calcSubtotal };
