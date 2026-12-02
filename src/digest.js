import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getLatestScanForDate, getMentions, getTelegramDelivery, recordTelegramDelivery } from './db.js';
import { groupMentionsByStory } from './grouping.js';

const DIGEST_DIR = path.resolve(process.cwd(), 'data', 'digests');
const CLIPPINGS_ROOT = path.resolve(process.cwd(), 'data', 'clippings');

function getClippingSecret() {
  const seed = process.env.APP_AUTH_PASS || process.env.EXCLUSIVE_SEARCH_PASSWORD || 'local-clipping-secret';
  return crypto.createHash('sha256').update(`clipping:${seed}`).digest();
}

export function signClippingToken(relPath, ttlMs = 72 * 3600 * 1000) {
  const exp = String(Date.now() + ttlMs);
  const sig = crypto.createHmac('sha256', getClippingSecret()).update(`${relPath}|${exp}`).digest('hex');
  return `${exp}.${sig}`;
}

export function verifyClippingToken(relPath, token) {
  if (!relPath || !token || typeof token !== 'string') return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const exp = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const expected = crypto.createHmac('sha256', getClippingSecret()).update(`${relPath}|${exp}`).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function buildDigestData(issueDate) {
  const confirmed = groupMentionsByStory(getMentions({ issueDate, reviewStatus: 'confirmed' }));
  const review = groupMentionsByStory(getMentions({ issueDate, reviewStatus: 'needs_review' }));
  const scan = getLatestScanForDate(issueDate);

  const flaggedSources = (scan?.sources || [])
    .filter((s) => !['ok', 'not_published'].includes(s.status) || s.pages_failed > 0)
    .map((s) => ({
      publisher: s.publisher,
      edition: s.edition,
      status: s.status,
      message: s.message || s.status,
      pagesDiscovered: s.pages_discovered,
      pagesScanned: s.pages_scanned,
      pagesFailed: s.pages_failed,
    }));

  const lines = [];
  lines.push(`# Guntur E-Paper Daily Digest — ${issueDate}`);
  lines.push(`Subject: Rajya Sabha MP Sri Bhashyam Ramakrishna`);
  lines.push('');

  if (confirmed.length > 0) {
    lines.push(`## Confirmed Mentions (${confirmed.length})`);
    for (const m of confirmed) {
      const srcSummary = (m.sources || []).map((s) => s.label).join(' | ');
      lines.push(`- **${m.publisher}** (${srcSummary || `${m.edition}, ${m.page_label || m.page_id}`})`);
      if (m.headline) lines.push(`  - Headline: ${m.headline}`);
      lines.push(`  - Excerpt: ${m.excerpt}`);
      for (const s of m.sources || [{ label: m.page_label || m.page_id, page_url: m.page_url, article_url: m.article_url }]) {
        lines.push(`  - Open original page (${s.label}): ${s.page_url}`);
        if (s.article_url) lines.push(`  - Open article (${s.label}): ${s.article_url}`);
      }
    }
    lines.push('');
  } else if (scan && flaggedSources.length === 0 && scan.summary?.totalDiscovered > 0) {
    lines.push(`## Confirmed Mentions (0)`);
    lines.push(`No matches detected across ${scan.summary.totalScanned} scanned pages.`);
    lines.push('');
  } else {
    lines.push(`## Confirmed Mentions (0)`);
    lines.push(`Partial coverage — some expected pages or editions could not be checked.`);
    lines.push('');
  }

  if (review.length > 0) {
    lines.push(`## Needs Review (${review.length})`);
    for (const m of review) {
      const srcSummary = (m.sources || []).map((s) => s.label).join(' | ');
      lines.push(`- **${m.publisher}** (${srcSummary || `${m.edition}, ${m.page_label || m.page_id}`}) — ${m.match_reason}`);
      lines.push(`  - Excerpt: ${m.excerpt}`);
      for (const s of m.sources || [{ label: m.page_label || m.page_id, page_url: m.page_url }]) {
        lines.push(`  - Open original page (${s.label}): ${s.page_url}`);
      }
    }
    lines.push('');
  }

  lines.push(`## Edition & Scan Coverage`);
  if (!scan) {
    lines.push(`- No scan recorded for ${issueDate}.`);
  } else {
    for (const s of scan.sources || []) {
      const flag = s.status !== 'ok' || s.pages_failed > 0 ? ' [FLAGGED]' : '';
      lines.push(`- **${s.publisher}** (${s.edition}): ${s.status}${flag} — ${s.pages_scanned}/${s.pages_discovered} pages scanned${s.message ? ` (${s.message})` : ''}`);
    }
  }

  return {
    issueDate,
    confirmedCount: confirmed.length,
    reviewCount: review.length,
    flaggedSources,
    markdown: lines.join('\n'),
    channels: {
      localMarkdownFile: `data/digests/${issueDate}.md`,
      dashboardApi: `/api/digest?date=${issueDate}`,
      webhook: process.env.DIGEST_WEBHOOK_URL ? 'configured' : 'not_configured (set DIGEST_WEBHOOK_URL)',
      email: 'not_configured (no SMTP configured)',
    },
  };
}

export function formatTelegramDigest(issueDate, { test = false } = {}) {
  const confirmed = groupMentionsByStory(getMentions({ issueDate, reviewStatus: 'confirmed' }));
  const scan = getLatestScanForDate(issueDate);
  const lines = [];
  if (test) lines.push('[TEST DIGEST]');
  lines.push(`Guntur E-Paper Digest — ${issueDate}`);
  lines.push(`Subject: Rajya Sabha MP Sri Bhashyam Ramakrishna`);
  lines.push('');

  if (confirmed.length > 0) {
    lines.push(`Confirmed Mentions (${confirmed.length}):`);
    for (const m of confirmed) {
      const srcSummary = (m.sources || []).map((s) => s.label).join(' | ');
      lines.push(`\n• ${m.publisher} (${srcSummary || m.edition})`);
      if (m.headline) lines.push(`  ${m.headline}`);
      for (const s of m.sources || [{ label: m.page_label || m.page_id, page_url: m.page_url }]) {
        lines.push(`  - ${s.label}: ${s.page_url}`);
      }
    }
  } else {
    lines.push('Confirmed Mentions: 0');
  }

  if (scan?.summary) {
    lines.push('');
    lines.push(`Coverage: ${scan.summary.totalScanned}/${scan.summary.totalDiscovered} pages scanned (${scan.summary.totalFailed} failed)`);
  }
  return lines.join('\n').slice(0, 4000);
}

async function postTelegramMessage(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return { sent: false, reason: 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured' };
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram HTTP ${res.status}`);
  }
  return { sent: true, messageId: data.result?.message_id || null };
}

async function postTelegramPhoto(filePath, caption) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;

  const buf = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
  const form = new FormData();
  form.append('chat_id', chatId);
  form.append('photo', new Blob([buf], { type: mime }), path.basename(filePath));
  if (caption) {
    form.append('caption', caption.slice(0, 1024));
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram sendPhoto HTTP ${res.status}`);
  }
  return true;
}

