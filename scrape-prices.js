// @ts-nocheck
// scrape-prices.js - run: node scrape-prices.js
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const randSleep = (min, max) => sleep(min + Math.random() * (max - min));
const todayKE = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

// Each product now has rules: what MUST be in the title,
// what must NOT be in it (accessories), and a sane price range.
// This is what stops a 399 KES case counting as a 20,000 KES phone.
const DEBUG = process.argv.includes('--debug');
const GENERIC_EXCLUDE = ['case', 'cover', 'charger', 'protector', 'glass', 'film', 'cable', 'adapter', 'holder', 'skin', 'bumper', 'tempered', 'pouch'];

const DEFAULT_PRODUCTS = [
  { name: 'Samsung Galaxy A15', searchQuery: 'Samsung Galaxy A15 smartphone 128GB', mustInclude: ['samsung', 'galaxy', 'a15'], exclude: GENERIC_EXCLUDE, minPrice: 10000, maxPrice: 35000 },
  { name: 'Tecno Spark 20', searchQuery: 'Tecno Spark 20 smartphone', mustInclude: ['tecno', 'spark', '20'], exclude: [...GENERIC_EXCLUDE, 'pro', 'plus', 'go', 'pop'], minPrice: 10000, maxPrice: 30000 },
  { name: 'HP ProBook 440 G9', searchQuery: 'HP ProBook 440 G9 laptop', mustInclude: ['hp', 'probook', '440', 'g9'], exclude: [...GENERIC_EXCLUDE, 'charger', 'adapter'], minPrice: 40000, maxPrice: 120000 },
  { name: 'Nunix Air Fryer 5.5L', searchQuery: 'Nunix Air Fryer 5.5L', mustInclude: ['nunix', 'air', 'fryer'], exclude: ['blender', 'juicer', 'grinder', 'kettle', 'cooker'], minPrice: 3000, maxPrice: 15000 },
  { name: 'Oraimo FreePods 4', searchQuery: 'Oraimo FreePods 4 earbuds', mustInclude: ['oraimo', 'freepods', '4'], exclude: [...GENERIC_EXCLUDE, 'lite'], minPrice: 3000, maxPrice: 12000 },
];

function makeConfigFromName(name) {
  const words = name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(Boolean);
  return { name, searchQuery: name, mustInclude: words, exclude: GENERIC_EXCLUDE, minPrice: 0, maxPrice: 999999999 };
}

function normalizeConfig(item) {
  if (typeof item === 'string') return makeConfigFromName(item);
  return {
    name: item.name,
    searchQuery: item.searchQuery || item.name,
    mustInclude: (item.mustInclude || []).map(s => String(s).toLowerCase()),
    exclude: (item.exclude || GENERIC_EXCLUDE).map(s => String(s).toLowerCase()),
    minPrice: item.minPrice ?? 0,
    maxPrice: item.maxPrice ?? 999999999,
  };
}

function loadProducts() {
  const argv = process.argv.slice(2);
  const fileIdx = argv.indexOf('--file');
  if (fileIdx !== -1 && argv[fileIdx + 1]) {
    const data = JSON.parse(fs.readFileSync(argv[fileIdx + 1], 'utf8'));
    if (Array.isArray(data) && data.length) return data.map(normalizeConfig);
  }
  const cliProducts = argv.filter((a) => !a.startsWith('--'));
  if (cliProducts.length > 0) return cliProducts.map(makeConfigFromName);
  const localFile = path.join(__dirname, 'products.json');
  if (fs.existsSync(localFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(localFile, 'utf8'));
      if (Array.isArray(data) && data.length) return data.map(normalizeConfig);
    } catch (e) { console.log('Could not read products.json, using defaults'); }
  }
  return DEFAULT_PRODUCTS.map(normalizeConfig);
}
const PRODUCTS = loadProducts();

