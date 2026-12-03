// Daily relay build: downloads the One Piece data from tcgcsv.com ONCE (politely) and writes a static site that the Binderly app
// reads instead of tcgcsv. Output (all under site/):
//   data/prices.json     compact prices for every product: one small request for a whole price update
//   data/meta.json       version / day / counts (what the app checks first)
//   last-updated.txt     copy of tcgcsv's build timestamp
//   tcgplayer/<cat>/groups, tcgplayer/<cat>/<group>/{products,prices}   same paths + JSON shape as tcgcsv (for new-set discovery)
// Safety: if the new data looks broken (far fewer groups/prices than the previous publication) the build FAILS, so the last good
// site stays online instead of being overwritten with junk.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const UA = 'BinderlyRelay/1.0 (daily mirror for the Binderly app; contact alextarberg96@gmail.com)';
const BASE = 'https://tcgcsv.com';

export function makeGetter({ fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), gapMs = 120, retries = 4 } = {}) {
  let last = 0;
  return async function get(url, asText = false) {
    for (let attempt = 1; ; attempt++) {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      try {
        const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: asText ? 'text/plain' : 'application/json' } });
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status} for ${url}`);
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { fatal: true });
        const text = await res.text();
        return asText ? text : JSON.parse(text); // an HTML error page throws here instead of being published
      } catch (e) {
        if (e.fatal || attempt >= retries) throw e;
        await sleep(1000 * attempt * attempt);
      }
    }
  };
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/** Compact price table: productId -> [[subType, market, low], ...] (nulls kept so the app can tell "no price" from "missing"). */
export function compactPrices(rowsByGroup) {
  const out = {};
  let count = 0;
  for (const rows of rowsByGroup) {
    for (const r of rows) {
      if (typeof r.productId !== 'number') continue;
      (out[r.productId] ??= []).push([r.subTypeName ?? 'Normal', r.marketPrice ?? null, r.lowPrice ?? null]);
      count++;
    }
  }
  return { table: out, count };
}

export async function buildSite({ outDir, categoryId = 68, previousMeta = null, ...getterOpts }) {
  const get = makeGetter(getterOpts);
  const version = String(await get(`${BASE}/last-updated.txt`, true)).trim();
  if (!ISO.test(version)) throw new Error(`unexpected last-updated.txt: ${version.slice(0, 60)}`);

  const groupsJson = await get(`${BASE}/tcgplayer/${categoryId}/groups`);
  const groups = groupsJson.results;
  if (!Array.isArray(groups) || !groups.length) throw new Error('tcgcsv returned no groups');

  const write = (rel, data) => {
    const f = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
  };
  write(`tcgplayer/${categoryId}/groups`, groupsJson);

  const priceRows = [];
  let products = 0;
  for (const g of groups) {
    const [p, pr] = [await get(`${BASE}/tcgplayer/${categoryId}/${g.groupId}/products`), await get(`${BASE}/tcgplayer/${categoryId}/${g.groupId}/prices`)];
    if (!Array.isArray(p.results) || !Array.isArray(pr.results)) throw new Error(`malformed group ${g.groupId}`);
    write(`tcgplayer/${categoryId}/${g.groupId}/products`, p);
    write(`tcgplayer/${categoryId}/${g.groupId}/prices`, pr);
    priceRows.push(pr.results);
    products += p.results.length;
  }

  const { table, count } = compactPrices(priceRows);
  const meta = {
    version,
    day: version.slice(0, 10),
    builtAt: new Date().toISOString(),
    categoryId,
    groups: groups.length,
    products,
    priceRows: count,
    productsWithPrice: Object.keys(table).length,
  };

  // sanity gate against the previous publication
  if (previousMeta) {
    const drop = (now, before) => before > 0 && now < before * 0.7;
    if (drop(meta.groups, previousMeta.groups)) throw new Error(`group count dropped ${previousMeta.groups} -> ${meta.groups}; refusing to publish`);
    if (drop(meta.priceRows, previousMeta.priceRows)) throw new Error(`price rows dropped ${previousMeta.priceRows} -> ${meta.priceRows}; refusing to publish`);
  }
  if (meta.priceRows < 100) throw new Error(`only ${meta.priceRows} price rows; refusing to publish`);

  write('data/prices.json', { v: version, day: meta.day, p: table });
  write('data/meta.json', meta);
  write('last-updated.txt', version + '\n');
  return meta;
}

// ---- legal pages: tiny markdown -> html ------------------------------------------------------------------------------------

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s) =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/_(.+?)_/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\[(.+?)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/(^|[\s(])([a-z0-9._-]+@[a-z0-9.-]+\.[a-z]{2,})/gi, '$1<a href="mailto:$2">$2</a>');

export function markdownToHtml(md) {
  const lines = md.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { flushPara(); closeList(); continue; }
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) { flushPara(); closeList(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); continue; }
    if (/^---+$/.test(line)) { flushPara(); closeList(); out.push('<hr>'); continue; }
    if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) { flushPara(); if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    if ((m = /^\s*\d+\.\s+(.*)$/.exec(line))) { flushPara(); if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    if (list && /^\s{2,}\S/.test(line)) { out[out.length - 1] = out[out.length - 1].replace(/<\/li>$/, ' ' + inline(line.trim()) + '</li>'); continue; }
    closeList();
    para.push(line.trim());
  }
  flushPara(); closeList();
  return out.join('\n');
}

const PAGE = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root{color-scheme:dark light}
  body{font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:46rem;margin:0 auto;padding:2rem 1.2rem 4rem;background:#0E1116;color:#F2F5F9}
  a{color:#FF7E5E} h1,h2,h3{line-height:1.25} h1{font-size:1.9rem} h2{margin-top:2rem;font-size:1.3rem}
  hr{border:0;border-top:1px solid #2B3440;margin:2rem 0} code{background:#1F2630;padding:.1em .35em;border-radius:4px}
  nav{margin-bottom:2rem;font-size:.95rem} nav a{margin-right:1rem}
  @media (prefers-color-scheme:light){body{background:#fff;color:#10151C} a{color:#C8321A} hr{border-color:#D9DEE5} code{background:#ECEFF3}}
</style></head><body>
<nav><a href="./">Binderly</a><a href="privacy.html">Privacy policy</a><a href="terms.html">Terms</a></nav>
${body}
</body></html>
`;

