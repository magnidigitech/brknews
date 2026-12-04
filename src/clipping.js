import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { normalizeText } from './matcher.js';
import { getSharedBrowser } from './adapters/utils.js';

const execFileAsync = promisify(execFile);
const TESSDATA_DIR =
  process.env.TESSDATA_PREFIX ||
  (fsSync.existsSync('/opt/homebrew/share/tessdata') ? '/opt/homebrew/share/tessdata' : undefined);
const CLIPPINGS_ROOT = path.resolve(process.cwd(), 'data', 'clippings');

function publisherSlug(publisher) {
  const p = (publisher || '').toLowerCase();
  if (p.includes('eenadu')) return 'eenadu';
  if (p.includes('jyothy')) return 'andhrajyothy';
  if (p.includes('sakshi')) return 'sakshi';
  if (p.includes('visalaandhra')) return 'visalaandhra';
  if (p.includes('surya')) return 'surya';
  if (p.includes('vaartha')) return 'vaartha';
  if (p.includes('prajasakti')) return 'prajasakti';
  if (p.includes('prabha')) return 'prabhanews';
  if (p.includes('journalist')) return 'journalistfile';
  if (p.includes('good morning')) return 'goodmorningandhra';
  if (p.includes('great andhra') || p.includes('greatandhra')) return 'greatandhra';
  if (p.includes('hans india') || p.includes('thehansindia')) return 'thehansindia';
  if (p.includes('patrika')) return 'andhrapatrika';
  if (p.includes('capital')) return 'capitalvoice';
  if (p.includes('pen power') || p.includes('penpower')) return 'penpower';
  return p.replace(/[^a-z0-9_-]/g, '') || 'other';
}

async function getImageDimensions(absPath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', absPath],
      { timeout: 5000 }
    );
    const [width, height] = stdout.trim().split('x').map(Number);
    return { width: width || 0, height: height || 0 };
  } catch {
    return { width: 0, height: 0 };
  }
}

let activeTesseractCount = 0;
const tesseractWaiters = [];

async function withTesseractSlot(fn) {
  if (activeTesseractCount >= 2) {
    await new Promise((resolve) => tesseractWaiters.push(resolve));
  }
  activeTesseractCount++;
  try {
    return await fn();
  } finally {
    activeTesseractCount--;
    const next = tesseractWaiters.shift();
    if (next) next();
  }
}

async function runTesseractTsv(absPath, psm = 3) {
  const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
  if (TESSDATA_DIR) env.TESSDATA_PREFIX = TESSDATA_DIR;
  return withTesseractSlot(async () => {
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { stdout } = await execFileAsync(
          'tesseract',
          [absPath, 'stdout', '-l', 'tel+eng', '--psm', String(psm), 'tsv'],
          {
            env,
            maxBuffer: 40 * 1024 * 1024,
            timeout: 120000,
          }
        );
        return parseTsv(stdout || '');
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  });
}

function parseTsv(tsv) {
  const lines = tsv.trim().split('\n');
  if (lines.length < 2) return [];
  const words = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split('\t');
    if (parts.length < 12) continue;
    const level = Number(parts[0]);
    if (level !== 5) continue;
    const text = parts.slice(11).join('\t').trim();
    if (!text) continue;
    words.push({
      block: Number(parts[2]),
      par: Number(parts[3]),
      line: Number(parts[4]),
      left: Number(parts[6]),
      top: Number(parts[7]),
      width: Number(parts[8]),
      height: Number(parts[9]),
      conf: Number(parts[10]),
      text,
    });
  }
  return words;
}

function findMatchedWordHits(words, customKeywords = null) {
  const customTerms = customKeywords
    ? (Array.isArray(customKeywords) ? customKeywords : String(customKeywords).split(','))
      .map((t) => normalizeText(t).toLowerCase())
      .filter(Boolean)
    : null;

  const hits = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const norm = normalizeText(w.text);
    const next = i + 1 < words.length ? normalizeText(words[i + 1].text) : '';
    const third = i + 2 < words.length ? normalizeText(words[i + 2].text) : '';
    const pair = `${norm} ${next}`;
    const triple = `${pair} ${third}`;

    if (customTerms && customTerms.length > 0) {
      const nLow = norm.toLowerCase();
      const pLow = pair.toLowerCase();
      const tLow = triple.toLowerCase();
      const matched = customTerms.some(
        (term) => nLow.includes(term) || pLow.includes(term) || tLow.includes(term)
      );
      if (matched) {
        hits.push({ word: w, nextWord: words[i + 1] || null, exact: true });
      }
      continue;
    }

    const isExact =
      /భాష్యం\s*రామకృష్ణ/.test(pair) ||
      /భాష్యం\s*రామకృష్ణ/.test(norm) ||
      /bhashyam\s+ramakrishna/i.test(pair);

    const isReview =
      !isExact &&
      (/ఎంపీ\s*రామకృష్ణ/.test(pair) ||
        /mp\s+ramakrishna/i.test(pair) ||
        (/భాష్యం/.test(norm) && /రామకృ|ramak/i.test(next)));

    if (isExact || isReview) {
      hits.push({ word: w, nextWord: words[i + 1] || null, exact: isExact });
    }
  }
  return hits;
}

function looksLikeStoryDateline(text) {
  const norm = normalizeText(text);
  // Dateline at the start of a new story, e.g. "గుంటూరు, నవంబరు 28:" or "విశాలాంధ్ర - గుంటూరు సిటీ :"
  return (
    /^[\u0C00-\u0C7F()\s-]{2,36}[,:-]\s*(?:న్యూస్‌టుడే|నవంబరు|డిసెంబరు|జనవరి|ఫిబ్రవరి|మార్చి|ఏప్రిల్|మే|జూన్|జూలై|ఆగస్టు|సెప్టెంబరు|అక్టోబరు|ఆంధ్రప్రభ|ఆంధ్రపత్రిక|సాక్షి|ఈనాడు|ప్రజాశక్తి|విశాలాంధ్ర|క్యాపిటల్|గుంటూరు)/i.test(
      norm
    ) ||
    /^(?:విశాలాంధ్ర|క్యాపిటల్\s*వాయిస్|గుంటూరు\s*(?:సాంస్కృతికం|అర్బన్|సిటీ))/i.test(norm)
  );
}

