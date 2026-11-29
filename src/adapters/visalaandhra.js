import fs from 'node:fs';
import path from 'node:path';
import { toSlashDate, withRetries, getSharedBrowser } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Visalaandhra';
const DEFAULT_EDITION_ID = '12';
const DEFAULT_EDITION_SLUG = 'Guntur';
const DEFAULT_EDITION_NAME = 'Guntur';

function buildPageUrl(editionSlug, editionId, slashDate, pageId, canonicalUrl = null) {
  if (canonicalUrl && /^https?:\/\//i.test(canonicalUrl)) {
    return canonicalUrl;
  }
  const slug = editionSlug || DEFAULT_EDITION_SLUG;
  const eid = editionId || DEFAULT_EDITION_ID;
  return `https://epaper.visalaandhra.com/${slug}?eid=${eid}&edate=${slashDate}&pgid=${pageId}&device=desktop&view=3`;
}

/**
 * Discover all pages for Visalaandhra edition via Playwright reader, verify date, and resolve full-size #imgmain1 URLs.
 */
async function discoverPagesWithImages(isoDate, editionId = DEFAULT_EDITION_ID, editionSlug = DEFAULT_EDITION_SLUG) {
  const slashDate = toSlashDate(isoDate);
  const browser = await getSharedBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const startUrl = `https://epaper.visalaandhra.com/${editionSlug}?eid=${editionId}&edate=${slashDate}&device=desktop&view=3`;
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 40000 });
    await page.waitForFunction(
      () =>
        document.querySelectorAll('select#ddl_Pages option').length > 0 &&
        (document.querySelector('#imgmain1')?.getAttribute('src') || '').startsWith('http'),
      { timeout: 25000 }
    );

    const { readerDate, options } = await page.evaluate(() => {
      const sel = document.querySelector('#issueDates');
      const rDate = sel?.value || sel?.options?.[sel.selectedIndex]?.textContent?.trim() || '';
      const opts = [...document.querySelectorAll('select#ddl_Pages option')].map((o, idx) => ({
        pageId: String(o.value),
        text: (o.textContent || '').trim(),
        pageNum: idx + 1,
      }));
      return { readerDate: rDate, options: opts };
    });

    if (readerDate && readerDate !== slashDate) {
      throw new Error(`Displayed reader date "${readerDate}" does not match requested "${slashDate}"`);
    }

    const discovered = options
      .filter((o) => o.pageId)
      .map((o) => {
        const pageNo = o.text.match(/\d+/)?.[0] || String(o.pageNum);
        return {
          pageId: o.pageId,
          pageLabel: `${pageNo}: Page`,
          edition: editionSlug.replace(/_/g, ' '),
          editionId: String(editionId),
          pageUrl: buildPageUrl(editionSlug, editionId, slashDate, o.pageId),
          mrImageUrl: null,
          hrImageUrl: null,
        };
      });

    if (discovered.length === 0) {
      throw new Error(`No verified pages for Visalaandhra eid=${editionId} date=${slashDate}`);
    }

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
                return s && s !== oldSrc && s.startsWith('http');
              },
              prevSrc,
              { timeout: 6000 }
            )
            .catch(() => {});
        }

        const src = await page.evaluate(() => document.querySelector('#imgmain1')?.getAttribute('src') || '');
        if (src && src.startsWith('http')) {
          item.hrImageUrl = src;
        }
      } catch {
        // Ignore single page image failure
      }
    }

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
      `https://epaper.visalaandhra.com/Home/getStoriesOnPage?pageid=${encodeURIComponent(pageId)}`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export async function scanVisalaandhra(
  isoDate,
  {
    onPageResult,
    onEvent,
    bypassCache = false,
    editionId = DEFAULT_EDITION_ID,
    editionSlug = DEFAULT_EDITION_SLUG,
    editionName = DEFAULT_EDITION_NAME,
  } = {}
) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  let result;
  try {
    result = await discoverPagesWithImages(isoDate, editionId, editionSlug);
  } catch (err) {
    const msg = `Visalaandhra (${editionName}) unavailable for ${isoDate}: ${err.message}`;
    onEvent?.({
      type: 'source_done',
      publisher: PUBLISHER,
      edition: editionName,
      status: 'unavailable',
      message: msg,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
    });
    return {
      publisher: PUBLISHER,
      edition: editionName,
      status: 'unavailable',
      message: msg,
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

  let pagesScanned = 0;
  let pagesFailed = 0;

  await mapWithPool(pages, 4, async (p, idx) => {
    const pageIndex = idx + 1;
    const totalInEdition = pages.length;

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
      const regions = [];

      const stories = await fetchStoriesOnPage(p.pageId);
      if (stories.length > 0) {
        for (let sIdx = 0; sIdx < stories.length; sIdx++) {
          const s = stories[sIdx];
          const txt = [s.HeadLine, s.Title, s.Story, s.Description].filter(Boolean).join('\n');
          if (txt.trim()) {
            combinedText += txt + '\n';
            sourceKind = 'article_text';
            regions.push({
              regionId: `article_${sIdx + 1}`,
              text: txt,
              headline: s.HeadLine || s.Title || null,
              articleUrl: s.StoryUrl || s.Url || null,
            });
          }
        }
      }

      const imageUrl = p.hrImageUrl || p.mrImageUrl;
      const jpgCachePath = path.join('data', 'cache', 'visalaandhra', isoDate, `${p.pageId}.jpg`);

      if (imageUrl || fs.existsSync(jpgCachePath)) {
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
            return downloadAndOcrImage(imageUrl, jpgCachePath, p.pageUrl, { layered: true, bypassCache });
          },
          {
            maxAttempts: 2,
            label: `Visalaandhra OCR page ${p.pageId}`,
            onRetry: () => {
              onEvent?.({
                type: 'page_retry',
                publisher: PUBLISHER,
                edition: p.edition,
                pageIndex,
                totalInEdition,
                pageId: p.pageId,
                pageLabel: p.pageLabel,
              });
            },
          }
        );
        combinedText += ocr.text + '\n';
        if (ocr.regions) regions.push(...ocr.regions);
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
        articleUrl: null,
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
        articleUrl: null,
        status: 'failed',
        text: '',
        regions: [],
        sourceKind: 'failed',
        error: err.message,
      });
    }
  });

  const status = pagesFailed === pages.length ? 'failed' : pagesFailed > 0 ? 'partial' : 'ok';
  onEvent?.({
    type: 'source_done',
    publisher: PUBLISHER,
    edition: editionName,
    status,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
  });

  return {
    publisher: PUBLISHER,
    edition: editionName,
    status,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
    pageIds: pages.map((p) => p.pageId),
    sampleUrl: pages[0]?.pageUrl || null,
  };
}
