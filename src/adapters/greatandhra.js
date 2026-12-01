import path from 'node:path';
import { toSlashDate, withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'Great Andhra';
const DEFAULT_EDITION_ID = '13';
const DEFAULT_EDITION_NAME = 'Main Edition';

async function discoverIssuePages(isoDate, editionId = DEFAULT_EDITION_ID, editionName = DEFAULT_EDITION_NAME) {
  const dashDate = toSlashDate(isoDate).replace(/\//g, '-');
  const apiUrl = `https://epaper.greatandhra.com/api/publications/${encodeURIComponent(editionId)}/issues`;

  const issues = await withRetries(
    async () => {
      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) throw new Error('No issues returned');
      return data;
    },
    { maxAttempts: 3, label: 'Great Andhra issues' }
  );

  // Match either title DD-MM-YYYY (e.g. "30-11-2026") or publishedDate YYYY-MM-DD
  const issue =
    issues.find((i) => String(i.title || '').trim() === dashDate) ||
    issues.find((i) => String(i.publishedDate || '').slice(0, 10) === isoDate);

  if (!issue || !issue.pageCount) {
    return { notPublished: true, message: `No weekly issue published for ${isoDate}` };
  }

  const pages = [];
  for (let n = 1; n <= Number(issue.pageCount); n++) {
    const padded = String(n).padStart(3, '0');
    pages.push({
      issueId: issue.id,
      pageId: `${issue.id}_${n}`,
      pageNumber: n,
      pageLabel: `${n}: Page`,
      edition: editionName,
      pageUrl: `https://epaper.greatandhra.com/read/${issue.id}?page=${n}`,
      imageUrl: `https://epaper.greatandhra.com/api/storage/objects/tenant-1/editions/${editionId}/${issue.id}/page_${padded}.webp`,
    });
  }

  return {
    issue,
    pages,
    readerDate: issue.title || issue.publishedDate,
  };
}

async function fetchPageClips(issueId, pageNumber) {
  try {
    const res = await fetch(
      `https://epaper.greatandhra.com/api/issues/${encodeURIComponent(issueId)}/clips?page=${pageNumber}`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.clips) ? data.clips : [];
  } catch {
    return [];
  }
}

export async function scanGreatAndhra(
  isoDate,
  {
    onPageResult,
    onEvent,
    bypassCache = false,
    editionId = DEFAULT_EDITION_ID,
    editionName = DEFAULT_EDITION_NAME,
  } = {}
) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  let discovered;
  try {
    discovered = await discoverIssuePages(isoDate, editionId, editionName);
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

  if (discovered?.notPublished) {
    onEvent?.({
      type: 'source_done',
      publisher: PUBLISHER,
      edition: editionName,
      status: 'not_published',
      message: discovered.message,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
    });
    return {
      publisher: PUBLISHER,
      edition: editionName,
      status: 'not_published',
      message: discovered.message,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
      pageIds: [],
      sampleUrl: null,
    };
  }

  const { pages } = discovered;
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
      let combinedText = '';
      let sourceKind = 'ocr';
      const regions = [];

      const clips = await fetchPageClips(p.issueId, p.pageNumber);
      for (let cIdx = 0; cIdx < clips.length; cIdx++) {
        const c = clips[cIdx];
        const txt = [c.title, c.headline, c.text, c.content, c.ocrText, c.description].filter(Boolean).join('\n');
        if (txt.trim()) {
          combinedText += txt + '\n';
          sourceKind = 'article_text';
          regions.push({
            regionId: `clip_${cIdx + 1}`,
            text: txt,
            headline: c.title || c.headline || null,
          });
        }
      }

      if (combinedText.trim().length < 50) {
        const cachePath = path.join('data', 'cache', 'greatandhra', isoDate, `${p.pageId}.webp`);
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
            return downloadAndOcrImage(p.imageUrl, cachePath, p.pageUrl, {
              layered: true,
              bypassCache,
              lang: 'eng',
            });
          },
          {
            maxAttempts: 2,
            label: `Great Andhra English OCR page ${p.pageId}`,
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
        combinedText += (ocr.text || '') + '\n';
        if (ocr.regions) regions.push(...ocr.regions);
      }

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
        text: combinedText,
        regions,
        sourceKind,
        language: 'eng',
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
