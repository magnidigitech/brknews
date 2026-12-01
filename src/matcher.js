/**
 * Text normalization and name matching for Rajya Sabha MP Sri Bhashyam Ramakrishna.
 * Handles Telugu & English Unicode normalization, line-break joining,
 * exact matches, partial matches, and fuzzy OCR matches.
 */

const EXACT_TELUGU = 'భాష్యం రామకృష్ణ';
const EXACT_TELUGU_COMPACT = 'భాష్యంరామకృష్ణ';
const EXACT_ENGLISH = 'bhashyam ramakrishna';

const PARTIAL_PATTERNS = [
  { label: 'Partial Telugu: ఎంపీ రామకృష్ణ', re: /ఎంపీ\s*రామకృష్ణ/g },
  { label: 'Partial Telugu: రాజ్యసభ సభ్యుడు రామకృష్ణ', re: /రాజ్యసభ\s*(?:సభ్యు(?:డు|లు)|ఎంపీ)\s*రామకృష్ణ/g },
  { label: 'Partial English: MP Ramakrishna', re: /\bmp\s+rama\s*krishna\b/gi },
  { label: 'Partial English: MP Bhashyam', re: /\bmp\s+bhashyam\b/gi },
  { label: 'Partial English: Rajya Sabha Bhashyam', re: /\b(?:mp|rajya\s*sabha)[\s\S]{0,30}\bbhashyam\b/gi },
  { label: 'Partial Telugu: భాష్యం (near రామకృష్ణ)', re: /భాష్యం[\s\S]{0,35}రామకృష్ణ/g },
];

// Common OCR confusions in Telugu & English for "భాష్యం రామకృష్ణ" / "Bhashyam Ramakrishna"
const FUZZY_TELUGU_VARIANTS = [
  'భాష్యం రామకృష్ణ',
  'బాష్యం రామకృష్ణ',
  'భాషం రామకృష్ణ',
  'భాష్యం రానుకృష్ణ',
  'భాష్యం రామక్రిష్ణ',
  'భాష్యం రామక్రుష్ణ',
  'భాప్యం రామకృష్ణ',
];

const FUZZY_ENGLISH_VARIANTS = [
  'bhashyam ramkrishna',
  'bashyam ramakrishna',
  'bhashyam ramakrishn',
];

/**
 * Normalize Unicode (NFC), strip zero-width characters, normalize whitespace and line breaks.
 */
