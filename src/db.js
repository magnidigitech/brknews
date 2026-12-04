import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'monitor.db');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS scans (
    id TEXT PRIMARY KEY,
    issue_date TEXT NOT NULL,
    trigger_type TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    summary_json TEXT,
    progress_json TEXT
  );

  CREATE TABLE IF NOT EXISTS source_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scan_id TEXT NOT NULL,
    publisher TEXT NOT NULL,
    edition TEXT NOT NULL,
    issue_date TEXT NOT NULL,
    status TEXT NOT NULL,
    message TEXT,
    pages_discovered INTEGER DEFAULT 0,
    pages_scanned INTEGER DEFAULT 0,
    pages_failed INTEGER DEFAULT 0,
    page_ids_json TEXT,
    sample_url TEXT,
    checked_at TEXT NOT NULL,
    FOREIGN KEY (scan_id) REFERENCES scans(id)
  );

  CREATE TABLE IF NOT EXISTS mentions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    publisher TEXT NOT NULL,
    edition TEXT NOT NULL,
    issue_date TEXT NOT NULL,
    page_id TEXT NOT NULL,
    page_label TEXT,
    page_url TEXT NOT NULL,
    article_url TEXT,
    headline TEXT,
    excerpt TEXT,
    match_type TEXT NOT NULL,
    match_reason TEXT,
    confidence REAL DEFAULT 1.0,
    review_status TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(publisher, edition, issue_date, page_id)
  );

  CREATE TABLE IF NOT EXISTS scanned_pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    publisher TEXT NOT NULL,
    edition TEXT NOT NULL,
    issue_date TEXT NOT NULL,
    page_id TEXT NOT NULL,
    page_label TEXT,
    page_url TEXT NOT NULL,
    image_url TEXT,
    status TEXT NOT NULL,
    ocr_chars INTEGER DEFAULT 0,
    text_preview TEXT,
    error TEXT,
    scanned_at TEXT NOT NULL,
    UNIQUE(publisher, edition, issue_date, page_id)
  );

  CREATE TABLE IF NOT EXISTS ocr_cache (
    image_hash TEXT NOT NULL,
    ocr_config TEXT NOT NULL,
    ocr_chars INTEGER NOT NULL,
    full_text TEXT NOT NULL,
    regions_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (image_hash, ocr_config)
  );

  CREATE TABLE IF NOT EXISTS publications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    publisher TEXT NOT NULL,
    edition_name TEXT NOT NULL,
    edition_id TEXT,
    edition_slug TEXT,
    source_url TEXT NOT NULL,
    adapter_key TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    requires_auth INTEGER NOT NULL DEFAULT 0,
    access_status TEXT NOT NULL DEFAULT 'unknown',
    last_successful_scan TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(publisher, edition_name, edition_id)
  );
