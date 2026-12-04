import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import cron from 'node-cron';
import fs from 'node:fs';
import path from 'node:path';
if (fs.existsSync('.env')) {
  process.loadEnvFile('.env');
}
import {
  getMentions,
  getLatestScanForDate,
  getRecentScans,
  getScanById,
  updateMentionStatus,
  listPublications,
  getPublicationById,
  upsertPublication,
  setPublicationEnabled,
  getScannedPagesForDate,
  listExclusiveAutomations,
  getExclusiveAutomationById,
  createExclusiveAutomation,
  setExclusiveAutomationEnabled,
  deleteExclusiveAutomation,
  saveExclusiveScanRun,
  listExclusiveScanRuns,
} from './db.js';
import { generateMentionClipping, generateAllStoryClippings } from './clipping.js';
import { mapWithPool } from './ocr.js';
import { runScan, startScan, stopActiveScan, runExclusiveAutomation, scanUploadedFile, isScanRunning, getActiveScanInfo } from './scanner.js';
import { matchExclusiveKeywords, getDefaultKeywordsSummary } from './matcher.js';
import { importScanBundle, pushScanToRemote } from './sync.js';
import { discoverCapitalVoiceIssue } from './adapters/capitalvoice.js';
import { todayKolkataIso } from './adapters/utils.js';
import { buildDigestData, deliverTelegramDigest, deliverWebhookDigest, verifyClippingToken } from './digest.js';
import { groupMentionsByStory } from './grouping.js';
import { SUPPORTED_CATALOG, validatePastedEdition } from './publications.js';
import {
  openPublisherLoginWindow,
  checkPublisherConnection,
  disconnectPublisher,
  importAuthSession,
  buildEditionCheckUrl,
} from './auth.js';

const PORT = Number(process.env.PORT || 3080);
const UPLOAD_DIR = path.resolve(process.cwd(), 'data', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 35 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /\.(pdf|png|jpe?g|webp)$/i.test(file.originalname);
    cb(ok ? null : new Error('Only PDF, PNG, JPG, or WEBP files are supported'), ok);
  },
});

const app = express();
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: false }));

const AUTH_ENABLED = Boolean(process.env.APP_AUTH_USER && process.env.APP_AUTH_PASS);
const SESSION_COOKIE_NAME = 'epaper_session';

function getSessionSecret() {
  return crypto
    .createHash('sha256')
    .update(`session:${process.env.APP_AUTH_USER || ''}:${process.env.APP_AUTH_PASS || ''}`)
    .digest();
}

function signSessionToken(user) {
  const exp = String(Date.now() + 7 * 24 * 3600 * 1000);
  const payload = `${user}|${exp}`;
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('hex');
  return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sig}`;
}

function verifySessionToken(token) {
  if (!AUTH_ENABLED || !token || typeof token !== 'string') return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const b64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let payload;
  try {
    payload = Buffer.from(b64, 'base64url').toString('utf8');
  } catch {
    return false;
  }
  const parts = payload.split('|');
  if (parts.length !== 2) return false;
  const [user, exp] = parts;
  if (user !== process.env.APP_AUTH_USER || !/^\d+$/.test(exp) || Number(exp) < Date.now()) {
    return false;
  }
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return '';
}

function isAuthenticatedRequest(req) {
  if (!AUTH_ENABLED) return true;
  if (verifySessionToken(getCookie(req, SESSION_COOKIE_NAME))) return true;
  if (getCookie(req, 'epaper_logged_out') === '1') return false;
  const header = req.headers.authorization || '';
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx !== -1) {
      const expectedUser = Buffer.from(process.env.APP_AUTH_USER, 'utf8');
      const expectedPass = Buffer.from(process.env.APP_AUTH_PASS, 'utf8');
      const u = Buffer.from(decoded.slice(0, idx), 'utf8');
      const p = Buffer.from(decoded.slice(idx + 1), 'utf8');
      if (
        u.length === expectedUser.length &&
        p.length === expectedPass.length &&
        crypto.timingSafeEqual(u, expectedUser) &&
        crypto.timingSafeEqual(p, expectedPass)
      ) {
        return true;
      }
    }
  }
  return false;
}

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true });
});

app.get('/login', (req, res) => {
  if (!AUTH_ENABLED || verifySessionToken(getCookie(req, SESSION_COOKIE_NAME))) {
    return res.redirect('/');
  }
  res.sendFile(path.resolve(process.cwd(), 'public', 'login.html'));
});

app.post('/login', (req, res) => {
  if (!AUTH_ENABLED) {
    return req.is('application/json') ? res.json({ ok: true }) : res.redirect('/');
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const expectedUser = Buffer.from(process.env.APP_AUTH_USER, 'utf8');
  const expectedPass = Buffer.from(process.env.APP_AUTH_PASS, 'utf8');
  const u = Buffer.from(username, 'utf8');
  const p = Buffer.from(password, 'utf8');
  const valid =
    u.length === expectedUser.length &&
    p.length === expectedPass.length &&
    crypto.timingSafeEqual(u, expectedUser) &&
    crypto.timingSafeEqual(p, expectedPass);

  if (!valid) {
    if (req.is('application/json')) {
      return res.status(401).json({ error: 'Invalid username or password.' });
    }
    return res.redirect('/login?error=1');
  }

  const token = signSessionToken(username);
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const secureAttr = isHttps ? '; Secure' : '';
  res.setHeader('Set-Cookie', [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}${secureAttr}`,
    `epaper_logged_out=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
  ]);
  if (req.is('application/json')) {
    return res.json({ ok: true });
  }
  return res.redirect('/');
});

function handleLogout(req, res) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const secureAttr = isHttps ? '; Secure' : '';
  res.setHeader('Set-Cookie', [
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secureAttr}`,
    `epaper_logged_out=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secureAttr}`,
  ]);
  res.redirect('/login');
}

