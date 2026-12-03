import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { getOcrCache, setOcrCache } from './db.js';

const execFileAsync = promisify(execFile);
const ocrContext = new AsyncLocalStorage();
const MAX_OCR_WIDTH = Number(process.env.OCR_MAX_WIDTH || 2400);

export function runWithOcrOptions(options, fn) {
  return ocrContext.run({ ...(ocrContext.getStore() || {}), ...options }, fn);
}

const TESSDATA_DIR =
  process.env.TESSDATA_PREFIX ||
  (fsSync.existsSync('/opt/homebrew/share/tessdata') ? '/opt/homebrew/share/tessdata' : undefined);
export const OCR_CONFIG_VERSION = 'tel+eng-v3-png-native';

async function runTesseract(absPath, psm, lang = 'tel+eng') {
  const env = { ...process.env, OMP_THREAD_LIMIT: '1' };
  if (TESSDATA_DIR) env.TESSDATA_PREFIX = TESSDATA_DIR;
  const signal = ocrContext.getStore()?.signal;
  if (signal?.aborted) {
    throw Object.assign(new Error('Scan stopped by user'), { name: 'ScanAbortedError' });
  }
  const { stdout } = await execFileAsync(
    'tesseract',
    [absPath, 'stdout', '-l', lang, '--psm', String(psm)],
    {
      env,
      maxBuffer: 25 * 1024 * 1024,
      timeout: 90000,
      ...(signal ? { signal } : {}),
    }
  );
  return stdout || '';
}

async function prepareOcrInputImage(absPath, maxWidth = MAX_OCR_WIDTH) {
  // Never downscale or JPEG-recompress crisp .png text layers (Eenadu, AJ, Sakshi)
  if (!maxWidth || maxWidth <= 0 || absPath.toLowerCase().endsWith('.png')) {
    return { ocrPath: absPath, cleanup: async () => {} };
  }
  const { width } = await getImageDimensions(absPath);
  if (!width || width <= maxWidth) {
    return { ocrPath: absPath, cleanup: async () => {} };
  }
  const tmpPath = path.join(os.tmpdir(), `ocr-${crypto.randomUUID()}.jpg`);
  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-i', absPath, '-vf', `scale=${maxWidth}:-2`, '-q:v', '3', tmpPath],
      { timeout: 15000 }
    );
    return {
      ocrPath: tmpPath,
      cleanup: () => fs.rm(tmpPath, { force: true }).catch(() => {}),
    };
  } catch {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    return { ocrPath: absPath, cleanup: async () => {} };
  }
}

/**
 * Run Tesseract OCR on an image file inside the workspace.
 * Downscales oversized images into a temp file for faster OCR while keeping the original intact.
 * Falls back to --psm 11 (sparse text) when --psm 3 returns < 50 chars.
 */
export async function runOcrOnImage(imagePath, { lang = 'tel+eng', maxWidth = MAX_OCR_WIDTH } = {}) {
  const absPath = path.resolve(imagePath);
  const { ocrPath, cleanup } = await prepareOcrInputImage(absPath, maxWidth);
  try {
    let text = await runTesseract(ocrPath, 3, lang);
    if (text.trim().length < 50) {
      const sparse = await runTesseract(ocrPath, 11, lang);
      if (sparse.trim().length > text.trim().length) {
        text = sparse;
      }
    }
    return text;
  } finally {
    await cleanup();
  }
}

async function getImageDimensions(absPath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', absPath],
      { timeout: 5000 }
    );
    const [w, h] = stdout.trim().split('x').map(Number);
    return { width: w || 0, height: h || 0 };
  } catch {
    return { width: 0, height: 0 };
  }
}

/**
 * Run full-page OCR AND overlapping 2x3 column/region crop OCR on high-res newspaper pages.
 * Used for deep verification and as a fallback for sparse/low-quality or partial-match pages.
 */
