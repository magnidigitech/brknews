import { performance } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { launchBrowser, toSlashDate } from '../src/adapters/utils.js';
import { runLayeredOcrOnImage } from '../src/ocr.js';
import { matchRegions } from '../src/matcher.js';

const execFileAsync = promisify(execFile);
const ISSUE_DATE = '2026-11-29';
const SLASH_DATE = toSlashDate(ISSUE_DATE);

async function timeEenadu(sampleLimit = 3) {
  const t0 = performance.now();
  const apiUrl = `https://epaper.eenadu.net/Home/GetAllpages?editionid=10&editiondate=${encodeURIComponent(SLASH_DATE)}&IsMag=0`;
  const pages = await fetch(apiUrl).then((r) => r.json());
  const discoveryMs = performance.now() - t0;

  const pageStats = [];
  for (const p of pages.slice(0, sampleLimit)) {
    const pStart = performance.now();
    const jpgUrl = p.XHighResolution;
    const pngUrl = jpgUrl.replace(/_hr\.jpg$/i, '_hr.png');

    const dlStart = performance.now();
    const [pngRes, jpgRes] = await Promise.all([fetch(pngUrl), fetch(jpgUrl)]);
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    const jpgBuf = Buffer.from(await jpgRes.arrayBuffer());
    const tmpPng = `data/cache/bench_e_${p.PageId}.png`;
    const tmpJpg = `data/cache/bench_e_${p.PageId}.jpg`;
    await fs.writeFile(tmpPng, pngBuf);
    await fs.writeFile(tmpJpg, jpgBuf);
    const dlMs = performance.now() - dlStart;

    const ocrStart = performance.now();
    const pngOcr = await runLayeredOcrOnImage(tmpPng);
    const { stdout: jpgTxt } = await execFileAsync('tesseract', [tmpJpg, 'stdout', '-l', 'tel+eng', '--psm', '3'], {
      env: { ...process.env, TESSDATA_PREFIX: '/opt/homebrew/share/tessdata' },
    });
    const ocrMs = performance.now() - ocrStart;

    const matchStart = performance.now();
    matchRegions([...pngOcr.regions, { regionId: 'jpg', text: jpgTxt }]);
    const matchMs = performance.now() - matchStart;

    await fs.rm(tmpPng, { force: true });
    await fs.rm(tmpJpg, { force: true });

    pageStats.push({
      pageId: p.PageId,
      totalMs: Math.round(performance.now() - pStart),
      dlMs: Math.round(dlMs),
      ocrMs: Math.round(ocrMs),
      matchMs: Math.round(matchMs),
    });
  }
  return { discoveryMs: Math.round(discoveryMs), totalPagesInEdition: pages.length, pageStats };
}

async function timeAJ(sampleLimit = 3) {
  const t0 = performance.now();
  const apiUrl = `https://epaper.andhrajyothy.com/Home/GetAllSupplement?edid=1&EditionDate=${encodeURIComponent(SLASH_DATE)}`;
  const supps = await fetch(apiUrl).then((r) => r.json());
  const apiMs = performance.now() - t0;

  const navStart = performance.now();
  const browser = await launchBrowser();
  const discovered = [];
  for (const s of supps) {
    for (const p of s.PagesList || []) {
      if (String(p.EditionDate).trim() === SLASH_DATE) discovered.push(p);
    }
  }
  const page = await browser.newPage();
  await page.goto(`https://epaper.andhrajyothy.com/Guntur_Main?eid=1&edate=${SLASH_DATE}&device=desktop&view=3`, {
    waitUntil: 'domcontentloaded',
    timeout: 40000,
  });
  await page.waitForFunction(() => document.querySelectorAll('select#ddl_Pages option').length > 0, { timeout: 20000 });
  const navMs = performance.now() - navStart;

  const pageStats = [];
  for (let i = 0; i < Math.min(sampleLimit, discovered.length); i++) {
    const p = discovered[i];
    const pStart = performance.now();
    const resolveStart = performance.now();
    if (i > 0) {
      const prevSrc = await page.evaluate(() => document.querySelector('#imgmain1')?.getAttribute('src') || '');
      await page.evaluate((pgid) => {
        const ddl = document.querySelector('select#ddl_Pages');
        ddl.value = pgid;
        ddl.dispatchEvent(new Event('change', { bubbles: true }));
        if (window.jQuery) window.jQuery(ddl).trigger('change');
      }, String(p.PageId));
      await page.waitForFunction(
        (oldSrc) => {
          const s = document.querySelector('#imgmain1')?.getAttribute('src') || '';
          return s && s !== oldSrc && s.includes('_hr.');
        },
        prevSrc,
        { timeout: 5000 }
      ).catch(() => {});
    }
    const jpgUrl = await page.evaluate(() => document.querySelector('#imgmain1')?.getAttribute('src') || '');
    const pngUrl = jpgUrl.replace(/_hr\.jpg$/i, '_hr.png');
    const resolveMs = performance.now() - resolveStart;

    const dlStart = performance.now();
    const [pngRes, jpgRes] = await Promise.all([fetch(pngUrl), fetch(jpgUrl)]);
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    const jpgBuf = Buffer.from(await jpgRes.arrayBuffer());
    const tmpPng = `data/cache/bench_aj_${p.PageId}.png`;
    const tmpJpg = `data/cache/bench_aj_${p.PageId}.jpg`;
    await fs.writeFile(tmpPng, pngBuf);
    await fs.writeFile(tmpJpg, jpgBuf);
    const dlMs = performance.now() - dlStart;

    const ocrStart = performance.now();
    await runLayeredOcrOnImage(tmpPng);
    await execFileAsync('tesseract', [tmpJpg, 'stdout', '-l', 'tel+eng', '--psm', '3'], {
      env: { ...process.env, TESSDATA_PREFIX: '/opt/homebrew/share/tessdata' },
    });
    const ocrMs = performance.now() - ocrStart;

    await fs.rm(tmpPng, { force: true });
    await fs.rm(tmpJpg, { force: true });

    pageStats.push({
      pageId: p.PageId,
      totalMs: Math.round(performance.now() - pStart),
      resolveMs: Math.round(resolveMs),
      dlMs: Math.round(dlMs),
      ocrMs: Math.round(ocrMs),
    });
  }
  await browser.close();
  return { apiMs: Math.round(apiMs), navMs: Math.round(navMs), totalPagesInEdition: discovered.length, pageStats };
}

console.log('Eenadu baseline (3-page sample):', JSON.stringify(await timeEenadu(3), null, 2));
console.log('AJ baseline (3-page sample):', JSON.stringify(await timeAJ(3), null, 2));
