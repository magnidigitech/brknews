import crypto from 'node:crypto';
import path from 'node:path';
import {
  createScan,
  finishScan,
  updateScanProgress,
  recordSourceRun,
  upsertScannedPage,
  upsertMention,
  listPublications,
  getPublicationById,
  updatePublicationStatus,
  getScannedPagesForDate,
  listExclusiveAutomations,
  setExclusiveAutomationEnabled,
  recordExclusiveAutomationRun,
  saveExclusiveScanRun,
} from './db.js';
import { matchMentions, matchRegions, matchExclusiveKeywords, normalizeText } from './matcher.js';
import { runLayeredOcrOnImage, runWithOcrOptions, pdfToImages } from './ocr.js';
import { generateMentionClipping, generateAllStoryClippings } from './clipping.js';
import { groupMentionsByStory } from './grouping.js';
import { pushScanToRemote } from './sync.js';
import { scanEenadu } from './adapters/eenadu.js';
import { scanAndhraJyothy } from './adapters/andhrajyothy.js';
import { scanSakshi } from './adapters/sakshi.js';
import { scanVisalaandhra } from './adapters/visalaandhra.js';
import { scanSurya, scanVaartha, scanJournalistFile, scanGoodMorningAndhra } from './adapters/surya_vaartha.js';
import { scanPrajasakti } from './adapters/prajasakti.js';
import { scanPrabhanews } from './adapters/prabhanews.js';
import { scanGreatAndhra } from './adapters/greatandhra.js';
import { scanTheHansIndia } from './adapters/thehansindia.js';
import { scanAndhraPatrika } from './adapters/andhrapatrika.js';
import { scanCapitalVoice } from './adapters/capitalvoice.js';
import { scanPenPower } from './adapters/penpower.js';
import { generateAndDeliverDigest, deliverExclusiveAutomationTelegram } from './digest.js';

let activeScan = null;

export function isScanRunning() {
  return activeScan !== null;
}

export function getActiveScanInfo() {
  if (!activeScan) return null;
  const { scanId, issueDate, triggerType, startedAt, progress, stopRequested, exclusiveKeywords } = activeScan;
  return { scanId, issueDate, triggerType, startedAt, progress, stopRequested: Boolean(stopRequested), exclusiveKeywords: exclusiveKeywords || null };
}

export function stopActiveScan() {
  if (!activeScan) {
    return { ok: false, stopped: false, reason: 'No scan is currently running.' };
  }
  activeScan.stopRequested = true;
  activeScan.progress.headlineMessage = 'Stopping scan…';
  activeScan.progress.updatedAt = new Date().toISOString();
  updateScanProgress(activeScan.scanId, activeScan.progress);
  activeScan.abortController?.abort(Object.assign(new Error('Scan stopped by user'), { name: 'ScanAbortedError' }));
  return { ok: true, stopped: true, scanId: activeScan.scanId, issueDate: activeScan.issueDate };
}

function buildInitialProgress(scanId, issueDate, startedAt, targetPubs = []) {
  const publishers = {};
  for (const p of targetPubs) {
    publishers[p.publisher] = { status: 'pending', message: 'Waiting…', discovered: 0, processed: 0, scanned: 0, failed: 0, exact: 0, review: 0 };
  }
  return {
    scanId,
    issueDate,
    startedAt,
    finishedAt: null,
    phase: 'discovering',
    headlineMessage: 'Finding pages for today’s editions…',
    totalDiscovered: 0,
    processedPages: 0,
    scannedPages: 0,
    failedPages: 0,
    publishers,
    updatedAt: new Date().toISOString(),
  };
}

function formatFinalStatus(summary, sourceResults) {
  const notes = [];
  for (const s of sourceResults) {
    if (s.status === 'access_required') {
      notes.push(`${s.publisher}: sign-in required`);
    } else if (s.status === 'unavailable') {
      notes.push(`${s.publisher}: unavailable`);
    }
  }
  const base = `Scan finished · ${summary.totalScanned} pages scanned · ${summary.totalFailed} failed`;
  return notes.length ? `${base} · ${notes.join(' · ')}` : base;
}

