import { normalizeText } from './matcher.js';

function tokenize(text) {
  return normalizeText(text)
    .toLowerCase()
    .replace(/[….,:;!?'"()[\]{}]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function jaccard(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isSameStory(a, b) {
  if (a.publisher !== b.publisher || a.issue_date !== b.issue_date || a.review_status !== b.review_status) {
    return false;
  }
  if (a.article_url && b.article_url && a.article_url === b.article_url) {
    return true;
  }
  const textA = normalizeText(`${a.headline || ''} ${a.excerpt || ''}`);
  const textB = normalizeText(`${b.headline || ''} ${b.excerpt || ''}`);
  if (!textA || !textB) return false;
  if (textA === textB) return true;

  const tokensA = new Set(tokenize(textA));
  const tokensB = new Set(tokenize(textB));
  let shared = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) shared++;
  }
  const sim = jaccard(tokensA, tokensB);
  // Require substantial shared content so separate stories about Bhashyam Ramakrishna stay separate
  return sim >= 0.42 && shared >= 6;
}

function formatSourceLabel(m) {
  const ed = (m.edition || '').replace(/_/g, ' ').trim();
  const pg = (m.page_label || `Page ${m.page_id}`).trim();
  return ed ? `${ed} · ${pg}` : pg;
}

/**
 * Group mention rows by (publisher, issue_date, story content), keeping one card
 * per publisher per story and preserving every distinct source link.
 */
export function groupMentionsByStory(mentions = []) {
  const groups = [];

  for (const m of mentions) {
    const sourceEntry = {
      id: m.id,
      edition: m.edition,
      page_id: m.page_id,
      page_label: m.page_label,
      label: formatSourceLabel(m),
      page_url: m.page_url,
      cached_image_url: m.cached_image_url || null,
      article_url: m.article_url || null,
      clipping_url: m.clipping_url || null,
      clipping_download_url: m.clipping_download_url || null,
      clipping_kind: m.clipping_kind || null,
      clipping_reason: m.clipping_reason || null,
      clipping_hash: m.clipping_hash || null,
    };

    const existing = groups.find((g) => isSameStory(g, m));
    if (!existing) {
      groups.push({
        ...m,
        sources: [sourceEntry],
      });
    } else {
      const dupSource = existing.sources.some(
        (s) => s.edition === sourceEntry.edition && String(s.page_id) === String(sourceEntry.page_id)
      );
      if (!dupSource) {
        existing.sources.push(sourceEntry);
      }
      // Prefer a non-null headline and slightly cleaner/longer excerpt
      if (!existing.headline && m.headline) {
        existing.headline = m.headline;
      }
      if ((m.excerpt || '').length > (existing.excerpt || '').length && !/[■□▪]/.test(m.excerpt || '')) {
        existing.excerpt = m.excerpt;
      }
    }
  }

  // Sort sources deterministically by edition, then page_id, and deduplicate identical clippings
  for (const g of groups) {
    g.sources.sort((a, b) => a.label.localeCompare(b.label));

    const clippings = [];
    const byHash = new Map();
    const unavailableReasons = new Set();

    for (const s of g.sources) {
      if (s.clipping_url) {
        const key = s.clipping_hash || s.clipping_url;
        const existing = byHash.get(key);
        if (existing) {
          if (!existing.labels.includes(s.label)) {
            existing.labels.push(s.label);
            existing.label = existing.labels.join(' & ');
          }
        } else {
          const entry = {
            clipping_url: s.clipping_url,
            clipping_download_url: s.clipping_download_url || `${s.clipping_url}&download=1`,
            clipping_kind: s.clipping_kind || 'article',
            page_url: s.page_url,
            label: s.label,
            labels: [s.label],
          };
          byHash.set(key, entry);
          clippings.push(entry);
        }
      } else if (s.clipping_reason) {
        unavailableReasons.add(`${s.label}: ${s.clipping_reason}`);
      }
    }

    g.clippings = clippings;
    g.clipping_url = clippings[0]?.clipping_url || null;
    g.clipping_unavailable_reasons = [...unavailableReasons];
  }

  return groups;
}
