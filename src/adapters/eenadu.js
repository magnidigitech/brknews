import path from 'node:path';
import { toSlashDate, withRetries, getSharedBrowser } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Eenadu';
const EDITION_ID = '10';
const DEFAULT_EDITION = 'AMARAVATI GUNTUR';

function buildPageUrl(slashDate, pageId, editionId = EDITION_ID) {
  return `https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${editionId}&pid=${pageId}`;
}

async function fetchGetAllPagesViaBrowser(slashDate, editionId, apiUrl) {
  const browser = await getSharedBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.goto(`https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${editionId}`, {
      waitUntil: 'domcontentloaded',
      timeout: 35000,
    });
    await page.waitForTimeout(1500);
    const data = await page.evaluate(async (url) => {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) throw new Error(`Browser fetch HTTP ${r.status}`);
      return r.json();
    }, apiUrl);
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error('Empty page list returned via browser');
    }
    return data;
  } finally {
    await context.close();
  }
}

/**
 * Discover pages for an Eenadu edition and verify date & edition.
 */
async function discoverPages(isoDate, editionId = EDITION_ID, defaultEditionName = DEFAULT_EDITION) {
  const slashDate = toSlashDate(isoDate);
  const apiUrl = `https://epaper.eenadu.net/Home/GetAllpages?editionid=${editionId}&editiondate=${encodeURIComponent(slashDate)}&IsMag=0`;

  let pages;
  try {
    pages = await withRetries(
      async () => {
        const res = await fetch(apiUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            Accept: 'application/json, text/javascript, */*; q=0.01',
            Referer: `https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${editionId}`,
          },
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data) || data.length === 0) {
          throw new Error('Empty page list returned');
        }
        return data;
      },
      { maxAttempts: 2, label: 'Eenadu GetAllpages' }
    );
  } catch (err) {
    if (/HTTP 403/i.test(err.message)) {
      pages = await fetchGetAllPagesViaBrowser(slashDate, editionId, apiUrl);
    } else {
      throw err;
    }
  }

  // Verify requested date & edition in the returned payload
  const verified = pages.filter(
    (p) => String(p.EditionID) === String(editionId) && String(p.EditionDate).trim() === slashDate
  );
  if (verified.length === 0) {
    throw new Error(
      `Date/edition mismatch in Eenadu reader: expected eid=${editionId} date=${slashDate}, got eid=${pages[0]?.EditionID} date=${pages[0]?.EditionDate}`
    );
  }

  return verified.map((p) => ({
    pageId: String(p.PageId),
    pageLabel: `${p.PageNo}: Page`,
    edition: p.EditionName || defaultEditionName,
    pageUrl: buildPageUrl(slashDate, p.PageId, editionId),
    imageUrl: p.XHighResolution || p.HighResolution,
    contentDetails: Array.isArray(p.contentdetails) ? p.contentdetails : [],
  }));
}

/**
 * Fallback discovery via Playwright if JSON API format ever changes.
 */
async function discoverPagesBrowserFallback(isoDate, editionId = EDITION_ID, defaultEditionName = DEFAULT_EDITION) {
  const slashDate = toSlashDate(isoDate);
  const url = `https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${editionId}`;
  const browser = await getSharedBrowser();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForFunction(
      () => document.querySelectorAll('select#myPageList option').length > 0,
      { timeout: 15000 }
    );
    const options = await page.evaluate(() =>
      Array.from(document.querySelectorAll('select#myPageList option')).map((o) => ({
        pageId: o.value,
        pageLabel: o.textContent?.trim() || '',
      }))
    );
    return options.map((o) => ({
      ...o,
      edition: defaultEditionName,
      pageUrl: buildPageUrl(slashDate, o.pageId, editionId),
      imageUrl: null,
      contentDetails: [],
    }));
  } finally {
    await context.close();
  }
}