`);

// Seed default Guntur publications if table is empty
const pubCount = db.prepare(`SELECT COUNT(*) AS cnt FROM publications`).get().cnt;
if (pubCount === 0) {
  const now = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  ins.run(
    'Eenadu',
    'AMARAVATI GUNTUR',
    '10',
    null,
    'https://epaper.eenadu.net/Home/Index?eid=10',
    'eenadu',
    1,
    0,
    'ok',
    now,
    now
  );
  ins.run(
    'ABN Andhra Jyothy',
    'Guntur (Main & District)',
    '1',
    'Guntur_Main',
    'https://epaper.andhrajyothy.com/Guntur_Main?eid=1&device=desktop&view=3',
    'andhrajyothy',
    1,
    0,
    'ok',
    now,
    now
  );
  ins.run(
    'Sakshi',
    'Guntur',
    '32',
    'Guntur',
    'https://epaper.sakshi.com/Guntur?eid=32&device=desktop&view=3',
    'sakshi',
    1,
    1,
    'sign_in_required',
    now,
    now
  );
}

// Idempotently ensure the 6 additional Guntur-area editions exist without altering existing rows
{
  const now = new Date().toISOString();
  const insIgnore = db.prepare(`
    INSERT OR IGNORE INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const additional = [
    ['Visalaandhra', 'Guntur', '12', 'Guntur', 'https://epaper.visalaandhra.com/Guntur?eid=12&device=desktop&view=3', 'visalaandhra', 1, 0, 'ok'],
    ['Surya', 'Andhra Pradesh', '8', 'andhra-pradesh', 'https://www.suryaepaper.com/category/8/andhra-pradesh', 'surya', 1, 0, 'ok'],
    ['Surya', 'Guntur', '14', 'guntur', 'https://www.suryaepaper.com/category/14/guntur', 'surya', 1, 0, 'ok'],
    ['Vaartha', 'Guntur Main', '15', 'guntur-main', 'https://epaper.vaartha.com/category/15/guntur-main', 'vaartha', 1, 0, 'ok'],
    ['Vaartha', 'Guntur Tab', '63', 'guntur-main-tab', 'https://epaper.vaartha.com/category/63/guntur-main-tab', 'vaartha', 1, 0, 'ok'],
    ['Prajasakti', 'Guntur', 'guntur-57', 'guntur-57', 'https://epaper.prajasakti.com/supplement/guntur-57', 'prajasakti', 1, 0, 'ok'],
    ['Andhra Prabha', 'Guntur Main', 'Andhra Pradesh Mains', 'Guntur Main', 'https://epaper.prabhanews.com/viewer/?section=Andhra+Pradesh+Mains&edition=Guntur+Main&page=1', 'prabhanews', 1, 0, 'ok'],
    ['Andhra Prabha', 'Guntur', 'Andhra Pradesh Districts', 'Guntur', 'https://epaper.prabhanews.com/viewer/?section=Andhra+Pradesh+Districts&edition=Guntur&page=1', 'prabhanews', 1, 0, 'ok'],
    ['Journalist File', 'Main', 'main', 'journalist-file', 'https://www.journalistfile.com/epaper/', 'journalistfile', 1, 0, 'ok'],
    ['Good Morning Andhra', 'Main', 'main', 'goodmorningandhra', 'https://epaper.goodmorningandhraonline.com/', 'goodmorningandhra', 1, 0, 'ok'],
  ];
  for (const row of additional) {
    insIgnore.run(...row, now, now);
  }
}

try {
  db.exec(`ALTER TABLE scans ADD COLUMN progress_json TEXT;`);
} catch {
  // Column already exists
}

for (const colDef of [
  `ALTER TABLE mentions ADD COLUMN clipping_path TEXT;`,
  `ALTER TABLE mentions ADD COLUMN clipping_kind TEXT;`,
  `ALTER TABLE mentions ADD COLUMN clipping_reason TEXT;`,
  `ALTER TABLE mentions ADD COLUMN clipping_hash TEXT;`,
]) {
  try {
    db.exec(colDef);
  } catch {
    // Column already exists
  }
}

try {
  db.exec(`ALTER TABLE publications ADD COLUMN language TEXT NOT NULL DEFAULT 'Telugu';`);
} catch {
  // Column already exists
}

try {
  db.exec(`ALTER TABLE scanned_pages ADD COLUMN full_text TEXT;`);
} catch {
  // Column already exists
}

// Idempotently ensure Great Andhra exists with language='English'
{
  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, language, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'Great Andhra',
    'Main Edition',
    '13',
    'main-edition',
    'https://epaper.greatandhra.com/',
    'greatandhra',
    1,
    0,
    'ok',
    'English',
    now,
    now
  );
  db.prepare(`UPDATE publications SET language = 'English' WHERE adapter_key IN ('greatandhra', 'thehansindia')`).run();
  db.prepare(`
    INSERT OR IGNORE INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, language, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'The Hans India',
    'VIJAYAWADA',
    '4',
    'Vijayawada',
    'https://epaper.thehansindia.com/Home/Index?eid=4',
    'thehansindia',
    1,
    0,
    'ok',
    'English',
    now,
    now
  );
  db.prepare(`
    INSERT OR IGNORE INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, language, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'Andhra Patrika',
    'VJA Main Edition',
    'vja-main',
    'andhrapatrika-vja-main-edition-telugu-daily',
    'https://www.andhrapatrikaa.com/',
    'andhrapatrika',
    1,
    0,
    'ok',
    'Telugu',
    now,
    now
  );
  db.prepare(`
    INSERT OR IGNORE INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, language, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'Capital Voice',
    'MAIN',
    'main',
    'main',
    'https://epaper.capitalvoice.in/',
    'capitalvoice',
    1,
    0,
    'ok',
    'Telugu',
    now,
    now
  );
  db.prepare(`
    INSERT OR IGNORE INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, language, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'Pen Power',
    'Guntur',
    '22',
    'guntur',
    'https://epaper.penpower.in/paper.php?edition=22',
    'penpower',
    1,
    0,
    'ok',
    'Telugu',
    now,
    now
  );
  // Auto-enable any previously seeded editions that are still in untouched 'unknown' state
  db.prepare(`
    UPDATE publications
    SET enabled = 1, access_status = 'ok'
    WHERE access_status = 'unknown' AND enabled = 0 AND adapter_key != 'unsupported'
  `).run();
}

