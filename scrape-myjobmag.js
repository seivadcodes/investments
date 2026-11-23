// scrape-myjobmag.js - run: node scrape-myjobmag.js --pages 3 --limit 0 --delay 2500
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

// === CLI options ===
function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}
const MAX_PAGES = parseInt(getArg('--pages', '3'), 10);
const LIMIT = parseInt(getArg('--limit', '0'), 10); // 0 = no limit, useful for quick tests: --limit 5
const DELAY_MS = parseInt(getArg('--delay', '2500'), 10);

const TODAY_URL = 'https://www.myjobmag.co.ke/jobs-by-date/today';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const todayKE = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

// === Timing helpers ===
const SCRIPT_START = Date.now();
const LIST_START = { value: 0 };
const SCRAPE_START = { value: 0 };

function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${(ms / 1000).toFixed(1)}s`;
}
function elapsed() {
  return formatDuration(Date.now() - SCRIPT_START);
}
function log(msg) {
  console.log(`[${elapsed()}] ${msg}`);
}

async function getJobLinks(page) {
  return await page.$$eval('a', (links) => {
    const urls = links.map(a => a.href).filter(Boolean);
    const detail = [...new Set(urls)].filter(u =>
      u.includes('myjobmag.co.ke/job/') &&
      !u.includes('/jobs-by-') &&
      !u.includes('/jobs-in-')
    );
    if (detail.length > 0) return detail;
    return [...new Set(urls)].filter(u => u.includes('/job'));
  });
}

async function extractJob(page, url, retries = 2) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1200);
      return await page.evaluate((url) => {
        const text = (sel) => document.querySelector(sel)?.innerText?.trim() || '';
        const title = text('h1') || document.title.replace(' | MyJobMag', '');
        const descEl = document.querySelector('.job-description, #job-description, .job-details, article, main');
        let raw = descEl ? descEl.innerText : document.body.innerText;
        raw = raw.split(/Similar Jobs|Related Jobs|Subscribe to Job Alert/i)[0].trim();
        return { title, url, raw };
      }, url);
    } catch (e) {
      if (attempt === retries) throw e;
      log(`Retry ${attempt}/${retries} for ${url}: ${e.message}`);
      await sleep(2000);
    }
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const jobs = [];
  const stats = { attempted: 0, succeeded: 0, failed: 0, skippedSeen: 0 };
  let outDir = '';
  let seenPath = '';
  let seen = {};

  // Save progress even if it crashes or you stop it with Ctrl+C
  const saveProgress = (isFinal = false) => {
    if (!outDir) return;
    try {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(seenPath, JSON.stringify(seen, null, 2));
      fs.writeFileSync(path.join(outDir, 'jobs.json'), JSON.stringify(jobs, null, 2));
      if (isFinal) log(`Progress saved to ${outDir}`);
    } catch (e) {
      console.log('Save failed:', e.message);
    }
  };
  process.on('SIGINT', () => { saveProgress(true); process.exit(0); });

  try {
    log(`Starting... Today is ${todayKE} in Nairobi`);
    const page = await browser.newPage({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      viewport: { width: 1280, height: 900 }
    });

    // === Phase 1: Collect links ===
    LIST_START.value = Date.now();
    let allLinks = [];
    for (let p = 1; p <= MAX_PAGES; p++) {
      const pageStart = Date.now();
      const url = p === 1 ? TODAY_URL : `${TODAY_URL}?page=${p}`;
      log(`Opening list page ${p}: ${url}`);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1500);
      const links = await getJobLinks(page);
      log(`Found ${links.length} links on page ${p} in ${formatDuration(Date.now() - pageStart)}`);
      if (links.length > 0) console.log('Example:', links[0]);
      const newLinks = links.filter(l => !allLinks.includes(l));
      if (newLinks.length === 0) break;
      allLinks.push(...newLinks);
    }
    const listDuration = Date.now() - LIST_START.value;
    log(`Total unique jobs: ${allLinks.length} | Listing phase took ${formatDuration(listDuration)}`);

    outDir = path.join(__dirname, 'scraped', todayKE);
    fs.mkdirSync(outDir, { recursive: true });
    seenPath = path.join(__dirname, 'scraped', 'seen.json');
    try {
      seen = fs.existsSync(seenPath) ? JSON.parse(fs.readFileSync(seenPath, 'utf8')) : {};
    } catch {
      log('seen.json was corrupted, starting fresh');
      seen = {};
    }

    let toScrape = allLinks.filter(u => !seen[u]);
    stats.skippedSeen = allLinks.length - toScrape.length;
    if (LIMIT > 0) toScrape = toScrape.slice(0, LIMIT);
    log(`New to scrape: ${toScrape.length} (skipped ${stats.skippedSeen} already seen)`);

    // === Phase 2: Scrape each job ===
    SCRAPE_START.value = Date.now();
    for (let i = 0; i < toScrape.length; i++) {
      const url = toScrape[i];
      const jobStart = Date.now();
      stats.attempted++;
      try {
        const job = await extractJob(page, url);
        const jobDuration = Date.now() - jobStart;
        jobs.push({ ...job, scrapedAt: new Date().toISOString(), scrapeDurationMs: jobDuration });
        seen[url] = todayKE;
        stats.succeeded++;

        // ETA math
        const avgMs = (Date.now() - SCRAPE_START.value) / (i + 1);
        const remaining = toScrape.length - (i + 1);
        const eta = formatDuration(avgMs * remaining);
        log(`[${i + 1}/${toScrape.length}] ${job.title} | took ${formatDuration(jobDuration)} | avg ${formatDuration(avgMs)} | ETA ${eta}`);

        if (jobs.length % 10 === 0) saveProgress();
        await sleep(DELAY_MS);
      } catch (e) {
        stats.failed++;
        log(`FAILED ${url}: ${e.message} | took ${formatDuration(Date.now() - jobStart)}`);
      }
    }
    const scrapeDuration = Date.now() - SCRAPE_START.value;

    // === Final summary ===
    const totalDuration = Date.now() - SCRIPT_START;
    const summary = {
      dateKE: todayKE,
      startedAt: new Date(SCRIPT_START).toISOString(),
      finishedAt: new Date().toISOString(),
      totalDurationMs: totalDuration,
      totalDurationHuman: formatDuration(totalDuration),
      listPhaseMs: listDuration,
      listPhaseHuman: formatDuration(listDuration),
      scrapePhaseMs: scrapeDuration,
      scrapePhaseHuman: formatDuration(scrapeDuration),
      avgPerJobMs: stats.succeeded ? Math.round(scrapeDuration / stats.succeeded) : 0,
      ...stats,
      delayMs: DELAY_MS,
      maxPages: MAX_PAGES,
    };

    saveProgress(true);
    fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

    const forAI = jobs.map((j, i) => {
      return `===== JOB ${i + 1} =====\nOriginal Source: ${j.url}\n\n${j.raw}\n`;
    }).join('\n\n');
    const header = `MyJobMag scrape for ${todayKE}\nTotal time: ${formatDuration(totalDuration)} | Jobs scraped: ${jobs.length} | Failed: ${stats.failed}\n\n`;
    fs.writeFileSync(path.join(outDir, 'for_meta_ai.txt'), header + forAI);

    console.log('\n===== SCRAPE SUMMARY =====');
    console.log(`Total time: ${formatDuration(totalDuration)}`);
    console.log(`Listing: ${formatDuration(listDuration)} | Scraping: ${formatDuration(scrapeDuration)}`);
    console.log(`Attempted: ${stats.attempted} | Succeeded: ${stats.succeeded} | Failed: ${stats.failed} | Skipped (seen): ${stats.skippedSeen}`);
    if (stats.succeeded) console.log(`Average per job: ${formatDuration(scrapeDuration / stats.succeeded)}`);
    console.log(`Done. Open: scraped/${todayKE}/for_meta_ai.txt`);
    console.log(`Summary saved to: scraped/${todayKE}/summary.json`);
  } catch (e) {
    log(`Fatal error after ${elapsed()}: ${e.message}`);
    saveProgress(true);
  } finally {
    await browser.close();
    log(`Browser closed. Total runtime: ${elapsed()}`);
  }
})();