function median(nums) {
  if (!nums.length) return 24;
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Group TSV words into lines, then split Tesseract blocks at vertical gaps, datelines, or font-size jumps
 * so vertically stacked stories are never merged into one giant block.
 */
function buildSegmentSummaries(words) {
  const lineMap = new Map();
  for (const w of words) {
    const key = `${w.block}:${w.par}:${w.line}`;
    let l = lineMap.get(key);
    if (!l) {
      l = {
        block: w.block,
        par: w.par,
        line: w.line,
        words: [],
        minX: w.left,
        minY: w.top,
        maxX: w.left + w.width,
        maxY: w.top + w.height,
      };
      lineMap.set(key, l);
    }
    l.words.push(w);
    l.minX = Math.min(l.minX, w.left);
    l.minY = Math.min(l.minY, w.top);
    l.maxX = Math.max(l.maxX, w.left + w.width);
    l.maxY = Math.max(l.maxY, w.top + w.height);
  }

  const lines = [...lineMap.values()].map((l) => {
    l.height = l.maxY - l.minY;
    l.width = l.maxX - l.minX;
    l.text = l.words.map((w) => w.text).join(' ');
    return l;
  });

  const medianLineHeight = median(lines.map((l) => l.height).filter((h) => h >= 8 && h <= 80));

  // Group lines by (block, par) first, sorted top-to-bottom
  const parMap = new Map();
  for (const l of lines) {
    const pKey = `${l.block}:${l.par}`;
    if (!parMap.has(pKey)) parMap.set(pKey, []);
    parMap.get(pKey).push(l);
  }

  const segments = [];
  let nextSegId = 0;

  const pushSeg = (segLines) => {
    if (!segLines.length) return;
    const segWords = segLines.flatMap((l) => l.words);
    const minX = Math.min(...segLines.map((l) => l.minX));
    const minY = Math.min(...segLines.map((l) => l.minY));
    const maxX = Math.max(...segLines.map((l) => l.maxX));
    const maxY = Math.max(...segLines.map((l) => l.maxY));
    const avgLineHeight = segLines.reduce((s, l) => s + l.height, 0) / segLines.length;
    const text = segLines.map((l) => l.text).join(' ');
    const segId = nextSegId++;
    for (const w of segWords) w._segId = segId;
    segments.push({
      segId,
      block: segLines[0].block,
      words: segWords,
      lines: segLines,
      minX,
      minY,
      maxX,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
      avgLineHeight,
      text,
      isDatelineStart: looksLikeStoryDateline(segLines[0].text),
      isHeadlineCandidate: avgLineHeight >= medianLineHeight * 1.12 && segWords.length <= 28,
    });
  };

  for (const parLines of parMap.values()) {
    parLines.sort((a, b) => a.minY - b.minY);
    let current = [parLines[0]];
    for (let i = 1; i < parLines.length; i++) {
      const prev = parLines[i - 1];
      const curr = parLines[i];
      const vGap = curr.minY - prev.maxY;
      const bigGap = vGap > Math.max(18, Math.min(prev.height, curr.height) * 1.35);
      const fontJumpToHead = curr.height >= prev.height * 1.42 && curr.words.length <= 12;
      const fontDropFromHead = prev.height >= curr.height * 1.42 && prev.words.length <= 12;
      const newDateline = looksLikeStoryDateline(curr.text);

      if (bigGap || fontJumpToHead || fontDropFromHead || newDateline) {
        pushSeg(current);
        current = [curr];
      } else {
        current.push(curr);
      }
    }
    pushSeg(current);
  }

  return { segments, medianLineHeight };
}

function horizontalOverlapRatio(a, b) {
  const overlap = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const minW = Math.min(a.width, b.width);
  return minW > 0 ? overlap / minW : 0;
}

function hasStoryBoundaryBetween(segments, segA, segB) {
  const topSeg = segA.minY <= segB.minY ? segA : segB;
  const botSeg = segA.minY <= segB.minY ? segB : segA;
  // If bottom segment itself is a headline/dateline below a body segment, it starts a new story
  if (!topSeg.isHeadlineCandidate && (botSeg.isHeadlineCandidate || botSeg.isDatelineStart) && botSeg.minY > topSeg.maxY - 10) {
    return true;
  }
  // If two segments are side-by-side in non-overlapping columns, check if segB has its own independent headline/dateline above it
  if (horizontalOverlapRatio(segA, segB) === 0) {
    const ownLeadForA = segments.some(
      (m) => (m.isHeadlineCandidate || m.isDatelineStart) && m.maxY <= segA.minY + 15 && m.minY >= segA.minY - 450 && horizontalOverlapRatio(segA, m) >= 0.4 && horizontalOverlapRatio(segB, m) === 0
    );
    const ownLeadForB = segments.some(
      (m) => (m.isHeadlineCandidate || m.isDatelineStart) && m.maxY <= segB.minY + 15 && m.minY >= segB.minY - 450 && horizontalOverlapRatio(segB, m) >= 0.4 && horizontalOverlapRatio(segA, m) === 0
    );
    if (ownLeadForA && ownLeadForB) return true;
  }
  // If any headline or dateline sits vertically between topSeg and botSeg in the same horizontal region, they are separate stories
  return segments.some(
    (m) =>
      m.segId !== topSeg.segId &&
      m.segId !== botSeg.segId &&
      (m.isHeadlineCandidate || m.isDatelineStart) &&
      m.minY >= topSeg.maxY - 10 &&
      m.maxY <= botSeg.minY + 10 &&
      (horizontalOverlapRatio(topSeg, m) >= 0.3 || horizontalOverlapRatio(botSeg, m) >= 0.3)
  );
}

function clusterMatchedSegments(segments, matchedSegs, pageW, pageH) {
  const ordered = [...matchedSegs].sort((a, b) => a.minY - b.minY);
  const clusters = [];
  for (const seg of ordered) {
    const targetCluster = clusters.find((cl) =>
      cl.some((a) => {
        const dx = Math.max(0, Math.max(a.minX - seg.maxX, seg.minX - a.maxX));
        const dy = Math.max(0, Math.max(a.minY - seg.maxY, seg.minY - a.maxY));
        const sameCol = horizontalOverlapRatio(a, seg) >= 0.2 || dx <= pageW * 0.08;
        const maxDy = sameCol ? pageH * 0.48 : pageH * 0.16;
        return dx <= pageW * 0.35 && dy <= maxDy && !hasStoryBoundaryBetween(segments, a, seg);
      })
    );
    if (targetCluster) {
      targetCluster.push(seg);
    } else {
      clusters.push([seg]);
    }
  }
  return clusters;
}

/**
 * Compute a safe bounding box around the matched article/caption without attaching nearby unrelated stories.
 */
function computeCropBox(words, hits, pageW, pageH, storyIndex = 0) {
  if (!hits.length) return null;

  const { segments, medianLineHeight } = buildSegmentSummaries(words);
  const matchedSegIds = new Set(hits.map((h) => h.word._segId).filter((id) => id !== undefined));
  const matchedSegs = segments.filter((s) => matchedSegIds.has(s.segId));
  if (!matchedSegs.length) return null;

  const clusters = clusterMatchedSegments(segments, matchedSegs, pageW, pageH);
  const cluster = clusters[storyIndex] || clusters[0];
  const anchor = [...cluster].sort((a, b) => b.words.length - a.words.length)[0];

  const selectedIds = new Set(cluster.map((s) => s.segId));

  // Step 0: If the matched cluster only contains headline(s), attach the body/dateline segments directly underneath its span
  const hasBodyInCluster = cluster.some((s) => !s.isHeadlineCandidate);
  if (!hasBodyInCluster) {
    const headMinX = Math.min(...cluster.map((s) => s.minX));
    const headMaxX = Math.max(...cluster.map((s) => s.maxX));
    const headMaxY = Math.max(...cluster.map((s) => s.maxY));
    const maxLeadGap = Math.min(550, pageH * 0.3);
    const underHead = segments
      .filter(
        (c) =>
          !selectedIds.has(c.segId) &&
          !c.isHeadlineCandidate &&
          c.minY >= headMaxY - 10 &&
          c.minY <= headMaxY + maxLeadGap &&
          c.minX >= headMinX - 45 &&
          c.maxX <= headMaxX + 45
      )
      .sort((a, b) => a.minY - b.minY);
    for (const c of underHead) {
      // Stop before an unrelated story's dateline if we already attached a dateline/body in that column
      const colAlreadyHasDateline = segments.some(
        (s) =>
          selectedIds.has(s.segId) &&
          !s.isHeadlineCandidate &&
          s.isDatelineStart &&
          horizontalOverlapRatio(s, c) >= 0.45 &&
          s.maxY < c.minY
      );
      if (c.isDatelineStart && colAlreadyHasDateline) continue;
      selectedIds.add(c.segId);
    }
  }

  // Step 1: Conservative downward continuation (same column, similar body font, never cross into a new headline or dateline)
  let added = true;
  while (added) {
    added = false;
    const currentSel = segments.filter((s) => selectedIds.has(s.segId));
    for (const cand of segments) {
      if (selectedIds.has(cand.segId)) continue;
      if (cand.isHeadlineCandidate || cand.isDatelineStart) continue;
      for (const sel of currentSel) {
        if (sel.isHeadlineCandidate) continue;
        const overlap = horizontalOverlapRatio(sel, cand);
        const gapBelow = cand.minY - sel.maxY;
        const similarFont = cand.avgLineHeight <= Math.max(sel.avgLineHeight, medianLineHeight) * 1.25;
        if (overlap >= 0.58 && gapBelow >= -10 && gapBelow <= Math.max(40, medianLineHeight * 1.7) && similarFont && cand.height <= pageH * 0.18) {
          selectedIds.add(cand.segId);
          added = true;
          break;
        }
      }
    }
  }

  // Step 2: Look upward from the topmost selected segment to attach its dateline & headline (and STOP above the headline)
  const hasHeadlineInCluster = cluster.some((s) => s.isHeadlineCandidate);
  let topSel = segments.filter((s) => selectedIds.has(s.segId)).reduce((a, b) => (b.minY < a.minY ? b : a));

  // Include immediate dateline/lead-in paragraph right above if topSel isn't already a dateline/headline
  if (!hasHeadlineInCluster && !topSel.isDatelineStart && !topSel.isHeadlineCandidate) {
    const leadAbove = segments
      .filter((c) => {
        if (selectedIds.has(c.segId) || c.isHeadlineCandidate) return false;
        const gap = topSel.minY - c.maxY;
        return gap >= -10 && gap <= 65 && horizontalOverlapRatio(topSel, c) >= 0.5 && c.height <= pageH * 0.15;
      })
      .sort((a, b) => b.maxY - a.maxY)[0];
    if (leadAbove) {
      selectedIds.add(leadAbove.segId);
      topSel = leadAbove;
    }
  }

  // Find headline directly above topSel (either same column or wide multi-column headline spanning over topSel, including above an inline photo)
  let headlineSeg = hasHeadlineInCluster ? cluster.find((s) => s.isHeadlineCandidate) : (topSel.isHeadlineCandidate ? topSel : null);
  if (!headlineSeg) {
    const maxHeadGap = Math.min(620, pageH * 0.25);
    const headCandidates = segments
      .filter((c) => {
        if (selectedIds.has(c.segId)) return false;
        const gap = topSel.minY - c.maxY;
        if (gap < -10 || gap > maxHeadGap) return false;
        const sameCol = horizontalOverlapRatio(topSel, c) >= 0.45 && (gap <= 180 || c.isHeadlineCandidate);
        const wideSpan = c.isHeadlineCandidate && c.minX <= topSel.minX + 60 && c.maxX >= topSel.minX + 60;
        return (sameCol || wideSpan) && (c.isHeadlineCandidate || (c.words.length <= 16 && gap <= 70));
      })
      .sort((a, b) => b.maxY - a.maxY);

    if (headCandidates.length > 0) {
      // Ensure no unrelated body text sits between candidate headline and topSel
      const cand = headCandidates[0];
      const blockerBetween = segments.some(
        (b) =>
          !selectedIds.has(b.segId) &&
          b.segId !== cand.segId &&
          b.minY > cand.maxY &&
          b.maxY < topSel.minY &&
          horizontalOverlapRatio(topSel, b) >= 0.5 &&
          b.words.length > 25
      );
      if (!blockerBetween) {
        headlineSeg = cand;
        selectedIds.add(cand.segId);
      }
    }
  }
  // If we only attached a short photo caption/dateline, check above it for the true headline
  if (headlineSeg && headlineSeg.words.length <= 28) {
    const maxPhotoHeadGap = Math.min(620, pageH * 0.25);
    const upperHead = segments
      .filter((c) => {
        if (selectedIds.has(c.segId)) return false;
        const gap = headlineSeg.minY - c.maxY;
        if (gap < -10 || gap > maxPhotoHeadGap) return false;
        const isTitleLike = c.isHeadlineCandidate || (gap <= 90 && c.words.length <= 16 && c.avgLineHeight >= medianLineHeight * 1.05 && !c.isDatelineStart);
        if (!isTitleLike) return false;
        const sameCol = horizontalOverlapRatio(headlineSeg, c) >= 0.35;
        const wideSpan = c.minX <= headlineSeg.minX + 60 && c.maxX >= headlineSeg.minX + 60;
        return sameCol || wideSpan;
      })
      .sort((a, b) => b.maxY - a.maxY)[0];
    if (upperHead) {
      const blockerBetween = segments.some(
        (b) =>
          !selectedIds.has(b.segId) &&
          b.segId !== upperHead.segId &&
          b.minY > upperHead.maxY &&
          b.maxY < headlineSeg.minY &&
          horizontalOverlapRatio(headlineSeg, b) >= 0.45 &&
          b.words.length > 25
      );
      if (!blockerBetween) {
        selectedIds.add(upperHead.segId);
        headlineSeg = upperHead;
      }
    }
  }

  // Step 3: If we have a wide headline (spanning multiple columns), include body/caption segments under its span
  if (headlineSeg && headlineSeg.width > topSel.width * 1.3) {
    let addedWide = true;
    while (addedWide) {
      addedWide = false;
      const bodyMaxY = Math.max(...segments.filter((s) => selectedIds.has(s.segId)).map((s) => s.maxY));
      for (const cand of segments) {
        if (selectedIds.has(cand.segId)) continue;
        if (cand.isHeadlineCandidate || cand.isDatelineStart) continue;
        if (cand.minY >= headlineSeg.maxY - 10 && cand.minY <= bodyMaxY + Math.max(140, medianLineHeight * 3.2)) {
          const insideHeadSpan = cand.minX >= headlineSeg.minX - 28 && cand.maxX <= headlineSeg.maxX + 28;
          if (insideHeadSpan) {
            selectedIds.add(cand.segId);
            addedWide = true;
          }
        }
      }
    }
  }

  const selected = segments.filter((s) => selectedIds.has(s.segId));
  let minX = Math.min(...selected.map((s) => s.minX));
  let minY = Math.min(...selected.map((s) => s.minY));
  let maxX = Math.max(...selected.map((s) => s.maxX));
  let maxY = Math.max(...selected.map((s) => s.maxY));

  // If the top selected segment is a standalone photo caption (not a headline above a dateline/body), safely include the photo directly above it
  const finalTop = selected.reduce((best, s) => (s.minY < best.minY ? s : best), selected[0]);
  const hasDatelineOrBodyBelow = selected.some(
    (s) => s.segId !== finalTop.segId && s.minY >= finalTop.maxY - 10 && (s.isDatelineStart || s.words.length > 25)
  );
  if (finalTop && !finalTop.isHeadlineCandidate && finalTop.words.length <= 30 && !hasDatelineOrBodyBelow) {
    const blockersAbove = segments.filter(
      (s) =>
        !selectedIds.has(s.segId) &&
        s.maxY <= finalTop.minY &&
        s.maxY >= finalTop.minY - 420 &&
        horizontalOverlapRatio(finalTop, s) >= 0.35
    );
    const nearestBlockerBottom = blockersAbove.length
      ? Math.max(...blockersAbove.map((s) => s.maxY))
      : finalTop.minY - 270;
    const photoTop = Math.max(0, nearestBlockerBottom + 8, finalTop.minY - 270);
    if (finalTop.minY - photoTop >= 110) {
      minY = Math.min(minY, photoTop);
    }
  }

  const totalWords = selected.reduce((sum, s) => sum + s.words.length, 0);
  const boxW = maxX - minX;
  const boxH = maxY - minY;
  const isReliableArticle =
    totalWords >= 10 &&
    boxW <= pageW * 0.85 &&
    boxH <= pageH * 0.68 &&
    boxW >= 160 &&
    boxH >= 55;

  if (!isReliableArticle) {
    const h = hits[0].word;
    const padX = Math.round(Math.min(360, pageW * 0.18));
    const padY = Math.round(Math.min(280, pageH * 0.09));
    const cx = h.left + h.width / 2;
    const cy = h.top + h.height / 2;
    const fx = Math.max(0, Math.round(Math.min(cx - padX, minX - 18)));
    const fy = Math.max(0, Math.round(Math.min(cy - padY, minY - 14)));
    const fx2 = Math.min(pageW, Math.round(Math.max(cx + padX, maxX + 18)));
    const fy2 = Math.min(pageH, Math.round(Math.max(cy + padY, maxY + 14)));
    return {
      x: fx,
      y: fy,
      w: Math.max(80, fx2 - fx),
      h: Math.max(40, fy2 - fy),
      kind: 'mention_crop',
    };
  }

  // Clamp padding so we never clip into adjacent unrelated stories
  const boxObj = { minX, minY, maxX, maxY, width: boxW, height: boxH };
  const blockersAbove = segments.filter(
    (s) => !selectedIds.has(s.segId) && s.maxY <= minY && horizontalOverlapRatio(boxObj, s) >= 0.2
  );
  const blockersBelow = segments.filter(
    (s) => !selectedIds.has(s.segId) && s.minY >= maxY && horizontalOverlapRatio(boxObj, s) >= 0.2
  );

  const padX = 18;
  const padY = 22;
  const clampedMinY = blockersAbove.length
    ? Math.max(minY - padY, Math.max(...blockersAbove.map((s) => s.maxY)) + 5)
    : minY - padY;
  const clampedMaxY = blockersBelow.length
    ? Math.min(maxY + padY, Math.min(...blockersBelow.map((s) => s.minY)) - 5)
    : maxY + padY;

  const x = Math.max(0, Math.round(minX - padX));
  const y = Math.max(0, Math.round(clampedMinY));
  const w = Math.min(pageW - x, Math.round(maxX - minX + padX * 2));
  const h = Math.min(pageH - y, Math.round(clampedMaxY - y));

  const storyHeadline = headlineSeg?.words?.map((w) => w.text).join(' ').trim() || null;

  const clusterHits = hits.filter((h) => cluster.some((s) => s.segId === h.word._segId));
  const hitBox = clusterHits.length
    ? {
        minX: Math.min(...clusterHits.map((h) => h.word.left)),
        minY: Math.min(...clusterHits.map((h) => h.word.top)),
        maxX: Math.max(...clusterHits.map((h) => h.word.left + h.word.width)),
        maxY: Math.max(...clusterHits.map((h) => h.word.top + h.word.height)),
      }
    : null;

  return {
    x,
    y,
    w,
    h,
    kind: 'article',
    headline: storyHeadline,
    totalStories: clusters.length,
    hasBlockerAbove: blockersAbove.length > 0,
    hasBlockerBelow: blockersBelow.length > 0,
    anchor: { minX: anchor.minX, minY: anchor.minY, maxX: anchor.maxX, maxY: anchor.maxY },
    hitAnchor: hitBox,
  };
}

/**
 * Decode an image to a 1:2 downscaled 8-bit grayscale buffer via ffmpeg for fast pixel-level boundary analysis.
 */
async function loadGrayscaleMap(imagePath, cropW, cropH) {
  const scale = 2;
  const gW = Math.max(100, Math.round(cropW / scale));
  const gH = Math.max(100, Math.round(cropH / scale));
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-v', 'error', '-i', imagePath, '-vf', `scale=${gW}:${gH}`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024, timeout: 15000 },
      (err, stdout) => {
        if (err || !stdout || stdout.length < gW * gH) return resolve(null);
        resolve({ buf: stdout, gW, gH, scaleX: cropW / gW, scaleY: cropH / gH });
      }
    );
  });
}

