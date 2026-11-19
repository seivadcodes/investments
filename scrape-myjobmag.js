// scrape-myjobmag.js - run: node scrape-myjobmag.js
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const TODAY_URL = 'https://www.myjobmag.co.ke/jobs-by-date/today';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const todayKE = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

async function getJobLinks(page) {
  return await page.$$eval('a', (links) => {
    const urls = links.map(a => a.href).filter(Boolean);
    const detail = [...new Set(urls)].filter(u =>
      u.includes('myjobmag.co.ke/job/') &&
      !u.includes('/jobs-by-') &&
      !u.includes('/jobs-in-')
    );
    // Fallback: if MyJobMag changed their links, take any link with "job" in it
    if (detail.length > 0) return detail;
    return [...new Set(urls)].filter(u => u.includes('/job'));
  });
}

async function extractJob(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(1500);
  return await page.evaluate((url) => {
    const text = (sel) => document.querySelector(sel)?.innerText?.trim() || '';
    const title = text('h1') || document.title.replace(' | MyJobMag', '');
    const descEl = document.querySelector('.job-description, #job-description, .job-details, article, main');
    let raw = descEl ? descEl.innerText : document.body.innerText;
    raw = raw.split(/Similar Jobs|Related Jobs|Subscribe to Job Alert/i)[0].trim();
    return { title, url, raw };
  }, url);
}

(async () => {
  console.log('Starting... Today is', todayKE);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
    viewport: { width: 1280, height: 900 }
  });

  let allLinks = [];
  for (let p = 1; p <= 3; p++) {
    const url = p === 1 ? TODAY_URL : `${TODAY_URL}?page=${p}`;
    console.log(`Opening list page ${p}: ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(1500);
    const links = await getJobLinks(page);
    console.log(`Found ${links.length} links on page ${p}`);
    if (links.length > 0) console.log('Example:', links[0]);
    const newLinks = links.filter(l => !allLinks.includes(l));
    if (newLinks.length === 0) break;
    allLinks.push(...newLinks);
  }
  console.log(`Total unique jobs: ${allLinks.length}`);

  const outDir = path.join(__dirname, 'scraped', todayKE);
  fs.mkdirSync(outDir, { recursive: true });
  const seenPath = path.join(__dirname, 'scraped', 'seen.json');
  const seen = fs.existsSync(seenPath) ? JSON.parse(fs.readFileSync(seenPath, 'utf8')) : {};
  const toScrape = allLinks.filter(u => !seen[u]);
  console.log(`New to scrape: ${toScrape.length}`);

  const jobs = [];
  for (let i = 0; i < toScrape.length; i++) {
    const url = toScrape[i];
    try {
      const job = await extractJob(page, url);
      jobs.push(job);
      seen[url] = todayKE;
      console.log(`[${i + 1}/${toScrape.length}] ${job.title}`);
      await sleep(2500);
    } catch (e) {
      console.log(`FAILED ${url}: ${e.message}`);
    }
  }
  await browser.close();

  fs.writeFileSync(seenPath, JSON.stringify(seen, null, 2));
  fs.writeFileSync(path.join(outDir, 'jobs.json'), JSON.stringify(jobs, null, 2));

  const forAI = jobs.map((j, i) => {
    return `===== JOB ${i + 1} =====\nOriginal Source: ${j.url}\n\n${j.raw}\n`;
  }).join('\n\n');

  fs.writeFileSync(path.join(outDir, 'for_meta_ai.txt'), forAI);
  console.log(`Done. Open: scraped/${todayKE}/for_meta_ai.txt`);
})();