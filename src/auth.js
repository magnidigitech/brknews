import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { CHROME_PATH, getSharedBrowser, toSlashDate, todayKolkataIso } from './adapters/utils.js';
import { updatePublicationStatus } from './db.js';

const AUTH_DIR = path.resolve(process.cwd(), 'data', 'auth');
fs.mkdirSync(AUTH_DIR, { recursive: true });

// Keep active visible login browser contexts per adapterKey so "Check connection" can capture storageState
const activeLoginSessions = new Map();

export function getAuthFilePath(adapterKey) {
  const safe = String(adapterKey || '').replace(/[^a-z0-9_-]/gi, '');
  const primary = path.join(AUTH_DIR, `${safe}-auth.json`);
  if (fs.existsSync(primary)) return primary;
  if (safe === 'sakshi') {
    const legacy = path.resolve(process.cwd(), 'data', 'sakshi-auth.json');
    if (fs.existsSync(legacy)) return legacy;
  }
  return primary;
}

export function hasSavedAuth(adapterKey) {
  return fs.existsSync(getAuthFilePath(adapterKey));
}

function saveStorageStateSecurely(adapterKey, state) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const target = path.join(AUTH_DIR, `${String(adapterKey).replace(/[^a-z0-9_-]/gi, '')}-auth.json`);
  fs.writeFileSync(target, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.chmodSync(target, 0o600);
  return target;
}

export function buildEditionCheckUrl(pub, isoDate) {
  const slashDate = toSlashDate(isoDate);
  if (pub.adapter_key === 'eenadu') {
    return `https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${pub.edition_id || '10'}`;
  }
  if (pub.adapter_key === 'andhrajyothy') {
    const slug = pub.edition_slug || 'Guntur_Main';
    return `https://epaper.andhrajyothy.com/${slug}?eid=${pub.edition_id || '1'}&edate=${slashDate}&device=desktop&view=3`;
  }
  if (pub.adapter_key === 'sakshi') {
    const slug = pub.edition_slug || 'Guntur';
    return `https://epaper.sakshi.com/${slug}?eid=${pub.edition_id || '32'}&edate=${slashDate}&device=desktop&view=3`;
  }
  if (pub.adapter_key === 'visalaandhra') {
    const slug = pub.edition_slug || 'Guntur';
    return `https://epaper.visalaandhra.com/${slug}?eid=${pub.edition_id || '12'}&edate=${slashDate}&device=desktop&view=3`;
  }
  if (pub.adapter_key === 'prajasakti') {
    const slug = pub.edition_slug || 'guntur-57';
    return `https://epaper.prajasakti.com/supplement/${slug}/${isoDate}?page=1&type=fullview`;
  }
  if (pub.adapter_key === 'prabhanews') {
    const section = pub.edition_id || 'Andhra Pradesh Mains';
    const edition = pub.edition_slug || pub.edition_name || 'Guntur Main';
    return `https://epaper.prabhanews.com/viewer/?date=${isoDate}&section=${encodeURIComponent(section)}&edition=${encodeURIComponent(edition)}&page=1`;
  }
  if (pub.adapter_key === 'thehansindia') {
    return `https://epaper.thehansindia.com/Home/Index?eid=${pub.edition_id || '4'}&edate=${slashDate}`;
  }
  if (pub.adapter_key === 'andhrapatrika') {
    const monthsFull = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    const [yyyy, mm, dd] = isoDate.split('-');
    const mon = monthsFull[parseInt(mm, 10) - 1] || 'january';
    const prefix = pub.edition_slug || 'andhrapatrika-vja-main-edition-telugu-daily';
    return `https://www.andhrapatrikaa.com/edition/${prefix}-${mon}-${dd}-${yyyy}`;
  }
  if (pub.adapter_key === 'penpower') {
    return `https://epaper.penpower.in/paper.php?date=${encodeURIComponent(isoDate)}&edition=${encodeURIComponent(pub.edition_id || '22')}`;
  }
  return pub.source_url;
}

export function importAuthSession(adapterKey, storageState) {
  const parsed = typeof storageState === 'string' ? JSON.parse(storageState) : storageState;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cookies)) {
    throw new Error('Invalid Playwright storageState JSON (expected cookies array).');
  }
  return writeAuthState(adapterKey, parsed);
}

/**
 * Open a visible Chrome window dedicated to this publisher so the user can sign in directly.
 */