/**
 * Refine a candidate crop rectangle using actual image pixels:
 * 1. Detect an enclosing rectangular article border box (e.g. Eenadu boxed stories).
 * 2. Clamp top/bottom boundaries at horizontal dividing rules so adjacent stories are excluded.
 */
async function refineCropWithPixelAnalysis({ cropSourcePath, cropW, cropH, sx, sy, sw, sh, anchor, hitAnchor = null, hasBlockerAbove = false, hasBlockerBelow = false }) {
  const gray = await loadGrayscaleMap(cropSourcePath, cropW, cropH);
  if (!gray || !anchor) return { sx, sy, sw, sh };

  const { buf, gW, gH, scaleX, scaleY } = gray;
  const ax1 = Math.max(0, Math.min(gW - 1, Math.round(anchor.minX / scaleX)));
  const ay1 = Math.max(0, Math.min(gH - 1, Math.round(anchor.minY / scaleY)));
  const ax2 = Math.max(ax1 + 1, Math.min(gW - 1, Math.round(anchor.maxX / scaleX)));
  const ay2 = Math.max(ay1 + 1, Math.min(gH - 1, Math.round(anchor.maxY / scaleY)));

  const rowDarkFrac = (y, xStart, xEnd, thresh = 175) => {
    if (y < 0 || y >= gH || xEnd <= xStart) return 0;
    let dark = 0;
    const rowOff = y * gW;
    for (let x = xStart; x <= xEnd; x++) {
      if (buf[rowOff + x] < thresh) dark++;
    }
    return dark / (xEnd - xStart + 1);
  };

  const colDarkFrac = (x, yStart, yEnd, thresh = 175) => {
    if (x < 0 || x >= gW || yEnd <= yStart) return 0;
    let dark = 0;
    for (let y = yStart; y <= yEnd; y++) {
      if (buf[y * gW + x] < thresh) dark++;
    }
    return dark / (yEnd - yStart + 1);
  };

  const isHorizontalRule = (y, xStart, xEnd) => {
    if (y < 4 || y >= gH - 4) return false;
    const f = rowDarkFrac(y, xStart, xEnd, 175);
    if (f < 0.58) return false;
    // A real dividing rule is thin (light rows just 2-3px above AND below), never bold headline text
    const aboveLight = rowDarkFrac(y - 3, xStart, xEnd, 195) < 0.32;
    const belowLight = rowDarkFrac(y + 3, xStart, xEnd, 195) < 0.32;
    return aboveLight && belowLight;
  };

  const isVerticalRule = (x, yStart, yEnd) => {
    if (x < 4 || x >= gW - 4 || yEnd - yStart < 40) return false;
    const f = colDarkFrac(x, yStart, yEnd, 175);
    if (f < 0.65) return false;
    return colDarkFrac(x - 3, yStart, yEnd, 200) < 0.35 && colDarkFrac(x + 3, yStart, yEnd, 200) < 0.35;
  };

  // Detect page-level masthead/date-bar divider in the top 7% of the page so crops never bleed into the page header
  let pageHeaderBottom = 2;
  const mastheadScanMaxY = Math.min(gH - 10, Math.round(gH * 0.075));
  for (let y = mastheadScanMaxY; y >= 12; y--) {
    if (rowDarkFrac(y, Math.round(gW * 0.08), Math.round(gW * 0.92), 175) >= 0.72) {
      pageHeaderBottom = y + 3;
      break;
    }
  }

  // 1. Check for an enclosing article box border around the story bounds (never cross into neighboring stories)
  const cropGx1 = Math.max(0, Math.round(sx / scaleX));
  const cropGx2 = Math.min(gW - 1, Math.round((sx + sw) / scaleX));
  const scanY1 = Math.max(0, ay1 - 25);
  const scanY2 = Math.min(gH - 1, ay2 + 25);
  const minBoxLeft = Math.max(2, Math.min(ax1, cropGx1) - Math.round(gW * 0.06));
  let boxLeft = -1;
  for (let x = Math.min(ax1, cropGx1 + 12) - 4; x >= minBoxLeft; x--) {
    if (colDarkFrac(x, scanY1, scanY2, 175) >= 0.72 && colDarkFrac(x - 3, scanY1, scanY2, 200) < 0.35) {
      boxLeft = x;
      break;
    }
  }
  let boxRight = -1;
  if (boxLeft !== -1) {
    const rightStart = Math.max(ax2 + 4, cropGx2 - 20);
    const maxBoxRight = Math.min(gW - 3, cropGx2 + Math.round(gW * 0.08));
    for (let x = rightStart; x <= maxBoxRight; x++) {
      if (colDarkFrac(x, scanY1, scanY2, 175) >= 0.72 && colDarkFrac(x + 3, scanY1, scanY2, 200) < 0.35) {
        boxRight = x;
        break;
      }
    }
  }

  if (boxLeft !== -1 && boxRight !== -1 && boxRight - boxLeft >= 130) {
    const innerX1 = boxLeft + 12;
    const innerX2 = boxRight - 12;
    const minBoxTop = Math.max(pageHeaderBottom, ay1 - Math.round(gH * 0.55));
    let boxTop = -1;
    for (let y = ay1 - 4; y >= minBoxTop; y--) {
      if (isHorizontalRule(y, innerX1, innerX2) && rowDarkFrac(y, innerX1, innerX2, 175) >= 0.68) {
        // Skip interior photo bottom borders where the enclosing box borders continue upward
        // and dense photo pixels sit directly above y
        const bordersContinue =
          colDarkFrac(boxLeft, Math.max(2, y - 35), y - 4, 185) >= 0.55 &&
          colDarkFrac(boxRight, Math.max(2, y - 35), y - 4, 185) >= 0.55;
        let photoRowsAbove = 0;
        for (let py = Math.max(2, y - 32); py <= y - 8; py += 4) {
          if (rowDarkFrac(py, innerX1, innerX2, 210) >= 0.35) photoRowsAbove++;
        }
        if (bordersContinue && photoRowsAbove >= 4) {
          continue;
        }
        boxTop = y;
        break;
      }
    }
    if (boxTop === -1 && hasBlockerAbove) {
      boxTop = Math.max(pageHeaderBottom, Math.round(sy / scaleY));
    }
    const maxBoxBottom = Math.min(gH - 3, ay2 + Math.round(gH * 0.55));
    let boxBottom = -1;
    for (let y = ay2 + 4; y <= maxBoxBottom; y++) {
      if (isHorizontalRule(y, innerX1, innerX2) && rowDarkFrac(y, innerX1, innerX2, 175) >= 0.68) {
        boxBottom = y;
        break;
      }
    }
    if (boxBottom === -1 && hasBlockerBelow) {
      boxBottom = Math.min(gH - 3, Math.round((sy + sh) / scaleY));
    }
    if (boxTop !== -1 && boxBottom !== -1 && boxBottom - boxTop >= 80 && boxBottom - boxTop <= gH * 0.75) {
      const pad = 6;
      const rx = Math.max(0, Math.round(boxLeft * scaleX) - pad);
      const ry = Math.max(0, Math.round(boxTop * scaleY) - pad);
      const rx2 = Math.min(cropW, Math.round(boxRight * scaleX) + pad);
      const ry2 = Math.min(cropH, Math.round(boxBottom * scaleY) + pad);
      return { sx: rx, sy: ry, sw: rx2 - rx, sh: ry2 - ry, boxDetected: true };
    }
  }

  // 2. Unboxed article: clamp left/right at vertical column dividers and top/bottom at horizontal dividing rules
  let gx1 = Math.max(0, Math.round(sx / scaleX));
  let gy1 = Math.max(0, Math.round(sy / scaleY));
  let gx2 = Math.min(gW - 1, Math.round((sx + sw) / scaleX));
  let gy2 = Math.min(gH - 1, Math.round((sy + sh) / scaleY));

  // Never cross a vertical story/column dividing line outside the matched keyword hit
  const hx1 = hitAnchor ? Math.max(gx1, Math.min(gW - 1, Math.round(hitAnchor.minX / scaleX))) : ax1;
  const hx2 = hitAnchor ? Math.min(gx2, Math.max(hx1 + 1, Math.round(hitAnchor.maxX / scaleX))) : ax2;
  const vRuleY1 = Math.max(pageHeaderBottom, gy1 + 12);
  const vRuleY2 = Math.min(gH - 4, gy2 - 12);
  if (vRuleY2 - vRuleY1 >= 40) {
    for (let x = hx1 - 4; x >= gx1 + 4; x--) {
      if (isVerticalRule(x, vRuleY1, vRuleY2)) {
        gx1 = Math.max(gx1, x + 3);
        break;
      }
    }
    for (let x = hx2 + 4; x <= gx2 - 4; x++) {
      if (isVerticalRule(x, vRuleY1, vRuleY2)) {
        gx2 = Math.min(gx2, x - 3);
        break;
      }
    }
  }

  const ruleX1 = Math.max(gx1 + 4, ax1 + 4);
  const ruleX2 = Math.min(gx2 - 4, ax2 - 4);
  if (ruleX2 - ruleX1 >= 40) {
    // Check if gy1 already sits cleanly at a horizontal dividing rule
    let hasRuleAtTop = false;
    for (let y = Math.max(pageHeaderBottom, gy1 - 5); y <= Math.min(gH - 5, gy1 + 3); y++) {
      if (isHorizontalRule(y, ruleX1, ruleX2)) {
        hasRuleAtTop = true;
        break;
      }
    }
    // If unboxed and no dividing rule separates gy1 from content directly above (photo, dateline, or headline),
    // walk upward across the full article width until hitting a horizontal dividing rule or a clear story-separator whitespace band.
    if (!hasRuleAtTop && !hasBlockerAbove && gy1 > pageHeaderBottom + 10) {
      const spanX1 = Math.max(2, gx1 + 4);
      const spanX2 = Math.min(gW - 3, gx2 - 4);
      const hasImmediateContentAbove = (() => {
        for (let py = Math.max(pageHeaderBottom, gy1 - 24); py <= gy1 - 4; py += 3) {
          if (rowDarkFrac(py, spanX1, spanX2, 210) >= 0.06) return true;
        }
        return false;
      })();
      if (hasImmediateContentAbove) {
        const minTop = Math.max(pageHeaderBottom, gy1 - Math.round(gH * 0.24));
        let whiteRun = 0;
        for (let y = gy1 - 5; y >= minTop; y--) {
          if (isHorizontalRule(y, spanX1, spanX2) || isHorizontalRule(y, ruleX1, ruleX2)) {
            gy1 = y + 3;
            break;
          }
          if (rowDarkFrac(y, spanX1, spanX2, 210) < 0.035) {
            whiteRun++;
            if (whiteRun >= 12) {
              gy1 = y + 6;
              break;
            }
          } else {
            whiteRun = 0;
          }
          if (y === minTop) gy1 = minTop;
        }
      }
    }
    gy1 = Math.max(pageHeaderBottom, gy1);

    // If a solid colored/dark headline banner sits above the body text and a white gap sits above the banner,
    // clamp gy1 right above the banner so unrelated text from the story above is never included.
    const spanX1 = Math.max(2, gx1 + 4);
    const spanX2 = Math.min(gW - 3, gx2 - 4);
    for (let y = Math.min(ay1, gy1 + 140); y >= gy1 + 25; y--) {
      if (rowDarkFrac(y, spanX1, spanX2, 165) >= 0.65) {
        let bannerTop = y;
        while (bannerTop > gy1 && rowDarkFrac(bannerTop - 1, spanX1, spanX2, 165) >= 0.55) {
          bannerTop--;
        }
        if (y - bannerTop >= 20) {
          let whiteAbove = 0;
          for (let wy = bannerTop - 1; wy >= Math.max(pageHeaderBottom, bannerTop - 14); wy--) {
            if (rowDarkFrac(wy, spanX1, spanX2, 210) < 0.06) whiteAbove++;
          }
          if (whiteAbove >= 6) {
            gy1 = Math.max(gy1, bannerTop - 4);
          }
          break;
        }
      }
    }

    // Scan upward from anchor top to gy1: stop at nearest horizontal rule above the headline/story
    for (let y = ay1 - 4; y >= gy1; y--) {
      if (isHorizontalRule(y, ruleX1, ruleX2)) {
        gy1 = Math.max(gy1, y + 3);
        break;
      }
    }
    // Scan downward from anchor bottom to gy2: stop at nearest horizontal rule below
    for (let y = ay2 + 4; y <= gy2; y++) {
      if (isHorizontalRule(y, ruleX1, ruleX2)) {
        gy2 = Math.min(gy2, y - 3);
        break;
      }
    }
    if (!hasBlockerBelow) {
      gy2 = Math.min(gH - 1, gy2 + 4);
    }
  }

  const nx = Math.max(0, Math.round(gx1 * scaleX));
  const ny = Math.max(0, Math.round(gy1 * scaleY));
  const nw = Math.min(cropW - nx, Math.max(80, Math.round((gx2 - gx1) * scaleX)));
  const nh = Math.min(cropH - ny, Math.max(40, Math.round((gy2 - gy1) * scaleY)));
  return { sx: nx, sy: ny, sw: nw, sh: nh, boxDetected: false };
}

