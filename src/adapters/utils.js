import fs from 'node:fs';
import { chromium } from 'playwright-core';

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const CHROME_PATH =
  process.env.CHROME_PATH ||
  (process.platform === 'darwin' && fs.existsSync(MAC_CHROME) ? MAC_CHROME : undefined);

/**
 * Convert YYYY-MM-DD -> DD/MM/YYYY
 */
export function toSlashDate(isoDate) {
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Get today's date in Asia/Kolkata as YYYY-MM-DD
 */
export function todayKolkataIso() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(new Date());
}

/**
 * Bounded retry helper with exponential backoff.
 */
export async function withRetries(
  fn,
  { maxAttempts = 3, baseDelayMs = 1200, label = 'op', onRetry } = {}
) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        onRetry?.(attempt + 1, maxAttempts, err);
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw new Error(`${label} failed after ${maxAttempts} attempts: ${lastErr?.message || lastErr}`);
}

let sharedBrowser = null;

export async function launchBrowser() {
  const opts = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  };
  if (CHROME_PATH) opts.executablePath = CHROME_PATH;
  return chromium.launch(opts);
}

export async function getSharedBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }
  sharedBrowser = await launchBrowser();
  sharedBrowser.on('disconnected', () => {
    sharedBrowser = null;
  });
  return sharedBrowser;
}

export async function closeSharedBrowser() {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
}
