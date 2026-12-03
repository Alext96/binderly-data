import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSite, buildPages, compactPrices, markdownToHtml, makeGetter, UA } from '../scripts/build.mjs';

const VERSION = '2026-12-03T20:06:15+0000';
function fakeTcgcsv({ groups = 3, rowsPerGroup = 60, version = VERSION, failOnce = false, html = false } = {}) {
  const calls = [];
  let failed = false;
  const fetchImpl = async (url, init) => {
    calls.push({ url, ua: init?.headers?.['User-Agent'] });
    if (failOnce && !failed && url.endsWith('/prices')) { failed = true; return new Response('busy', { status: 503 }); }
    const u = url.replace('https://tcgcsv.com', '');
    const json = (o) => new Response(JSON.stringify(o), { status: 200 });
    if (u === '/last-updated.txt') return new Response(version + '\n', { status: 200 });
    if (html) return new Response('<html>blocked</html>', { status: 200 });
    if (u === '/tcgplayer/68/groups') return json({ success: true, results: Array.from({ length: groups }, (_, i) => ({ groupId: 100 + i, name: `Set ${i}`, abbreviation: `S${i}` })) });
    let m;
    if ((m = /^\/tcgplayer\/68\/(\d+)\/products$/.exec(u))) return json({ results: Array.from({ length: rowsPerGroup }, (_, i) => ({ productId: Number(m[1]) * 1000 + i, name: `Card ${i}` })) });
    if ((m = /^\/tcgplayer\/68\/(\d+)\/prices$/.exec(u))) return json({ results: Array.from({ length: rowsPerGroup }, (_, i) => ({ productId: Number(m[1]) * 1000 + i, marketPrice: i % 7 === 0 ? null : i + 0.5, lowPrice: i, subTypeName: i % 2 ? 'Normal' : 'Foil' })) });
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, calls };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'binderly-site-'));
const opts = (o = {}) => ({ sleep: async () => {}, gapMs: 0, ...o });

test('builds the compact prices file, the meta file and the tcgcsv-shaped mirror', async () => {
  const out = tmp();
  const { fetchImpl, calls } = fakeTcgcsv();
  const meta = await buildSite({ outDir: out, fetchImpl, ...opts() });
  assert.deepEqual([meta.version, meta.day, meta.groups, meta.products, meta.priceRows], [VERSION, '2026-12-03', 3, 180, 180]);
  const prices = JSON.parse(fs.readFileSync(path.join(out, 'data/prices.json'), 'utf8'));
  assert.equal(prices.v, VERSION);
  assert.deepEqual(prices.p['100001'], [['Normal', 1.5, 1]]);
  assert.deepEqual(prices.p['100000'], [['Foil', null, 0]], 'a missing market price stays null (not 0)');
  assert.equal(fs.readFileSync(path.join(out, 'last-updated.txt'), 'utf8').trim(), VERSION);
  assert.ok(fs.existsSync(path.join(out, 'tcgplayer/68/groups')));
  assert.ok(fs.existsSync(path.join(out, 'tcgplayer/68/101/products')));
  assert.ok(calls.every((c) => c.ua === UA), 'every request carries the identifying User-Agent');
  assert.equal(calls.length, 1 + 1 + 3 * 2, 'one build = 8 requests for 3 groups, nothing duplicated');
});

test('spaces its requests (tcgcsv throttles bursts) and retries a 503', async () => {
  const sleeps = [];
  const { fetchImpl } = fakeTcgcsv({ failOnce: true });
  const t0 = Date.now();
  await buildSite({ outDir: tmp(), fetchImpl, sleep: async (ms) => void sleeps.push(ms), gapMs: 120 });
  assert.ok(sleeps.some((ms) => ms >= 1000), 'backed off after the 503');
  void t0;
  const get = makeGetter({ fetchImpl: async () => new Response('x', { status: 404 }), sleep: async () => {}, gapMs: 0 });
  await assert.rejects(get('https://x/y'), /HTTP 404/);
});

test('an HTML error page is never published as data', async () => {
  const { fetchImpl } = fakeTcgcsv({ html: true });
  await assert.rejects(buildSite({ outDir: tmp(), fetchImpl, ...opts() }), /JSON|Unexpected token/);
});

test('refuses a garbage version stamp', async () => {
  const { fetchImpl } = fakeTcgcsv({ version: '<html>' });
  await assert.rejects(buildSite({ outDir: tmp(), fetchImpl, ...opts() }), /unexpected last-updated/);
});

test('sanity gate: a build with far fewer groups/prices than the last publication fails instead of overwriting it', async () => {
  const { fetchImpl } = fakeTcgcsv({ groups: 3, rowsPerGroup: 60 });
  await assert.rejects(buildSite({ outDir: tmp(), fetchImpl, previousMeta: { groups: 90, priceRows: 180 }, ...opts() }), /group count dropped/);
  await assert.rejects(buildSite({ outDir: tmp(), fetchImpl, previousMeta: { groups: 3, priceRows: 1000 }, ...opts() }), /price rows dropped/);
  await buildSite({ outDir: tmp(), fetchImpl, previousMeta: { groups: 3, priceRows: 180 }, ...opts() }); // equal size: fine
  await assert.rejects(buildSite({ outDir: tmp(), fetchImpl: fakeTcgcsv({ groups: 1, rowsPerGroup: 5 }).fetchImpl, ...opts() }), /only 5 price rows/);
});

test('compactPrices keeps several price rows per product and skips junk rows', () => {
  const { table, count } = compactPrices([[{ productId: 1, subTypeName: 'Normal', marketPrice: 2, lowPrice: 1 }, { productId: 1, subTypeName: 'Foil', marketPrice: null, lowPrice: null }, { subTypeName: 'x' }]]);
  assert.equal(count, 2);
  assert.deepEqual(table[1], [['Normal', 2, 1], ['Foil', null, null]]);
});

test('legal pages: markdown becomes safe html, dates are filled, links work', () => {
  const html = markdownToHtml('# Title\n\nSome **bold** text <script>alert(1)</script> and [a link](https://example.com).\n\n- one\n- two\n\n1. a\n   continued\n2. b\n\n---\nmail alextarberg96@gmail.com\n');
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.ok(!html.includes('<script>'), 'raw html is escaped');
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<a href="https:\/\/example.com">a link<\/a>/);
  assert.match(html, /<ul>\s*<li>one<\/li>\s*<li>two<\/li>\s*<\/ul>/);
  assert.match(html, /<li>a continued<\/li>/);
  assert.match(html, /<a href="mailto:alextarberg96@gmail.com">/);
  const out = tmp();
  const content = tmp();
  fs.writeFileSync(path.join(content, 'privacy.md'), '# Privacy\n\n_Last updated: <!-- set on publish -->_\n\nBody.\n');
  fs.writeFileSync(path.join(content, 'terms.md'), '# Terms\n');
  buildPages({ contentDir: content, outDir: out, meta: { day: '2026-12-03', productsWithPrice: 7300 } });
  const p = fs.readFileSync(path.join(out, 'privacy.html'), 'utf8');
  assert.match(p, /Last updated: \d{4}-\d{2}-\d{2}/);
  assert.ok(fs.existsSync(path.join(out, '.nojekyll')));
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /Prices as of 2026-12-03/);
});
