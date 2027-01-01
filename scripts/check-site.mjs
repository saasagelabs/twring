// Checks the static site's search data. Every page's structured data must parse, and a page's
// structured FAQ must say exactly what its visible FAQ says (search and answer engines quote it).
// Every page in the sitemap must exist.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const SITE = 'apps/site';
const unent = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
const plain = (html) =>
  unent(
    html
      .replace(/<\/(p|li)>/g, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );

let failed = false;
const fail = (message) => {
  console.error(`check-site: ${message}`);
  failed = true;
};

function pages(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return pages(full);
    return name.endsWith('.html') ? [full] : [];
  });
}

let checked = 0;
for (const file of pages(SITE)) {
  const html = readFileSync(file, 'utf8');
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  if (blocks.length === 0) continue;
  if (blocks.length > 1) fail(`${file}: more than one structured data block.`);
  let data;
  try {
    data = JSON.parse(blocks[0][1]);
  } catch (error) {
    fail(`${file}: the structured data is not valid JSON: ${error.message}`);
    continue;
  }
  const visible = [
    ...html.matchAll(
      /<details><summary>([^<]*)<svg[\s\S]*?<\/summary><div>([\s\S]*?)<\/div><\/details>/g,
    ),
  ].map(([, question, answer]) => ({ question: unent(question.trim()), answer: plain(answer) }));
  const faqPage = (data['@graph'] ?? [data]).find((node) => node['@type'] === 'FAQPage');
  if (!faqPage) {
    if (visible.length > 0) fail(`${file}: has a visible FAQ but no FAQPage structured data.`);
    continue;
  }
  const listed = faqPage.mainEntity.map((q) => ({
    question: q.name,
    answer: q.acceptedAnswer.text,
  }));
  if (visible.length === 0) fail(`${file}: has FAQPage structured data but no visible FAQ.`);
  for (let i = 0; i < Math.max(visible.length, listed.length); i++) {
    if (JSON.stringify(visible[i]) !== JSON.stringify(listed[i])) {
      fail(
        `${file}: FAQ ${i + 1} differs.\n  page: ${JSON.stringify(visible[i])}\n  data: ${JSON.stringify(listed[i])}`,
      );
      break;
    }
  }
  checked++;
}

// Paid plans start on 1 February 2027 (ADR-057): no page may still promise a free launch, and a
// self-host price is never sold in the app (ADR-034). /pricing may only show the approved prices.
const STALE = [
  /free while (we |it |Twring )?launch/i,
  /no paid plan/i,
  /paid (yearly )?in the app/i,
  /told in the app and by email/i,
];
const PRICES = new Set(['$0', '$7.99', '$8.99', '$9.99', '$19.99']);
const textFiles = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return textFiles(full);
    return /\.(html|txt|ts)$/.test(name) && !name.endsWith('.test.ts') ? [full] : [];
  });
for (const file of [
  ...textFiles(SITE),
  ...textFiles('apps/gateway/src/pages'),
  ...textFiles('apps/gateway/src/guide'),
  ...textFiles('apps/mobile/src'),
]) {
  const text = readFileSync(file, 'utf8');
  // A placeholder such as SELLER_NAME_TBD must be filled in before the page ships.
  const placeholder = text.match(/\b[A-Z][A-Z_]*_TBD\b/);
  if (placeholder) fail(`${file}: still says ${placeholder[0]}; fill it in before merging.`);
  // Prices are global (owner, 31 Dec 2026): US dollars only, no country's own price or tax.
  if (/\.(html|txt)$/.test(file)) {
    const local = text.match(/\bRs\.? ?[0-9]|₹|\brupees?\b|\bGST\b/i);
    if (local) fail(`${file}: shows "${local[0]}"; prices are in US dollars only.`);
  }
  // The guide's knowledge picks its price text by phase; today's phase is still free on purpose.
  const phased = file.replace(/\\/g, '/').endsWith('guide/knowledge.ts');
  for (const pattern of phased ? [] : STALE) {
    const found = text.match(pattern);
    if (found) fail(`${file}: says "${found[0]}"; paid plans replaced it.`);
  }
}
const pricing = readFileSync(path.join(SITE, 'pricing', 'index.html'), 'utf8');
for (const [price] of pricing.matchAll(/(\$)\s?[0-9][0-9,]*(\.[0-9]+)?/g)) {
  if (!PRICES.has(price)) fail(`pricing/index.html: ${price} is not an approved price.`);
}

// The join page's code is drawn into the page: it must be the one for this address.
const APP_LINK = 'https://twring.com/join/#app';
const { renderSVG } = createRequire(path.resolve('apps/connector/package.json'))('uqr');
if (
  !readFileSync(path.join(SITE, 'join', 'index.html'), 'utf8').includes(
    `>${renderSVG(APP_LINK, { border: 4 })}</div>`,
  )
)
  fail(`join/index.html: the QR code is not the one for ${APP_LINK}.`);

const sitemap = readFileSync(path.join(SITE, 'sitemap.xml'), 'utf8');
for (const [, loc] of sitemap.matchAll(/<loc>https:\/\/twring\.com\/([^<]*)<\/loc>/g)) {
  // The gateway serves the privacy notice; every other page is a file here.
  if (loc === 'privacy') continue;
  const file = path.join(SITE, loc, loc === '' || loc.endsWith('/') ? 'index.html' : '');
  if (!existsSync(file)) fail(`the sitemap lists /${loc}, but ${file} does not exist.`);
}

if (failed) process.exit(1);
console.log(`check-site: structured data matches the visible FAQ on ${checked} page(s).`);