export async function openPublisherLoginWindow(pub) {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new Error(
      `Headless Linux VPS has no GUI display for interactive sign-in. Sign in on your Mac, copy data/auth/${pub.adapter_key}-auth.json to the VPS data/auth/ directory (or POST it to /api/publications/${pub.id}/import-auth), then click Check connection.`
    );
  }
  const key = pub.adapter_key;
  const existing = activeLoginSessions.get(key);
  if (existing) {
    try {
      await existing.page.bringToFront();
      return { opened: true, reused: true, publisher: pub.publisher };
    } catch {
      activeLoginSessions.delete(key);
    }
  }

  const browser = await chromium.launch({
    ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
    headless: false,
    args: ['--no-sandbox'],
  });
  const contextOptions = { viewport: { width: 1280, height: 860 } };
  if (hasSavedAuth(key)) {
    contextOptions.storageState = getAuthFilePath(key);
  }
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  const url = buildEditionCheckUrl(pub, todayKolkataIso());
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});

  const saveAndCleanup = async () => {
    try {
      const state = await context.storageState();
      saveStorageStateSecurely(key, state);
    } catch {
      // Browser may already be closed
    }
    activeLoginSessions.delete(key);
  };

  browser.on('disconnected', () => {
    activeLoginSessions.delete(key);
  });
  page.on('close', saveAndCleanup);

  activeLoginSessions.set(key, { browser, context, page });
  return { opened: true, reused: false, publisher: pub.publisher };
}

/**
 * Verify publisher access by loading the selected edition and discovering its pages.
 * Captures session from the active login window if open.
 */
export async function checkPublisherConnection(pub, isoDate = todayKolkataIso()) {
  const key = pub.adapter_key;
  const active = activeLoginSessions.get(key);
  if (active) {
    try {
      const state = await active.context.storageState();
      saveStorageStateSecurely(key, state);
    } catch {
      // Ignore if window was closed
    }
  }

  const url = buildEditionCheckUrl(pub, isoDate);
  const browser = await getSharedBrowser();
  const contextOptions = { viewport: { width: 1280, height: 800 } };
  if (hasSavedAuth(key)) {
    contextOptions.storageState = getAuthFilePath(key);
  }
  const context = await browser.newContext(contextOptions);

  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await page.waitForTimeout(2500);

    const finalUrl = page.url();
    const isLoginWall =
      finalUrl.toLowerCase().includes('/login') ||
      (await page.locator('#txt_Normallogmobileno, #txt_soclogmobileno').count()) > 0;

    if (isLoginWall) {
      updatePublicationStatus(pub.id, {
        accessStatus: 'sign_in_required',
        requiresAuth: true,
        lastError: 'Sign-in required',
      });
      return {
        connected: false,
        accessStatus: 'sign_in_required',
        pagesDiscovered: 0,
        message: 'Sign-in required — publisher redirected to login.',
      };
    }

    const selectSel = key === 'eenadu' ? 'select#myPageList option' : 'select#ddl_Pages option';
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length > 0, selectSel, {
      timeout: 15000,
    }).catch(() => {});

    const pagesCount = await page.evaluate(
      (sel) => document.querySelectorAll(sel).length,
      selectSel
    );

    if (pagesCount === 0) {
      updatePublicationStatus(pub.id, {
        accessStatus: 'unavailable',
        lastError: 'Reader loaded but no pages were discovered',
      });
      return {
        connected: false,
        accessStatus: 'unavailable',
        pagesDiscovered: 0,
        message: 'No pages discovered for this edition.',
      };
    }

    // Save refreshed state & close login window if open
    const refreshedState = await context.storageState();
    saveStorageStateSecurely(key, refreshedState);
    if (active) {
      await active.browser.close().catch(() => {});
      activeLoginSessions.delete(key);
    }

    updatePublicationStatus(pub.id, {
      accessStatus: 'ok',
      lastError: null,
    });
    return {
      connected: true,
      accessStatus: 'ok',
      pagesDiscovered: pagesCount,
      message: `Connected — discovered ${pagesCount} pages.`,
    };
  } finally {
    await context.close();
  }
}

export async function disconnectPublisher(pub) {
  const key = pub.adapter_key;
  const active = activeLoginSessions.get(key);
  if (active) {
    await active.browser.close().catch(() => {});
    activeLoginSessions.delete(key);
  }
  const authFile = getAuthFilePath(key);
  if (fs.existsSync(authFile)) {
    fs.unlinkSync(authFile);
  }
  updatePublicationStatus(pub.id, {
    accessStatus: pub.requires_auth ? 'sign_in_required' : 'unknown',
    lastError: 'Disconnected by user',
  });
  return { disconnected: true, publisher: pub.publisher };
}