// Mark any orphaned 'running' scans from a previous server process as interrupted/failed
{
  const stale = db.prepare(`SELECT id, progress_json FROM scans WHERE status = 'running'`).all();
  if (stale.length > 0) {
    const now = new Date().toISOString();
    const upd = db.prepare(`UPDATE scans SET status = 'failed', finished_at = ?, progress_json = ? WHERE id = ?`);
    for (const row of stale) {
      let prog = null;
      try {
        prog = row.progress_json ? JSON.parse(row.progress_json) : null;
      } catch {}
      if (prog) {
        prog.phase = 'finished';
        prog.finishedAt = now;
        prog.headlineMessage = 'Scan interrupted by server restart';
        prog.updatedAt = now;
      }
      upd.run(now, prog ? JSON.stringify(prog) : null, row.id);
    }
  }
}

export function createScan({ id, issueDate, triggerType }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO scans (id, issue_date, trigger_type, started_at, status)
    VALUES (?, ?, ?, ?, 'running')
  `).run(id, issueDate, triggerType, now);
}

export function finishScan({ id, status, summary, progress }) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE scans SET finished_at = ?, status = ?, summary_json = ?, progress_json = COALESCE(?, progress_json)
    WHERE id = ?
  `).run(now, status, JSON.stringify(summary), progress ? JSON.stringify(progress) : null, id);
}

export function updateScanProgress(id, progress) {
  db.prepare(`UPDATE scans SET progress_json = ? WHERE id = ?`).run(JSON.stringify(progress), id);
}

export function getScanById(id) {
  const scan = db.prepare(`SELECT * FROM scans WHERE id = ?`).get(id);
  if (!scan) return null;
  return {
    ...scan,
    summary: scan.summary_json ? JSON.parse(scan.summary_json) : null,
    progress: scan.progress_json ? JSON.parse(scan.progress_json) : null,
  };
}

export function recordSourceRun({
  scanId,
  publisher,
  edition,
  issueDate,
  status,
  message,
  pagesDiscovered,
  pagesScanned,
  pagesFailed,
  pageIds,
  sampleUrl,
}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO source_runs (
      scan_id, publisher, edition, issue_date, status, message,
      pages_discovered, pages_scanned, pages_failed, page_ids_json, sample_url, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    scanId,
    publisher,
    edition,
    issueDate,
    status,
    message || null,
    pagesDiscovered || 0,
    pagesScanned || 0,
    pagesFailed || 0,
    JSON.stringify(pageIds || []),
    sampleUrl || null,
    now
  );
}

