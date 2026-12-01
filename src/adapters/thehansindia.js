import path from 'node:path';
import { toSlashDate, withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const PUBLISHER = 'The Hans India';
const DEFAULT_EDITION_ID = '4';
const DEFAULT_EDITION_NAME = 'VIJAYAWADA';

function buildPageUrl(slashDate, pageId, editionId = DEFAULT_EDITION_ID) {
  return `https://epaper.thehansindia.com/Home/ArticleView?eid=${editionId}&edate=${slashDate}&pgid=${pageId}`;
}

async function discoverPages(isoDate, editionId = DEFAULT_EDITION_ID, defaultEditionName = DEFAULT_EDITION_NAME) {
  const slashDate = toSlashDate(isoDate);
  const apiUrl = `https://epaper.thehansindia.com/Home/GetAllpages?editionid=${encodeURIComponent(editionId)}&editiondate=${encodeURIComponent(slashDate)}`;

  const pages = await withRetries(
    async () => {
      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
          Referer: `https://epaper.thehansindia.com/Home/Index?eid=${editionId}&edate=${slashDate}`,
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
    { maxAttempts: 3, label: 'The Hans India GetAllpages' }
  );

  const verified = pages.filter(
    (p) => String(p.EditionID) === String(editionId) && String(p.EditionDate).trim() === slashDate
  );
  if (verified.length === 0) {
    throw new Error(`No verified pages for The Hans India eid=${editionId} date=${slashDate}`);
  }

  return verified.map((p) => ({
    pageId: String(p.PageId),
    pageLabel: `${p.PageNo}: Page`,
    edition: p.EditionName || defaultEditionName,
    pageUrl: buildPageUrl(slashDate, p.PageId, editionId),
    imageUrl: p.XHighResolution || p.HighResolution,
  }));
}

async function fetchStoriesOnPage(pageId) {
  try {
    const res = await fetch(
      `https://epaper.thehansindia.com/Home/getStoriesOnPage?pageid=${encodeURIComponent(pageId)}`,
      {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(12000),
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export async function scanTheHansIndia(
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
  let pages;
  try {
    pages = await discoverPages(isoDate, editionId, editionName);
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
          const txt = [s.storyTitle, s.HeadLine, s.Title, s.Content, s.Story, s.Description]
            .filter(Boolean)
            .join('\n');
          if (txt.trim()) {
            combinedText += txt + '\n';
            sourceKind = 'article_text';
            regions.push({
              regionId: `story_${s.storyid || sIdx + 1}`,
              text: txt,
              headline: s.storyTitle || s.HeadLine || s.Title || null,
            });
          }
        }
      }

      if (combinedText.trim().length < 50 && p.imageUrl) {
        const cachePath = path.join('data', 'cache', 'thehansindia', isoDate, `${p.pageId}.jpg`);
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
            return downloadAndOcrImage(p.imageUrl, cachePath, p.pageUrl, {
              layered: true,
              bypassCache,
              lang: 'eng',
            });
          },
          {
            maxAttempts: 2,
            label: `The Hans India English OCR page ${p.pageId}`,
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
        combinedText += (ocr.text || '') + '\n';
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
