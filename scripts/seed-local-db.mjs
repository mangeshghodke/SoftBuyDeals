/**
 * Seeds the LOCAL dev D1 with a handful of products so the /ask chat UI and
 * agent e2e have catalog data to recommend. Production already has ~300
 * products — never run this against the remote DB.
 *
 * Usage: node scripts/seed-local-db.mjs   (with `wrangler` on PATH; dev server
 * does not need to be running — do stop it first to avoid a D1 lock.)
 */
import { execFileSync } from 'node:child_process';

const products = [
  { id: 'seed0001', title: 'Wireless Over-Ear Headphones Bass Boost', price: '₹ 2,499', originalPrice: '₹ 3,999', category: 'Electronics', rating: '4.5 out of 5.0', imageUrl: 'https://m.media-amazon.com/images/I/71.jpg', affiliateUrl: 'https://www.amazon.in/dp/SEED0001?tag=softbuydeals-21', amazonUrl: 'https://www.amazon.in/dp/SEED0001', description: 'Deep bass wireless headphones.', coupon: '', review: '', createdAt: '2026-12-16T00:00:00.000Z' },
  { id: 'seed0002', title: 'Studio Monitor Headphones Wired Pro', price: '₹ 1,499', originalPrice: '₹ 1,999', category: 'Electronics', rating: '4.7 out of 5.0', imageUrl: 'https://m.media-amazon.com/images/I/72.jpg', affiliateUrl: 'https://www.amazon.in/dp/SEED0002?tag=softbuydeals-21', amazonUrl: 'https://www.amazon.in/dp/SEED0002', description: 'Reference wired headphones.', coupon: '', review: '', createdAt: '2026-12-16T00:00:01.000Z' },
  { id: 'seed0003', title: 'Noise Cancelling Headphones Premium Max', price: '₹ 4,499', originalPrice: '₹ 5,999', category: 'Electronics', rating: '4.9 out of 5.0', imageUrl: 'https://m.media-amazon.com/images/I/73.jpg', affiliateUrl: 'https://www.amazon.in/dp/SEED0003?tag=softbuydeals-21', amazonUrl: 'https://www.amazon.in/dp/SEED0003', description: 'Top-tier ANC headphones.', coupon: '₹200 bank cashback', review: '', createdAt: '2026-12-16T00:00:02.000Z' },
  { id: 'seed0004', title: 'Air Fryer 5L Digital Touch', price: '₹ 5,999', originalPrice: '₹ 7,999', category: 'Home & Kitchen', rating: '4.3 out of 5.0', imageUrl: 'https://m.media-amazon.com/images/I/74.jpg', affiliateUrl: 'https://www.amazon.in/dp/SEED0004?tag=softbuydeals-21', amazonUrl: 'https://www.amazon.in/dp/SEED0004', description: 'Family-size digital air fryer.', coupon: '', review: '', createdAt: '2026-12-16T00:00:03.000Z' },
  { id: 'seed0005', title: 'Electric Kettle 1.5L Stainless Steel', price: '₹ 899', originalPrice: '₹ 1,299', category: 'Home & Kitchen ', rating: '4.1 out of 5.0', imageUrl: '', affiliateUrl: 'https://www.amazon.in/dp/SEED0005?tag=softbuydeals-21', amazonUrl: 'https://www.amazon.in/dp/SEED0005', description: 'Quick-boil kettle.', coupon: '', review: '', createdAt: '2026-12-16T00:00:04.000Z' },
  { id: 'seed0006', title: 'Bluetooth Speaker Portable Waterproof', price: '₹ 1,799', originalPrice: '₹ 2,499', category: 'Speakers', rating: '4.2 out of 5.0', imageUrl: 'https://m.media-amazon.com/images/I/76.jpg', affiliateUrl: 'https://www.amazon.in/dp/SEED0006?tag=softbuydeals-21', amazonUrl: 'https://www.amazon.in/dp/SEED0006', description: 'IP67 portable speaker.', coupon: '', review: '', createdAt: '2026-12-16T00:00:05.000Z' },
];

function sqlValue(v) {
  if (v == null || v === '') return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

const rows = products
  .map((p) => `(${sqlValue(p.id)}, ${sqlValue(p.title)}, ${sqlValue(p.price)}, ${sqlValue(p.originalPrice)}, ${sqlValue(p.imageUrl)}, ${sqlValue(p.amazonUrl)}, ${sqlValue(p.affiliateUrl)}, ${sqlValue(p.description)}, ${sqlValue(p.rating)}, ${sqlValue(p.category)}, ${sqlValue(p.coupon)}, ${sqlValue(p.review)}, ${sqlValue(p.createdAt)})`)
  .join(',\n');

const sql = `CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, title TEXT NOT NULL, price TEXT NOT NULL DEFAULT '', originalPrice TEXT NOT NULL DEFAULT '', imageUrl TEXT NOT NULL DEFAULT '', amazonUrl TEXT NOT NULL DEFAULT '', affiliateUrl TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', rating TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'Uncategorized', coupon TEXT NOT NULL DEFAULT '', review TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL);
INSERT OR REPLACE INTO products (id, title, price, originalPrice, imageUrl, amazonUrl, affiliateUrl, description, rating, category, coupon, review, createdAt) VALUES
${rows};`;

console.log('seeding local D1 with', products.length, 'products...');
// Must use the SAME wrangler astro dev runs (the vite plugin bundles its own;
// mixing versions corrupts the local miniflare D1 state — "_cf_ALARM" errors).
import { existsSync } from 'node:fs';
const bundled = 'node_modules/@cloudflare/vite-plugin/node_modules/wrangler/bin/wrangler.js';
const [bin, args] = existsSync(bundled)
  ? [process.execPath, [bundled, 'd1', 'execute', 'softbuydeals', '--local', '--command', sql]]
  : ['npx', ['wrangler', 'd1', 'execute', 'softbuydeals', '--local', '--command', sql]];
execFileSync(bin, args, { stdio: 'inherit' });
console.log('done. Restart `npm run dev` if it was running.');