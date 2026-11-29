import path from 'node:path';
import { withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Andhra Prabha';
const DEFAULT_SECTION = 'Andhra Pradesh Mains';
const DEFAULT_EDITION = 'Guntur Main';

async function discoverPages(isoDate, section = DEFAULT_SECTION, edition = DEFAULT_EDITION) {
  const apiUrl = `https://epaper.prabhanews.com/api/issues/${isoDate}/${encodeURIComponent(section)}/${encodeURIComponent(edition)}/`;
  const data = await withRetries(
    async () => {
      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json) || json.length === 0) {
        throw new Error(`No pages returned for ${section} / ${edition} on ${isoDate}`);
      }
      return json;
    },
    { maxAttempts: 3, label: `Prabhanews issues ${section}/${edition}` }
  );

  return data
    .slice()
    .sort((a, b) => Number(a.page_number || 0) - Number(b.page_number || 0))
    .map((p) => {
      const pageNum = p.page_number ?? p.id;
      return {
        pageId: String(p.id),
        pageNumber: pageNum,
        pageLabel: `${pageNum}: Page`,
        edition,
        section,
        pageUrl: `https://epaper.prabhanews.com/viewer/?date=${isoDate}&section=${encodeURIComponent(section)}&edition=${encodeURIComponent(edition)}&page=${pageNum}`,
        imageUrl: p.image || p.thumbnail,
      };
    });
}

async function fetchPageArticles(pageId) {
  try {
    const res = await fetch(`https://epaper.prabhanews.com/article-mapper/articles/${encodeURIComponent(pageId)}/`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export async function scanPrabhanews(
  isoDate,
  {
    onPageResult,
    onEvent,
    bypassCache = false,
    editionId = DEFAULT_SECTION,
    editionSlug = DEFAULT_EDITION,
    editionName = DEFAULT_EDITION,
  } = {}
) {
  const section = editionId || DEFAULT_SECTION;
  const edition = editionSlug || editionName || DEFAULT_EDITION;
  const displayEdition = editionName || edition;

  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: displayEdition });
  let pages;
  try {
    pages = await discoverPages(isoDate, section, edition);
  } catch (err) {
    const msg = `${PUBLISHER} (${displayEdition}) unavailable for ${isoDate}: ${err.message}`;
    onEvent?.({
      type: 'source_done',
      publisher: PUBLISHER,
      edition: displayEdition,
      status: 'unavailable',
      message: msg,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
    });
    return {
      publisher: PUBLISHER,
      edition: displayEdition,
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
    edition: displayEdition,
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
      edition: displayEdition,
      pageIndex,
      totalInEdition,
      pageId: p.pageId,
      pageLabel: p.pageLabel,
    });

    try {
      let combinedText = '';
      let sourceKind = 'ocr';
      const regions = [];

      const articles = await fetchPageArticles(p.pageId);
      for (let aIdx = 0; aIdx < articles.length; aIdx++) {
        const a = articles[aIdx];
        const txt = [a.title, a.headline, a.content, a.text, a.description].filter(Boolean).join('\n');
        if (txt.trim()) {
          combinedText += txt + '\n';
          sourceKind = 'article_text';
          regions.push({
            regionId: `article_${aIdx + 1}`,
            text: txt,
            headline: a.title || a.headline || null,
          });
        }
      }

      if (p.imageUrl) {
        const ext = p.imageUrl.toLowerCase().endsWith('.png') ? 'png' : 'jpg';
        const cachePath = path.join('data', 'cache', 'prabhanews', isoDate, `${p.pageId}.${ext}`);
        const ocr = await withRetries(
          async () => {
            onEvent?.({
              type: 'page_ocr',
              publisher: PUBLISHER,
              edition: displayEdition,
              pageIndex,
              totalInEdition,
              pageId: p.pageId,
              pageLabel: p.pageLabel,
            });
            return downloadAndOcrImage(p.imageUrl, cachePath, p.pageUrl, { layered: true, bypassCache });
          },
          {
            maxAttempts: 2,
            label: `Prabhanews OCR page ${p.pageId}`,
            onRetry: () => {
              onEvent?.({
                type: 'page_retry',
                publisher: PUBLISHER,
                edition: displayEdition,
                pageIndex,
                totalInEdition,
                pageId: p.pageId,
                pageLabel: p.pageLabel,
              });
            },
          }
        );
        combinedText += (ocr.text || '') + '\n';
        if (ocr.regions) regions.push(...ocr.regions);
      }

      pagesScanned++;
      onEvent?.({
        type: 'page_done',
        publisher: PUBLISHER,
        edition: displayEdition,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
      });

      await onPageResult?.({
        publisher: PUBLISHER,
        edition: displayEdition,
        issueDate: isoDate,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        pageUrl: p.pageUrl,
        imageUrl: p.imageUrl,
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
        edition: displayEdition,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
        error: err.message,
      });
      await onPageResult?.({
        publisher: PUBLISHER,
        edition: displayEdition,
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
    edition: displayEdition,
    status,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
  });

  return {
    publisher: PUBLISHER,
    edition: displayEdition,
    status,
    pagesDiscovered: pages.length,
    pagesScanned,
    pagesFailed,
    pageIds: pages.map((p) => p.pageId),
    sampleUrl: pages[0]?.pageUrl || null,
  };
}