/**
 * Locate matched words using full-page TSV, falling back to 2x3 tiled TSV with exact tile offsets.
 */
async function locateMatchedWordsWithOffsets(ocrImagePath, pageW, pageH, customKeywords = null) {
  let words = await runTesseractTsv(ocrImagePath, 3);
  let hits = findMatchedWordHits(words, customKeywords);
  if (hits.length > 0) return { words, hits };

  if (pageW >= 1200 && pageH >= 1500) {
    const tmpDir = path.join(path.dirname(ocrImagePath), `.clip-tiles-${path.basename(ocrImagePath, path.extname(ocrImagePath))}`);
    await fs.mkdir(tmpDir, { recursive: true });
    try {
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 2; c++) {
          const cw = Math.round(pageW * 0.56);
          const ch = Math.round(pageH * 0.38);
          const ox = c === 0 ? 0 : pageW - cw;
          const oy = r === 0 ? 0 : r === 1 ? Math.round(pageH * 0.31) : pageH - ch;
          const tilePath = path.join(tmpDir, `tile_${r}_${c}.jpg`);
          await execFileAsync(
            'ffmpeg',
            ['-y', '-i', ocrImagePath, '-vf', `crop=${cw}:${ch}:${ox}:${oy}`, '-q:v', '2', tilePath],
            { timeout: 15000 }
          );
          const tileWords = await runTesseractTsv(tilePath, 3);
          const shifted = tileWords.map((w) => ({
            ...w,
            left: w.left + ox,
            top: w.top + oy,
          }));
          const tileHits = findMatchedWordHits(shifted, customKeywords);
          if (tileHits.length > 0) {
            return { words: shifted, hits: tileHits };
          }
        }
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { });
    }
  }

  return { words, hits: [] };
}