function applyProgressEvent(progress, ev) {
  const pub = progress.publishers[ev.publisher] || {
    status: 'pending',
    message: '',
    discovered: 0,
    processed: 0,
    scanned: 0,
    failed: 0,
  };
  progress.publishers[ev.publisher] = pub;

  const edLabel = ev.edition ? ev.edition.replace(/_/g, ' ') : '';
  const isRepeatingSupp = ev.publisher === 'ABN Andhra Jyothy' && edLabel;

  if (ev.type === 'discovering') {
    pub.status = 'discovering';
    pub.message = `Finding pages for ${ev.publisher}…`;
    if (progress.totalDiscovered === 0) {
      progress.phase = 'discovering';
      progress.headlineMessage = 'Finding pages for today’s editions…';
    }
  } else if (ev.type === 'discovered') {
    pub.status = 'scanning';
    pub.discovered = (pub.discovered || 0) + (ev.pagesDiscovered || 0);
    pub.message = `Found ${pub.discovered} pages`;
    progress.totalDiscovered = Object.values(progress.publishers).reduce((a, p) => a + (p.discovered || 0), 0);
    progress.phase = 'scanning';
  } else if (ev.type === 'page_start') {
    progress.phase = 'scanning';
    pub.status = 'scanning';
    const pos = `Page ${ev.pageIndex} of ${ev.totalInEdition}`;
    const printed = ev.pageLabel && ev.pageLabel !== `${ev.pageIndex}: Page` ? ` (Printed: ${ev.pageLabel})` : '';
    const line = isRepeatingSupp
      ? `Scanning ${ev.publisher} · ${edLabel} · ${pos}${printed}`
      : `Scanning ${ev.publisher} · ${pos}`;
    pub.message = line;
    pub.currentPageLabel = ev.pageLabel || pos;
    pub.currentEdition = ev.edition || null;
    progress.headlineMessage = line;
  } else if (ev.type === 'page_ocr') {
    const line = `Reading Telugu text on ${ev.publisher} · Page ${ev.pageIndex}…`;
    pub.message = line;
    progress.headlineMessage = line;
  } else if (ev.type === 'page_retry') {
    const line = `Retrying ${ev.publisher} · Page ${ev.pageIndex} · Attempt ${ev.attempt} of ${ev.maxAttempts}`;
    pub.message = line;
    progress.headlineMessage = line;
  } else if (ev.type === 'page_done') {
    pub.processed = (pub.processed || 0) + 1;
    pub.scanned = (pub.scanned || 0) + 1;
    progress.processedPages += 1;
    progress.scannedPages += 1;
  } else if (ev.type === 'page_failed') {
    pub.processed = (pub.processed || 0) + 1;
    pub.failed = (pub.failed || 0) + 1;
    progress.processedPages += 1;
    progress.failedPages += 1;
  } else if (ev.type === 'mention_found') {
    if (ev.matchType === 'exact') pub.exact = (pub.exact || 0) + 1;
    else pub.review = (pub.review || 0) + 1;
  } else if (ev.type === 'source_done') {
    pub.status = ev.status;
    if (ev.status === 'access_required') {
      pub.message = 'Sign-in required';
    } else if (ev.status === 'not_published') {
      pub.message = ev.message || 'Not published on Sundays';
    } else if (ev.status === 'ok' || ev.status === 'partial') {
      pub.message = pub.discovered > 0
        ? `Scanned ${pub.scanned}/${pub.discovered} pages${pub.failed > 0 ? ` (${pub.failed} failed)` : ''}`
        : (ev.message || 'Scanned 0/0 pages');
    } else {
      pub.message = ev.message || ev.status;
    }
  }

  progress.updatedAt = new Date().toISOString();
}

/**
 * Start a scan in the background and immediately return { scanId, issueDate }.
 */
export function startScan(issueDate, { triggerType = 'manual', bypassCache = false, publicationId = null, exclusiveKeywords = null } = {}) {
  if (activeScan) {
    throw new Error(`A scan is already running for ${activeScan.issueDate}`);
  }
  const scanId = crypto.randomUUID();
  runScan(issueDate, { scanId, triggerType, bypassCache, publicationId, exclusiveKeywords }).catch((err) => {
    console.error(`[Scan ${scanId} ${issueDate}] failed:`, err);
  });
  return { scanId, issueDate };
}