app.post('/logout', handleLogout);
app.get('/logout', handleLogout);

// App-level session & Basic Auth protecting dashboard and API routes
if (AUTH_ENABLED) {
  app.use((req, res, next) => {
    if (
      req.path === '/health' ||
      req.path === '/login' ||
      req.path === '/logout' ||
      req.path === '/styles.css' ||
      req.path.startsWith('/logos/') ||
      req.path === '/api/whatsapp/webhook' ||
      (req.path === '/api/clipping' &&
        req.query?.token &&
        verifyClippingToken(String(req.query.path || ''), String(req.query.token)))
    ) {
      return next();
    }
    if (isAuthenticatedRequest(req)) {
      return next();
    }
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.path === '/') {
      return res.status(200).sendFile(path.resolve(process.cwd(), 'public', 'login.html'));
    }
    return res.redirect('/login');
  });
}

app.use('/uploads', express.static(UPLOAD_DIR));
app.use(express.static(path.resolve(process.cwd(), 'public')));

app.get('/review', (req, res) => {
  res.sendFile(path.resolve(process.cwd(), 'public', 'review.html'));
});

app.get('/history', (req, res) => {
  res.sendFile(path.resolve(process.cwd(), 'public', 'history.html'));
});

app.get('/epapers', (req, res) => {
  res.sendFile(path.resolve(process.cwd(), 'public', 'epapers.html'));
});

app.get('/keywords', (req, res) => {
  res.sendFile(path.resolve(process.cwd(), 'public', 'keywords.html'));
});

app.get('/status', (req, res) => {
  res.sendFile(path.resolve(process.cwd(), 'public', 'status.html'));
});

app.get('/publications', (req, res) => {
  res.sendFile(path.resolve(process.cwd(), 'public', 'publications.html'));
});

function publisherCacheDir(publisher) {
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
  return null;
}

function attachCachedImageUrl(m) {
  let cachedImageUrl = null;
  const dir = publisherCacheDir(m.publisher);
  if (dir && /^\d{4}-\d{2}-\d{2}$/.test(m.issue_date) && m.page_id) {
    const filePath = path.resolve(process.cwd(), 'data', 'cache', dir, m.issue_date, `${m.page_id}.jpg`);
    if (fs.existsSync(filePath)) {
      cachedImageUrl = `/api/page-image?publisher=${encodeURIComponent(dir)}&date=${encodeURIComponent(m.issue_date)}&pageId=${encodeURIComponent(m.page_id)}`;
    }
  }

  let clippingUrl = null;
  let clippingDownloadUrl = null;
  if (m.clipping_path) {
    const clippingsRoot = path.resolve(process.cwd(), 'data', 'clippings');
    const resolved = path.resolve(clippingsRoot, m.clipping_path);
    if (resolved.startsWith(clippingsRoot + path.sep) && fs.existsSync(resolved)) {
      clippingUrl = `/api/clipping?path=${encodeURIComponent(m.clipping_path)}`;
      clippingDownloadUrl = `${clippingUrl}&download=1`;
    }
  }

  return {
    ...m,
    cached_image_url: cachedImageUrl,
    clipping_url: clippingUrl,
    clipping_download_url: clippingDownloadUrl,
  };
}

