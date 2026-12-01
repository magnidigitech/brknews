import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { normalizeText } from './matcher.js';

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

async function runTesseractTsv(absPath, psm = 3) {
  const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
  if (TESSDATA_DIR) env.TESSDATA_PREFIX = TESSDATA_DIR;
  const { stdout } = await execFileAsync(
    'tesseract',
    [absPath, 'stdout', '-l', 'tel+eng', '--psm', String(psm), 'tsv'],
    {
      env,
      maxBuffer: 25 * 1024 * 1024,
      timeout: 90000,
    }
  );
  return parseTsv(stdout || '');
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

function findMatchedWordHits(words) {
  const hits = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const norm = normalizeText(w.text);
    const next = i + 1 < words.length ? normalizeText(words[i + 1].text) : '';
    const pair = `${norm} ${next}`;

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

function buildBlockSummaries(words) {
  const map = new Map();
  for (const w of words) {
    let b = map.get(w.block);
    if (!b) {
      b = {
        block: w.block,
        words: [],
        minX: w.left,
        minY: w.top,
        maxX: w.left + w.width,
        maxY: w.top + w.height,
      };
      map.set(w.block, b);
    }
    b.words.push(w);
    b.minX = Math.min(b.minX, w.left);
    b.minY = Math.min(b.minY, w.top);
    b.maxX = Math.max(b.maxX, w.left + w.width);
    b.maxY = Math.max(b.maxY, w.top + w.height);
  }
  for (const b of map.values()) {
    b.width = b.maxX - b.minX;
    b.height = b.maxY - b.minY;
    b.text = b.words.map((w) => w.text).join(' ');
    b.avgLineHeight = b.words.reduce((s, w) => s + w.height, 0) / Math.max(1, b.words.length);
  }
  return [...map.values()];
}

function horizontalOverlapRatio(a, b) {
  const overlap = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const minW = Math.min(a.width, b.width);
  return minW > 0 ? overlap / minW : 0;
}

function looksLikeUnrelatedStoryStart(text) {
  const norm = normalizeText(text);
  // Dateline at the start of a new story, e.g. "గుంటూరు, నవంబరు 28:" or "పట్టాభిపురం, న్యూస్‌టుడే:"
  return /^[\u0C00-\u0C7F()\s]{2,28},\s*(?:న్యూస్‌టుడే|నవంబరు|డిసెంబరు|జనవరి|ఫిబ్రవరి|మార్చి|ఏప్రిల్|మే|జూన్|జూలై|ఆగస్టు|సెప్టెంబరు|అక్టోబరు)/i.test(
    norm
  );
}

/**
 * Compute a safe bounding box around the matched article/caption without attaching nearby unrelated stories.
 */
function computeCropBox(words, hits, pageW, pageH) {
  if (!hits.length) return null;

  const blocks = buildBlockSummaries(words);
  const matchedBlockIds = new Set(hits.map((h) => h.word.block));
  const matchedBlocks = blocks.filter((b) => matchedBlockIds.has(b.block));

  // If multiple matched blocks exist, keep those clustered near the primary (largest/exact) matched block
  matchedBlocks.sort((a, b) => b.words.length - a.words.length);
  const anchor = matchedBlocks[0];
  const cluster = matchedBlocks.filter((b) => {
    const dx = Math.max(0, Math.max(anchor.minX - b.maxX, b.minX - anchor.maxX));
    const dy = Math.max(0, Math.max(anchor.minY - b.maxY, b.minY - anchor.maxY));
    return dx <= pageW * 0.35 && dy <= pageH * 0.16;
  });

  // Expand 1 step only from matched cluster blocks (never chain across unrelated blocks)
  const selectedIds = new Set(cluster.map((b) => b.block));
  for (const cand of blocks) {
    if (selectedIds.has(cand.block)) continue;
    if (looksLikeUnrelatedStoryStart(cand.text)) continue;

    for (const sel of cluster) {
      const overlap = horizontalOverlapRatio(sel, cand);
      if (overlap < 0.55) continue;

      const gapAbove = sel.minY - cand.maxY;
      const gapBelow = cand.minY - sel.maxY;

      const isHeadlineOrCaptionAbove =
        gapAbove >= -10 && gapAbove <= 110 && cand.words.length <= 35;

      const isDirectCaptionBelow =
        gapBelow >= -10 && gapBelow <= 80 && cand.words.length <= 35;

      const isDirectColumnBodyBelow =
        gapBelow >= -10 && gapBelow <= 45 && overlap >= 0.65 && cand.height <= pageH * 0.15;

      if (isHeadlineOrCaptionAbove || isDirectCaptionBelow || isDirectColumnBodyBelow) {
        selectedIds.add(cand.block);
        break;
      }
    }
  }

  const selected = blocks.filter((b) => selectedIds.has(b.block));
  let minX = Math.min(...selected.map((b) => b.minX));
  let minY = Math.min(...selected.map((b) => b.minY));
  let maxX = Math.max(...selected.map((b) => b.maxX));
  let maxY = Math.max(...selected.map((b) => b.maxY));

  // If the top block in the selection is a photo caption (short text), check if there is a photo
  // directly above it (no text block within 340px above) and include the photo safely.
  const topBlock = selected.reduce((best, b) => (b.minY < best.minY ? b : best), selected[0]);
  if (topBlock && topBlock.words.length <= 35) {
    const blockersAbove = blocks.filter(
      (b) =>
        !selectedIds.has(b.block) &&
        b.maxY <= topBlock.minY &&
        b.maxY >= topBlock.minY - 420 &&
        horizontalOverlapRatio(topBlock, b) >= 0.35
    );
    const nearestBlockerBottom = blockersAbove.length
      ? Math.max(...blockersAbove.map((b) => b.maxY))
      : topBlock.minY - 270;
    const photoTop = Math.max(0, nearestBlockerBottom + 10, topBlock.minY - 270);
    if (topBlock.minY - photoTop >= 110) {
      minY = Math.min(minY, photoTop);
    }
  }

  const totalWords = selected.reduce((s, b) => s + b.words.length, 0);
  const boxW = maxX - minX;
  const boxH = maxY - minY;
  const isReliableArticle =
    totalWords >= 12 &&
    boxW <= pageW * 0.82 &&
    boxH <= pageH * 0.68 &&
    boxW >= 180 &&
    boxH >= 60;

  if (!isReliableArticle) {
    // Uncertain boundary: fall back to a readable "Mention crop" centered on the matched words
    const h = hits[0].word;
    const padX = Math.round(Math.min(340, pageW * 0.16));
    const padY = Math.round(Math.min(260, pageH * 0.08));
    const cx = h.left + h.width / 2;
    const cy = h.top + h.height / 2;
    return {
      x: Math.max(0, Math.round(cx - padX)),
      y: Math.max(0, Math.round(cy - padY)),
      w: Math.min(pageW, Math.round(padX * 2)),
      h: Math.min(pageH, Math.round(padY * 2)),
      kind: 'mention_crop',
    };
  }

  const padX = 24;
  const padY = 16;
  const x = Math.max(0, Math.round(minX - padX));
  const y = Math.max(0, Math.round(minY - padY));
  const w = Math.min(pageW - x, Math.round(maxX - minX + padX * 2));
  const h = Math.min(pageH - y, Math.round(maxY - minY + padY * 2));

  return { x, y, w, h, kind: 'article' };
}

/**
 * Locate matched words using full-page TSV, falling back to 2x3 tiled TSV with exact tile offsets.
 */
async function locateMatchedWordsWithOffsets(ocrImagePath, pageW, pageH) {
  let words = await runTesseractTsv(ocrImagePath, 3);
  let hits = findMatchedWordHits(words);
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
          const tileHits = findMatchedWordHits(shifted);
          if (tileHits.length > 0) {
            return { words: shifted, hits: tileHits };
          }
        }
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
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

  // For publishers with separate photo (.jpg) + transparent text (.png) layers (Eenadu, AJ),
  // composite the crisp .png text over the .jpg background using ffmpeg.
  if (hasJpg && hasPng && (pubSlug === 'eenadu' || pubSlug === 'andhrajyothy')) {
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
              '-filter_complex', `[0:v]scale=${pngDims.width}:${pngDims.height}[bg];[bg][1:v]overlay=0:0`,
              '-q:v', '2',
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
  imageUrl,
  pageUrl,
  publisherClippingUrl = null,
  status = 'ok',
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
  const fileName = `${safeEdition}_${pageId}.jpg`;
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

  const { words, hits } = await locateMatchedWordsWithOffsets(ocrSourcePath, ocrDims.width, ocrDims.height);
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

  // Scale OCR coordinates to the composite crop image dimensions
  const scaleX = cropDims.width / ocrDims.width;
  const scaleY = cropDims.height / ocrDims.height;
  const sx = Math.max(0, Math.round(box.x * scaleX));
  const sy = Math.max(0, Math.round(box.y * scaleY));
  const sw = Math.min(cropDims.width - sx, Math.round(box.w * scaleX));
  const sh = Math.min(cropDims.height - sy, Math.round(box.h * scaleY));

  await execFileAsync(
    'ffmpeg',
    ['-y', '-i', cropSourcePath, '-vf', `crop=${sw}:${sh}:${sx}:${sy}`, '-q:v', '2', outPath],
    { timeout: 20000 }
  );

  const buf = await fs.readFile(outPath);
  const hash = crypto.createHash('sha256').update(buf).digest('hex');

  return {
    clippingPath: relPath,
    clippingKind: box.kind,
    clippingReason: null,
    clippingHash: hash,
  };
}