export async function runExclusiveAutomation(auto, issueDate) {
  const pages = getScannedPagesForDate(issueDate);
  const matches = [];
  for (const p of pages) {
    if (!p.full_text) continue;
    const em = matchExclusiveKeywords(p.full_text, auto.keywords);
    if (em.matched) {
      let clip = { clippingPath: null, clippingKind: null };
      try {
        clip = await generateMentionClipping({
          publisher: p.publisher,
          edition: p.edition,
          issueDate,
          pageId: p.page_id,
          pageLabel: p.page_label,
          imageUrl: p.image_url,
          pageUrl: p.page_url,
          customKeywords: auto.keywords,
        });
      } catch {
        // Continue even if clipping fails
      }
      const clippingUrl = clip.clippingPath ? `/api/clipping?path=${encodeURIComponent(clip.clippingPath)}` : null;
      matches.push({
        publisher: p.publisher,
        edition: p.edition,
        pageLabel: p.page_label || p.page_id,
        pageUrl: p.page_url,
        headline: em.headline || '',
        excerpt: em.excerpt || '',
        matchedTerms: em.matchedKeyword ? [em.matchedKeyword] : [],
        clipping_path: clip.clippingPath,
        clipping_url: clippingUrl,
        clipping_download_url: clippingUrl ? `${clippingUrl}&download=1` : null,
        clipping_kind: clip.clippingKind,
      });
    }
  }
  const prevKeys = new Set(
    (auto.last_run_date === issueDate ? auto.last_results || [] : []).map(
      (r) => `${r.publisher}|${r.edition}|${r.pageLabel}`
    )
  );
  const newMatches = matches.filter((m) => !prevKeys.has(`${m.publisher}|${m.edition}|${m.pageLabel}`));

  const updated = recordExclusiveAutomationRun(auto.id, {
    runDate: issueDate,
    matchCount: matches.length,
    results: matches,
    disableAfterRun: false,
  });
  if (matches.length > 0) {
    saveExclusiveScanRun({
      issueDate,
      keywords: auto.keywords,
      mode: 'automation',
      matches: groupMentionsByStory(
        matches.map((m) => ({
          publisher: m.publisher,
          edition: m.edition,
          issue_date: issueDate,
          page_id: m.pageId,
          page_label: m.pageLabel,
          page_url: m.pageUrl,
          matched_keyword: (m.matchedTerms || [])[0] || auto.keywords,
          headline: m.headline,
          excerpt: m.excerpt,
          clipping_url: m.clipping_url,
          clipping_download_url: m.clipping_download_url,
          clipping_kind: m.clipping_kind,
        }))
      ),
    });
  }
  return { automation: updated, scannedPagesCount: pages.length, matches, newMatches };
}