app.get('/api/clipping', (req, res) => {
  const rel = String(req.query.path || '');
  if (!rel || rel.includes('..')) {
    return res.status(400).send('Invalid clipping path');
  }
  const clippingsRoot = path.resolve(process.cwd(), 'data', 'clippings');
  const resolved = path.resolve(clippingsRoot, rel);
  if (!resolved.startsWith(clippingsRoot + path.sep) || !fs.existsSync(resolved)) {
    return res.status(404).send('Clipping not found');
  }
  if (req.query.download === '1') {
    res.download(resolved, path.basename(resolved));
  } else {
    res.sendFile(resolved);
  }
});

app.get('/api/page-image', (req, res) => {
  const pub = String(req.query.publisher || '').replace(/[^a-z]/g, '');
  const date = String(req.query.date || '');
  const pageId = String(req.query.pageId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const layer = String(req.query.layer || '');
  if (!pub || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !pageId) {
    return res.status(400).send('Invalid parameters');
  }
  const dir = path.resolve(process.cwd(), 'data', 'cache', pub, date);
  const jpgPath = path.join(dir, `${pageId}.jpg`);
  const pngPath = path.join(dir, `${pageId}.png`);
  const hasJpg = fs.existsSync(jpgPath);
  const hasPng = fs.existsSync(pngPath);

  if (layer === 'jpg' && hasJpg) return res.sendFile(jpgPath);
  if (layer === 'png' && hasPng) return res.sendFile(pngPath);
  if (!hasJpg && !hasPng) return res.status(404).send('Cached page image not found');
  if (hasJpg && !hasPng) return res.sendFile(jpgPath);
  if (!hasJpg && hasPng) return res.sendFile(pngPath);

  // Both background JPG and text-overlay PNG exist: render composite viewer
  const base = `/api/page-image?publisher=${encodeURIComponent(pub)}&date=${encodeURIComponent(date)}&pageId=${encodeURIComponent(pageId)}`;
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${pub} · ${date} · Page ${pageId}</title>
  <style>
    body { margin: 0; background: #1e1e1e; display: flex; justify-content: center; padding: 12px; }
    .page-stack { position: relative; max-width: 1200px; width: 100%; background: #fff; box-shadow: 0 4px 24px rgba(0,0,0,0.45); }
    .page-stack img.bg { display: block; width: 100%; height: auto; }
    .page-stack img.fg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  </style>
</head>
<body>
  <div class="page-stack">
    <img class="bg" src="${base}&layer=jpg" alt="Newspaper page background">
    <img class="fg" src="${base}&layer=png" alt="Newspaper page text overlay">
  </div>
</body>
</html>`);
});

app.get('/api/dashboard', (req, res) => {
  const todayDate = todayKolkataIso();
  const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
    ? req.query.date
    : todayDate;

  const todayMentions = groupMentionsByStory(
    getMentions({ issueDate: selectedDate, reviewStatus: 'confirmed' }).map(attachCachedImageUrl)
  );
  const needsReview = groupMentionsByStory(
    getMentions({ reviewStatus: 'needs_review' }).map(attachCachedImageUrl)
  );
  const history = groupMentionsByStory(
    getMentions({ reviewStatus: 'confirmed' }).map(attachCachedImageUrl)
  );
  const scanStatus = getLatestScanForDate(selectedDate);
  const recentScans = getRecentScans(12);

  let emptyState = null;
  if (todayMentions.length === 0) {
    if (!scanStatus) {
      emptyState = {
        kind: 'not_scanned',
        title: `No scan recorded for ${selectedDate}`,
        detail: 'Click "Scan now" to discover pages and scan today’s Guntur editions.',
      };
    } else if (
      scanStatus.status === 'completed' &&
      scanStatus.summary?.allSourcesOk &&
      scanStatus.summary?.totalFailed === 0 &&
      scanStatus.summary?.totalDiscovered > 0
    ) {
      emptyState = {
        kind: 'clean_empty',
        title: 'No matches detected',
        detail: `All ${scanStatus.summary.totalScanned} discovered pages across every configured publisher were scanned successfully.`,
      };
    } else {
      const anyPublished = (scanStatus.sources || []).some((s) => s.status === 'ok' && s.pages_scanned > 0);
      if (!anyPublished) {
        emptyState = {
          kind: 'clean_empty',
          title: 'Currently no papers are published',
          detail: 'Currently no papers are published for this date. Please do a rescan at 5:00 AM.',
        };
      } else {
        const unavailableNames = [
          ...new Set(
            (scanStatus.sources || [])
              .filter((s) => s.status !== 'ok' || s.pages_failed > 0)
              .map((s) => s.publisher)
          ),
        ];
        emptyState = {
          kind: 'partial',
          title: 'Partial coverage',
          detail: unavailableNames.length
            ? `Scanned ${scanStatus.summary?.totalScanned || 0} pages. Not available yet: ${unavailableNames.join(', ')}.`
            : `Scanned ${scanStatus.summary?.totalScanned || 0} of ${scanStatus.summary?.totalDiscovered || 0} expected pages.`,
        };
      }
    }
  }

  const publications = listPublications();
  const epapersToday = publications.map((pub) => {
    const src = (scanStatus?.sources || []).find(
      (s) => s.publisher === pub.publisher && (!s.edition || s.edition === pub.edition_name || s.edition.replace(/_/g, ' ') === pub.edition_name)
    ) || (scanStatus?.sources || []).find((s) => s.publisher === pub.publisher);
    return {
      id: pub.id,
      publisher: pub.publisher,
      edition_name: pub.edition_name,
      language: pub.language || 'Telugu',
      enabled: Boolean(pub.enabled),
      access_status: pub.access_status,
      url: src?.sampleUrl || `/api/epapers/open?pubId=${pub.id}&date=${encodeURIComponent(selectedDate)}`,
      scan_status: src?.status || null,
      scan_message: src?.message || null,
      pages_scanned: src?.pages_scanned ?? null,
      pages_discovered: src?.pages_discovered ?? null,
    };
  });

  res.json({
    authEnabled: AUTH_ENABLED,
    todayDate,
    selectedDate,
    isScanning: isScanRunning(),
    activeScan: getActiveScanInfo(),
    todayMentions,
    needsReview,
    history,
    exclusiveHistory: listExclusiveScanRuns(30).map((run) => ({
      ...run,
      matches: groupMentionsByStory(run.matches || []),
    })),
    scanStatus,
    recentScans,
    emptyState,
    digest: buildDigestData(selectedDate),
    publications,
    epapersToday,
    catalog: SUPPORTED_CATALOG,
  });
});

app.get('/api/epapers/open', async (req, res) => {
  const pubId = Number(req.query.pubId);
  const isoDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : todayKolkataIso();
  const pub = getPublicationById(pubId);
  if (!pub) return res.status(404).send('Publication not found');

  const scanStatus = getLatestScanForDate(isoDate);
  const src = (scanStatus?.sources || []).find(
    (s) => s.publisher === pub.publisher && (!s.edition || s.edition === pub.edition_name || s.edition.replace(/_/g, ' ') === pub.edition_name)
  ) || (scanStatus?.sources || []).find((s) => s.publisher === pub.publisher);
  if (src?.sampleUrl) {
    return res.redirect(src.sampleUrl);
  }

  const [yyyy, mm, dd] = isoDate.split('-');
  const slashDate = `${dd}/${mm}/${yyyy}`;
  const dashDate = `${dd}-${mm}-${yyyy}`;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const archSlug = `${dd}-${months[parseInt(mm, 10) - 1] || 'Jan'}-${yyyy}`;

  try {
    if (pub.adapter_key === 'eenadu') {
      const eid = pub.edition_id || '10';
      const r = await fetch(
        `https://epaper.eenadu.net/Home/GetAllpages?editionid=${encodeURIComponent(eid)}&editiondate=${encodeURIComponent(slashDate)}&IsMag=0`,
        { headers: { 'User-Agent': 'Mozilla/5.0', Referer: `https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${eid}` }, signal: AbortSignal.timeout(10000) }
      );
      if (r.ok) {
        const list = await r.json();
        if (!Array.isArray(list) || list.length === 0) {
          return res.status(404).type('text/plain').send(`Eenadu (${pub.edition_name}) does not have an archive issue available for ${isoDate}.`);
        }
        return res.redirect(`https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${eid}&pid=${list[0].PageId}`);
      }
      return res.redirect(buildEditionCheckUrl(pub, isoDate));
    }

    if (pub.adapter_key === 'thehansindia') {
      const eid = pub.edition_id || '4';
      const r = await fetch(
        `https://epaper.thehansindia.com/Home/GetAllpages?editionid=${encodeURIComponent(eid)}&editiondate=${encodeURIComponent(slashDate)}`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) }
      );
      if (r.ok) {
        const list = await r.json();
        if (!Array.isArray(list) || list.length === 0) {
          return res.status(404).type('text/plain').send(`The Hans India (${pub.edition_name}) has no issue available for ${isoDate}.`);
        }
        return res.redirect(`https://epaper.thehansindia.com/Home/ArticleView?eid=${eid}&edate=${slashDate}&pgid=${list[0].PageId}`);
      }
      return res.redirect(buildEditionCheckUrl(pub, isoDate));
    }

    if (pub.adapter_key === 'greatandhra') {
      const eid = pub.edition_id || '13';
      const r = await fetch(`https://epaper.greatandhra.com/api/publications/${encodeURIComponent(eid)}/issues`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) {
        const issues = await r.json();
        const issue =
          issues.find((i) => String(i.title || '').trim() === dashDate) ||
          issues.find((i) => String(i.publishedDate || '').slice(0, 10) === isoDate);
        if (!issue) {
          return res.status(404).type('text/plain').send(`Great Andhra (${pub.edition_name}) is weekly and has no issue published for ${isoDate}.`);
        }
        return res.redirect(`https://epaper.greatandhra.com/read/${issue.id}?page=1`);
      }
      return res.redirect(pub.source_url);
    }

    if (['surya', 'vaartha', 'journalistfile', 'goodmorningandhra'].includes(pub.adapter_key)) {
      if (pub.adapter_key === 'journalistfile' && new Date(`${isoDate}T00:00:00Z`).getUTCDay() === 0) {
        return res.status(404).type('text/plain').send(`Journalist File is not published on Sundays (${isoDate}).`);
      }
      const baseMap = {
        surya: 'https://www.suryaepaper.com',
        vaartha: 'https://epaper.vaartha.com',
        journalistfile: 'https://www.journalistfile.com/epaper',
        goodmorningandhra: 'https://epaper.goodmorningandhraonline.com',
      };
      const base = baseMap[pub.adapter_key];
      const archHtml = await fetch(`${base}/archive/date/${archSlug}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10000),
      }).then((r) => (r.ok ? r.text() : ''));
      const candidates = [...new Set([...archHtml.matchAll(/href="([^"]*\/view\/\d+\/[^"]+)"/gi)].map((m) => new URL(m[1], base).toString()))];
      const slugHint = (pub.edition_slug || '').toLowerCase();
      const preferred =
        candidates.find((u) => slugHint && u.toLowerCase().includes(slugHint)) ||
        candidates[0];
      if (preferred) {
        return res.redirect(preferred);
      }
      return res.status(404).type('text/plain').send(`${pub.publisher} (${pub.edition_name}) has no archive issue found for ${isoDate}.`);
    }

    if (pub.adapter_key === 'capitalvoice') {
      try {
        const found = await discoverCapitalVoiceIssue(isoDate);
        return res.redirect(found.issueUrl);
      } catch {
        return res.status(404).type('text/plain').send(`Capital Voice (${pub.edition_name}) has no issue found for ${isoDate}.`);
      }
    }

    return res.redirect(buildEditionCheckUrl(pub, isoDate));
  } catch (err) {
    return res.status(502).type('text/plain').send(`Could not resolve ${pub.publisher} for ${isoDate}: ${err.message}`);
  }
});

app.get('/api/publications', (_req, res) => {
  res.json({ publications: listPublications(), catalog: SUPPORTED_CATALOG });
});

app.post('/api/publications', async (req, res) => {
  try {
    const { mode, url, publisherKey, editionIds } = req.body || {};
    if (mode === 'url' || url) {
      if (!url) return res.status(400).json({ error: 'Please provide an e-paper edition URL.' });
      const result = await validatePastedEdition(url.trim());
      return res.status(201).json(result);
    }

    const cat = SUPPORTED_CATALOG[publisherKey];
    if (!cat) {
      return res.status(400).json({ error: 'Unknown publisher selected.' });
    }
    const chosen = Array.isArray(editionIds) && editionIds.length
      ? cat.editions.filter((e) => editionIds.includes(e.editionId))
      : [];
    if (chosen.length === 0) {
      return res.status(400).json({ error: 'Select at least one edition.' });
    }

    const added = chosen.map((ed) =>
      upsertPublication({
        publisher: cat.publisher,
        editionName: ed.editionName,
        editionId: ed.editionId,
        editionSlug: ed.editionSlug,
        sourceUrl: ed.sourceUrl,
        adapterKey: cat.adapterKey,
        enabled: true,
        requiresAuth: cat.requiresAuth,
        accessStatus: cat.requiresAuth ? 'sign_in_required' : 'ok',
      })
    );
    return res.status(201).json({
      added,
      message: `Added ${added.length} edition(s) for ${cat.publisher}.`,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/publications/:id', (req, res) => {
  const id = Number(req.params.id);
  const pub = getPublicationById(id);
  if (!pub) return res.status(404).json({ error: 'Publication not found' });
  const updated = setPublicationEnabled(id, Boolean(req.body?.enabled));
  res.json({ publication: updated });
});

app.post('/api/publications/:id/test-scan', (req, res) => {
  if (isScanRunning()) {
    return res.status(409).json({
      error: 'A scan is already in progress',
      activeScan: getActiveScanInfo(),
    });
  }
  const id = Number(req.params.id);
  const pub = getPublicationById(id);
  if (!pub) return res.status(404).json({ error: 'Publication not found' });
  if (pub.adapter_key === 'unsupported') {
    return res.status(400).json({ error: 'Adapter needed for this publication. Use Manual PDF/Image Upload.' });
  }
  const rawDate = req.body?.date || req.body?.issueDate;
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : todayKolkataIso();

  const { scanId } = startScan(issueDate, {
    triggerType: 'test',
    publicationId: id,
  });
  res.status(202).json({ accepted: true, scanId, issueDate, publicationId: id });
});

app.post('/api/publications/:id/auth/login', async (req, res) => {
  const id = Number(req.params.id);
  const pub = getPublicationById(id);
  if (!pub) return res.status(404).json({ error: 'Publication not found' });
  try {
    const result = await openPublisherLoginWindow(pub);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/publications/:id/auth/check', async (req, res) => {
  const id = Number(req.params.id);
  const pub = getPublicationById(id);
  if (!pub) return res.status(404).json({ error: 'Publication not found' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date) ? req.body.date : todayKolkataIso();
  try {
    const result = await checkPublisherConnection(pub, date);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/publications/:id/auth/disconnect', async (req, res) => {
  const id = Number(req.params.id);
  const pub = getPublicationById(id);
  if (!pub) return res.status(404).json({ error: 'Publication not found' });
  try {
    const result = await disconnectPublisher(pub);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/digest', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
    ? req.query.date
    : todayKolkataIso();
  res.json(buildDigestData(date));
});

app.post('/api/scan', (req, res) => {
  if (isScanRunning()) {
    return res.status(409).json({
      error: 'A scan is already in progress',
      activeScan: getActiveScanInfo(),
    });
  }
  const rawDate = req.body?.date || req.body?.issueDate;
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : todayKolkataIso();

  const { scanId } = startScan(issueDate, {
    triggerType: 'manual',
    bypassCache: Boolean(req.body?.bypassCache),
  });
  res.status(202).json({ accepted: true, scanId, issueDate });
});

app.post('/api/scan/stop', (_req, res) => {
  const result = stopActiveScan();
  if (!result.stopped) {
    return res.status(409).json(result);
  }
  res.json(result);
});

app.get('/api/scans/:scanId', (req, res) => {
  const { scanId } = req.params;
  const active = getActiveScanInfo();
  if (active && active.scanId === scanId) {
    return res.json({
      scanId,
      issueDate: active.issueDate,
      status: 'running',
      progress: active.progress,
    });
  }
  const stored = getScanById(scanId);
  if (!stored) {
    return res.status(404).json({ error: 'Scan not found' });
  }
  res.json({
    scanId: stored.id,
    issueDate: stored.issue_date,
    status: stored.status,
    summary: stored.summary,
    progress: stored.progress,
  });
});

app.post('/api/mentions/:id/review', (req, res) => {
  const id = Number(req.params.id);
  const action = req.body?.action;
  if (!Number.isInteger(id) || !['confirm', 'dismiss'].includes(action)) {
    return res.status(400).json({ error: 'Invalid mention ID or action' });
  }
  updateMentionStatus(id, action === 'confirm' ? 'confirmed' : 'dismissed');
  res.json({ ok: true, id, reviewStatus: action === 'confirm' ? 'confirmed' : 'dismissed' });
});

app.post('/api/upload', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Please select a PDF or image file to upload.' });
  }
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.issueDate)
    ? req.body.issueDate
    : todayKolkataIso();

  try {
    const results = await scanUploadedFile({
      filePath: req.file.path,
      originalName: req.file.originalname,
      publisher: req.body?.publisher?.trim() || 'Manual Upload',
      edition: req.body?.edition?.trim() || 'Guntur',
      issueDate,
      pageLabel: req.body?.pageLabel?.trim() || '',
      pageUrl: req.body?.pageUrl?.trim() || '',
    });
    res.json({ ok: true, issueDate, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/publications/:id/import-auth', (req, res) => {
  const id = Number(req.params.id);
  const pub = getPublicationById(id);
  if (!pub) return res.status(404).json({ error: 'Publication not found' });
  try {
    importAuthSession(pub.adapter_key, req.body?.storageState || req.body);
    res.json({ ok: true, message: `Imported session for ${pub.publisher}. Click Check connection to verify.` });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/whatsapp/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = process.env.WHATSAPP_VERIFY_TOKEN || 'brknews_wa_verify';
  if (mode === 'subscribe' && token === expected) {
    return res.status(200).send(String(challenge || ''));
  }
  return res.status(403).send('Forbidden');
});

app.post('/api/whatsapp/webhook', (req, res) => {
  const entries = req.body?.entry || [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const val = change.value || {};
      if (val.statuses?.length) {
        for (const st of val.statuses) {
          console.log(`[WhatsApp status] ${st.id}: ${st.status} (${st.recipient_id})`);
        }
      }
      if (val.messages?.length) {
        for (const msg of val.messages) {
          console.log(`[WhatsApp message] from ${msg.from}: ${msg.text?.body || msg.type}`);
        }
      }
    }
  }
  res.sendStatus(200);
});

app.post('/api/digest/test', async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date) ? req.body.date : todayKolkataIso();
  try {
    const result = await deliverTelegramDigest(date, { test: true });
    let webhook = { sent: false, skipped: true };
    if (process.env.DIGEST_WEBHOOK_URL) {
      try {
        webhook = await deliverWebhookDigest(date, { test: true });
      } catch (wErr) {
        webhook = { sent: false, error: wErr.message };
      }
    }
    res.json({ ok: true, issueDate: date, ...result, webhook });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/keywords', (_req, res) => {
  res.json({
    defaults: getDefaultKeywordsSummary(),
    remoteSyncConfigured: Boolean(process.env.REMOTE_SYNC_URL),
    remoteSyncUrl: process.env.REMOTE_SYNC_URL || '',
  });
});

const EXCLUSIVE_PASSWORD = process.env.EXCLUSIVE_SEARCH_PASSWORD || 'Qwerty@4689';
const EXCLUSIVE_SECRET = crypto.createHash('sha256').update(`exclusive:${EXCLUSIVE_PASSWORD}:${process.env.APP_AUTH_PASS || 'local'}`).digest();

function signExclusiveToken() {
  const ts = String(Date.now());
  const sig = crypto.createHmac('sha256', EXCLUSIVE_SECRET).update(ts).digest('hex');
  return `${ts}.${sig}`;
}

function verifyExclusiveToken(token) {
  if (!token || typeof token !== 'string') return false;
  const [ts, sig] = token.split('.');
  if (!ts || !sig) return false;
  const expected = crypto.createHmac('sha256', EXCLUSIVE_SECRET).update(ts).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/exclusive-search/unlock', (req, res) => {
  const pw = String(req.body?.password || '');
  const a = Buffer.from(pw, 'utf8');
  const b = Buffer.from(EXCLUSIVE_PASSWORD, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Incorrect password.' });
  }
  return res.json({ ok: true, token: signExclusiveToken() });
});

function requireExclusiveToken(req, res, next) {
  const token = req.headers['x-exclusive-token'];
  if (!verifyExclusiveToken(token)) {
    return res.status(401).json({ error: 'Exclusive Search password required.' });
  }
  next();
}

app.get('/api/exclusive-automations', requireExclusiveToken, (_req, res) => {
  res.json({ ok: true, automations: listExclusiveAutomations() });
});

app.post('/api/exclusive-automations', requireExclusiveToken, (req, res) => {
  const keywords = String(req.body?.keywords || '').trim();
  const scheduleMode = req.body?.scheduleMode === 'daily' ? 'daily' : 'once';
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.targetDate || '') ? req.body.targetDate : null;
  const label = String(req.body?.label || '').trim() || keywords;

  if (!keywords) {
    return res.status(400).json({ error: 'Enter at least one keyword (comma-separated).' });
  }
  if (scheduleMode === 'once' && !targetDate) {
    return res.status(400).json({ error: 'Select a valid target date for a one-time schedule.' });
  }
  const created = createExclusiveAutomation({ label, keywords, scheduleMode, targetDate });
  res.status(201).json({ ok: true, automation: created });
});

app.post('/api/exclusive-automations/:id/toggle', requireExclusiveToken, (req, res) => {
  const existing = getExclusiveAutomationById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Automation not found.' });
  const updated = setExclusiveAutomationEnabled(existing.id, !existing.enabled);
  res.json({ ok: true, automation: updated });
});

app.post('/api/exclusive-automations/:id/run', requireExclusiveToken, async (req, res) => {
  const existing = getExclusiveAutomationById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Automation not found.' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date || '')
    ? req.body.date
    : existing.target_date || todayKolkataIso();
  const result = await runExclusiveAutomation(existing, date);
  res.json({ ok: true, issueDate: date, ...result });
});

app.delete('/api/exclusive-automations/:id', requireExclusiveToken, (req, res) => {
  const existing = getExclusiveAutomationById(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Automation not found.' });
  deleteExclusiveAutomation(existing.id);
  res.json({ ok: true });
});

app.post('/api/exclusive-search', async (req, res) => {
  const token = req.headers['x-exclusive-token'];
  if (!verifyExclusiveToken(token)) {
    return res.status(401).json({ error: 'Exclusive Search password required.' });
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date) ? req.body.date : todayKolkataIso();
  const keywords = String(req.body?.keywords || '').trim();
  if (!keywords) {
    return res.status(400).json({ error: 'Please enter one or more comma-separated keywords.' });
  }

  if (req.body?.liveScan) {
    if (isScanRunning()) {
      return res.status(409).json({ error: 'A scan is already in progress', activeScan: getActiveScanInfo() });
    }
    const { scanId } = startScan(date, { triggerType: 'exclusive', exclusiveKeywords: keywords });
    return res.status(202).json({ accepted: true, scanId, issueDate: date });
  }

  const pages = getScannedPagesForDate(date);
  const matchedPages = [];
  for (const p of pages) {
    const text = p.full_text || p.text_preview || '';
    if (!text) continue;
    const m = matchExclusiveKeywords(text, keywords);
    if (m.matched) {
      matchedPages.push({ p, m });
    }
  }
  const perPageResults = await mapWithPool(matchedPages, 4, async ({ p, m }) => {
    let clips = [{ clippingPath: null, clippingKind: null }];
    try {
      clips = await generateAllStoryClippings({
        publisher: p.publisher,
        edition: p.edition,
        issueDate: p.issue_date,
        pageId: p.page_id,
        pageLabel: p.page_label,
        imageUrl: p.image_url,
        pageUrl: p.page_url,
        customKeywords: keywords,
      });
    } catch {
      // Continue even if clipping fails
    }
    return clips.map((clip, sIdx) => {
      const clippingUrl = clip.clippingPath ? `/api/clipping?path=${encodeURIComponent(clip.clippingPath)}` : null;
      return {
        publisher: p.publisher,
        edition: p.edition,
        issue_date: p.issue_date,
        page_id: sIdx > 0 ? `${p.page_id}#story${sIdx + 1}` : p.page_id,
        page_label: p.page_label,
        page_url: p.page_url,
        matched_keyword: m.matchedKeyword,
        headline: clip.headline || m.headline,
        excerpt: m.excerpt,
        clipping_path: clip.clippingPath,
        clipping_url: clippingUrl,
        clipping_download_url: clippingUrl ? `${clippingUrl}&download=1` : null,
        clipping_kind: clip.clippingKind,
      };
    });
  });
  const groupedResults = groupMentionsByStory(perPageResults.flat());
  if (groupedResults.length > 0) {
    saveExclusiveScanRun({
      issueDate: date,
      keywords,
      mode: 'cached',
      matches: groupedResults,
    });
  }
  return res.json({ date, keywords, totalPagesSearched: pages.length, results: groupedResults });
});