async function collectConfirmedClippings(issueDate) {
  const confirmed = groupMentionsByStory(getMentions({ issueDate, reviewStatus: 'confirmed' }));
  const items = [];
  const seenPaths = new Set();

  for (const m of confirmed) {
    if (!m.clipping_path || seenPaths.has(m.clipping_path)) continue;
    const resolved = path.resolve(CLIPPINGS_ROOT, m.clipping_path);
    if (!resolved.startsWith(CLIPPINGS_ROOT + path.sep)) continue;
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isFile() || stat.size < 1000) continue;
    } catch {
      continue;
    }
    seenPaths.add(m.clipping_path);

    const srcSummary = (m.sources || []).map((s) => s.label).join(' | ') || m.edition;
    const primaryUrl = m.sources?.[0]?.page_url || m.page_url || '';
    const captionLines = [`${m.publisher} (${srcSummary})`];
    if (m.headline) captionLines.push(m.headline);
    if (primaryUrl) captionLines.push(primaryUrl);

    items.push({
      relPath: m.clipping_path,
      filePath: resolved,
      publisher: m.publisher,
      edition: srcSummary,
      headline: m.headline || '',
      pageUrl: primaryUrl,
      caption: captionLines.join('\n').slice(0, 1024),
    });
  }
  return items;
}

export async function deliverTelegramDigest(issueDate, { test = false, force = false } = {}) {
  const text = formatTelegramDigest(issueDate, { test });
  const clippings = await collectConfirmedClippings(issueDate);
  const digestHash = crypto
    .createHash('sha256')
    .update(`${text}\n${clippings.map((c) => c.relPath).join(',')}`)
    .digest('hex');

  if (!test && process.env.TELEGRAM_LIVE_DELIVERY !== 'true') {
    return { sent: false, skipped: true, reason: 'TELEGRAM_LIVE_DELIVERY is not enabled (opt-in)', text, digestHash };
  }

  if (!test && !force) {
    const existing = getTelegramDelivery(issueDate);
    if (existing && existing.status === 'sent' && existing.digest_hash === digestHash) {
      return { sent: false, deduplicated: true, messageId: existing.message_id, text, digestHash };
    }
  }

  const res = await postTelegramMessage(text);
  let photosSent = 0;
  if (res.sent) {
    for (const item of clippings) {
      try {
        await postTelegramPhoto(item.filePath, item.caption);
        photosSent++;
        await new Promise((r) => setTimeout(r, 300));
      } catch (err) {
        console.error(`[Telegram photo ${issueDate}] ${item.relPath}:`, err.message);
      }
    }
    if (!test) {
      recordTelegramDelivery({ issueDate, digestHash, messageId: res.messageId, status: 'sent' });
    }
  }
  return { ...res, photosSent, text, digestHash };
}