export function upsertScannedPage({
  publisher,
  edition,
  issueDate,
  pageId,
  pageLabel,
  pageUrl,
  imageUrl,
  status,
  ocrChars,
  textPreview,
  fullText,
  error,
}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO scanned_pages (
      publisher, edition, issue_date, page_id, page_label, page_url, image_url,
      status, ocr_chars, text_preview, full_text, error, scanned_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(publisher, edition, issue_date, page_id) DO UPDATE SET
      page_label = excluded.page_label,
      page_url = excluded.page_url,
      image_url = excluded.image_url,
      status = excluded.status,
      ocr_chars = excluded.ocr_chars,
      text_preview = excluded.text_preview,
      full_text = COALESCE(excluded.full_text, scanned_pages.full_text),
      error = excluded.error,
      scanned_at = excluded.scanned_at
  `).run(
    publisher,
    edition,
    issueDate,
    String(pageId),
    pageLabel || null,
    pageUrl,
    imageUrl || null,
    status,
    ocrChars || 0,
    textPreview || null,
    fullText || null,
    error || null,
    now
  );
}

export function getScannedPagesForDate(issueDate) {
  return db
    .prepare(`SELECT * FROM scanned_pages WHERE issue_date = ? ORDER BY publisher ASC, edition ASC, id ASC`)
    .all(issueDate);
}

export function upsertMention({
  publisher,
  edition,
  issueDate,
  pageId,
  pageLabel,
  pageUrl,
  articleUrl,
  headline,
  excerpt,
  matchType,
  matchReason,
  confidence,
  sourceKind,
  clippingPath = null,
  clippingKind = null,
  clippingReason = null,
  clippingHash = null,
}) {
  const now = new Date().toISOString();
  const reviewStatus = matchType === 'exact' ? 'confirmed' : 'needs_review';
  db.prepare(`
    INSERT INTO mentions (
      publisher, edition, issue_date, page_id, page_label, page_url, article_url,
      headline, excerpt, match_type, match_reason, confidence, review_status,
      source_kind, clipping_path, clipping_kind, clipping_reason, clipping_hash,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(publisher, edition, issue_date, page_id) DO UPDATE SET
      page_label = excluded.page_label,
      page_url = excluded.page_url,
      article_url = COALESCE(excluded.article_url, mentions.article_url),
      headline = COALESCE(excluded.headline, mentions.headline),
      excerpt = excluded.excerpt,
      match_type = excluded.match_type,
      match_reason = excluded.match_reason,
      confidence = excluded.confidence,
      review_status = CASE
        WHEN mentions.review_status IN ('confirmed', 'dismissed') AND excluded.match_type = 'review'
        THEN mentions.review_status
        ELSE excluded.review_status
      END,
      source_kind = excluded.source_kind,
      clipping_path = COALESCE(excluded.clipping_path, mentions.clipping_path),
      clipping_kind = COALESCE(excluded.clipping_kind, mentions.clipping_kind),
      clipping_reason = COALESCE(excluded.clipping_reason, mentions.clipping_reason),
      clipping_hash = COALESCE(excluded.clipping_hash, mentions.clipping_hash),
      updated_at = excluded.updated_at
  `).run(
    publisher,
    edition,
    issueDate,
    String(pageId),
    pageLabel || null,
    pageUrl,
    articleUrl || null,
    headline || null,
    excerpt || '',
    matchType,
    matchReason || null,
    confidence ?? 1.0,
    reviewStatus,
    sourceKind,
    clippingPath,
    clippingKind,
    clippingReason,
    clippingHash,
    now,
    now
  );
}

export function updateMentionStatus(id, reviewStatus) {
  const now = new Date().toISOString();
  db.prepare(`UPDATE mentions SET review_status = ?, updated_at = ? WHERE id = ?`).run(
    reviewStatus,
    now,
    id
  );
}

export function getMentions({ issueDate, reviewStatus, publisher } = {}) {
  const clauses = [];
  const params = [];
  if (issueDate) {
    clauses.push('issue_date = ?');
    params.push(issueDate);
  }
  if (reviewStatus) {
    clauses.push('review_status = ?');
    params.push(reviewStatus);
  }
  if (publisher) {
    clauses.push('publisher = ?');
    params.push(publisher);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM mentions ${where} ORDER BY issue_date DESC, publisher ASC, id DESC`)
    .all(...params);
}

export function getLatestScanForDate(issueDate) {
  const scan = db
    .prepare(`SELECT * FROM scans WHERE issue_date = ? ORDER BY started_at DESC LIMIT 1`)
    .get(issueDate);
  if (!scan) return null;
  const sources = db
    .prepare(`SELECT * FROM source_runs WHERE scan_id = ? ORDER BY id ASC`)
    .all(scan.id)
    .map((s) => ({ ...s, pageIds: JSON.parse(s.page_ids_json || '[]') }));
  return {
    ...scan,
    summary: scan.summary_json ? JSON.parse(scan.summary_json) : null,
    progress: scan.progress_json ? JSON.parse(scan.progress_json) : null,
    sources,
  };
}

export function getRecentScans(limit = 15) {
  return db
    .prepare(`SELECT * FROM scans ORDER BY started_at DESC LIMIT ?`)
    .all(limit)
    .map((s) => ({ ...s, summary: s.summary_json ? JSON.parse(s.summary_json) : null }));
}

export function getOcrCache(imageHash, ocrConfig) {
  const row = db
    .prepare(`SELECT ocr_chars, full_text, regions_json FROM ocr_cache WHERE image_hash = ? AND ocr_config = ?`)
    .get(imageHash, ocrConfig);
  if (!row) return null;
  return {
    fullText: row.full_text,
    regions: JSON.parse(row.regions_json || '[]'),
  };
}

export function setOcrCache(imageHash, ocrConfig, { fullText, regions }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO ocr_cache (image_hash, ocr_config, ocr_chars, full_text, regions_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(image_hash, ocr_config) DO UPDATE SET
      ocr_chars = excluded.ocr_chars,
      full_text = excluded.full_text,
      regions_json = excluded.regions_json,
      created_at = excluded.created_at
  `).run(imageHash, ocrConfig, fullText.length, fullText, JSON.stringify(regions || []), now);
}

export function listPublications() {
  return db
    .prepare(`SELECT * FROM publications ORDER BY id ASC`)
    .all()
    .map((p) => ({ ...p, enabled: Boolean(p.enabled), requires_auth: Boolean(p.requires_auth) }));
}

export function getPublicationById(id) {
  const p = db.prepare(`SELECT * FROM publications WHERE id = ?`).get(id);
  return p ? { ...p, enabled: Boolean(p.enabled), requires_auth: Boolean(p.requires_auth) } : null;
}

export function upsertPublication({
  publisher,
  editionName,
  editionId,
  editionSlug,
  sourceUrl,
  adapterKey,
  enabled = true,
  requiresAuth = false,
  accessStatus = 'unknown',
  language = 'Telugu',
}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO publications (
      publisher, edition_name, edition_id, edition_slug, source_url, adapter_key,
      enabled, requires_auth, access_status, language, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(publisher, edition_name, edition_id) DO UPDATE SET
      edition_slug = COALESCE(excluded.edition_slug, publications.edition_slug),
      source_url = excluded.source_url,
      adapter_key = excluded.adapter_key,
      enabled = excluded.enabled,
      requires_auth = excluded.requires_auth,
      access_status = excluded.access_status,
      language = excluded.language,
      updated_at = excluded.updated_at
  `).run(
    publisher,
    editionName,
    editionId || '',
    editionSlug || null,
    sourceUrl,
    adapterKey,
    enabled ? 1 : 0,
    requiresAuth ? 1 : 0,
    accessStatus,
    language,
    now,
    now
  );
  return db
    .prepare(`SELECT * FROM publications WHERE publisher = ? AND edition_name = ? AND edition_id = ?`)
    .get(publisher, editionName, editionId || '');
}

export function setPublicationEnabled(id, enabled) {
  const now = new Date().toISOString();
  db.prepare(`UPDATE publications SET enabled = ?, updated_at = ? WHERE id = ?`).run(
    enabled ? 1 : 0,
    now,
    id
  );
  return getPublicationById(id);
}

export function updatePublicationStatus(id, { accessStatus, lastSuccessfulScan, lastError, requiresAuth } = {}) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE publications SET
      access_status = COALESCE(?, access_status),
      last_successful_scan = COALESCE(?, last_successful_scan),
      last_error = ?,
      requires_auth = COALESCE(?, requires_auth),
      updated_at = ?
    WHERE id = ?
  `).run(
    accessStatus ?? null,
    lastSuccessfulScan ?? null,
    lastError === undefined ? null : lastError,
    requiresAuth === undefined ? null : requiresAuth ? 1 : 0,
    now,
    id
  );
}

db.exec(`
  CREATE TABLE IF NOT EXISTS telegram_deliveries (
    issue_date TEXT PRIMARY KEY,
    digest_hash TEXT NOT NULL,
    message_id TEXT,
    status TEXT NOT NULL,
    delivered_at TEXT NOT NULL
  );
`);

export function getTelegramDelivery(issueDate) {
  return db.prepare(`SELECT * FROM telegram_deliveries WHERE issue_date = ?`).get(issueDate) || null;
}

export function recordTelegramDelivery({ issueDate, digestHash, messageId = null, status = 'sent' }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO telegram_deliveries (issue_date, digest_hash, message_id, status, delivered_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(issue_date) DO UPDATE SET
      digest_hash = excluded.digest_hash,
      message_id = COALESCE(excluded.message_id, telegram_deliveries.message_id),
      status = excluded.status,
      delivered_at = excluded.delivered_at
  `).run(issueDate, digestHash, messageId ? String(messageId) : null, status, now);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS exclusive_automations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT,
    keywords TEXT NOT NULL,
    schedule_mode TEXT NOT NULL DEFAULT 'once',
    target_date TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_date TEXT,
    last_match_count INTEGER DEFAULT 0,
    last_results_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