app.post('/api/sync/import', async (req, res) => {
  try {
    const result = await importScanBundle(req.body);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sync/push', async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date) ? req.body.date : todayKolkataIso();
  const remoteUrl = req.body?.remoteUrl?.trim() || process.env.REMOTE_SYNC_URL;
  const username = req.body?.username?.trim() || process.env.REMOTE_SYNC_USER || process.env.APP_AUTH_USER;
  const password = req.body?.password || process.env.REMOTE_SYNC_PASS || process.env.APP_AUTH_PASS;
  try {
    const result = await pushScanToRemote(date, { remoteUrl, username, password });
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Daily scheduled job: default 4:00 a.m. IST (Asia/Kolkata)
const DAILY_SCAN_CRON = process.env.DAILY_SCAN_CRON || '0 4 * * *';
const DAILY_SCAN_TIMEZONE = process.env.DAILY_SCAN_TIMEZONE || 'Asia/Kolkata';
const ENABLE_DAILY_SCHEDULE = process.env.ENABLE_DAILY_SCHEDULE !== 'false';

if (ENABLE_DAILY_SCHEDULE) {
  cron.schedule(
    DAILY_SCAN_CRON,
    () => {
      const date = todayKolkataIso();
      console.log(`[Cron ${DAILY_SCAN_CRON} ${DAILY_SCAN_TIMEZONE}] Starting daily Guntur e-paper scan for ${date}`);
      if (!isScanRunning()) {
        runScan(date, { triggerType: 'scheduled' }).catch((err) => {
          console.error(`[Cron ${date}] Scan error:`, err);
        });
      }
    },
    { timezone: DAILY_SCAN_TIMEZONE }
  );
}

app.listen(PORT, () => {
  console.log(`Guntur E-Paper Monitor running at http://localhost:${PORT}`);
  console.log(`Daily schedule: ${ENABLE_DAILY_SCHEDULE ? `${DAILY_SCAN_CRON} ${DAILY_SCAN_TIMEZONE}` : 'disabled (ENABLE_DAILY_SCHEDULE=false)'}`);
});