function hasWord(text, word) {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b`, 'i').test(text);
}

function isRelevant(title, config) {
  const lower = title.toLowerCase();
  for (const w of config.mustInclude) {
    if (!hasWord(lower, w)) return false;
  }
  for (const w of config.exclude) {
    if (hasWord(lower, w)) return false;
  }
  return true;
}

function rejectReason(title, config, price) {
  const lower = title.toLowerCase();
  for (const w of config.mustInclude) {
    if (!hasWord(lower, w)) return `missing ${w}`;
  }
  for (const w of config.exclude) {
    if (hasWord(lower, w)) return `excluded word ${w}`;
  }
  if (price < config.minPrice) return `price ${price} below min ${config.minPrice}`;
  if (price > config.maxPrice) return `price ${price} above max ${config.maxPrice}`;
  return 'ok';
}

// YOUR AFFILIATE TAGS. Put these in after you join the programs.
// If you leave them empty, it just saves the clean link.
const AFFILIATE = {
  jumia: '',
  amazon: '',
};

const SITES = [
  {
    name: 'jumia',
    search: (q) => `https://www.jumia.co.ke/catalog/?q=${encodeURIComponent(q)}`,
    card: 'article.prd',
    title: '.name',
    price: '.prc',
    link: 'a.core',
  },
  {
    name: 'jiji',
    search: (q) => `https://jiji.co.ke/search?query=${encodeURIComponent(q)}`,
    card: '.qa-advert-list-item',
    title: '.qa-advert-title',
    price: '.qa-advert-price',
    link: 'a',
  },
  {
    name: 'kilimall',
    // NOTE: Kilimall search uses keyword, not q. Using q returned homepage items before.
    // If this still returns 0, Kilimall changed its layout again. 0 is honest, junk is not.
    search: (q) => `https://www.kilimall.co.ke/search/?keyword=${encodeURIComponent(q)}`,
    card: '.product-item',
    title: '.product-title',
    price: '.product-price',
    link: 'a',
  },
];

function parsePrice(rawPrice) {
  if (!rawPrice) return null;
  const cleaned = rawPrice.replace(/KSh|KES|Ksh|Sh/gi, '').replace(/,/g, '').trim();
  const num = parseFloat(cleaned.replace(/[^0-9.]/g, ''));
  if (isNaN(num)) return null;
  const currency = /KSh|KES|Ksh|Sh/i.test(rawPrice) ? 'KES' : 'USD';
  return { price: num, currency };
}

function addAffiliate(site, url) {
  if (site === 'jumia' && AFFILIATE.jumia) return AFFILIATE.jumia + encodeURIComponent(url);
  if (site === 'amazon' && AFFILIATE.amazon) {
    const u = new URL(url);
    u.searchParams.set('tag', AFFILIATE.amazon);
    return u.toString();
  }
  return url;
}

async function scrapeSite(page, site, query) {
  const url = site.search(query);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await randSleep(2000, 4000);
  // Scroll to load lazy results, especially Jumia which lazy-loads after 20
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(1200);
  }
  const cfg = { card: site.card, title: site.title, price: site.price, link: site.link };
  const limit = site.name === 'jumia' ? 50 : 20;
  return await page.evaluate((cfg, limit) => {
    const cards = [...document.querySelectorAll(cfg.card)].slice(0, limit);
    if (cards.length === 0) return [];
    return cards.map((card) => {
      const title = card.querySelector(cfg.title)?.innerText?.trim() || '';
      const priceRaw = card.querySelector(cfg.price)?.innerText?.trim() || '';
      const href = card.querySelector(cfg.link)?.href || '';
      return { title, priceRaw, url: href };
    }).filter(x => x.title && x.priceRaw && x.url);
  }, cfg, limit);
}