export async function runLayeredOcrOnImage(imagePath, { lang = 'tel+eng' } = {}) {
  const absPath = path.resolve(imagePath);
  const fullText = await runOcrOnImage(absPath, { lang });
  const regions = [{ regionId: 'full_page', text: fullText }];

  const { width, height } = await getImageDimensions(absPath);
  if (width < 1200 || height < 1500) {
    return { fullText, regions };
  }

  const tmpDir = path.join(path.dirname(absPath), `.tiles-${path.basename(absPath, path.extname(absPath))}`);
  await fs.mkdir(tmpDir, { recursive: true });

  const tileSpecs = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 2; c++) {
      const cw = Math.round(width * 0.56);
      const ch = Math.round(height * 0.38);
      const ox = c === 0 ? 0 : width - cw;
      const oy = r === 0 ? 0 : r === 1 ? Math.round(height * 0.31) : height - ch;
      tileSpecs.push({
        regionId: `col_${c + 1}_row_${r + 1}`,
        cw,
        ch,
        ox,
        oy,
        outPath: path.join(tmpDir, `tile_${r}_${c}.jpg`),
      });
    }
  }

  try {
    for (let i = 0; i < tileSpecs.length; i += 4) {
      const batch = tileSpecs.slice(i, i + 4);
      const batchResults = await Promise.all(
        batch.map(async (t) => {
          await execFileAsync(
            'ffmpeg',
            ['-y', '-i', absPath, '-vf', `crop=${t.cw}:${t.ch}:${t.ox}:${t.oy}`, '-q:v', '2', t.outPath],
            { timeout: 15000 }
          );
          const text = await runOcrOnImage(t.outPath, { lang });
          return { regionId: t.regionId, text };
        })
      );
      regions.push(...batchResults);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const combined = regions.map((r) => r.text).filter(Boolean).join('\n');
  return { fullText: combined.length > fullText.length ? combined : fullText, regions };
}

/**
 * Fast OCR with smart deep fallback:
 * Runs 1 fast full-page pass (--psm 3, OMP_THREAD_LIMIT=1), and triggers 2x3 deep crop OCR
 * only if the output is sparse (< 1500 chars) or contains a partial Ramakrishna/Bhashyam signal.
 */
async function runFastWithDeepFallback(absPath, { lang = 'tel+eng' } = {}) {
  const fullText = await runOcrOnImage(absPath, { lang });
  const needsDeep =
    fullText.trim().length < 1500 ||
    (/రామకృష్ణ|భాష్యం|ramakrishna|rama\s*krishna|bhashyam/i.test(fullText) &&
      !/భాష్యం\s*రామకృష్ణ|\bbhashyam\s+rama\s*krishna\b/i.test(fullText));

  if (!needsDeep) {
    return { fullText, regions: [{ regionId: 'full_page', text: fullText }] };
  }

  const { width, height } = await getImageDimensions(absPath);
  if (width < 1200 || height < 1500) {
    return { fullText, regions: [{ regionId: 'full_page', text: fullText }] };
  }

  return runLayeredOcrOnImage(absPath, { lang });
}

/**
 * Download an image URL (or reuse cached bytes if unchanged) and run cached OCR by (imageHash, ocrConfig).
 */
export async function downloadAndOcrImage(imageUrl, cachePath, referer, { layered = true, bypassCache = false, lang = 'tel+eng' } = {}) {
  await fs.mkdir(path.dirname(cachePath), { recursive: true });

  let buf = null;
  if (!bypassCache) {
    try {
      const existing = await fs.readFile(cachePath);
      if (existing.length >= 5000) buf = existing;
    } catch {
      // Not cached locally yet
    }
  }

  if (!buf) {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    };
    if (referer) headers.Referer = referer;

    const ctxSignal = ocrContext.getStore()?.signal;
    if (ctxSignal?.aborted) {
      throw Object.assign(new Error('Scan stopped by user'), { name: 'ScanAbortedError' });
    }
    const fetchSignal = ctxSignal
      ? AbortSignal.any([AbortSignal.timeout(30000), ctxSignal])
      : AbortSignal.timeout(30000);
    const res = await fetch(imageUrl, { headers, signal: fetchSignal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} downloading ${imageUrl}`);
    }
    buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 5000) {
      throw new Error(`Image too small (${buf.length} bytes) from ${imageUrl}`);
    }
    await fs.writeFile(cachePath, buf);
  }

  const ctxOpts = ocrContext.getStore() || {};
  const effectiveLayered = layered && !ctxOpts.fastOnly;

  const imageHash = crypto.createHash('sha256').update(buf).digest('hex');
  const langSuffix = lang && lang !== 'tel+eng' ? `-${lang}` : '';
  const configKey = effectiveLayered ? `${OCR_CONFIG_VERSION}${langSuffix}` : `${OCR_CONFIG_VERSION}${langSuffix}-single`;
  if (!bypassCache) {
    const cached = getOcrCache(imageHash, configKey);
    if (cached) {
      return { text: cached.fullText, regions: cached.regions, bytes: buf.length, cacheHit: true };
    }
  }

  const result = effectiveLayered
    ? await runFastWithDeepFallback(path.resolve(cachePath), { lang })
    : await (async () => {
        const text = await runOcrOnImage(cachePath, { lang });
        return { fullText: text, regions: [{ regionId: 'full_page', text }] };
      })();

  setOcrCache(imageHash, configKey, result);
  return { text: result.fullText, regions: result.regions, bytes: buf.length, cacheHit: false };
}

/**
 * Bounded concurrency worker pool helper.
 */
export async function mapWithPool(items, concurrency, workerFn) {
  const defaultLimit = Number(process.env.OCR_CONCURRENCY || 0) || Math.min(4, Math.max(1, os.cpus().length));
  const effectiveConcurrency = Math.min(concurrency || defaultLimit, defaultLimit);
  const results = new Array(items.length);
  let nextIdx = 0;
  const signal = ocrContext.getStore()?.signal;
  const workers = Array.from({ length: Math.min(effectiveConcurrency, items.length) }, async () => {
    while (true) {
      if (signal?.aborted) break;
      const i = nextIdx++;
      if (i >= items.length) break;
      results[i] = await workerFn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Convert a PDF file to PNG page images using pdftoppm and return their paths.
 */
export async function pdfToImages(pdfPath, outputDir) {
  await fs.mkdir(outputDir, { recursive: true });
  const prefix = path.join(outputDir, 'page');
  await execFileAsync('pdftoppm', ['-png', '-r', '200', path.resolve(pdfPath), prefix], {
    timeout: 120000,
  });
  const files = (await fs.readdir(outputDir))
    .filter((f) => f.startsWith('page-') && f.endsWith('.png'))
    .sort();
  return files.map((f) => path.join(outputDir, f));
}