export function normalizeText(raw) {
  if (!raw) return '';
  return raw
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    // Join words broken across hyphenated line endings
    .replace(/-\s*\n\s*/g, '')
    // Replace all newlines/tabs/multiple spaces with single space
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize keeping line structure for headline/excerpt extraction.
 */
export function normalizeLines(raw) {
  if (!raw) return [];
  return raw
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/**
 * Levenshtein distance for short strings (fuzzy OCR matching).
 */
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[m][n];
}

function extractExcerpt(normalizedText, matchIndex, matchLength, radius = 110) {
  const start = Math.max(0, matchIndex - radius);
  const end = Math.min(normalizedText.length, matchIndex + matchLength + radius);
  let snippet = normalizedText.slice(start, end).trim();
  if (start > 0) snippet = '…' + snippet;
  if (end < normalizedText.length) snippet = snippet + '…';
  return snippet;
}

function isEditionOrDateHeader(line) {
  if (!line) return true;
  const trimmed = line.trim();
  // Telugu/English newspaper date lines, mastheads, and section banners
  if (/(?:ఆదివారం|సోమవారం|మంగళవారం|బుధవారం|గురువారం|శుక్రవారం|శనివారం)/.test(trimmed) && /\b202\d\b/.test(trimmed)) {
    return true;
  }
  if (/(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday).*\b202\d\b/i.test(trimmed)) {
    return true;
  }
  if (/^(?:గుంటూరు సిటీ వార్తలు|గుంటూరు వార్తలు|అమరావతి గుంటూరు|ఈనాడు|ఆంధ్రజ్యోతి|సాక్షి)$/i.test(trimmed)) {
    return true;
  }
  if (/^\d{1,2}[/-]\d{1,2}[/-]202\d$/.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Extract a headline only if it can be confidently tied to the same article/region
 * directly above the match line; otherwise return null (leave blank).
 */
function extractHeadline(rawText, matchTerm, explicitHeadline = null) {
  if (explicitHeadline && explicitHeadline.trim().length >= 8 && !isEditionOrDateHeader(explicitHeadline)) {
    return explicitHeadline.trim().slice(0, 120);
  }
  const lines = normalizeLines(rawText);
  if (lines.length === 0) return null;
  const termLower = matchTerm.toLowerCase();
  const firstWordLower = termLower.split(' ')[0];
  let idx = lines.findIndex((l) => l.toLowerCase().includes(termLower));
  if (idx === -1 && firstWordLower) {
    idx = lines.findIndex((l) => l.toLowerCase().includes(firstWordLower));
  }
  if (idx === -1) return null;
  // Only check up to 2 lines immediately above the match in the same region
  for (let i = Math.max(0, idx - 2); i < idx; i++) {
    const line = lines[i];
    if (isEditionOrDateHeader(line)) continue;
    const looksLikeHeading =
      line.length >= 12 &&
      line.length <= 90 &&
      !/[,;]$/.test(line) &&
      !/\.$/.test(line.replace(/\.\.\.$/, ''));
    if (looksLikeHeading) {
      return line;
    }
  }
  return null;
}

/**
 * Analyze page text for mentions of Sri Bhashyam Ramakrishna.
 * Returns { matched: boolean, matchType: 'exact'|'review'|null, reason, confidence, excerpt, headline }
 */
export function matchMentions(rawText, { explicitHeadline = null } = {}) {
  const norm = normalizeText(rawText);
  if (!norm) {
    return { matched: false, matchType: null, reason: null, confidence: 0, excerpt: '', headline: null };
  }

  const normLower = norm.toLowerCase();
  const normNoSpaces = norm.replace(/\s+/g, '');

  // 1. Exact Telugu match
  const teIdx = norm.indexOf(EXACT_TELUGU);
  if (teIdx !== -1) {
    return {
      matched: true,
      matchType: 'exact',
      reason: `Exact Telugu: ${EXACT_TELUGU}`,
      confidence: 1.0,
      excerpt: extractExcerpt(norm, teIdx, EXACT_TELUGU.length),
      headline: extractHeadline(rawText, EXACT_TELUGU, explicitHeadline),
    };
  }
  if (normNoSpaces.includes(EXACT_TELUGU_COMPACT)) {
    const partIdx = norm.indexOf('భాష్యం');
    return {
      matched: true,
      matchType: 'exact',
      reason: `Exact Telugu (whitespace normalized): ${EXACT_TELUGU}`,
      confidence: 0.98,
      excerpt: extractExcerpt(norm, Math.max(0, partIdx), 18),
      headline: extractHeadline(rawText, 'భాష్యం', explicitHeadline),
    };
  }

  // 2. Exact English match ("Bhashyam Ramakrishna" or "Bhashyam Rama Krishna")
  const enMatch = /\bbhashyam\s+rama\s*krishna\b/i.exec(norm);
  if (enMatch) {
    return {
      matched: true,
      matchType: 'exact',
      reason: `Exact English: ${enMatch[0]}`,
      confidence: 1.0,
      excerpt: extractExcerpt(norm, enMatch.index, enMatch[0].length),
      headline: extractHeadline(rawText, 'bhashyam', explicitHeadline),
    };
  }

  // 3. Known partial patterns -> Review queue
  for (const pat of PARTIAL_PATTERNS) {
    pat.re.lastIndex = 0;
    const m = pat.re.exec(norm);
    if (m) {
      return {
        matched: true,
        matchType: 'review',
        reason: pat.label,
        confidence: 0.72,
        excerpt: extractExcerpt(norm, m.index, m[0].length),
        headline: extractHeadline(rawText, m[0].slice(0, 12), explicitHeadline),
      };
    }
  }

  // 4. Fuzzy OCR variants (two-word sliding window) -> Review queue
  const words = norm.split(' ');
  for (let i = 0; i < words.length - 1; i++) {
    const bigram = `${words[i]} ${words[i + 1]}`;
    const bigramLower = bigram.toLowerCase();

    for (const variant of FUZZY_TELUGU_VARIANTS) {
      const dist = levenshtein(bigram, variant);
      if (dist > 0 && dist <= 3 && bigram.length >= 10) {
        const pos = norm.indexOf(bigram);
        return {
          matched: true,
          matchType: 'review',
          reason: `Uncertain Telugu OCR (${bigram})`,
          confidence: Math.max(0.55, 1 - dist / variant.length),
          excerpt: extractExcerpt(norm, Math.max(0, pos), bigram.length),
          headline: extractHeadline(rawText, words[i], explicitHeadline),
        };
      }
    }

    for (const variant of FUZZY_ENGLISH_VARIANTS) {
      const dist = levenshtein(bigramLower, variant);
      if (dist > 0 && dist <= 3 && bigramLower.length >= 12) {
        const pos = normLower.indexOf(bigramLower);
        return {
          matched: true,
          matchType: 'review',
          reason: `Uncertain English OCR (${bigram})`,
          confidence: Math.max(0.55, 1 - dist / variant.length),
          excerpt: extractExcerpt(norm, Math.max(0, pos), bigram.length),
          headline: extractHeadline(rawText, words[i], explicitHeadline),
        };
      }
    }
  }

  return { matched: false, matchType: null, reason: null, confidence: 0, excerpt: '', headline: null };
}

/**
 * Match across individual articles or cropped regions, preferring exact matches
 * and tying the headline/excerpt strictly to the matching region.
 */
export function matchRegions(regions = []) {
  let best = null;
  for (const r of regions) {
    const m = matchMentions(r.text, { explicitHeadline: r.headline || null });
    if (!m.matched) continue;
    const candidate = { ...m, regionId: r.regionId || null, articleUrl: r.articleUrl || null };
    if (!best) {
      best = candidate;
    } else if (best.matchType !== 'exact' && candidate.matchType === 'exact') {
      best = candidate;
    } else if (
      best.matchType === candidate.matchType &&
      r.regionId !== 'full_page' &&
      best.regionId === 'full_page'
    ) {
      // Prefer a tighter cropped region/article match over full_page
      best = candidate;
    }
  }
  return best || { matched: false, matchType: null, reason: null, confidence: 0, excerpt: '', headline: null, regionId: null };
}

export function getDefaultKeywordsSummary() {
  return {
    exactTelugu: [EXACT_TELUGU],
    exactEnglish: ['Bhashyam Ramakrishna', 'Bhashyam Rama Krishna'],
    needsReviewPartials: [
      'ఎంపీ రామకృష్ణ',
      'రాజ్యసభ సభ్యుడు రామకృష్ణ',
      'MP Ramakrishna',
      'MP Rama Krishna',
      'MP Bhashyam',
      'Rajya Sabha Bhashyam',
    ],
    fuzzyTeluguVariants: FUZZY_TELUGU_VARIANTS,
    fuzzyEnglishVariants: FUZZY_ENGLISH_VARIANTS,
  };
}

/**
 * Exclusive search: search ONLY the given comma-separated words directly,
 * irrespective of default Bhashyam Ramakrishna rules.
 */
export function matchExclusiveKeywords(rawText, keywordsInput, { explicitHeadline = null } = {}) {
  const terms = (Array.isArray(keywordsInput) ? keywordsInput : String(keywordsInput || '').split(','))
    .map((t) => normalizeText(t))
    .filter(Boolean);
  if (terms.length === 0 || !rawText) {
    return { matched: false, matchedKeyword: null, excerpt: '', headline: null };
  }

  const norm = normalizeText(rawText);
  const normLower = norm.toLowerCase();

  for (const term of terms) {
    const termLower = term.toLowerCase();
    const idx = normLower.indexOf(termLower);
    if (idx !== -1) {
      return {
        matched: true,
        matchedKeyword: term,
        excerpt: extractExcerpt(norm, idx, term.length),
        headline: extractHeadline(rawText, term, explicitHeadline),
      };
    }
  }
  return { matched: false, matchedKeyword: null, excerpt: '', headline: null };
}
