import fs from 'node:fs';
import path from 'node:path';
import { toSlashDate, withRetries, getSharedBrowser } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'ABN Andhra Jyothy';
const EDITION_ID = '1';
const DEFAULT_EDITION = 'Guntur';

function buildPageUrl(editionSlug, editionId, slashDate, pageId, canonicalUrl = null) {
  if (canonicalUrl && /^https?:\/\//i.test(canonicalUrl)) {
    return canonicalUrl;
  }
  const slug = editionSlug || 'Guntur_Main';
  const eid = editionId || EDITION_ID;
  return `https://epaper.andhrajyothy.com/${slug}?eid=${eid}&edate=${slashDate}&pgid=${pageId}&device=desktop&view=3`;
}

/**
 * Discover all pages across Guntur Main & District supplements,
 * verify date & edition, and resolve full-size _hr.jpg URLs via Playwright reader.
 */
async function discoverPagesWithImages(isoDate, editionId = EDITION_ID, editionSlug = 'Guntur_Main') {
  const slashDate = toSlashDate(isoDate);
  const apiUrl = `https://epaper.andhrajyothy.com/Home/GetAllSupplement?edid=${editionId}&EditionDate=${encodeURIComponent(slashDate)}`;

  const supplements = await withRetries(
    async () => {
      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) throw new Error('Empty supplement list');
      return data;
    },
    { maxAttempts: 3, label: 'AJ GetAllSupplement' }
  );

  const discovered = [];
  for (const supp of supplements) {
    for (const p of supp.PagesList || []) {
      if (String(p.EditionDate).trim() === slashDate) {
        const pageEditionId = String(p.EditionID || supp.EditionID || EDITION_ID);
        discovered.push({
          pageId: String(p.PageId),
          pageLabel: `${p.PageNo}: Page`,
          edition: p.EditionSlug || DEFAULT_EDITION,
          editionId: pageEditionId,
          pageUrl: buildPageUrl(p.EditionSlug, pageEditionId, slashDate, p.PageId, p.Url),
          mrImageUrl: p.MrImageUrl || null,
          hrImageUrl: null,
        });
      }
    }
  }

  if (discovered.length === 0) {
    throw new Error(`No verified pages for AJ eid=${EDITION_ID} date=${slashDate}`);
  }

  // Skip Playwright resolution if every page already has a cached local image
  const allCachedLocally = discovered.every((item) => {
    const pPng = path.join('data', 'cache', 'andhrajyothy', isoDate, `${item.pageId}.png`);
    const pJpg = path.join('data', 'cache', 'andhrajyothy', isoDate, `${item.pageId}.jpg`);
    return fs.existsSync(pPng) || fs.existsSync(pJpg);
  });
  if (allCachedLocally) {
    return { pages: discovered, readerDate: slashDate };
  }

  // Reuse shared browser to resolve decrypted #imgmain1 _hr.jpg URLs
  const browser = await getSharedBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const startUrl = `https://epaper.andhrajyothy.com/${editionSlug}?eid=${editionId}&edate=${slashDate}&device=desktop&view=3`;
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 40000 });
    await page.waitForFunction(
      () => document.querySelectorAll('select#ddl_Pages option').length > 0,
      { timeout: 20000 }
    );

    // Verify reader date matches requested date
    const readerDate = await page.evaluate(() => {
      const sel = document.querySelector('#issueDates');
      return sel?.value || sel?.options?.[sel.selectedIndex]?.textContent?.trim() || '';
    });

    for (let i = 0; i < discovered.length; i++) {
      const item = discovered[i];
      try {
        const prevSrc = await page.evaluate(
          () => document.querySelector('#imgmain1')?.getAttribute('src') || ''
        );
        if (i > 0) {
          await page.evaluate((pgid) => {
            const ddl = document.querySelector('select#ddl_Pages');
            if (ddl && ddl.value !== pgid) {
              ddl.value = pgid;
              ddl.dispatchEvent(new Event('change', { bubbles: true }));
              if (window.jQuery) window.jQuery(ddl).trigger('change');
            }
          }, item.pageId);

          await page
            .waitForFunction(
              (oldSrc) => {
                const s = document.querySelector('#imgmain1')?.getAttribute('src') || '';
                return s && s !== oldSrc && s.includes('_hr.');
              },
              prevSrc,
              { timeout: 5000 }
            )
            .catch(() => {});
        }

        const src = await page.evaluate(() => document.querySelector('#imgmain1')?.getAttribute('src') || '');
        if (src && src.includes('_hr.')) {
          item.hrImageUrl = src;
        }
      } catch {
        // Fallback to mrImageUrl if _hr resolution fails for a specific page
      }
    }

    // Deduplicate _hr URLs if any page change didn't update #imgmain1 in time
    const seenHr = new Set();
    for (const item of discovered) {
      if (item.hrImageUrl && seenHr.has(item.hrImageUrl)) {
        item.hrImageUrl = null;
      } else if (item.hrImageUrl) {
        seenHr.add(item.hrImageUrl);
      }
    }

    return { pages: discovered, readerDate };
  } finally {
    await context.close();
  }
}