function parseAutomationRow(row) {
  if (!row) return null;
  let lastResults = [];
  if (row.last_results_json) {
    try {
      lastResults = JSON.parse(row.last_results_json);
    } catch {
      lastResults = [];
    }
  }
  return {
    id: row.id,
    label: row.label || row.keywords,
    keywords: row.keywords,
    schedule_mode: row.schedule_mode,
    target_date: row.target_date,
    enabled: Boolean(row.enabled),
    last_run_date: row.last_run_date,
    last_match_count: row.last_match_count || 0,
    last_results: lastResults,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listExclusiveAutomations() {
  return db
    .prepare(`SELECT * FROM exclusive_automations ORDER BY enabled DESC, id DESC`)
    .all()
    .map(parseAutomationRow);
}

export function getExclusiveAutomationById(id) {
  const row = db.prepare(`SELECT * FROM exclusive_automations WHERE id = ?`).get(Number(id));
  return parseAutomationRow(row);
}

export function createExclusiveAutomation({ label = null, keywords, scheduleMode = 'once', targetDate = null }) {
  const now = new Date().toISOString();
  const mode = scheduleMode === 'daily' ? 'daily' : 'once';
  const dateVal = mode === 'once' ? targetDate : null;
  const info = db
    .prepare(`
      INSERT INTO exclusive_automations (label, keywords, schedule_mode, target_date, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `)
    .run(label || keywords, keywords, mode, dateVal, now, now);
  return getExclusiveAutomationById(info.lastInsertRowid);
}

export function setExclusiveAutomationEnabled(id, enabled) {
  const now = new Date().toISOString();
  db.prepare(`UPDATE exclusive_automations SET enabled = ?, updated_at = ? WHERE id = ?`).run(enabled ? 1 : 0, now, Number(id));
  return getExclusiveAutomationById(id);
}

export function deleteExclusiveAutomation(id) {
  db.prepare(`DELETE FROM exclusive_automations WHERE id = ?`).run(Number(id));
}

export function recordExclusiveAutomationRun(id, { runDate, matchCount, results = [], disableAfterRun = false }) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE exclusive_automations
    SET last_run_date = ?,
        last_match_count = ?,
        last_results_json = ?,
        enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
        updated_at = ?
    WHERE id = ?
  `).run(runDate, matchCount, JSON.stringify(results), disableAfterRun ? 1 : 0, now, Number(id));
  return getExclusiveAutomationById(id);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS exclusive_scan_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_date TEXT NOT NULL,
    keywords TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'cached',
    match_count INTEGER NOT NULL DEFAULT 0,
    matches_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

export function saveExclusiveScanRun({ issueDate, keywords, mode = 'cached', matches = [] }) {
  const now = new Date().toISOString();
  const info = db
    .prepare(`
      INSERT INTO exclusive_scan_runs (issue_date, keywords, mode, match_count, matches_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(issueDate, String(keywords || ''), mode, matches.length, JSON.stringify(matches), now);
  return info.lastInsertRowid;
}

export function listExclusiveScanRuns(limit = 30) {
  return db
    .prepare(`SELECT * FROM exclusive_scan_runs ORDER BY id DESC LIMIT ?`)
    .all(Number(limit))
    .map((r) => {
      let matches = [];
      try {
        matches = JSON.parse(r.matches_json || '[]');
      } catch {
        matches = [];
      }
      return {
        id: r.id,
        issue_date: r.issue_date,
        keywords: r.keywords,
        mode: r.mode,
        match_count: r.match_count || 0,
        matches,
        created_at: r.created_at,
      };
    });
}
