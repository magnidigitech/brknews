import path from 'node:path';
import { withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Andhra Patrika';
const DEFAULT_EDITION_PREFIX = 'andhrapatrika-vja-main-edition-telugu-daily';
const DEFAULT_EDITION_NAME = 'VJA Main Edition';

const MONTHS_FULL = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

export function buildAndhraPatrikaIssueUrl(isoDate, editionPrefix = DEFAULT_EDITION_PREFIX) {
  const [yyyy, mm, dd] = isoDate.split('-');
  const mon = MONTHS_FULL[parseInt(mm, 10) - 1] || 'january';
  return `https://www.andhrapatrikaa.com/edition/${editionPrefix}-${mon}-${dd}-${yyyy}`;
}

async function discoverPages(isoDate, editionPrefix = DEFAULT_EDITION_PREFIX, editionName = DEFAULT_EDITION_NAME) {
  const issueUrl = buildAndhraPatrikaIssueUrl(isoDate, editionPrefix);
  const html = await withRetries(
    async () => {
      const res = await fetch(issueUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    },
    { maxAttempts: 3, label: `Andhra Patrika ${isoDate}` }
  );

  const [yyyy, mm, dd] = isoDate.split('-');
  const mon = MONTHS_FULL[parseInt(mm, 10) - 1] || '';
  const title = html.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
  if (title && mon && !title.toLowerCase().includes(`${mon} ${dd} ${yyyy}`) && !title.toLowerCase().includes(`${mon} ${parseInt(dd, 10)} ${yyyy}`)) {
    throw new Error(`Displayed issue title "${title}" does not match ${isoDate}`);
  }

  const slug = issueUrl.split('/').pop();
  const pageFiles = [...new Set([...html.matchAll(/page_(\d+)\.webp/gi)].map((m) => Number(m[1])))]
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  if (pageFiles.length === 0) {
    throw new Error(`No pages found for Andhra Patrika ${editionName} on ${isoDate}`);
  }

  return pageFiles.map((pageNum) => ({
    pageId: String(pageNum),
    pageLabel: `${pageNum}: Page`,
    edition: editionName,
    pageUrl: `${issueUrl}?page=${pageNum}`,
    imageUrl: `https://www.andhrapatrikaa.com/api/media/editions/${slug}/page_${pageNum}.webp`,
  }));
}

export async function scanAndhraPatrika(
  isoDate,
  {
    onPageResult,
    onEvent,
    bypassCache = false,
    editionSlug = DEFAULT_EDITION_PREFIX,
    editionName = DEFAULT_EDITION_NAME,
  } = {}
) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  let pages;
  try {
    pages = await discoverPages(isoDate, editionSlug || DEFAULT_EDITION_PREFIX, editionName);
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
      const cachePath = path.join('data', 'cache', 'andhrapatrika', isoDate, `${p.pageId}.webp`);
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
          label: `Andhra Patrika OCR page ${p.pageId}`,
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
