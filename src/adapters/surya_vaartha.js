import fs from 'node:fs';
import path from 'node:path';
import { withRetries } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function toArchiveDateSlug(isoDate) {
  const [yyyy, mm, dd] = isoDate.split('-');
  const mon = MONTHS_SHORT[parseInt(mm, 10) - 1] || 'Jan';
  return `${dd}-${mon}-${yyyy}`;
}

function extractEpaperData(html) {
  const marker = 'EpaperData =';
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf('{', idx + marker.length);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === '\\') {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function fetchHtml(url) {
  return withRetries(
    async () => {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    },
    { maxAttempts: 3, label: `Fetch ${url}` }
  );
}

/**
 * Find the exact EpaperData issue for isoDate via category listing, date archive, or verified sequence fallback.
 */
async function discoverIssuePages({ baseUrl, mediaBaseUrl, catId, catSlug, editionName, isoDate, sequenceAnchor }) {
  const candidateUrls = [];
  const seen = new Set();

  const addCandidate = (href) => {
    let abs;
    try {
      abs = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    // Normalize .../view/<id>/<slug> (strip trailing /1 page suffix if any)
    const m = abs.match(/^(https?:\/\/[^?#]+\/view\/\d+\/[^/?#]+)/i);
    const norm = m ? m[1] : abs;
    if (!seen.has(norm)) {
      seen.add(norm);
      candidateUrls.push(norm);
    }
  };

  // 1. Category page (lists recent issues for this exact edition)
  if (catId && catSlug && !String(catId).includes('main')) {
    try {
      const catHtml = await fetchHtml(`${baseUrl}/category/${catId}/${catSlug}`);
      for (const m of catHtml.matchAll(/href="([^"]*\/view\/\d+\/[^"]+)"/gi)) {
        addCandidate(m[1]);
      }
    } catch {
      // Fall through to archive lookup
    }
  }

  // 2. Date archive page (e.g. /archive/date/29-Nov-2026)
  try {
    const archSlug = toArchiveDateSlug(isoDate);
    const archHtml = await fetchHtml(`${baseUrl}/archive/date/${archSlug}`);
    for (const m of archHtml.matchAll(/href="([^"]*\/view\/\d+\/[^"]+)"/gi)) {
      addCandidate(m[1]);
    }
  } catch {
    // Archive page may not exist or return 404
  }

  // 3. Optional sequence fallback (always verified against edModel.ed_date below)
  if (sequenceAnchor?.date && sequenceAnchor?.id && sequenceAnchor?.slug) {
    const diffDays = Math.round(
      (Date.parse(`${isoDate}T00:00:00Z`) - Date.parse(`${sequenceAnchor.date}T00:00:00Z`)) / 86400000
    );
    const estId = sequenceAnchor.id + diffDays;
    if (estId > 0) {
      addCandidate(`${baseUrl}/view/${estId}/${sequenceAnchor.slug}`);
    }
  }

  if (candidateUrls.length === 0) {
    throw new Error(`No issue links found for ${editionName} on ${isoDate}`);
  }

  // Inspect candidate issue pages until we find one whose edModel.ed_date === isoDate
  let matched = null;
  for (const url of candidateUrls.slice(0, 16)) {
    try {
      const html = await fetchHtml(url);
      const data = extractEpaperData(html);
      if (!data?.edModel?.ed_date) continue;
      if (String(data.edModel.ed_date).slice(0, 10) !== isoDate) continue;

      // Verify edition match if categories are present
      const cats = Array.isArray(data.categories) ? data.categories : [];
      const catMatch =
        !catSlug ||
        cats.some((c) => String(c.cat_alias || '').toLowerCase() === catSlug.toLowerCase() || String(c.cat_id) === String(catId)) ||
        String(data.edModel.ed_alias || '').toLowerCase().includes(catSlug.toLowerCase()) ||
        String(data.edModel.ed_title || '').toLowerCase().includes(editionName.toLowerCase()) ||
        // Vaartha archive links use /view/<id>/vaartha for its main/guntur edition
        String(data.edModel.ed_alias || '').toLowerCase() === 'vaartha';

      if (catMatch) {
        matched = data;
        break;
      }
      if (!matched) matched = data;
    } catch {
      // Try next candidate
    }
  }

  if (!matched) {
    throw new Error(`No issue found for ${editionName} on ${isoDate}`);
  }

  const pgEntries = Object.entries(matched.pgModels || {});
  pgEntries.sort((a, b) => Number(a[0]) - Number(b[0]));

  const mediaRoot = mediaBaseUrl || new URL(baseUrl).origin;
  const pages = [];
  for (const [key, pg] of pgEntries) {
    const att = pg.attachment;
    if (!att?.f_folder || !att?.f_filename) continue;
    const pageNum = pg.pg_number || key;
    pages.push({
      pageId: String(pg.pg_id),
      pageLabel: `${pageNum}: Page`,
      edition: editionName,
      pageUrl: pg.url || `${baseUrl}/view/${matched.edModel.ed_id}/${matched.edModel.ed_alias}/${pageNum}`,
      imageUrl: `${mediaRoot}/media/${att.f_folder}/${att.f_filename}`,
      readerDate: matched.edModel.ed_date,
      readerTitle: matched.edModel.ed_title || editionName,
    });
  }

  if (pages.length === 0) {
    throw new Error(`Issue ${matched.edModel.ed_id} has 0 pages on ${isoDate}`);
  }

  return { pages, readerDate: matched.edModel.ed_date, readerTitle: matched.edModel.ed_title };
}

export function createSuryaVaarthaAdapter({
  publisher,
  cacheKey,
  baseUrl,
  mediaBaseUrl,
  defaultCatId,
  defaultCatSlug,
  defaultEditionName,
  skipSundays = false,
  sequenceAnchor = null,
}) {
  return async function scanEdition(
    isoDate,
    {
      onPageResult,
      onEvent,
      bypassCache = false,
      editionId = defaultCatId,
      editionSlug = defaultCatSlug,
      editionName = defaultEditionName,
    } = {}
  ) {
    if (skipSundays && new Date(`${isoDate}T00:00:00Z`).getUTCDay() === 0) {
      const msg = 'Not published on Sundays';
      onEvent?.({
        type: 'source_done',
        publisher,
        edition: editionName,
        status: 'not_published',
        message: msg,
        pagesDiscovered: 0,
        pagesScanned: 0,
        pagesFailed: 0,
      });
      return {
        publisher,
        edition: editionName,
        status: 'not_published',
        message: msg,
        pagesDiscovered: 0,
        pagesScanned: 0,
        pagesFailed: 0,
        pageIds: [],
        sampleUrl: null,
      };
    }

    onEvent?.({ type: 'discovering', publisher, edition: editionName });
    let result;
    try {
      result = await discoverIssuePages({
        baseUrl,
        mediaBaseUrl,
        catId: editionId,
        catSlug: editionSlug,
        editionName,
        isoDate,
        sequenceAnchor,
      });
    } catch (err) {
      const msg = `${publisher} (${editionName}) unavailable for ${isoDate}: ${err.message}`;
      onEvent?.({
        type: 'source_done',
        publisher,
        edition: editionName,
        status: 'unavailable',
        message: msg,
        pagesDiscovered: 0,
        pagesScanned: 0,
        pagesFailed: 0,
      });
      return {
        publisher,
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
      publisher,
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
        publisher,
        edition: editionName,
        pageIndex,
        totalInEdition,
        pageId: p.pageId,
        pageLabel: p.pageLabel,
      });

      try {
        const cachePath = path.join('data', 'cache', cacheKey, isoDate, `${p.pageId}.jpg`);
        const ocr = await withRetries(
          async () => {
            onEvent?.({
              type: 'page_ocr',
              publisher,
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
            label: `${publisher} OCR page ${p.pageId}`,
            onRetry: () => {
              onEvent?.({
                type: 'page_retry',
                publisher,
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
          publisher,
          edition: editionName,
          pageIndex,
          totalInEdition,
          pageId: p.pageId,
          pageLabel: p.pageLabel,
        });

        await onPageResult?.({
          publisher,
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
          publisher,
          edition: editionName,
          pageIndex,
          totalInEdition,
          pageId: p.pageId,
          pageLabel: p.pageLabel,
          error: err.message,
        });
        await onPageResult?.({
          publisher,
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
      publisher,
      edition: editionName,
      status,
      pagesDiscovered: pages.length,
      pagesScanned,
      pagesFailed,
    });

    return {
      publisher,
      edition: editionName,
      status,
      pagesDiscovered: pages.length,
      pagesScanned,
      pagesFailed,
      pageIds: pages.map((p) => p.pageId),
      sampleUrl: pages[0]?.pageUrl || null,
    };
  };
}

export const scanSurya = createSuryaVaarthaAdapter({
  publisher: 'Surya',
  cacheKey: 'surya',
  baseUrl: 'https://www.suryaepaper.com',
  defaultCatId: '8',
  defaultCatSlug: 'andhra-pradesh',
  defaultEditionName: 'Andhra Pradesh',
});

export const scanVaartha = createSuryaVaarthaAdapter({
  publisher: 'Vaartha',
  cacheKey: 'vaartha',
  baseUrl: 'https://epaper.vaartha.com',
  defaultCatId: '15',
  defaultCatSlug: 'guntur-main',
  defaultEditionName: 'Guntur Main',
});

export const scanJournalistFile = createSuryaVaarthaAdapter({
  publisher: 'Journalist File',
  cacheKey: 'journalistfile',
  baseUrl: 'https://www.journalistfile.com/epaper',
  mediaBaseUrl: 'https://www.journalistfile.com',
  defaultCatId: 'main',
  defaultCatSlug: 'journalist-file',
  defaultEditionName: 'Main',
  skipSundays: true,
  sequenceAnchor: { date: '2026-11-30', id: 980, slug: 'journalist-file' },
});

export const scanGoodMorningAndhra = createSuryaVaarthaAdapter({
  publisher: 'Good Morning Andhra',
  cacheKey: 'goodmorningandhra',
  baseUrl: 'https://epaper.goodmorningandhraonline.com',
  mediaBaseUrl: 'https://epaper.goodmorningandhraonline.com',
  defaultCatId: 'main',
  defaultCatSlug: 'goodmorningandhra',
  defaultEditionName: 'Main',
  skipSundays: false,
  sequenceAnchor: { date: '2026-11-30', id: 292, slug: 'goodmorningandhra' },
});