async function ensureCompositePageImage({ pubSlug, issueDate, pageId, imageUrl, pageUrl }) {
  const cacheDir = path.resolve(process.cwd(), 'data', 'cache', pubSlug, issueDate);
  await fs.mkdir(cacheDir, { recursive: true });

  const jpgPath = path.join(cacheDir, `${pageId}.jpg`);
  const pngPath = path.join(cacheDir, `${pageId}.png`);
  const compositePath = path.join(cacheDir, `${pageId}.composite.jpg`);

  if (!fsSync.existsSync(jpgPath) && imageUrl && /^https?:\/\//i.test(imageUrl)) {
    try {
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      };
      if (pageUrl) headers.Referer = pageUrl;
      const res = await fetch(imageUrl, { headers, signal: AbortSignal.timeout(25000) });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length >= 5000) {
          const target = imageUrl.toLowerCase().endsWith('.png') && !fsSync.existsSync(pngPath) ? pngPath : jpgPath;
          await fs.writeFile(target, buf);
        }
      }
    } catch {
      // Fall back to cached png if available
    }
  }

  const hasJpg = fsSync.existsSync(jpgPath);
  const hasPng = fsSync.existsSync(pngPath);

  // For publishers with separate photo (.jpg) + transparent text (.png) layers (Eenadu, AJ, Sakshi),
  // composite the crisp .png text over the .jpg background using ffmpeg.
  if (hasJpg && hasPng && (pubSlug === 'eenadu' || pubSlug === 'andhrajyothy' || pubSlug === 'sakshi')) {
    if (!fsSync.existsSync(compositePath)) {
      const pngDims = await getImageDimensions(pngPath);
      if (pngDims.width >= 600 && pngDims.height >= 600) {
        try {
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-i', jpgPath,
              '-i', pngPath,
              '-filter_complex', `[0:v]scale=${pngDims.width}:${pngDims.height}:flags=lanczos[bg];[bg][1:v]overlay=0:0`,
              '-q:v', '1',
              compositePath,
            ],
            { timeout: 20000 }
          );
        } catch {
          // Fall through if ffmpeg fails
        }
      }
    }
    if (fsSync.existsSync(compositePath)) {
      return { cropSourcePath: compositePath, ocrSourcePath: pngPath };
    }
    return { cropSourcePath: pngPath, ocrSourcePath: pngPath };
  }

  if (hasJpg) {
    return { cropSourcePath: jpgPath, ocrSourcePath: hasPng ? pngPath : jpgPath };
  }
  if (hasPng) {
    return { cropSourcePath: pngPath, ocrSourcePath: pngPath };
  }
  return { cropSourcePath: null, ocrSourcePath: null };
}

