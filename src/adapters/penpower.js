import path from 'node:path';
import { withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Pen Power';
const DEFAULT_EDITION_ID = '22';
const DEFAULT_EDITION_NAME = 'Guntur';

export async function discoverPenPowerIssue(isoDate, editionId = DEFAULT_EDITION_ID, editionName = DEFAULT_EDITION_NAME) {
  const issueUrl = `https://epaper.penpower.in/paper.php?date=${encodeURIComponent(isoDate)}&edition=${encodeURIComponent(editionId)}`;
  const res = await fetch(issueUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const html = await res.text();

  const pageEditionDate = html.match(/const\s+editionDate\s*=\s*["'](\d{4}-\d{2}-\d{2})["']/i)?.[1];
  if (pageEditionDate && pageEditionDate !== isoDate) {
    throw new Error(`Page returned editionDate=${pageEditionDate}, expected ${isoDate}`);
  }

  const baseUrl = html.match(/const\s+baseUrl\s*=\s*["']([^"']+)["']/i)?.[1];
  const totalPagesRaw = html.match(/const\s+totalPages\s*=\s*(\d+)/i)?.[1];
  let totalPages = totalPagesRaw ? Number(totalPagesRaw) : 0;

  if (!totalPages) {
    const thumbNums = [...html.matchAll(/data-page=["'](\d+)["']/gi)].map((m) => Number(m[1]));
    totalPages = thumbNums.length ? Math.max(...thumbNums) : 0;
  }

  if (!baseUrl || !Number.isFinite(totalPages) || totalPages <= 0) {
    throw new Error(`No pages found for ${PUBLISHER} (${editionName}) on ${isoDate}`);
  }

  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const pages = Array.from({ length: totalPages }, (_, i) => {
    const n = i + 1;
    return {
      pageId: `${editionId}_${n}`,
      pageNumber: n,
      pageLabel: `${n}: Page`,
      edition: editionName,
      pageUrl: `${issueUrl}&page=${n}`,
      imageUrl: `${normalizedBase}${n}.webp`,
    };
  });

  return { issueUrl, pages };
}

export async function scanPenPower(
  isoDate,
  {
    onPageResult,
    onEvent,
    bypassCache = false,
    editionId = DEFAULT_EDITION_ID,
    editionName = DEFAULT_EDITION_NAME,
  } = {}
) {
  const edId = String(editionId || DEFAULT_EDITION_ID);
  const edName = editionName || DEFAULT_EDITION_NAME;

  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: edName });
  let issue;
  try {
    issue = await withRetries(() => discoverPenPowerIssue(isoDate, edId, edName), {
      maxAttempts: 2,
      label: `${PUBLISHER} ${isoDate}`,
    });
  } catch (err) {
    const msg = `${PUBLISHER} (${edName}) unavailable for ${isoDate}: ${err.message}`;
    onEvent?.({
      type: 'source_done',
      publisher: PUBLISHER,
      edition: edName,
      status: 'unavailable',
      message: msg,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
    });
    return {
      publisher: PUBLISHER,
      edition: edName,
      status: 'unavailable',
      message: msg,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
      pageIds: [],
      sampleUrl: null,
    };
  }

  const { pages } = issue;
  onEvent?.({
    type: 'discovered',
    publisher: PUBLISHER,
    edition: edName,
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
      edition: edName,
      pageIndex,
      totalInEdition,
      pageId: p.pageId,
      pageLabel: p.pageLabel,
    });

    try {
      const cachePath = path.join('data', 'cache', 'penpower', isoDate, `${p.pageId}.webp`);
      const ocr = await withRetries(
        async () => {
          onEvent?.({
            type: 'page_ocr',
            publisher: PUBLISHER,
            edition: edName,
            pageIndex,
            totalInEdition,
            pageId: p.pageId,
            pageLabel: p.pageLabel,
          });
          return downloadAndOcrImage(p.imageUrl, cachePath, p.pageUrl, { layered: true, bypassCache });
        },
        {
          maxAttempts: 2,
          label: `${PUBLISHER} OCR page ${p.pageId}`,
          onRetry: () => {
            onEvent?.({
              type: 'page_retry',
              publisher: PUBLISHER,
              edition: edName,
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
        edition: edName,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
      });

      await onPageResult?.({
        publisher: PUBLISHER,
        edition: edName,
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
        edition: edName,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        error: err.message,
      });
      await onPageResult?.({
        publisher: PUBLISHER,
        edition: edName,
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
    edition: edName,
    status,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
  });

  return {
    publisher: PUBLISHER,
    edition: edName,
    status,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
    pageIds: pages.map((p) => p.pageId),
    sampleUrl: pages[0]?.pageUrl || null,
  };
}