export async function scanEenadu(isoDate, { onPageResult, onEvent, bypassCache = false, editionId = EDITION_ID, editionName = DEFAULT_EDITION } = {}) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  let pages;
  try {
    pages = await discoverPages(isoDate, editionId, editionName);
  } catch (err) {
    // Try browser fallback once before declaring unavailable
    try {
      pages = await discoverPagesBrowserFallback(isoDate, editionId, editionName);
    } catch {
      onEvent?.({
        type: 'source_done',
        publisher: PUBLISHER,
        edition: editionName,
        status: 'unavailable',
        message: `Eenadu (${editionName}) unavailable for ${isoDate}: ${err.message}`,
        pagesDiscovered: 0,
        pagesScanned: 0,
        pagesFailed: 0,
      });
      return {
        publisher: PUBLISHER,
        edition: editionName,
        status: 'unavailable',
        message: `Eenadu (${editionName}) unavailable for ${isoDate}: ${err.message}`,
        pagesDiscovered: 0,
        pagesScanned: 0,
        pagesFailed: 0,
        pageIds: [],
        sampleUrl: null,
      };
    }
  }

  const edition = pages[0]?.edition || editionName;
  onEvent?.({
    type: 'discovered',
    publisher: PUBLISHER,
    edition,
    pagesDiscovered: pages.length,
  });

  let pagesScanned = 0;
  let pagesFailed = 0;

  await mapWithPool(pages, 4, async (p, idx) => {
    const pageIndex = idx + 1;
    const totalInEdition = pages.length;
    onEvent?.({
      type: 'page_start',
      publisher: PUBLISHER,
      edition,
      pageIndex,
      totalInEdition,
      pageId: p.pageId,
      pageLabel: p.pageLabel,
    });

    try {
      let combinedText = '';
      let sourceKind = 'ocr';
      let articleUrl = null;
      const regions = [];

      // Read publisher-provided article text if available
      if (p.contentDetails && p.contentDetails.length > 0) {
        for (let cIdx = 0; cIdx < p.contentDetails.length; cIdx++) {
          const c = p.contentDetails[cIdx];
          const txt = [c.HeadLine, c.Title, c.Story, c.Description].filter(Boolean).join('\n');
          if (txt.trim()) {
            combinedText += txt + '\n';
            sourceKind = 'article_text';
            regions.push({
              regionId: `article_${cIdx + 1}`,
              text: txt,
              headline: c.HeadLine || c.Title || null,
              articleUrl: c.StoryUrl || c.Url || null,
            });
          }
        }
      }

      if (p.imageUrl) {
        const pngUrl = /_hr\.jpg$/i.test(p.imageUrl)
          ? p.imageUrl.replace(/_hr\.jpg$/i, '_hr.png')
          : null;
        let pngChars = 0;
        if (pngUrl) {
          try {
            const pngCachePath = path.join('data', 'cache', 'eenadu', isoDate, `${p.pageId}.png`);
            const pngOcr = await withRetries(
              async () => {
                onEvent?.({
                  type: 'page_ocr',
                  publisher: PUBLISHER,
                  edition,
                  pageIndex,
                  totalInEdition,
                  pageId: p.pageId,
                  pageLabel: p.pageLabel,
                });
                return downloadAndOcrImage(pngUrl, pngCachePath, p.pageUrl, { layered: true, bypassCache });
              },
              { maxAttempts: 2, label: `Eenadu PNG OCR page ${p.pageId}` }
            );
            pngChars = pngOcr.text.trim().length;
            combinedText += pngOcr.text + '\n';
            if (pngOcr.regions) regions.push(...pngOcr.regions);
          } catch {
            // Some pages may not have a separate _hr.png text overlay
          }
        }

        // Only OCR _hr.jpg if _hr.png was absent or sparse (< 1500 chars)
        if (pngChars < 1500) {
          const cachePath = path.join('data', 'cache', 'eenadu', isoDate, `${p.pageId}.jpg`);
          const ocr = await withRetries(
            async () => {
              onEvent?.({
                type: 'page_ocr',
                publisher: PUBLISHER,
                edition,
                pageIndex,
                totalInEdition,
                pageId: p.pageId,
                pageLabel: p.pageLabel,
              });
              return downloadAndOcrImage(p.imageUrl, cachePath, p.pageUrl, { layered: pngChars === 0, bypassCache });
            },
            {
              maxAttempts: 3,
              label: `Eenadu OCR page ${p.pageId}`,
              onRetry: (attempt, maxAttempts) => {
                onEvent?.({
                  type: 'page_retry',
                  publisher: PUBLISHER,
                  edition,
                  pageIndex,
                  totalInEdition,
                  pageId: p.pageId,
                  pageLabel: p.pageLabel,
                  attempt,
                  maxAttempts,
                });
              },
            }
          );
          combinedText += ocr.text;
          if (ocr.regions) regions.push(...ocr.regions);
        }
      }

      if (combinedText.trim().length === 0) {
        throw new Error('Unreadable page: 0 OCR characters and no publisher text');
      }

      pagesScanned++;
      onEvent?.({
        type: 'page_done',
        publisher: PUBLISHER,
        edition,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
      });
      await onPageResult?.({
        publisher: PUBLISHER,
        edition,
        issueDate: isoDate,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        pageUrl: p.pageUrl,
        imageUrl: p.imageUrl,
        articleUrl,
        status: 'ok',
        text: combinedText,
        regions,
        sourceKind,
      });
    } catch (err) {
      pagesFailed++;
      onEvent?.({
        type: 'page_failed',
        publisher: PUBLISHER,
        edition,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        error: err.message,
      });
      await onPageResult?.({
        publisher: PUBLISHER,
        edition,
        issueDate: isoDate,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        pageUrl: p.pageUrl,
        imageUrl: p.imageUrl,
        status: 'failed',
        error: err.message,
      });
    }
  });

  const status =
    pagesFailed === 0 ? 'ok' : pagesScanned > 0 ? 'partial' : 'unavailable';
  const message =
    pagesFailed === 0
      ? `Scanned ${pagesScanned}/${pages.length} pages`
      : `Scanned ${pagesScanned}/${pages.length} pages (${pagesFailed} failed)`;

  onEvent?.({
    type: 'source_done',
    publisher: PUBLISHER,
    edition,
    status,
    message,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
  });

  return {
    publisher: PUBLISHER,
    edition,
    status,
    message,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
    pageIds: pages.map((p) => ({ pageId: p.pageId, pageLabel: p.pageLabel, edition: p.edition })),
    sampleUrl: pages[0]?.pageUrl || null,
  };
}