/**
 * Generate an automatic newspaper clipping for a matched page.
 * Returns { clippingPath, clippingKind, clippingReason, clippingHash }.
 */
export async function generateMentionClipping({
  publisher,
  edition,
  issueDate,
  pageId,
  pageLabel = null,
  imageUrl,
  pageUrl,
  publisherClippingUrl = null,
  status = 'ok',
  customKeywords = null,
}) {
  if (status === 'access_required') {
    return {
      clippingPath: null,
      clippingKind: 'unavailable',
      clippingReason: `Sign-in required for ${publisher} to capture page clipping.`,
      clippingHash: null,
    };
  }

  const pubSlug = publisherSlug(publisher);
  const outDir = path.join(CLIPPINGS_ROOT, pubSlug, issueDate);
  await fs.mkdir(outDir, { recursive: true });
  const safeEdition = (edition || 'main').replace(/[^a-z0-9_-]/gi, '_');
  const kwSuffix = customKeywords
    ? `_ex_${crypto.createHash('sha1').update(String(customKeywords)).digest('hex').slice(0, 6)}`
    : '';
  const fileName = `${safeEdition}_${pageId}${kwSuffix}.jpg`;
  const relPath = `${pubSlug}/${issueDate}/${fileName}`;
  const outPath = path.join(outDir, fileName);

  // 1. Use publisher's own verified article clipping when provided
  if (publisherClippingUrl && /^https?:\/\//i.test(publisherClippingUrl)) {
    try {
      const res = await fetch(publisherClippingUrl, {
        headers: { Referer: pageUrl || '' },
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length >= 5000) {
          await fs.writeFile(outPath, buf);
          const hash = crypto.createHash('sha256').update(buf).digest('hex');
          return {
            clippingPath: relPath,
            clippingKind: 'publisher',
            clippingReason: null,
            clippingHash: hash,
          };
        }
      }
    } catch {
      // Fall back to page crop
    }
  }

  // 2. Locate cached/composite page image (only for matched pages)
  const { cropSourcePath, ocrSourcePath } = await ensureCompositePageImage({
    pubSlug,
    issueDate,
    pageId,
    imageUrl,
    pageUrl,
  });

  if (!cropSourcePath || !ocrSourcePath) {
    return {
      clippingPath: null,
      clippingKind: 'unavailable',
      clippingReason: 'Original page image is unavailable for clipping.',
      clippingHash: null,
    };
  }

  const ocrDims = await getImageDimensions(ocrSourcePath);
  const cropDims = cropSourcePath === ocrSourcePath ? ocrDims : await getImageDimensions(cropSourcePath);

  if (cropDims.width < 600 || cropDims.height < 600 || ocrDims.width < 400 || ocrDims.height < 400) {
    return {
      clippingPath: null,
      clippingKind: 'unavailable',
      clippingReason: 'Available page image is too low-resolution or blurry for a readable clipping.',
      clippingHash: null,
    };
  }

  const { words, hits } = await locateMatchedWordsWithOffsets(ocrSourcePath, ocrDims.width, ocrDims.height, customKeywords);
  if (!hits.length) {
    return {
      clippingPath: null,
      clippingKind: 'unavailable',
      clippingReason: 'Could not locate exact mention coordinates on the page image.',
      clippingHash: null,
    };
  }

  const box = computeCropBox(words, hits, ocrDims.width, ocrDims.height);
  if (!box || box.w < 80 || box.h < 40) {
    return {
      clippingPath: null,
      clippingKind: 'unavailable',
      clippingReason: 'Article boundary could not be cropped cleanly.',
      clippingHash: null,
    };
  }

  return renderStoryCrop({
    box,
    cropSourcePath,
    cropDims,
    ocrDims,
    outPath,
    relPath,
    pubSlug,
    publisher,
    edition,
    issueDate,
    pageLabel,
    pageId,
    pageUrl,
  });
}

