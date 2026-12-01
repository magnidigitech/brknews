import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { db, getLatestScanForDate, getMentions, getScannedPagesForDate, upsertMention, upsertScannedPage } from './db.js';

const CLIPPINGS_ROOT = path.resolve(process.cwd(), 'data', 'clippings');

export async function exportScanBundle(issueDate) {
  const scan = getLatestScanForDate(issueDate);
  const scannedPages = getScannedPagesForDate(issueDate);
  const mentions = getMentions({ issueDate });

  const clippings = {};
  for (const m of mentions) {
    if (!m.clipping_path || clippings[m.clipping_path]) continue;
    const resolved = path.resolve(CLIPPINGS_ROOT, m.clipping_path);
    if (resolved.startsWith(CLIPPINGS_ROOT + path.sep) && fsSync.existsSync(resolved)) {
      const buf = await fs.readFile(resolved);
      clippings[m.clipping_path] = buf.toString('base64');
    }
  }

  return {
    version: 1,
    issueDate,
    exportedAt: new Date().toISOString(),
    scan: scan
      ? {
          id: scan.id,
          issue_date: scan.issue_date,
          trigger_type: scan.trigger_type,
          started_at: scan.started_at,
          finished_at: scan.finished_at,
          status: scan.status,
          summary: scan.summary,
          progress: scan.progress,
        }
      : null,
    sources: scan?.sources || [],
    scannedPages,
    mentions,
    clippings,
  };
}

export async function importScanBundle(bundle) {
  if (!bundle || !/^\d{4}-\d{2}-\d{2}$/.test(bundle.issueDate || '')) {
    throw new Error('Invalid sync bundle: missing issueDate');
  }
  const issueDate = bundle.issueDate;

  // 1. Write clipping files first
  let clippingsWritten = 0;
  for (const [relPath, b64] of Object.entries(bundle.clippings || {})) {
    if (!relPath || relPath.includes('..') || !b64) continue;
    const target = path.resolve(CLIPPINGS_ROOT, relPath);
    if (!target.startsWith(CLIPPINGS_ROOT + path.sep)) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.from(b64, 'base64'));
    clippingsWritten++;
  }

  // 2. Import scan + source_runs
  if (bundle.scan?.id) {
    db.prepare(`
      INSERT INTO scans (id, issue_date, trigger_type, started_at, finished_at, status, summary_json, progress_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        finished_at = excluded.finished_at,
        status = excluded.status,
        summary_json = excluded.summary_json,
        progress_json = excluded.progress_json
    `).run(
      bundle.scan.id,
      issueDate,
      bundle.scan.trigger_type || 'sync',
      bundle.scan.started_at || new Date().toISOString(),
      bundle.scan.finished_at || new Date().toISOString(),
      bundle.scan.status || 'completed',
      bundle.scan.summary ? JSON.stringify(bundle.scan.summary) : null,
      bundle.scan.progress ? JSON.stringify(bundle.scan.progress) : null
    );

    db.prepare(`DELETE FROM source_runs WHERE scan_id = ?`).run(bundle.scan.id);
    const insSrc = db.prepare(`
      INSERT INTO source_runs (
        scan_id, publisher, edition, issue_date, status, message,
        pages_discovered, pages_scanned, pages_failed, page_ids_json, sample_url, checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of bundle.sources || []) {
      insSrc.run(
        bundle.scan.id,
        s.publisher,
        s.edition || '',
        issueDate,
        s.status,
        s.message || null,
        s.pages_discovered || 0,
        s.pages_scanned || 0,
        s.pages_failed || 0,
        s.page_ids_json || '[]',
        s.sample_url || null,
        s.checked_at || new Date().toISOString()
      );
    }
  }

  // 3. Upsert scanned pages
  for (const p of bundle.scannedPages || []) {
    upsertScannedPage({
      publisher: p.publisher,
      edition: p.edition,
      issueDate,
      pageId: p.page_id,
      pageLabel: p.page_label,
      pageUrl: p.page_url,
      imageUrl: p.image_url,
      status: p.status,
      ocrChars: p.ocr_chars,
      textPreview: p.text_preview,
      fullText: p.full_text,
      error: p.error,
    });
  }

  // 4. Upsert mentions (preserving clipping metadata)
  for (const m of bundle.mentions || []) {
    upsertMention({
      publisher: m.publisher,
      edition: m.edition,
      issueDate,
      pageId: m.page_id,
      pageLabel: m.page_label,
      pageUrl: m.page_url,
      articleUrl: m.article_url,
      headline: m.headline,
      excerpt: m.excerpt,
      matchType: m.match_type,
      matchReason: m.match_reason,
      confidence: m.confidence,
      sourceKind: m.source_kind || 'ocr',
      clippingPath: m.clipping_path || null,
      clippingKind: m.clipping_kind || null,
      clippingReason: m.clipping_reason || null,
      clippingHash: m.clipping_hash || null,
    });
  }

  return {
    ok: true,
    issueDate,
    scannedPagesImported: (bundle.scannedPages || []).length,
    mentionsImported: (bundle.mentions || []).length,
    clippingsWritten,
  };
}

export async function pushScanToRemote(
  issueDate,
  {
    remoteUrl = process.env.REMOTE_SYNC_URL,
    username = process.env.REMOTE_SYNC_USER || process.env.APP_AUTH_USER,
    password = process.env.REMOTE_SYNC_PASS || process.env.APP_AUTH_PASS,
  } = {}
) {
  if (!remoteUrl) {
    throw new Error('REMOTE_SYNC_URL is not configured (e.g. https://news.bhashyamramakrishna.in).');
  }
  const endpoint = `${remoteUrl.replace(/\/+$/, '')}/api/sync/import`;
  const bundle = await exportScanBundle(issueDate);
  const headers = { 'Content-Type': 'application/json' };
  if (username && password) {
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(bundle),
    signal: AbortSignal.timeout(45000),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(data.error || `Remote sync HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return data;
}
