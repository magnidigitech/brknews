import { performance } from 'node:perf_hooks';
import { db, getMentions } from '../src/db.js';
import { scanEenadu } from '../src/adapters/eenadu.js';
import { scanAndhraJyothy } from '../src/adapters/andhrajyothy.js';
import { closeSharedBrowser } from '../src/adapters/utils.js';

const ISSUE_DATE = '2026-11-29';

async function timedRun(label) {
  const tEenadu = performance.now();
  const eRes = await scanEenadu(ISSUE_DATE);
  const eenaduMs = performance.now() - tEenadu;

  const tAJ = performance.now();
  const ajRes = await scanAndhraJyothy(ISSUE_DATE);
  const ajMs = performance.now() - tAJ;

  console.log(`\n=== ${label} ===`);
  console.log(`Eenadu: ${eRes.pagesScanned}/${eRes.pagesDiscovered} pages in ${(eenaduMs / 1000).toFixed(2)}s (avg ${(eenaduMs / eRes.pagesScanned / 1000).toFixed(2)}s/page)`);
  console.log(`ABN Andhra Jyothy: ${ajRes.pagesScanned}/${ajRes.pagesDiscovered} pages in ${(ajMs / 1000).toFixed(2)}s (avg ${(ajMs / ajRes.pagesScanned / 1000).toFixed(2)}s/page)`);
  const totalPages = eRes.pagesScanned + ajRes.pagesScanned;
  const totalMs = eenaduMs + ajMs;
  console.log(`Combined: ${totalPages} pages in ${(totalMs / 1000).toFixed(2)}s (avg ${(totalMs / totalPages / 1000).toFixed(2)}s/page)`);
}

// 1. Fresh scan (clear ocr_cache first so Tesseract actually runs on every page)
db.exec('DELETE FROM ocr_cache;');
await timedRun('AFTER (FRESH OCR, 4-WORKER POOL)');

// 2. Repeat scan (hits ocr_cache + local file cache)
await timedRun('AFTER (REPEAT SCAN, HASH CACHE)');

await closeSharedBrowser();