async function renderStoryCrop({
  box,
  cropSourcePath,
  cropDims,
  ocrDims,
  outPath,
  relPath,
  pubSlug,
  publisher,
  edition,
  issueDate,
  pageLabel,
  pageId,
  pageUrl,
  acceptedRects = null,
}) {
  const scaleX = cropDims.width / ocrDims.width;
  const scaleY = cropDims.height / ocrDims.height;
  let sx = Math.max(0, Math.round(box.x * scaleX));
  let sy = Math.max(0, Math.round(box.y * scaleY));
  let sw = Math.min(cropDims.width - sx, Math.round(box.w * scaleX));
  let sh = Math.min(cropDims.height - sy, Math.round(box.h * scaleY));

  const scaledAnchor = box.anchor
    ? {
      minX: box.anchor.minX * scaleX,
      minY: box.anchor.minY * scaleY,
      maxX: box.anchor.maxX * scaleX,
      maxY: box.anchor.maxY * scaleY,
    }
    : null;

  const scaledHitAnchor = box.hitAnchor
    ? {
      minX: box.hitAnchor.minX * scaleX,
      minY: box.hitAnchor.minY * scaleY,
      maxX: box.hitAnchor.maxX * scaleX,
      maxY: box.hitAnchor.maxY * scaleY,
    }
    : null;

  const refined = await refineCropWithPixelAnalysis({
    cropSourcePath,
    cropW: cropDims.width,
    cropH: cropDims.height,
    sx,
    sy,
    sw,
    sh,
    anchor: scaledAnchor,
    hitAnchor: scaledHitAnchor,
    hasBlockerAbove: Boolean(box.hasBlockerAbove),
    hasBlockerBelow: Boolean(box.hasBlockerBelow),
  });
  sx = refined.sx;
  sy = refined.sy;
  sw = refined.sw;
  sh = refined.sh;
  const finalKind = refined.boxDetected ? 'article' : box.kind;

  if (Array.isArray(acceptedRects)) {
    const areaNew = sw * sh;
    const isDuplicate = acceptedRects.some((r) => {
      const ix = Math.max(0, Math.min(sx + sw, r.sx + r.sw) - Math.max(sx, r.sx));
      const iy = Math.max(0, Math.min(sy + sh, r.sy + r.sh) - Math.max(sy, r.sy));
      const inter = ix * iy;
      const minArea = Math.min(areaNew, r.sw * r.sh);
      return minArea > 0 && inter / minArea >= 0.25;
    });
    if (isDuplicate) return null;
    acceptedRects.push({ sx, sy, sw, sh });
  }

  await execFileAsync(
    'ffmpeg',
    ['-y', '-i', cropSourcePath, '-vf', `crop=${sw}:${sh}:${sx}:${sy}`, '-q:v', '1', outPath],
    { timeout: 20000 }
  );

  await brandClippingImage({
    outPath,
    cropWidth: sw,
    pubSlug,
    publisher,
    edition,
    issueDate,
    pageLabel,
    pageId,
    pageUrl,
  });

  const buf = await fs.readFile(outPath);
  const hash = crypto.createHash('sha256').update(buf).digest('hex');

  return {
    clippingPath: relPath,
    clippingKind: finalKind,
    clippingReason: null,
    clippingHash: hash,
    headline: box.headline || null,
  };
}

/**
 * Generate separate clippings for every distinct matching story on a page (runs TSV once).
 */
