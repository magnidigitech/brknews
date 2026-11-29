import fs from 'node:fs';
import path from 'node:path';
import { toSlashDate, withRetries, getSharedBrowser } from './utils.js';
import { downloadAndOcrImage, mapWithPool } from '../ocr.js';
import { getAuthFilePath } from '../auth.js';

const PUBLISHER = 'Sakshi';
const EDITION_ID = '32';
const DEFAULT_EDITION = 'Guntur';

function buildPageUrl(slashDate, pageId, editionId = EDITION_ID, editionSlug = 'Guntur') {
  return `https://epaper.sakshi.com/${editionSlug}?eid=${editionId}&edate=${slashDate}&pgid=${pageId}&device=desktop&view=3`;
}

export async function scanSakshi(isoDate, { onPageResult, onEvent, bypassCache = false, editionId = EDITION_ID, editionSlug = 'Guntur', editionName = DEFAULT_EDITION } = {}) {
  onEvent?.({ type: 'discovering', publisher: PUBLISHER, edition: editionName });
  const slashDate = toSlashDate(isoDate);
  const entryUrl = `https://epaper.sakshi.com/${editionSlug}?eid=${editionId}&edate=${slashDate}&device=desktop&view=3`;

  const authPath = getAuthFilePath('sakshi');
  const hasAuthFile = fs.existsSync(authPath);
  let browser;
  let context;
  try {
    browser = await getSharedBrowser();
    const contextOptions = {
      viewport: { width: 1280, height: 800 },
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };
    if (hasAuthFile) {
      contextOptions.storageState = authPath;
    }
    context = await browser.newContext(contextOptions);

    if (process.env.SAKSHI_COOKIE) {
      const cookies = process.env.SAKSHI_COOKIE.split(';')
        .map((c) => c.trim())
        .filter(Boolean)
        .map((c) => {
          const eq = c.indexOf('=');
          return {
            name: c.slice(0, eq).trim(),
            value: c.slice(eq + 1).trim(),
            domain: 'epaper.sakshi.com',
            path: '/',
          };
        });
      if (cookies.length) await context.addCookies(cookies);
    }

    const page = await context.newPage();
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForTimeout(2000);

    const finalUrl = page.url();
    const isLoginRedirect =
      finalUrl.toLowerCase().includes('/login') ||
      (await page.locator('#txt_Normallogmobileno, #txt_soclogmobileno').count()) > 0;

    if (isLoginRedirect) {
      const message = 'Access required — Sakshi redirected to sign-in. Configure authorized session to enable automated discovery.';
      onEvent?.({
        type: 'source_done',
        publisher: PUBLISHER,
        edition: DEFAULT_EDITION,
        status: 'access_required',
        message,
        pagesDiscovered: 0,
        pagesScanned: 0,
        pagesFailed: 0,
      });
      return {
        publisher: PUBLISHER,
        edition: DEFAULT_EDITION,
        status: 'access_required',
        message,
        pagesDiscovered: 0,
        pagesScanned: 0,
        pagesFailed: 0,
        pageIds: [],
        sampleUrl: null,
      };
    }

    await page.waitForFunction(
      () => document.querySelectorAll('select#ddl_Pages option').length > 0,
      { timeout: 15000 }
    );
    const pages = await page.evaluate(() =>
      Array.from(document.querySelectorAll('select#ddl_Pages option')).map((o) => ({
        pageId: o.value,
        pageLabel: o.textContent?.trim() || '',
      }))
    );

    onEvent?.({
      type: 'discovered',
      publisher: PUBLISHER,
      edition: editionName,
      pagesDiscovered: pages.length,
    });

    // Resolve image URLs from reader (skip if already cached locally)
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      p.pageUrl = buildPageUrl(slashDate, p.pageId, editionId, editionSlug);
      const jpgCache = path.join('data', 'cache', 'sakshi', isoDate, `${p.pageId}.jpg`);
      if (fs.existsSync(jpgCache)) continue;
      try {
        const prevSrc = await page.evaluate(
          () => document.querySelector('#imgmain1')?.getAttribute('src') || ''
        );
        if (i > 0) {
          await page.evaluate((pgid) => {
            const ddl = document.querySelector('select#ddl_Pages');
            if (ddl && ddl.value !== pgid) {
              ddl.value = pgid;
              ddl.dispatchEvent(new Event('change', { bubbles: true }));
              if (window.jQuery) window.jQuery(ddl).trigger('change');
            }
          }, p.pageId);
          await page
            .waitForFunction(
              (oldSrc) => {
                const s = document.querySelector('#imgmain1')?.getAttribute('src') || '';
                return s && s !== oldSrc;
              },
              prevSrc,
              { timeout: 4000 }
            )
            .catch(() => {});
        }
        p.imageUrl = await page.evaluate(
          () => document.querySelector('#imgmain1')?.getAttribute('src') || ''
        );
        p.pngUrl = await page.evaluate(
          () => document.querySelector('#imgmain2')?.getAttribute('src') || ''
        );
      } catch {
        p.imageUrl = '';
      }
    }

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
        const jpgCache = path.join('data', 'cache', 'sakshi', isoDate, `${p.pageId}.jpg`);
        const pngCache = path.join('data', 'cache', 'sakshi', isoDate, `${p.pageId}.png`);
        const pngUrl = p.pngUrl || (p.imageUrl && /_hr\.jpg$/i.test(p.imageUrl) ? p.imageUrl.replace(/_hr\.jpg$/i, '_hr.png') : null);

        let combinedText = '';
        const regions = [];
        let pngChars = 0;

        if (pngUrl || fs.existsSync(pngCache)) {
          try {
            const pngOcr = await withRetries(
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
                return downloadAndOcrImage(pngUrl, pngCache, p.pageUrl, { layered: true, bypassCache });
              },
              { maxAttempts: 2, label: `Sakshi PNG OCR page ${p.pageId}` }
            );
            pngChars = pngOcr.text.trim().length;
            combinedText += pngOcr.text + '\n';
            if (pngOcr.regions) regions.push(...pngOcr.regions);
          } catch {
            // Optional PNG layer
          }
        }

        if (pngChars < 1500) {
          if (!p.imageUrl && !fs.existsSync(jpgCache)) {
            throw new Error('No page image URL found');
          }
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
              return downloadAndOcrImage(p.imageUrl, jpgCache, p.pageUrl, { layered: pngChars === 0, bypassCache });
            },
            {
              maxAttempts: 3,
              label: `Sakshi OCR page ${p.pageId}`,
              onRetry: (attempt, maxAttempts) => {
                onEvent?.({
                  type: 'page_retry',
                  publisher: PUBLISHER,
                  edition: editionName,
                  pageIndex,
                  totalInEdition,
                  pageId: p.pageId,
                  pageLabel: p.pageLabel,
                  attempt,
                  maxAttempts,
                });
              },
            }
          );
          combinedText += ocr.text;
          if (ocr.regions) regions.push(...ocr.regions);
        }

        if (!combinedText || combinedText.trim().length === 0) {
          throw new Error('Unreadable page: 0 OCR characters');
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
          status: 'ok',
          text: combinedText,
          regions,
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
          status: 'failed',
          error: err.message,
        });
      }
    });

    const status = pagesFailed === 0 ? 'ok' : pagesScanned > 0 ? 'partial' : 'unavailable';
    const message = `Scanned ${pagesScanned}/${pages.length} pages`;
    onEvent?.({
      type: 'source_done',
      publisher: PUBLISHER,
      edition: editionName,
      status,
      message,
      pagesDiscovered: pages.length,
      pagesScanned,
      pagesFailed,
    });

    return {
      publisher: PUBLISHER,
      edition: editionName,
      status,
      message,
      pagesDiscovered: pages.length,
      pagesScanned,
      pagesFailed,
      pageIds: pages,
      sampleUrl: pages[0] ? buildPageUrl(slashDate, pages[0].pageId, editionId, editionSlug) : null,
    };
  } catch (err) {
    const message = `Sakshi (${editionName}) unavailable: ${err.message}`;
    onEvent?.({
      type: 'source_done',
      publisher: PUBLISHER,
      edition: editionName,
      status: 'unavailable',
      message,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
    });
    return {
      publisher: PUBLISHER,
      edition: editionName,
      status: 'unavailable',
      message,
      pagesDiscovered: 0,
      pagesScanned: 0,
      pagesFailed: 0,
      pageIds: [],
      sampleUrl: null,
    };
  } finally {
    await context?.close();
  }
}