export function buildPages({ contentDir, outDir, meta }) {
  fs.mkdirSync(outDir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  for (const [file, title] of [['privacy', 'Binderly Privacy Policy'], ['terms', 'Binderly Terms of Use']]) {
    // fill the date BEFORE markdownToHtml strips <!-- comments -->, because the placeholder is written as a comment
    const md = fs.readFileSync(path.join(contentDir, `${file}.md`), 'utf8').replace(/_Last updated:\s*<!--[\s\S]*?-->_/, `_Last updated: ${today}_`);
    fs.writeFileSync(path.join(outDir, `${file}.html`), PAGE(title, markdownToHtml(md)));
  }
  const updated = meta ? `Prices as of ${meta.day} (${meta.productsWithPrice.toLocaleString('en-US')} products).` : '';
  fs.writeFileSync(
    path.join(outDir, 'index.html'),
    PAGE('Binderly', `<h1>Binderly</h1><p>Scan, track and organise your trading card collection.</p><p>This site hosts Binderly's daily price data and legal pages.</p><p>${updated}</p><ul><li><a href="privacy.html">Privacy policy</a></li><li><a href="terms.html">Terms of use</a></li></ul>`),
  );
  fs.writeFileSync(path.join(outDir, '.nojekyll'), '');
}

// ---- CLI -----------------------------------------------------------------------------------------------------------------------

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.join(here, '..');
  const outDir = path.join(root, 'site');
  fs.rmSync(outDir, { recursive: true, force: true });

  let previousMeta = null;
  const prev = process.env.PREVIOUS_META_URL;
  if (prev) {
    try {
      const r = await fetch(prev, { headers: { 'User-Agent': UA } });
      if (r.ok) previousMeta = await r.json();
    } catch {
      /* first run or site offline: no gate */
    }
  }
  const meta = await buildSite({ outDir, categoryId: Number(process.env.CATEGORY_ID ?? 68), previousMeta });
  buildPages({ contentDir: path.join(root, 'content'), outDir, meta });
  console.log(JSON.stringify(meta, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error('BUILD FAILED:', e.message);
    process.exit(1);
  });
}