async function fetchStoriesOnPage(pageId) {
  try {
    const res = await fetch(
      `https://epaper.andhrajyothy.com/Home/getStoriesOnPage?pageid=${encodeURIComponent(pageId)}`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export async function scanAndhraJyothy(isoDate, { onPageResult, onEvent, bypassCache = false, editionId = EDITION_ID, editionSlug = 'Guntur_Main', editionName = 'Guntur (Main & District)' } = {}) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  let result;
  try {
    result = await discoverPagesWithImages(isoDate, editionId, editionSlug);
  } catch (err) {
    onEvent?.({
      type: 'source_done',
      publisher: PUBLISHER,
      edition: editionName,
      status: 'unavailable',
      message: `ABN Andhra Jyothy (${editionName}) unavailable for ${isoDate}: ${err.message}`,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
    });
    return {
      publisher: PUBLISHER,
      edition: editionName,
      status: 'unavailable',
      message: `ABN Andhra Jyothy (${editionName}) unavailable for ${isoDate}: ${err.message}`,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
      pageIds: [],
      sampleUrl: null,
    };
  }

  const { pages } = result;
  onEvent?.({
    type: 'discovered',
    publisher: PUBLISHER,
    edition: editionName,
    pagesDiscovered: pages.length,
  });

  // Track position within each supplement (Guntur_Main, Guntur_District) separately
  const suppTotals = {};
  for (const p of pages) {
    suppTotals[p.edition] = (suppTotals[p.edition] || 0) + 1;
  }
  const suppSeen = {};

  let pagesScanned = 0;
  let pagesFailed = 0;

  await mapWithPool(pages, 4, async (p) => {
    suppSeen[p.edition] = (suppSeen[p.edition] || 0) + 1;
    const pageIndex = suppSeen[p.edition];
    const totalInEdition = suppTotals[p.edition];

    onEvent?.({
      type: 'page_start',
      publisher: PUBLISHER,
      edition: p.edition,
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

      const stories = await fetchStoriesOnPage(p.pageId);
      if (stories.length > 0) {
        for (let idx = 0; idx < stories.length; idx++) {
          const s = stories[idx];
          const txt = [s.HeadLine, s.Title, s.Story, s.Description].filter(Boolean).join('\n');
          if (txt.trim()) {
            combinedText += txt + '\n';
            sourceKind = 'article_text';
            regions.push({
              regionId: `article_${idx + 1}`,
              text: txt,
              headline: s.HeadLine || s.Title || null,
              articleUrl: s.StoryUrl || s.Url || null,
            });
          }
        }
      }

      const imageUrl = p.hrImageUrl || p.mrImageUrl;
      const pngCachePath = path.join('data', 'cache', 'andhrajyothy', isoDate, `${p.pageId}.png`);
      const jpgCachePath = path.join('data', 'cache', 'andhrajyothy', isoDate, `${p.pageId}.jpg`);
      const pngUrl = imageUrl && /_hr\.jpg$/i.test(imageUrl)
        ? imageUrl.replace(/_hr\.jpg$/i, '_hr.png')
        : null;

      let pngChars = 0;
      if (pngUrl || fs.existsSync(pngCachePath)) {
        try {
          const pngOcr = await withRetries(
            async () => {
              onEvent?.({
                type: 'page_ocr',
                publisher: PUBLISHER,
                edition: p.edition,
                pageIndex,
                totalInEdition,
                pageId: p.pageId,
                pageLabel: p.pageLabel,
              });
              return downloadAndOcrImage(pngUrl, pngCachePath, p.pageUrl, { layered: true, bypassCache });
            },
            { maxAttempts: 2, label: `AJ PNG OCR page ${p.pageId}` }
          );
          pngChars = pngOcr.text.trim().length;
          combinedText += pngOcr.text + '\n';
          if (pngOcr.regions) regions.push(...pngOcr.regions);
        } catch {
          // Some archive/ad pages may not have a separate _hr.png text overlay
        }
      }

      // Only OCR _hr.jpg if _hr.png was absent or sparse (< 1500 chars)
      if (pngChars < 1500 && (imageUrl || fs.existsSync(jpgCachePath))) {
        const ocr = await withRetries(
          async () => {
            onEvent?.({
              type: 'page_ocr',
              publisher: PUBLISHER,
              edition: p.edition,
              pageIndex,
              totalInEdition,
              pageId: p.pageId,
              pageLabel: p.pageLabel,
            });
            return downloadAndOcrImage(imageUrl, jpgCachePath, p.pageUrl, { layered: pngChars === 0, bypassCache });
          },
          {
            maxAttempts: 3,
            label: `AJ OCR page ${p.pageId}`,
            onRetry: (attempt, maxAttempts) => {
              onEvent?.({
                type: 'page_retry',
                publisher: PUBLISHER,
                edition: p.edition,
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

      if (combinedText.trim().length === 0) {
        throw new Error('Unreadable page: 0 OCR characters and no publisher text');
      }

      pagesScanned++;
      onEvent?.({
        type: 'page_done',
        publisher: PUBLISHER,
        edition: p.edition,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
      });
      await onPageResult?.({
        publisher: PUBLISHER,
        edition: p.edition,
        issueDate: isoDate,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        pageUrl: p.pageUrl,
        imageUrl,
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
        edition: p.edition,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        error: err.message,
      });
      await onPageResult?.({
        publisher: PUBLISHER,
        edition: p.edition,
        issueDate: isoDate,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        pageUrl: p.pageUrl,
        imageUrl: p.hrImageUrl || p.mrImageUrl,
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
    edition: 'Guntur (Main & District)',
    status,
    message,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
  });

  return {
    publisher: PUBLISHER,
    edition: 'Guntur (Main & District)',
    status,
    message,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
    pageIds: pages.map((p) => ({ pageId: p.pageId, pageLabel: p.pageLabel, edition: p.edition })),
    sampleUrl: pages[0]?.pageUrl || null,
  };
}