export async function deliverExclusiveAutomationTelegram(auto, issueDate, matches = []) {
  if (process.env.TELEGRAM_LIVE_DELIVERY !== 'true') {
    return { sent: false, skipped: true, reason: 'TELEGRAM_LIVE_DELIVERY is not enabled' };
  }
  if (!matches.length) {
    return { sent: false, skipped: true, reason: 'No matches' };
  }

  const lines = [
    `[EXCLUSIVE SEARCH] — ${issueDate}`,
    `Keywords: ${auto.keywords}`,
    '',
    `Matches (${matches.length}):`,
  ];
  for (const m of matches) {
    lines.push(`\n• ${m.publisher} (${m.edition} · ${m.pageLabel})`);
    if (m.headline) lines.push(`  ${m.headline}`);
    if (m.pageUrl) lines.push(`  ${m.pageUrl}`);
  }
  const text = lines.join('\n').slice(0, 4000);
  return postTelegramMessage(text);
}

export function formatWhatsappDigest(issueDate, { test = false } = {}) {
  const confirmed = groupMentionsByStory(getMentions({ issueDate, reviewStatus: 'confirmed' }));
  const scan = getLatestScanForDate(issueDate);
  const lines = [];
  if (test) lines.push('*[TEST DIGEST]*');
  lines.push(`*Guntur E-Paper Digest — ${issueDate}*`);
  lines.push('Subject: Rajya Sabha MP Sri Bhashyam Ramakrishna');
  lines.push('');

  if (confirmed.length > 0) {
    lines.push(`*Confirmed Mentions (${confirmed.length}):*`);
    for (const m of confirmed) {
      const srcSummary = (m.sources || []).map((s) => s.label).join(' | ');
      lines.push(`\n• *${m.publisher}* (${srcSummary || m.edition})`);
      if (m.headline) lines.push(`  ${m.headline}`);
      for (const s of m.sources || [{ label: m.page_label || m.page_id, page_url: m.page_url }]) {
        lines.push(`  - ${s.label}: ${s.page_url}`);
      }
    }
  } else {
    lines.push('*Confirmed Mentions:* 0');
  }

  if (scan?.summary) {
    lines.push('');
    lines.push(`Coverage: ${scan.summary.totalScanned}/${scan.summary.totalDiscovered} pages scanned (${scan.summary.totalFailed} failed)`);
  }
  return lines.join('\n').slice(0, 4000);
}

export async function deliverWebhookDigest(issueDate, { test = false } = {}) {
  const webhookUrl = process.env.DIGEST_WEBHOOK_URL;
  if (!webhookUrl) {
    return { sent: false, skipped: true, reason: 'DIGEST_WEBHOOK_URL not configured' };
  }
  const digest = buildDigestData(issueDate);
  const whatsappText = formatWhatsappDigest(issueDate, { test });
  const rawClippings = await collectConfirmedClippings(issueDate);
  const publicBase = (process.env.PUBLIC_BASE_URL || process.env.REMOTE_SYNC_URL || '').replace(/\/+$/, '');

  const clippings = rawClippings.map((c) => {
    const token = signClippingToken(c.relPath);
    const imageUrl = publicBase
      ? `${publicBase}/api/clipping?path=${encodeURIComponent(c.relPath)}&token=${encodeURIComponent(token)}`
      : null;
    return {
      publisher: c.publisher,
      edition: c.edition,
      headline: c.headline,
      pageUrl: c.pageUrl,
      caption: c.caption,
      imageUrl,
    };
  });

  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      issueDate,
      test,
      whatsappText,
      text: digest.markdown,
      confirmedCount: digest.confirmedCount,
      reviewCount: digest.reviewCount,
      clippings,
      digest,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`Webhook HTTP ${res.status}`);
  }
  return { sent: true, clippingsCount: clippings.length };
}

export async function generateAndDeliverDigest(issueDate) {
  const digest = buildDigestData(issueDate);
  await fs.mkdir(DIGEST_DIR, { recursive: true });
  const filePath = path.join(DIGEST_DIR, `${issueDate}.md`);
  await fs.writeFile(filePath, digest.markdown, 'utf8');

  let telegram = { sent: false, skipped: true };
  try {
    telegram = await deliverTelegramDigest(issueDate);
  } catch (err) {
    console.error(`[Telegram digest ${issueDate}] failed:`, err.message);
    telegram = { sent: false, error: err.message };
  }

  let webhook = { sent: false, skipped: true };
  if (process.env.DIGEST_WEBHOOK_URL) {
    try {
      webhook = await deliverWebhookDigest(issueDate, { test: false });
    } catch (err) {
      console.error(`[Digest webhook ${issueDate}] failed:`, err.message);
      webhook = { sent: false, error: err.message };
    }
  }

  return { ...digest, filePath, telegram, webhook };
}