async function runDueExclusiveAutomations(issueDate) {
  const allAutos = listExclusiveAutomations();
  for (const auto of allAutos) {
    if (!auto.enabled) continue;
    if (auto.schedule_mode === 'once' && auto.target_date && auto.target_date < issueDate) {
      setExclusiveAutomationEnabled(auto.id, false);
      continue;
    }
    if (auto.schedule_mode !== 'daily' && auto.target_date !== issueDate) continue;
    try {
      const { matches, newMatches } = await runExclusiveAutomation(auto, issueDate);
      console.log(`[Exclusive automation #${auto.id} "${auto.keywords}" ${issueDate}] ${matches.length} total, ${newMatches.length} new`);
      if (newMatches.length > 0) {
        await deliverExclusiveAutomationTelegram(auto, issueDate, newMatches).catch((err) => {
          console.error(`[Exclusive automation Telegram #${auto.id}] failed:`, err.message);
        });
      }
    } catch (err) {
      console.error(`[Exclusive automation #${auto.id}] failed:`, err.message);
    }
  }
}
export async function runScan(
  issueDate,
  { scanId: providedScanId, triggerType = 'manual', bypassCache = false, publicationId = null, exclusiveKeywords = null, onProgress } = {}
) {
  if (activeScan) {
    throw new Error(`A scan is already running for ${activeScan.issueDate}`);
  }

  let targetPubs = publicationId
    ? [getPublicationById(publicationId)].filter(Boolean)
    : listPublications().filter((p) => p.enabled && p.adapter_key !== 'unsupported');

  if (targetPubs.length === 0 && !publicationId) {
    targetPubs = [];
  }
  // Scan Sakshi last so slower Playwright/timeout issues don't delay fast newspapers
  targetPubs.sort((a, b) => (a.adapter_key === 'sakshi' ? 1 : 0) - (b.adapter_key === 'sakshi' ? 1 : 0));

  const scanId = providedScanId || crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const progress = buildInitialProgress(scanId, issueDate, startedAt, targetPubs);
  const abortController = new AbortController();
  activeScan = { scanId, issueDate, triggerType, startedAt, progress, abortController, stopRequested: false, exclusiveKeywords: exclusiveKeywords || null };
  createScan({ id: scanId, issueDate, triggerType });
  updateScanProgress(scanId, progress);

  const emitEvent = (ev) => {
    applyProgressEvent(progress, ev);
    updateScanProgress(scanId, progress);
  };

  let exactCount = 0;
  let reviewCount = 0;
  const exclusiveMatches = [];
  const sourceResults = [];

  const handlePageResult = async (pageRes) => {
    const preview = pageRes.text ? normalizeText(pageRes.text).slice(0, 300) : null;
    upsertScannedPage({
      publisher: pageRes.publisher,
      edition: pageRes.edition,
      issueDate: pageRes.issueDate,
      pageId: pageRes.pageId,
      pageLabel: pageRes.pageLabel,
      pageUrl: pageRes.pageUrl,
      imageUrl: pageRes.imageUrl,
      status: pageRes.status,
      ocrChars: pageRes.text ? pageRes.text.length : 0,
      textPreview: preview,
      fullText: pageRes.text || null,
      error: pageRes.error,
    });

    if (pageRes.status === 'ok' && (pageRes.text || pageRes.regions?.length)) {
      if (exclusiveKeywords) {
        const em = matchExclusiveKeywords(pageRes.text || '', exclusiveKeywords);
        if (em.matched) {
          exactCount++;
          let clips = [{ clippingPath: null, clippingKind: null }];
          try {
            clips = await generateAllStoryClippings({
              publisher: pageRes.publisher,
              edition: pageRes.edition,
              issueDate: pageRes.issueDate,
              pageId: pageRes.pageId,
              pageLabel: pageRes.pageLabel,
              imageUrl: pageRes.imageUrl,
              pageUrl: pageRes.pageUrl,
              publisherClippingUrl: pageRes.publisherClippingUrl || null,
              status: pageRes.status,
              customKeywords: exclusiveKeywords,
            });
          } catch {
            // Continue even if clipping fails
          }
          for (let sIdx = 0; sIdx < clips.length; sIdx++) {
            const clip = clips[sIdx];
            const clippingUrl = clip.clippingPath ? `/api/clipping?path=${encodeURIComponent(clip.clippingPath)}` : null;
            exclusiveMatches.push({
              publisher: pageRes.publisher,
              edition: pageRes.edition,
              issue_date: pageRes.issueDate,
              page_id: sIdx > 0 ? `${pageRes.pageId}#story${sIdx + 1}` : pageRes.pageId,
              page_label: pageRes.pageLabel,
              page_url: pageRes.pageUrl,
              matched_keyword: em.matchedKeyword,
              headline: clip.headline || em.headline,
              excerpt: em.excerpt,
              clipping_path: clip.clippingPath,
              clipping_url: clippingUrl,
              clipping_download_url: clippingUrl ? `${clippingUrl}&download=1` : null,
              clipping_kind: clip.clippingKind,
            });
          }
          progress.exclusiveMatches = exclusiveMatches;
          emitEvent({ type: 'mention_found', publisher: pageRes.publisher, matchType: 'exact' });
        }
        onProgress?.({ scanId, issueDate, pageRes });
        return;
      }

      const m = pageRes.regions?.length
        ? matchRegions(pageRes.regions)
        : matchMentions(pageRes.text);
      if (m.matched) {
        if (m.matchType === 'exact') exactCount++;
        else reviewCount++;

        let clips = [{ clippingPath: null, clippingKind: null, clippingReason: null, clippingHash: null }];
        try {
          clips = await generateAllStoryClippings({
            publisher: pageRes.publisher,
            edition: pageRes.edition,
            issueDate: pageRes.issueDate,
            pageId: pageRes.pageId,
            pageLabel: pageRes.pageLabel,
            imageUrl: pageRes.imageUrl,
            pageUrl: pageRes.pageUrl,
            publisherClippingUrl: pageRes.publisherClippingUrl || null,
            status: pageRes.status,
          });
        } catch (clipErr) {
          clips = [{
            clippingPath: null,
            clippingKind: 'unavailable',
            clippingReason: `Could not generate clipping: ${clipErr.message}`,
            clippingHash: null,
          }];
        }

        for (let sIdx = 0; sIdx < clips.length; sIdx++) {
          const clip = clips[sIdx];
          const storyPageId = sIdx > 0 ? `${pageRes.pageId}#story${sIdx + 1}` : pageRes.pageId;
          upsertMention({
            publisher: pageRes.publisher,
            edition: pageRes.edition,
            issueDate: pageRes.issueDate,
            pageId: storyPageId,
            pageLabel: pageRes.pageLabel,
            pageUrl: pageRes.pageUrl,
            articleUrl: m.articleUrl || pageRes.articleUrl || null,
            headline: clip.headline || m.headline,
            excerpt: m.excerpt,
            matchType: m.matchType,
            matchReason: m.reason,
            confidence: m.confidence,
            sourceKind: pageRes.sourceKind || 'ocr',
            clippingPath: clip.clippingPath,
            clippingKind: clip.clippingKind,
            clippingReason: clip.clippingReason,
            clippingHash: clip.clippingHash,
          });
          emitEvent({ type: 'mention_found', publisher: pageRes.publisher, matchType: m.matchType });
        }
      }
    }

    onProgress?.({ scanId, issueDate, pageRes });
  };

  const ADAPTERS = {
    eenadu: scanEenadu,
    andhrajyothy: scanAndhraJyothy,
    sakshi: scanSakshi,
    visalaandhra: scanVisalaandhra,
    surya: scanSurya,
    vaartha: scanVaartha,
    prajasakti: scanPrajasakti,
    prabhanews: scanPrabhanews,
    journalistfile: scanJournalistFile,
    goodmorningandhra: scanGoodMorningAndhra,
    greatandhra: scanGreatAndhra,
    thehansindia: scanTheHansIndia,
    andhrapatrika: scanAndhraPatrika,
    capitalvoice: scanCapitalVoice,
    penpower: scanPenPower,
  };

  const deepMode = (process.env.OCR_DEEP_FALLBACK || 'scheduled').toLowerCase();
  const fastOnly =
    deepMode === 'never'
      ? true
      : deepMode === 'always'
        ? false
        : Boolean(exclusiveKeywords) || triggerType !== 'scheduled';

  try {
    await runWithOcrOptions({ fastOnly, signal: abortController.signal }, async () => {
      for (const pub of targetPubs) {
        if (abortController.signal.aborted) break;
        const adapterFn = ADAPTERS[pub.adapter_key];
        if (!adapterFn) continue;

        const res = await adapterFn(issueDate, {
          onPageResult: handlePageResult,
          onEvent: emitEvent,
          bypassCache,
          editionId: pub.edition_id,
          editionName: pub.edition_name,
          editionSlug: pub.edition_slug || undefined,
        });

        const pubAccessStatus =
          res.status === 'access_required'
            ? 'sign_in_required'
            : res.status === 'ok' || res.status === 'partial' || res.status === 'not_published'
              ? 'ok'
              : 'unavailable';

        updatePublicationStatus(pub.id, {
          accessStatus: pubAccessStatus,
          lastSuccessfulScan: res.pagesScanned > 0 ? new Date().toISOString() : undefined,
          lastError: res.status === 'ok' ? null : res.message,
        });

        sourceResults.push(res);
        recordSourceRun({
          scanId,
          publisher: res.publisher,
          edition: res.edition,
          issueDate,
          status: res.status,
          message: res.message,
          pagesDiscovered: res.pagesDiscovered,
          pagesScanned: res.pagesScanned,
          pagesFailed: res.pagesFailed,
          pageIds: res.pageIds,
          sampleUrl: res.sampleUrl,
        });
      }
    });

    const totalDiscovered = sourceResults.reduce((acc, s) => acc + s.pagesDiscovered, 0);
    const totalScanned = sourceResults.reduce((acc, s) => acc + s.pagesScanned, 0);
    const totalFailed = sourceResults.reduce((acc, s) => acc + s.pagesFailed, 0);
    const allSourcesOk = sourceResults.every((s) => s.status === 'ok');

    const overallStatus =
      allSourcesOk && totalFailed === 0 && totalDiscovered > 0
        ? 'completed'
        : totalScanned > 0
          ? 'partial'
          : 'failed';

    const summary = {
      totalDiscovered,
      totalScanned,
      totalFailed,
      exactCount,
      reviewCount,
      exclusiveMatches: exclusiveKeywords ? exclusiveMatches : undefined,
      allSourcesOk,
      sources: sourceResults.map((s) => ({
        publisher: s.publisher,
        status: s.status,
        pagesDiscovered: s.pagesDiscovered,
        pagesScanned: s.pagesScanned,
        pagesFailed: s.pagesFailed,
        message: s.message,
      })),
    };

    const wasAborted = abortController.signal.aborted;
    const finalStatus = wasAborted ? 'stopped' : overallStatus;
    progress.phase = wasAborted ? 'stopped' : 'finished';
    progress.headlineMessage = wasAborted
      ? `Scan stopped (${totalScanned} page(s) processed, ${exactCount} confirmed, ${reviewCount} review).`
      : formatFinalStatus(summary, sourceResults);
    progress.finishedAt = new Date().toISOString();
    progress.updatedAt = progress.finishedAt;

    finishScan({ id: scanId, status: finalStatus, summary, progress });
    if (exclusiveKeywords && exclusiveMatches.length > 0) {
      saveExclusiveScanRun({
        issueDate,
        keywords: exclusiveKeywords,
        mode: 'live',
        matches: groupMentionsByStory(exclusiveMatches),
      });
    }
    if (!exclusiveKeywords && !wasAborted) {
      await runDueExclusiveAutomations(issueDate);
      await generateAndDeliverDigest(issueDate);
      if (process.env.AUTO_SYNC_REMOTE === 'true' && process.env.REMOTE_SYNC_URL) {
        pushScanToRemote(issueDate).catch((err) => {
          console.error(`[Auto-sync ${issueDate}] failed:`, err.message);
        });
      }
    }
    return { scanId, issueDate, status: finalStatus, summary, sourceResults };
  } catch (err) {
    const wasAborted = abortController.signal.aborted || err?.name === 'ScanAbortedError';
    progress.phase = wasAborted ? 'stopped' : 'failed';
    progress.headlineMessage = wasAborted ? 'Scan stopped by user.' : `Scan failed: ${err.message}`;
    progress.finishedAt = new Date().toISOString();
    progress.updatedAt = progress.finishedAt;
    finishScan({
      id: scanId,
      status: wasAborted ? 'stopped' : 'failed',
      summary: { error: err.message, exactCount, reviewCount },
      progress,
    });
    if (wasAborted) {
      return { scanId, issueDate, status: 'stopped', summary: { exactCount, reviewCount }, sourceResults };
    }
    throw err;
  } finally {
    activeScan = null;
  }
}