export async function generateAllStoryClippings({
  publisher,
  edition,
  issueDate,
  pageId,
  pageLabel = null,
  imageUrl,
  pageUrl,
  publisherClippingUrl = null,
  status = 'ok',
  customKeywords = null,
}) {
  if (status === 'access_required' || (publisherClippingUrl && /^https?:\/\//i.test(publisherClippingUrl))) {
    const single = await generateMentionClipping({
      publisher,
      edition,
      issueDate,
      pageId,
      pageLabel,
      imageUrl,
      pageUrl,
      publisherClippingUrl,
      status,
      customKeywords,
    });
    return [single];
  }

  const pubSlug = publisherSlug(publisher);
  const outDir = path.join(CLIPPINGS_ROOT, pubSlug, issueDate);
  await fs.mkdir(outDir, { recursive: true });
  const safeEdition = (edition || 'main').replace(/[^a-z0-9_-]/gi, '_');
  const kwSuffix = customKeywords
    ? `_ex_${crypto.createHash('sha1').update(String(customKeywords)).digest('hex').slice(0, 6)}`
    : '';

  const { cropSourcePath, ocrSourcePath } = await ensureCompositePageImage({
    pubSlug,
    issueDate,
    pageId,
    imageUrl,
    pageUrl,
  });

  if (!cropSourcePath || !ocrSourcePath) {
    return [{ clippingPath: null, clippingKind: 'unavailable', clippingReason: 'Original page image is unavailable for clipping.', clippingHash: null }];
  }

  const ocrDims = await getImageDimensions(ocrSourcePath);
  const cropDims = cropSourcePath === ocrSourcePath ? ocrDims : await getImageDimensions(cropSourcePath);
  if (cropDims.width < 600 || cropDims.height < 600 || ocrDims.width < 400 || ocrDims.height < 400) {
    return [{ clippingPath: null, clippingKind: 'unavailable', clippingReason: 'Available page image is too low-resolution or blurry for a readable clipping.', clippingHash: null }];
  }

  const { words, hits } = await locateMatchedWordsWithOffsets(ocrSourcePath, ocrDims.width, ocrDims.height, customKeywords);
  if (!hits.length) {
    return [{ clippingPath: null, clippingKind: 'unavailable', clippingReason: 'Could not locate exact mention coordinates on the page image.', clippingHash: null }];
  }

  const firstBox = computeCropBox(words, hits, ocrDims.width, ocrDims.height, 0);
  if (!firstBox || firstBox.w < 80 || firstBox.h < 40) {
    return [{ clippingPath: null, clippingKind: 'unavailable', clippingReason: 'Article boundary could not be cropped cleanly.', clippingHash: null }];
  }

  const totalStories = firstBox.totalStories || 1;
  const results = [];
  const acceptedRects = [];
  for (let sIdx = 0; sIdx < totalStories; sIdx++) {
    const box = sIdx === 0 ? firstBox : computeCropBox(words, hits, ocrDims.width, ocrDims.height, sIdx);
    if (!box || box.w < 80 || box.h < 40) continue;
    const storyIdx = results.length;
    const storySuffix = storyIdx > 0 ? `_s${storyIdx + 1}` : '';
    const fileName = `${safeEdition}_${pageId}${kwSuffix}${storySuffix}.jpg`;
    const relPath = `${pubSlug}/${issueDate}/${fileName}`;
    const outPath = path.join(outDir, fileName);
    const clip = await renderStoryCrop({
      box,
      cropSourcePath,
      cropDims,
      ocrDims,
      outPath,
      relPath,
      pubSlug,
      publisher,
      edition,
      issueDate,
      pageLabel,
      pageId,
      pageUrl,
      acceptedRects,
    });
    if (!clip) continue;
    results.push({ ...clip, storyIndex: storyIdx });
  }
  return results.length ? results : [{ clippingPath: null, clippingKind: 'unavailable', clippingReason: 'Article boundary could not be cropped cleanly.', clippingHash: null }];
}

function findLogoDataUri(pubSlug) {
  const logosDir = path.resolve(process.cwd(), 'public', 'logos');
  const exts = [
    ['.png', 'image/png'],
    ['.webp', 'image/webp'],
    ['.jpg', 'image/jpeg'],
    ['.svg', 'image/svg+xml'],
  ];
  for (const [ext, mime] of exts) {
    const p = path.join(logosDir, `${pubSlug}${ext}`);
    if (fsSync.existsSync(p)) {
      const b64 = fsSync.readFileSync(p).toString('base64');
      return `data:${mime};base64,${b64}`;
    }
  }
  return null;
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function brandClippingImage({ outPath, cropWidth, pubSlug, publisher, edition, issueDate, pageLabel, pageId, pageUrl }) {
  let page;
  try {
    const cropBuf = await fs.readFile(outPath);
    const cropUri = `data:image/jpeg;base64,${cropBuf.toString('base64')}`;
    const logoUri = findLogoDataUri(pubSlug);

    const [yyyy, mm, dd] = String(issueDate || '').split('-');
    const dateDisplay = yyyy && mm && dd ? `${dd}/${mm}/${yyyy}` : issueDate || '';
    const editionDisplay = String(edition || 'Main').replace(/_/g, ' ').trim();
    const pageNumMatch = String(pageLabel || pageId || '').match(/(\d+)/);
    const pageNum = pageNumMatch ? pageNumMatch[1] : String(pageLabel || pageId || '');
    const sourceUrl = pageUrl || publisher || '';

    const targetW = Math.max(540, Math.min(1100, Number(cropWidth) || 720));
    const headerHtml = logoUri
      ? `<img class="brand-logo" src="${logoUri}" alt="${escHtml(publisher)}">`
      : `<div class="brand-text">${escHtml(publisher)}</div>`;

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { background: #ffffff; display: inline-block; }
      .card {
        background: #ffffff;
        padding: 14px 16px 14px;
        max-width: ${targetW + 32}px;
        display: inline-flex;
        flex-direction: column;
        align-items: center;
      }
      .brand-logo {
        max-height: 52px;
        max-width: 240px;
        width: auto;
        height: auto;
        object-fit: contain;
        margin-bottom: 10px;
        display: block;
      }
      .brand-text {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 20px;
        font-weight: 700;
        color: #0f172a;
        margin-bottom: 10px;
      }
      .clip-img {
        display: block;
        width: ${targetW}px;
        height: auto;
      }
      .footer {
        width: 100%;
        margin-top: 10px;
        padding-top: 8px;
        border-top: 1px solid #cbd5e1;
        text-align: center;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 13px;
        line-height: 1.45;
        color: #0f172a;
        font-weight: 500;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
    </style></head><body>
      <div class="card" id="clip-card">
        ${headerHtml}
        <img class="clip-img" src="${cropUri}">
        <div class="footer">
          <div>${escHtml(dateDisplay)} | ${escHtml(editionDisplay)} | Page : ${escHtml(pageNum)}</div>
          <div>Source : ${escHtml(sourceUrl)}</div>
        </div>
      </div>
    </body></html>`;

    const browser = await getSharedBrowser();
    page = await browser.newPage({ viewport: { width: targetW + 60, height: 1200 }, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: 'load' });
    const card = page.locator('#clip-card');
    await card.screenshot({ path: outPath, type: 'jpeg', quality: 92 });
  } catch (err) {
    console.warn(`[Clipping brand] skipped for ${outPath}:`, err.message);
  } finally {
    await page?.close().catch(() => {});
  }
}