(async () => {
  console.log('Starting price scrape. Today is', todayKE);
  console.log('Products to check:', PRODUCTS.map(p => p.name).join(' | '));
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
    viewport: { width: 1280, height: 900 }
  });

  const outDir = path.join(__dirname, 'scraped', 'prices', todayKE);
  fs.mkdirSync(outDir, { recursive: true });
  const historyPath = path.join(__dirname, 'scraped', 'prices', 'price-history.json');
  const history = fs.existsSync(historyPath) ? JSON.parse(fs.readFileSync(historyPath, 'utf8')) : {};
  const allResults = [];

  for (const config of PRODUCTS) {
    const product = config.name;
    const searchQuery = config.searchQuery || product;
    for (const site of SITES) {
      try {
        console.log(`Searching ${site.name} for: ${product} [query: ${searchQuery}]`);
        const listings = await scrapeSite(page, site, searchQuery);
        console.log(`  Found ${listings.length} raw listings on ${site.name}`);
        let relevantCount = 0;
        for (const l of listings) {
          const parsed = parsePrice(l.priceRaw);
          if (!parsed) {
            if (DEBUG) console.log(`  REJECT ${site.name}: no price | ${l.title.slice(0, 80)}`);
            continue;
          }
          if (parsed.currency !== 'KES') continue;
          if (!isRelevant(l.title, config)) {
            if (DEBUG) console.log(`  REJECT ${site.name}: ${rejectReason(l.title, config, parsed.price)} | ${l.title.slice(0, 100)} | KSh ${parsed.price}`);
            continue;
          }
          if (parsed.price < config.minPrice || parsed.price > config.maxPrice) {
            if (DEBUG) console.log(`  REJECT ${site.name}: ${rejectReason(l.title, config, parsed.price)} | ${l.title.slice(0, 100)} | KSh ${parsed.price}`);
            continue;
          }
          relevantCount++;
          // FIX: History key is now the URL, not the first 60 chars of title.
          // Two different FreePods Lite listings no longer collide.
          const key = l.url;
          const prev = history[key]?.price;
          const dropPct = prev ? Math.round((1 - parsed.price / prev) * 100) : 0;
          const row = {
            date: todayKE,
            product,
            site: site.name,
            title: l.title,
            price: parsed.price,
            currency: parsed.currency,
            prevPrice: prev || null,
            dropPct,
            url: l.url,
            affiliateUrl: addAffiliate(site.name, l.url),
            isDeal: dropPct >= 10,
          };
          allResults.push(row);
          history[key] = { price: parsed.price, date: todayKE, url: l.url };
        }
        console.log(`  Kept ${relevantCount} relevant listings on ${site.name}`);
        await randSleep(2500, 5000);
      } catch (e) {
        console.log(`FAILED ${site.name} ${product}: ${e.message}`);
      }
    }
  }

  await browser.close();
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2));
  fs.writeFileSync(path.join(outDir, 'prices.json'), JSON.stringify(allResults, null, 2));

  const cheapest = {};
  for (const r of allResults) {
    if (!cheapest[r.product] || r.price < cheapest[r.product].price) cheapest[r.product] = r;
  }

  let dealsText = `CHEAPEST IN KENYA TODAY: ${todayKE}\n\n`;
  for (const cfg of PRODUCTS) {
    const product = cfg.name;
    const c = cheapest[product];
    if (!c) {
      dealsText += `${product}\nNo relevant listings found today\n\n`;
      continue;
    }
    dealsText += `${product}\nCheapest: ${c.site} at KSh ${c.price.toLocaleString()}\nMatched: ${c.title}\nLink: ${c.affiliateUrl}\n\n`;
  }
  dealsText += `DEALS (10%+ DROP):\n`;
  for (const r of allResults.filter(x => x.isDeal)) {
    dealsText += `${r.product} on ${r.site}: KSh ${r.prevPrice} -> KSh ${r.price} (${r.dropPct}% off) ${r.affiliateUrl}\n`;
  }
  fs.writeFileSync(path.join(outDir, 'for_meta_ai.txt'), dealsText);
  console.log(`Done. ${allResults.length} listings. Open: scraped/prices/${todayKE}/for_meta_ai.txt`);
})();