/**
 * Scan an uploaded PDF or image file for mentions.
 */
export async function scanUploadedFile({
  filePath,
  originalName,
  publisher,
  edition,
  issueDate,
  pageLabel,
  pageUrl,
}) {
  const ext = path.extname(originalName || filePath).toLowerCase();
  const isPdf = ext === '.pdf';
  const uploadId = crypto.randomBytes(4).toString('hex');

  let imagePaths = [];
  if (isPdf) {
    const outDir = path.join('data', 'uploads', `pdf-${uploadId}`);
    imagePaths = await pdfToImages(filePath, outDir);
  } else {
    imagePaths = [filePath];
  }

  const results = [];
  for (let i = 0; i < imagePaths.length; i++) {
    const imgPath = imagePaths[i];
    const pageNum = i + 1;
    const label = isPdf ? `${pageLabel || 'Page'} ${pageNum}` : pageLabel || `Uploaded Page`;
    const pageId = `upload-${uploadId}-${pageNum}`;
    const resolvedUrl = pageUrl || `/uploads/${path.basename(filePath)}`;

    const { fullText: text, regions } = await runLayeredOcrOnImage(imgPath);
    const m = matchRegions(regions);

    upsertScannedPage({
      publisher: publisher || 'Manual Upload',
      edition: edition || 'Guntur',
      issueDate,
      pageId,
      pageLabel: label,
      pageUrl: resolvedUrl,
      imageUrl: `/uploads/${path.basename(imgPath)}`,
      status: 'ok',
      ocrChars: text.length,
      textPreview: normalizeText(text).slice(0, 300),
    });

    if (m.matched) {
      upsertMention({
        publisher: publisher || 'Manual Upload',
        edition: edition || 'Guntur',
        issueDate,
        pageId,
        pageLabel: label,
        pageUrl: resolvedUrl,
        articleUrl: null,
        headline: m.headline,
        excerpt: m.excerpt,
        matchType: m.matchType,
        matchReason: m.reason,
        confidence: m.confidence,
        sourceKind: 'upload',
      });
    }

    results.push({
      pageId,
      pageLabel: label,
      ocrChars: text.length,
      matched: m.matched,
      match: m,
    });
  }

  return results;
}
