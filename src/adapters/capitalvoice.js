import path from 'node:path';
import { withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Capital Voice';
const DEFAULT_EDITION_NAME = 'MAIN';
const ANCHOR_DATE = '2026-12-01';
const ANCHOR_ID = 34;

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function expectedTitleDates(isoDate) {
  const [yyyy, mm, dd] = isoDate.split('-');
  const mon = MONTHS_SHORT[parseInt(mm, 10) - 1] || '';
  return [`${dd} ${mon} ${yyyy}`, `${parseInt(dd, 10)} ${mon} ${yyyy}`];
}

async function fetchIssueIfMatches(url, isoDate) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) return null;
  const html = await res.text();
  const title = html.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
  const expDates = expectedTitleDates(isoDate);
  if (!expDates.some((d) => title.includes(d))) return null;

  const issueId =
    html.match(/storage\/issues\/pages\/(\d+)\/page-\d+\.webp/i)?.[1] ||
    url.match(/\/read\/(\d+)/)?.[1] ||
    null;
  if (!issueId) return null;

  const pageNums = [
    ...new Set([...html.matchAll(/storage\/issues\/pages\/\d+\/page-(\d+)\.webp/gi)].map((m) => Number(m[1]))),
  ]
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  if (pageNums.length === 0) return null;

  return {
    issueId,
    issueUrl: `https://epaper.capitalvoice.in/read/${issueId}`,
    pages: pageNums.map((n) => ({
      pageId: `${issueId}_${n}`,
      pageNumber: n,
      pageLabel: `${n}: Page`,
      edition: DEFAULT_EDITION_NAME,
      pageUrl: `https://epaper.capitalvoice.in/read/${issueId}?page=${n}`,
      imageUrl: `https://epaper.capitalvoice.in/storage/issues/pages/${issueId}/page-${n}.webp`,
    })),
  };
}

export async function discoverCapitalVoiceIssue(isoDate) {
  const candidateIds = new Set();

  // 1. Check homepage for latest /read/<id> links
  try {
    const homeHtml = await fetch('https://epaper.capitalvoice.in/', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(15000),
    }).then((r) => (r.ok ? r.text() : ''));
    for (const m of homeHtml.matchAll(/\/read\/(\d+)/gi)) {
      candidateIds.add(Number(m[1]));
    }
  } catch {
    // Ignore home fetch error
  }

  // 2. Sequence estimate around anchor (2026-12-01 -> 34) with small +/-2 window
  const diffDays = Math.round(
    (Date.parse(`${isoDate}T00:00:00Z`) - Date.parse(`${ANCHOR_DATE}T00:00:00Z`)) / 86400000
  );
  const est = ANCHOR_ID + diffDays;
  for (const offset of [0, -1, 1, -2, 2]) {
    if (est + offset > 0) candidateIds.add(est + offset);
  }

  for (const id of candidateIds) {
    const found = await fetchIssueIfMatches(`https://epaper.capitalvoice.in/read/${id}`, isoDate);
    if (found) return found;
  }

  throw new Error(`No verified issue found for Capital Voice on ${isoDate}`);
}

export async function scanCapitalVoice(
  isoDate,
  {
    onPageResult,
    onEvent,
    bypassCache = false,
    editionName = DEFAULT_EDITION_NAME,
  } = {}
) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  let issue;
  try {
    issue = await withRetries(() => discoverCapitalVoiceIssue(isoDate), {
      maxAttempts: 2,
      label: `Capital Voice ${isoDate}`,
    });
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

  const { pages } = issue;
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
      const cachePath = path.join('data', 'cache', 'capitalvoice', isoDate, `${p.pageId}.webp`);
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
          label: `Capital Voice OCR page ${p.pageId}`,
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
