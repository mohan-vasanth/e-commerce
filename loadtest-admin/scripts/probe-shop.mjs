// Read-only discovery helper: opens pages of YOUR staging site (no clicks that change state, nothing submitted)
// and lists candidate selectors for the shopping journey. Verify and copy the right ones into the dashboard.
// Usage: node scripts/probe-shop.mjs https://staging.example.com [--headed]
import { chromium } from 'playwright';

const [base] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!base) { console.error('Usage: node scripts/probe-shop.mjs <baseUrl> [--headed]'); process.exit(2); }
const headed = process.argv.includes('--headed');

const describe = (loc) => loc.first().evaluate((e) => {
  const attrs = [...e.attributes].filter((a) => ['id', 'class', 'href', 'name', 'type', 'data-testid', 'aria-label'].includes(a.name)).map((a) => `${a.name}="${a.value.slice(0, 50)}"`).join(' ');
  return `<${e.tagName.toLowerCase()} ${attrs}> "${(e.innerText || '').trim().slice(0, 40)}"`;
});
async function report(page, title, groups) {
  console.log(`\n== ${title}  (${page.url()})`);
  for (const [name, sels] of Object.entries(groups)) {
    for (const s of sels) {
      const n = await page.locator(s).count().catch(() => 0);
      if (n) { console.log(`  ${name.padEnd(14)} ${String(n).padStart(3)} x  ${s}\n  ${' '.repeat(14)} e.g. ${await describe(page.locator(s)).catch(() => '?')}`); break; }
    }
  }
}

const b = await chromium.launch({ headless: !headed }); const page = await b.newPage();
const t = (ms) => ({ timeout: ms });
await page.goto(base, { waitUntil: 'load', timeout: 30000 });
await report(page, 'Homepage', { category: ['nav a[href*="categor" i]', 'a[href*="/c/"]', 'a[href*="collection" i]', 'nav a', 'header a'], product: ['a[href*="/product" i]', 'a[href*="/p/"]', '.product a', '[class*="product" i] a'] });

const cat = page.locator('a[href*="categor" i], a[href*="collection" i], a[href*="/c/"]').first();
if (await cat.count()) { await cat.click(t(15000)).catch(() => {}); await page.waitForLoadState('load').catch(() => {}); }
await report(page, 'Listing page (first category link)', { product: ['a[href*="/product" i]', 'a[href*="/p/"]', '.product a', '[class*="product" i] a', 'article a'] });

const prod = page.locator('a[href*="/product" i], a[href*="/p/"], .product a, [class*="product" i] a').first();
if (await prod.count()) { await prod.click(t(15000)).catch(() => {}); await page.waitForLoadState('load').catch(() => {}); }
await report(page, 'Product detail page', {
  price: ['[itemprop="price"]', '[class*="price" i]'], variant: ['select[name*="variant" i], select[name*="size" i], select[name*="color" i], select', '[class*="variant" i] button', '[class*="swatch" i]'],
  quantity: ['input[name*="quantity" i], input[name*="qty" i], input[class*="qty" i]', 'input[type="number"]'],
  addToCart: ['button[name="add"]', '#add-to-cart', 'button:has-text("Add to cart")', 'button:has-text("Add to bag")', '[data-testid*="add" i]'],
});
console.log('\nNote: cart, checkout and confirmation selectors need a cart/checkout page; open those in your browser DevTools (this probe never clicks Add to cart or submits forms).');
await b.close();
