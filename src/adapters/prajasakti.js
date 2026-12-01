import path from 'node:path';
import { withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Prajasakti';
const DEFAULT_EDITION_SLUG = 'guntur-57';
const DEFAULT_EDITION_NAME = 'Guntur';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function expectedTitleDates(isoDate) {
  const [yyyy, mm, dd] = isoDate.split('-');
  const mon = MONTHS_SHORT[parseInt(mm, 10) - 1] || '';
  return [`${mon} ${dd}, ${yyyy}`, `${mon} ${parseInt(dd, 10)}, ${yyyy}`];
}

async function discoverPages(isoDate, editionSlug = DEFAULT_EDITION_SLUG, editionName = DEFAULT_EDITION_NAME) {
  const url = `https://epaper.prajasakti.com/supplement/${encodeURIComponent(editionSlug)}/${isoDate}?page=1&type=fullview`;
  const html = await withRetries(
    async () => {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    },
    { maxAttempts: 3, label: `Prajasakti ${editionSlug} ${isoDate}` }
  );

  const title = html.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
  const expDates = expectedTitleDates(isoDate);
  if (title && !expDates.some((d) => title.includes(d))) {
    throw new Error(`Displayed issue title "${title}" does not match ${expDates[0]}`);
  }

  const rawUrls = [
    ...html.matchAll(/https:\/\/admin\.prajasakti\.com\/api\/media\/file\/[^"\\]+\.(?:png|jpg|jpeg)/gi),
  ].map((m) => m[0]);

  const uniqueImgs = [];
  const seen = new Set();
  for (const imgUrl of rawUrls) {
    // Skip resized thumbnails if present
    if (/-\d+x\d+\.(?:jpg|jpeg|png)$/i.test(imgUrl)) continue;
    if (!seen.has(imgUrl)) {
      seen.add(imgUrl);
      uniqueImgs.push(imgUrl);
    }
  }

  if (uniqueImgs.length === 0) {
    throw new Error(`No pages found for Prajasakti ${editionSlug} on ${isoDate}`);
  }

  return uniqueImgs.map((imageUrl, idx) => {
    const pageNum = idx + 1;
    return {
      pageId: String(pageNum),
      pageLabel: `${pageNum}: Page`,
      edition: editionName,
      pageUrl: `https://epaper.prajasakti.com/supplement/${encodeURIComponent(editionSlug)}/${isoDate}?page=${pageNum}&type=fullview`,
      imageUrl,
    };
  });
}

export async function scanPrajasakti(
  isoDate,
  {
    onPageResult,
    onEvent,
    bypassCache = false,
    editionSlug = DEFAULT_EDITION_SLUG,
    editionName = DEFAULT_EDITION_NAME,
  } = {}
) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  let pages;
  try {
    pages = await discoverPages(isoDate, editionSlug, editionName);
  } catch (err) {
    const msg = `${PUBLISHER} (${editionName}) unavailable for ${isoDate}: ${err.message}`;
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
      edition: editionName,
      pageIndex,
      totalInEdition,
      pageId: p.pageId,
      pageLabel: p.pageLabel,
    });

    try {
      const ext = p.imageUrl.toLowerCase().endsWith('.png') ? 'png' : 'jpg';
      const cachePath = path.join('data', 'cache', 'prajasakti', isoDate, `${p.pageId}.${ext}`);
      const ocr = await withRetries(
        async () => {
          onEvent?.({
            type: 'page_ocr',
            publisher: PUBLISHER,
            edition: editionName,
            pageIndex,
            totalInEdition,
            pageId: p.pageId,
            pageLabel: p.pageLabel,
          });
          return downloadAndOcrImage(p.imageUrl, cachePath, p.pageUrl, { layered: true, bypassCache });
        },
        {
          maxAttempts: 2,
          label: `Prajasakti OCR page ${p.pageId}`,
          onRetry: () => {
            onEvent?.({
              type: 'page_retry',
              publisher: PUBLISHER,
              edition: editionName,
              pageIndex,
              totalInEdition,
              pageId: p.pageId,
              pageLabel: p.pageLabel,
            });
          },
        }
      );

      pagesScanned++;
      onEvent?.({
        type: 'page_done',
        publisher: PUBLISHER,
        edition: editionName,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
      });

      await onPageResult?.({
        publisher: PUBLISHER,
        edition: editionName,
        issueDate: isoDate,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        pageUrl: p.pageUrl,
        imageUrl: p.imageUrl,
        articleUrl: null,
        status: 'ok',
        text: ocr.text || '',
        regions: ocr.regions || [],
        sourceKind: 'ocr',
      });
    } catch (err) {
      pagesFailed++;
      onEvent?.({
        type: 'page_failed',
        publisher: PUBLISHER,
        edition: editionName,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        error: err.message,
      });
      await onPageResult?.({
        publisher: PUBLISHER,
        edition: editionName,
        issueDate: isoDate,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        pageUrl: p.pageUrl,
        imageUrl: p.imageUrl,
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
