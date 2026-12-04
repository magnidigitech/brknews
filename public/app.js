const dateInput = document.getElementById('issue-date');
const uploadDateInput = document.getElementById('upload-date');
const controlsForm = document.getElementById('controls-form');
const scanNowBtn = document.getElementById('scan-now-btn');
const liveStatus = document.getElementById('live-status');
const progressPanel = document.getElementById('scan-progress-panel');
const progressSpinner = document.getElementById('progress-spinner');
const progressHeadline = document.getElementById('progress-headline');
const progressElapsed = document.getElementById('progress-elapsed');
const progressCounts = document.getElementById('progress-counts');
const progressBar = document.getElementById('scan-progress-bar');
const progressPublishers = document.getElementById('progress-publishers');
const progressRunningView = document.getElementById('progress-running-view');
const progressCollapsedView = document.getElementById('progress-collapsed-view');
const progressCollapsedSummary = document.getElementById('progress-collapsed-summary');
const progressDetailsList = document.getElementById('progress-details-list');
const uploadForm = document.getElementById('upload-form');
const uploadResult = document.getElementById('upload-result');

let currentDate = '';
let pollTimer = null;
let elapsedTimer = null;
let activeScanId = null;
let activeStartedAt = null;
let latestCatalog = {};

function esc(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

function setBanner(msg, show = true) {
  liveStatus.hidden = !show;
  liveStatus.textContent = msg || '';
}

// Accessible tab switching
const tabs = Array.from(document.querySelectorAll('.subnav [role="tab"]'));
const panels = Array.from(document.querySelectorAll('.tabs-shell > [role="tabpanel"]'));

function activateTab(tab, { persist = true } = {}) {
  if (!tab || !tabs.includes(tab)) return;
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.toggleAttribute('focusgroupstart', selected);
  }
  for (const p of panels) {
    const active = p.id === tab.dataset.panel;
    p.hidden = !active;
    if (active) p.setAttribute('tabindex', '0');
    else p.removeAttribute('tabindex');
  }
  if (persist && tab?.id) {
    try {
      sessionStorage.setItem('epaper_active_tab', tab.id);
    } catch { }
    if (window.location.hash !== `#${tab.id}`) {
      history.replaceState(null, '', `#${tab.id}`);
    }
  }
}

for (const tab of tabs) {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', (e) => {
    const idx = tabs.indexOf(tab);
    if (e.key === 'ArrowRight') {
      const next = tabs[(idx + 1) % tabs.length];
      next.focus();
      activateTab(next);
    } else if (e.key === 'ArrowLeft') {
      const prev = tabs[(idx - 1 + tabs.length) % tabs.length];
      prev.focus();
      activateTab(prev);
    }
  });
}

// Restore previously active tab or route across refreshes
const currentPage = document.body?.dataset?.page || 'dashboard';

function restoreTabFromHashOrStorage() {
  const hashId = window.location.hash ? window.location.hash.slice(1) : '';
  if (currentPage === 'history') {
    if (hashId === 'exclusive' || hashId === 'hist-tab-exclusive') {
      switchHistorySubtab('exclusive');
    } else if (hashId === 'mentions' || hashId === 'hist-tab-mentions') {
      switchHistorySubtab('mentions');
    }
    return;
  }
  if (currentPage === 'status') {
    if (hashId === 'upload') {
      setTimeout(() => document.getElementById('upload-file')?.focus(), 50);
    }
    return;
  }
  if (currentPage === 'keywords') {
    if (!sessionStorage.getItem('exclusive_search_token')) {
      setTimeout(() => document.getElementById('exclusive-password-input')?.focus(), 50);
    }
    return;
  }
  if (currentPage !== 'dashboard') return;

  let savedId = hashId;
  if (!savedId) {
    try {
      savedId = sessionStorage.getItem('epaper_active_tab') || '';
    } catch { }
  }
  const routeMap = {
    'tab-review': '/review',
    'tab-history': '/history',
    'hist-tab-exclusive': '/history#exclusive',
    'hist-tab-mentions': '/history#mentions',
    'tab-epapers': '/epapers',
    'tab-keywords': '/keywords',
    'tab-status': '/status',
    'tab-publications': '/publications',
  };
  if (routeMap[savedId]) {
    try { sessionStorage.removeItem('epaper_active_tab'); } catch { }
    window.location.replace(routeMap[savedId]);
    return;
  }
  const initialTab = tabs.find((t) => t.id === savedId);
  if (initialTab) {
    activateTab(initialTab, { persist: false });
  }
}
restoreTabFromHashOrStorage();
window.addEventListener('hashchange', restoreTabFromHashOrStorage);

function toTitleCase(str) {
  return String(str || '')
    .replace(/_/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatSourceLinkLabel(s) {
  const ed = toTitleCase(s.edition || '');
  const rawPg = (s.page_label || `Page ${s.page_id || ''}`).trim();
  const m = /^0*(\d+)\s*:\s*Page$/i.exec(rawPg);
  const pg = m ? `Page ${m[1]}` : rawPg;
  return ed ? `${ed} · ${pg}` : pg;
}

function formatReadableDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T00:00:00+05:30`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

function looksGarbledOcr(text) {
  if (!text) return false;
  return /[■□▪_=~]{2,}|[^\u0C00-\u0C7F\u0020-\u007E\u2026\n]|\b[a-zA-Z]{1,3}\s+\d{1,2}\b/.test(text);
}

function highlightMatchedName(rawText) {
  const safe = esc(rawText || '');
  return safe.replace(
    /(భాష్యం\s*రామకృష్ణ|Bhashyam\s+Rama\s*krishna|ఎంపీ\s*రామకృష్ణ|MP\s+Rama\s*krishna|MP\s+Bhashyam)/gi,
    '<mark class="name-highlight">$1</mark>'
  );
}

const EXT_ICON = `<svg class="ext-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M6.5 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3"/><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5 7.5 8.5"/></svg>`;

const PUBLISHER_LOGOS = {
  'Eenadu': '/logos/eenadu.png',
  'ABN Andhra Jyothy': '/logos/andhrajyothy.png',
  'Sakshi': '/logos/sakshi.jpg',
  'Visalaandhra': '/logos/visalaandhra.png',
  'Surya': '/logos/surya.png',
  'Vaartha': '/logos/vaartha.png',
  'Prajasakti': '/logos/prajasakti.svg',
  'Andhra Prabha': '/logos/prabhanews.png',
  'Journalist File': '/logos/journalistfile.webp',
  'Good Morning Andhra': '/logos/goodmorningandhra.png',
  'Great Andhra': '/logos/greatandhra.png',
  'The Hans India': '/logos/thehansindia.png',
  'Andhra Patrika': '/logos/andhrapatrika.png',
  'Capital Voice': '/logos/capitalvoice.png',
  'Pen Power': '/logos/penpower.webp',
};

function renderPublisherLogo(publisher, size = 'sm') {
  const src = PUBLISHER_LOGOS[publisher];
  if (!src) return '';
  return `<img class="pub-logo pub-logo-${size}" src="${esc(src)}" alt="" loading="lazy" decoding="async" onerror="this.style.display='none'">`;
}

function renderMentionCard(m, { showReviewButtons = false } = {}) {
  const pillClass = m.review_status === 'confirmed' ? 'pill-ok' : 'pill-warn';
  const pillText = m.review_status === 'confirmed' ? 'Confirmed' : 'Needs Review';
  const sources = (m.sources && m.sources.length) ? m.sources : [{
    id: m.id,
    edition: m.edition,
    page_id: m.page_id,
    page_label: m.page_label,
    page_url: m.page_url,
    cached_image_url: m.cached_image_url,
    article_url: m.article_url,
  }];

  const clippings = (m.clippings && m.clippings.length)
    ? m.clippings
    : (m.clipping_url
      ? [{
        clipping_url: m.clipping_url,
        clipping_download_url: m.clipping_download_url || `${m.clipping_url}&download=1`,
        clipping_kind: m.clipping_kind || 'article',
        page_url: sources[0]?.page_url || m.page_url,
        label: formatSourceLinkLabel(sources[0] || m),
      }]
      : []);

  const clippingsHtml = clippings.length
    ? `
      <div class="clippings-strip">
        ${clippings
      .map((c) => {
        const isMentionCrop = c.clipping_kind === 'mention_crop';
        return `
              <div class="clipping-item">
                <button
                  type="button"
                  class="clipping-thumb-btn"
                  data-clipping-url="${esc(c.clipping_url)}"
                  data-clipping-download="${esc(c.clipping_download_url)}"
                  data-clipping-label="${esc(c.label)}"
                  data-clipping-publisher="${esc(m.publisher)}"
                  data-clipping-kind="${esc(c.clipping_kind || 'article')}"
                  data-page-url="${esc(c.page_url || sources[0]?.page_url || '')}"
                  aria-label="Preview clipping: ${esc(c.label)}"
                >
                  <img class="clipping-thumb-img" src="${esc(c.clipping_url)}" alt="${esc(m.publisher)} clipping (${esc(c.label)})" loading="lazy">
                  <span class="clipping-thumb-meta">
                    <span class="clipping-thumb-label">${esc(c.label)}</span>
                    ${isMentionCrop ? '<span class="mention-crop-badge">Mention crop</span>' : '<span class="clipping-zoom-hint">Click to enlarge</span>'}
                  </span>
                </button>
              </div>
            `;
      })
      .join('')}
      </div>
    `
    : (m.clipping_unavailable_reasons && m.clipping_unavailable_reasons.length
      ? `<p class="clipping-unavailable">${esc(m.clipping_unavailable_reasons[0])}</p>`
      : (m.clipping_reason ? `<p class="clipping-unavailable">${esc(m.clipping_reason)}</p>` : ''));

  const sourceRows = sources
    .map((s) => {
      const lbl = formatSourceLinkLabel(s);
      return `
        <div class="source-link-row">
          <a class="source-link-primary" href="${esc(s.page_url)}" target="_blank" rel="noopener noreferrer">${esc(lbl)} · Open original page ${EXT_ICON}</a>
          <span>
            ${s.cached_image_url ? `<a class="source-link-secondary" href="${esc(s.cached_image_url)}" target="_blank" rel="noopener noreferrer">Cached page</a>` : ''}
            ${s.article_url ? ` · <a class="source-link-secondary" href="${esc(s.article_url)}" target="_blank" rel="noopener noreferrer">Article</a>` : ''}
          </span>
        </div>
      `;
    })
    .join('');

  const garbled = looksGarbledOcr(m.excerpt);

  return `
    <article class="mention-card">
      <div class="mention-meta">
        <span class="mention-publisher pub-title-with-logo">${renderPublisherLogo(m.publisher, 'sm')}<span>${esc(m.publisher)}</span></span>
        <span class="pill ${pillClass}">${pillText}</span>
      </div>
      ${m.headline ? `<h3 class="mention-headline">${esc(m.headline)}</h3>` : ''}
      ${clippingsHtml}
      <div class="excerpt-wrap">
        ${garbled ? `<div class="ocr-badge-row"><span class="ocr-label">OCR excerpt</span><span>Verify on original page</span></div>` : ''}
        <p class="mention-excerpt">${highlightMatchedName(m.excerpt || '')}</p>
      </div>
      <div class="source-links-list">
        ${sourceRows}
      </div>
      ${showReviewButtons ? `
        <div class="mention-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-review-id="${m.id}" data-action="confirm">Confirm</button>
          <button type="button" class="btn btn-danger btn-sm" data-review-id="${m.id}" data-action="dismiss">Dismiss</button>
        </div>
      ` : ''}
    </article>
  `;
}

function formatElapsed(startedAt, finishedAt) {
  if (!startedAt) return '';
  const startMs = Date.parse(startedAt);
  const endMs = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return '';
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `Time elapsed: ${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `Time elapsed: ${mins}m ${secs}s`;
  return `Time elapsed: ${secs}s`;
}

function updateElapsedDisplay(startedAt, finishedAt) {
  if (!progressElapsed) return;
  progressElapsed.textContent = formatElapsed(startedAt, finishedAt);
}

function startElapsedTicker(startedAt) {
  activeStartedAt = startedAt;
  if (elapsedTimer) clearInterval(elapsedTimer);
  updateElapsedDisplay(startedAt, null);
  if (startedAt) {
    elapsedTimer = setInterval(() => updateElapsedDisplay(activeStartedAt, null), 1000);
  }
}

function stopElapsedTicker() {
  if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
  activeStartedAt = null;
}

function formatDurationCompact(startedAt, finishedAt) {
  if (!startedAt) return '';
  const startMs = Date.parse(startedAt);
  const endMs = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return '';
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatPublisherLiveLine(name, info) {
  const logo = renderPublisherLogo(name, 'xs');
  const msg = info.message || info.status || '';
  if (info.status === 'pending') return `<span class="pub-title-with-logo">${logo}<span><strong>${esc(name)}</strong>: Waiting…</span></span>`;
  if (info.status === 'discovering') return `<span class="pub-title-with-logo">${logo}<span><strong>${esc(name)}</strong>: Finding pages…</span></span>`;
  if (info.status === 'access_required') return `<span class="pub-title-with-logo">${logo}<span><strong>${esc(name)}</strong>: Sign-in required</span></span>`;
  const exact = info.exact || 0;
  const review = info.review || 0;
  const isDone = info.status === 'ok' || info.status === 'partial';
  const mentionParts = [];
  if (exact > 0) mentionParts.push(`<strong style="color:#166534;">${exact} mention${exact === 1 ? '' : 's'}</strong>`);
  if (review > 0) mentionParts.push(`<strong style="color:#92400e;">${review} needs review</strong>`);
  if (isDone && exact === 0 && review === 0) mentionParts.push(`<span style="color:var(--muted);">0 mentions</span>`);
  const suffix = mentionParts.length ? ` · ${mentionParts.join(' · ')}` : '';
  return `<span class="pub-title-with-logo">${logo}<span><strong>${esc(name)}</strong>: ${esc(msg)}${suffix}</span></span>`;
}

function renderProgressPanel(scanInfo) {
  if (!progressPanel) return;
  if (!scanInfo || !scanInfo.progress) {
    progressPanel.hidden = true;
    stopElapsedTicker();
    return;
  }
  const p = scanInfo.progress;
  const isRunning = scanInfo.status === 'running';
  const startedAt = p.startedAt || scanInfo.started_at || scanInfo.startedAt;
  const finishedAt = isRunning ? null : (p.finishedAt || scanInfo.finished_at || p.updatedAt);

  progressPanel.hidden = false;
  const entries = Object.entries(p.publishers || {});

  const stopBtn = document.getElementById('stop-scan-btn');
  if (stopBtn) {
    stopBtn.hidden = !isRunning;
    if (isRunning && !scanInfo.stopRequested) {
      stopBtn.disabled = false;
      stopBtn.textContent = 'Stop scan';
    }
  }

  if (isRunning) {
    progressRunningView.hidden = false;
    progressCollapsedView.hidden = true;
    progressSpinner.hidden = false;

    if (startedAt && activeStartedAt !== startedAt) {
      startElapsedTicker(startedAt);
    }

    if (p.totalDiscovered === 0) {
      progressHeadline.textContent = 'Finding pages for today’s editions…';
      progressCounts.textContent = 'Discovering…';
      progressBar.removeAttribute('value');
      progressBar.removeAttribute('max');
    } else {
      progressHeadline.textContent = p.headlineMessage || 'Scanning…';
      const total = p.totalDiscovered || 0;
      const processed = p.processedPages || 0;
      progressCounts.textContent = `${processed} of ${total} pages processed`;
      progressBar.max = total;
      progressBar.value = Math.min(processed, total);
    }

    progressPublishers.innerHTML = entries
      .map(([name, info]) => `<li class="progress-pub-row">${formatPublisherLiveLine(name, info)}</li>`)
      .join('');
  } else {
    stopElapsedTicker();
    progressRunningView.hidden = true;
    progressCollapsedView.hidden = false;

    const total = p.totalDiscovered || scanInfo.summary?.totalDiscovered || 0;
    const scanned = p.scannedPages ?? scanInfo.summary?.totalScanned ?? 0;
    const failed = p.failedPages ?? scanInfo.summary?.totalFailed ?? 0;
    const dur = formatDurationCompact(startedAt, finishedAt);

    const parts = [];
    if (scanInfo.status === 'stopped' || p.phase === 'stopped') parts.push('Stopped');
    let unavailableCount = 0;
    let signInCount = 0;
    for (const [, info] of entries) {
      if (info.status === 'access_required') signInCount++;
      else if (info.status === 'unavailable') unavailableCount++;
    }
    if (scanned === 0 && unavailableCount > 0 && scanInfo.status !== 'stopped') {
      parts.push('Currently no papers are published · Please do a rescan at 5:00 AM');
    } else {
      parts.push(`${scanned} of ${total} pages scanned`);
      if (failed > 0) parts.push(`${failed} failed`);
      if (unavailableCount > 0) parts.push(`${unavailableCount} unavailable`);
      if (signInCount > 0) parts.push(`${signInCount} sign-in required`);
    }
    if (dur) parts.push(dur);

    progressCollapsedSummary.textContent = parts.join(' · ');
    progressDetailsList.innerHTML = entries
      .map(([name, info]) => `<li class="progress-pub-row">${formatPublisherLiveLine(name, info)}</li>`)
      .join('');
  }
}

function stopScanPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function refreshLiveMentions(date) {
  try {
    const res = await fetch(`/api/dashboard?date=${encodeURIComponent(date)}`);
    if (!res.ok) return;
    const data = await res.json();
    if (data.selectedDate !== currentDate) return;

    const bToday = document.getElementById('badge-today');
    const bReview = document.getElementById('badge-review');
    const bHistory = document.getElementById('badge-history');
    if (bToday) bToday.textContent = data.todayMentions.length;
    if (bReview) bReview.textContent = data.needsReview.length;
    if (bHistory) bHistory.textContent = data.history.length;

    const todayList = document.getElementById('today-mentions-list');
    const emptyEl = document.getElementById('today-empty-state');
    if (todayList && data.todayMentions.length > 0) {
      if (emptyEl) emptyEl.innerHTML = '';
      todayList.innerHTML = data.todayMentions.map((m) => renderMentionCard(m)).join('');
    }
    const reviewList = document.getElementById('review-list');
    if (reviewList && data.needsReview.length > 0) {
      reviewList.innerHTML = data.needsReview.map((m) => renderMentionCard(m, { showReviewButtons: true })).join('');
    }
  } catch {
    // Ignore transient poll refresh errors
  }
}

function startScanPolling(scanId) {
  activeScanId = scanId;
  stopScanPolling();
  let lastLiveKey = '';

  const pollOnce = async () => {
    try {
      const res = await fetch(`/api/scans/${encodeURIComponent(scanId)}`);
      if (!res.ok) return;
      const data = await res.json();
      renderProgressPanel(data);
      const activeForSelected = data.status === 'running' && data.issueDate === currentDate;
      scanNowBtn.disabled = activeForSelected;
      scanNowBtn.textContent = activeForSelected ? 'Scanning…' : 'Scan now';

      if (data.status === 'running' && data.issueDate === currentDate && data.progress?.publishers) {
        const pubs = Object.values(data.progress.publishers);
        const doneCount = pubs.filter((p) => ['ok', 'partial', 'unavailable', 'access_required', 'not_published', 'failed'].includes(p.status)).length;
        const exactSum = pubs.reduce((s, p) => s + (p.exact || 0), 0);
        const reviewSum = pubs.reduce((s, p) => s + (p.review || 0), 0);
        const liveKey = `${doneCount}:${exactSum}:${reviewSum}`;
        if (liveKey !== lastLiveKey && (doneCount > 0 || exactSum > 0 || reviewSum > 0)) {
          lastLiveKey = liveKey;
          await refreshLiveMentions(currentDate);
        }
      }

      if (data.status !== 'running') {
        stopScanPolling();
        activeScanId = null;
        await loadDashboard(currentDate);
      }
    } catch {
      // Transient fetch error; next 2s poll will retry
    }
  };

  pollOnce();
  pollTimer = setInterval(pollOnce, 2000);
}

async function loadDashboard(date) {
  const q = date ? `?date=${encodeURIComponent(date)}` : '';
  const res = await fetch(`/api/dashboard${q}`);
  const data = await res.json();

  currentDate = data.selectedDate;
  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) logoutBtn.hidden = !data.authEnabled;
  if (dateInput && !dateInput.value) dateInput.value = data.selectedDate;
  if (uploadDateInput && !uploadDateInput.value) uploadDateInput.value = data.selectedDate;
  const exDateEl = document.getElementById('exclusive-date-input');
  if (exDateEl && !exDateEl.value) exDateEl.value = data.selectedDate;
  const syncDateEl = document.getElementById('sync-date-input');
  if (syncDateEl && !syncDateEl.value) syncDateEl.value = data.selectedDate;

  const dateLabelEl = document.getElementById('coverage-date-label');
  if (dateLabelEl) dateLabelEl.textContent = formatReadableDate(data.selectedDate);

  const bToday = document.getElementById('badge-today');
  const bReview = document.getElementById('badge-review');
  const bHistory = document.getElementById('badge-history');
  if (bToday) bToday.textContent = data.todayMentions.length;
  if (bReview) bReview.textContent = data.needsReview.length;
  if (bHistory) bHistory.textContent = data.history.length;

  // Scanning & live progress state (persists across browser refresh)
  const activeForSelected = data.isScanning && data.activeScan?.issueDate === currentDate;
  if (scanNowBtn) {
    scanNowBtn.disabled = activeForSelected;
    scanNowBtn.textContent = activeForSelected ? 'Scanning…' : 'Scan now';
  }

  if (data.isScanning && data.activeScan?.scanId) {
    renderProgressPanel({
      scanId: data.activeScan.scanId,
      issueDate: data.activeScan.issueDate,
      status: 'running',
      progress: data.activeScan.progress,
    });
    if (!pollTimer || activeScanId !== data.activeScan.scanId) {
      startScanPolling(data.activeScan.scanId);
    }
    if (data.activeScan.triggerType === 'exclusive' && activeExclusiveScanId !== data.activeScan.scanId) {
      startExclusiveScanPolling(data.activeScan.scanId, data.activeScan.exclusiveKeywords || '');
    }
  } else if (data.scanStatus?.progress) {
    renderProgressPanel({
      scanId: data.scanStatus.id,
      issueDate: data.scanStatus.issue_date,
      status: data.scanStatus.status,
      progress: data.scanStatus.progress,
    });
  } else if (progressPanel) {
    progressPanel.hidden = true;
  }

  // Today's mentions
  const emptyEl = document.getElementById('today-empty-state');
  const todayList = document.getElementById('today-mentions-list');
  if (emptyEl && todayList) {
    if (data.todayMentions.length === 0 && data.emptyState) {
      const cls = data.emptyState.kind === 'partial' ? 'empty-box partial' : 'empty-box';
      emptyEl.innerHTML = `<div class="${cls}"><h3>${esc(data.emptyState.title)}</h3><p>${esc(data.emptyState.detail)}</p></div>`;
      todayList.innerHTML = '';
    } else {
      emptyEl.innerHTML = '';
      todayList.innerHTML = data.todayMentions.map((m) => renderMentionCard(m)).join('');
    }
  }

  // Needs Review
  const reviewList = document.getElementById('review-list');
  if (reviewList) {
    reviewList.innerHTML = data.needsReview.length
      ? data.needsReview.map((m) => renderMentionCard(m, { showReviewButtons: true })).join('')
      : '<div class="empty-box"><p>No items in the review queue.</p></div>';
  }

  // History table & Exclusive Scan Results
  allHistoryItems = data.history || [];
  populateHistoryPaperFilter(allHistoryItems, data.publications || []);
  renderHistoryTable();
  renderExclusiveHistory(data.exclusiveHistory || []);

  // E-Papers Today
  const epapers = data.epapersToday || [];
  const epBadge = document.getElementById('badge-epapers');
  if (epBadge) epBadge.textContent = epapers.length;
  const epDateEl = document.getElementById('epapers-date-label');
  if (epDateEl) epDateEl.textContent = formatReadableDate(data.selectedDate);
  const epGrid = document.getElementById('epapers-today-grid');
  if (epGrid) {
    epGrid.innerHTML = epapers
      .map((ep) => {
        const statusPill = ep.scan_status === 'not_published'
          ? '<span class="pill pill-warn">Not published today</span>'
          : ep.access_status === 'sign_in_required'
            ? '<span class="pill pill-warn">Sign-in required</span>'
            : ep.enabled
              ? '<span class="pill pill-ok">Enabled</span>'
              : '<span class="pill">Disabled</span>';
        const scanInfo = ep.pages_discovered > 0
          ? `${ep.pages_scanned}/${ep.pages_discovered} pages scanned`
          : (ep.scan_message || 'Direct link to publisher reader');
        return `
          <article class="epaper-link-card">
            <div class="epaper-link-head">
              <div class="pub-title-with-logo">
                ${renderPublisherLogo(ep.publisher, 'md')}
                <div>
                  <strong class="epaper-link-pub">${esc(ep.publisher)}</strong>
                  <div class="epaper-link-ed">${esc(ep.edition_name)}</div>
                </div>
              </div>
              <div class="epaper-link-pills">
                <span class="pill">${esc(ep.language || 'Telugu')}</span>
                ${statusPill}
              </div>
            </div>
            <p class="epaper-link-meta">${esc(scanInfo)}</p>
            <a class="btn btn-primary btn-sm epaper-open-btn" href="${esc(ep.url)}" target="_blank" rel="noopener noreferrer">Open E-Paper ${EXT_ICON}</a>
          </article>
        `;
      })
      .join('');
  }

  // Source status
  const srcList = document.getElementById('source-status-list');
  if (srcList) {
    if (data.scanStatus?.sources?.length) {
      srcList.innerHTML = data.scanStatus.sources
        .map((s) => {
          const pill =
            s.status === 'ok' ? 'pill-ok' : s.status === 'access_required' || s.status === 'partial' ? 'pill-warn' : 'pill-err';
          const idsText = (s.pageIds || []).map((p) => `${p.pageId} (${p.pageLabel})`).join(', ');
          const matchedPub = (data.publications || []).find((p) => p.publisher === s.publisher);
          const signInBtn =
            s.status === 'access_required' && matchedPub
              ? `<div class="pub-actions"><button type="button" class="btn btn-primary btn-sm" data-pub-action="login" data-pub-id="${matchedPub.id}">Sign in to ${esc(s.publisher)}</button><button type="button" class="btn btn-secondary btn-sm" data-pub-action="check" data-pub-id="${matchedPub.id}">Check connection</button></div>`
              : '';
          return `
        <div class="source-card">
          <div class="source-card-head">
            <strong>${esc(s.publisher)} — ${esc(s.edition)}</strong>
            <span class="pill ${pill}">${esc(s.status === 'access_required' ? 'Sign-in required' : s.status)}</span>
          </div>
          <div>${esc(s.message || '')}</div>
          <div>Discovered: <strong>${s.pages_discovered}</strong> · Scanned: <strong>${s.pages_scanned}</strong> · Failed: <strong>${s.pages_failed}</strong></div>
          ${s.sample_url ? `<div><a href="${esc(s.sample_url)}" target="_blank" rel="noopener noreferrer">Sample verified page</a></div>` : ''}
          ${idsText ? `<div class="source-ids">Page IDs: ${esc(idsText)}</div>` : ''}
          ${signInBtn}
        </div>
      `;
        })
        .join('');
    } else {
      srcList.innerHTML = `<div class="empty-box"><p>No scan run recorded for ${esc(currentDate)} yet.</p></div>`;
    }
  }

  // Publications tab
  latestCatalog = data.catalog || {};
  renderCatalogEditions();
  renderPublications(data.publications || []);

  // Recent scans
  const recentEl = document.getElementById('recent-scans-list');
  if (recentEl) {
    recentEl.innerHTML = data.recentScans.length
      ? data.recentScans
        .map(
          (r) => `
      <div class="recent-scan-row">
        <span><strong>${esc(r.issue_date)}</strong> (${esc(r.trigger_type)})</span>
        <span>${esc(r.status)} · ${r.summary?.totalScanned ?? 0}/${r.summary?.totalDiscovered ?? 0} pages</span>
      </div>
    `
        )
        .join('')
      : '<p>No scan history yet.</p>';
  }

  // Daily digest
  const digestEl = document.getElementById('digest-markdown');
  if (digestEl && data.digest) {
    digestEl.textContent = data.digest.markdown;
  }
}

document.getElementById('copy-digest-btn')?.addEventListener('click', async () => {
  const txt = document.getElementById('digest-markdown')?.textContent || '';
  if (txt && navigator.clipboard) {
    await navigator.clipboard.writeText(txt);
    setBanner('Daily digest copied to clipboard.', true);
    setTimeout(() => setBanner('', false), 2500);
  }
});

document.getElementById('test-telegram-btn')?.addEventListener('click', async () => {
  const btn = document.getElementById('test-telegram-btn');
  const dateInput = document.getElementById('issue-date');
  const date = dateInput?.value || '';
  if (btn) btn.disabled = true;
  setBanner('Sending test Telegram digest...', true);
  try {
    const res = await fetch('/api/digest/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (!data.sent) {
      setBanner(data.reason || 'Telegram not sent (check TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).', true);
    } else {
      setBanner(`Test Telegram digest sent for ${data.issueDate} (${data.photosSent || 0} clipping photos).`, true);
    }
  } catch (err) {
    setBanner(`Telegram test failed: ${err.message}`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

function formatPubStatus(status) {
  if (status === 'ok') return { text: 'Connected / OK', cls: 'pill-ok' };
  if (status === 'sign_in_required') return { text: 'Sign-in required', cls: 'pill-warn' };
  if (status === 'adapter_needed') return { text: 'Adapter needed', cls: 'pill-warn' };
  if (status === 'unavailable') return { text: 'Unavailable', cls: 'pill-err' };
  return { text: status || 'Unknown', cls: 'pill-warn' };
}

function renderPublications(pubs) {
  const listEl = document.getElementById('publications-list');
  if (!listEl) return;
  listEl.innerHTML = pubs
    .map((p) => {
      const st = formatPubStatus(p.access_status);
      const lastScan = p.last_successful_scan ? new Date(p.last_successful_scan).toLocaleString() : 'Never';
      const isUnsupported = p.adapter_key === 'unsupported';

      let authControls = '';
      if (!isUnsupported && (p.requires_auth || p.access_status === 'sign_in_required')) {
        if (p.access_status === 'ok') {
          authControls = `
            <button type="button" class="btn btn-secondary btn-sm" data-pub-action="check" data-pub-id="${p.id}">Check connection</button>
            <button type="button" class="btn btn-secondary btn-sm" data-pub-action="login" data-pub-id="${p.id}">Reconnect</button>
            <button type="button" class="btn btn-danger btn-sm" data-pub-action="disconnect" data-pub-id="${p.id}">Disconnect</button>
          `;
        } else {
          authControls = `
            <button type="button" class="btn btn-primary btn-sm" data-pub-action="login" data-pub-id="${p.id}">Sign in to ${esc(p.publisher)}</button>
            <button type="button" class="btn btn-secondary btn-sm" data-pub-action="check" data-pub-id="${p.id}">Check connection</button>
          `;
        }
      }

      const testOrUploadBtn = isUnsupported
        ? `<button type="button" class="btn btn-secondary btn-sm" data-pub-action="go-upload" data-pub-id="${p.id}">Manual PDF / Image Upload</button>`
        : `<button type="button" class="btn btn-secondary btn-sm" data-pub-action="test-scan" data-pub-id="${p.id}">Test scan</button>`;

      return `
        <div class="source-card">
          <div class="source-card-head">
            <div class="pub-title-with-logo">
              ${renderPublisherLogo(p.publisher, 'sm')}
              <div>
                <strong>${esc(p.publisher)}</strong> · ${esc(p.edition_name)}
                ${p.edition_id ? `<small style="color:var(--muted)">(eid=${esc(p.edition_id)})</small>` : ''}
              </div>
            </div>
            <div>
              <span class="pill">${esc(p.language || 'Telugu')}</span>
              <span class="pill ${p.enabled ? 'pill-ok' : 'pill-warn'}">${p.enabled ? 'Enabled' : 'Disabled'}</span>
              <span class="pill ${st.cls}">${esc(st.text)}</span>
            </div>
          </div>
          <div style="font-size:0.88rem; color:var(--muted);">
            Last successful scan: <strong>${esc(lastScan)}</strong>
            ${p.last_error ? ` · ${esc(p.last_error)}` : ''}
          </div>
          <div class="pub-actions">
            ${!isUnsupported ? `<button type="button" class="btn btn-secondary btn-sm" data-pub-action="toggle" data-pub-id="${p.id}" data-enabled="${p.enabled}">${p.enabled ? 'Disable' : 'Enable'}</button>` : ''}
            ${testOrUploadBtn}
            ${authControls}
          </div>
        </div>
      `;
    })
    .join('');
}

function setPubStatusMsg(msg) {
  const el = document.getElementById('pub-status-msg');
  if (!el) return;
  el.hidden = !msg;
  el.textContent = msg || '';
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-pub-action]');
  if (!btn) return;
  const action = btn.dataset.pubAction;
  const id = btn.dataset.pubId;

  if (action === 'go-upload') {
    window.location.href = '/status#upload';
    return;
  }

  btn.disabled = true;
  try {
    if (action === 'toggle') {
      const enabled = btn.dataset.enabled !== 'true';
      if (!enabled) {
        const ok = await confirmAction({
          title: 'Disable publication?',
          message: 'This edition will be skipped during automatic and manual scans until you re-enable it.',
          confirmLabel: 'Disable',
        });
        if (!ok) return;
      }
      await fetch(`/api/publications/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      setPubStatusMsg(`Edition ${enabled ? 'enabled' : 'disabled'}.`);
      await loadDashboard(currentDate);
    } else if (action === 'test-scan') {
      const res = await fetch(`/api/publications/${id}/test-scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: dateInput.value || currentDate }),
      });
      const payload = await res.json();
      if (res.status === 202 && payload.scanId) {
        setPubStatusMsg('Started edition test scan…');
        startScanPolling(payload.scanId);
      } else {
        setPubStatusMsg(payload.error || 'Could not start test scan.');
      }
    } else if (action === 'login') {
      setPubStatusMsg('Opening dedicated Chrome window for publisher sign-in… Complete sign-in there, then click "Check connection".');
      const res = await fetch(`/api/publications/${id}/auth/login`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) setPubStatusMsg(`Error: ${data.error}`);
    } else if (action === 'check') {
      setPubStatusMsg('Checking connection and discovering pages…');
      const res = await fetch(`/api/publications/${id}/auth/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: dateInput.value || currentDate }),
      });
      const data = await res.json();
      setPubStatusMsg(data.message || data.error || 'Checked connection.');
      await loadDashboard(currentDate);
    } else if (action === 'disconnect') {
      const ok = await confirmAction({
        title: 'Disconnect saved session?',
        message: 'You will need to sign in again before this publication can be scanned automatically.',
        confirmLabel: 'Disconnect',
      });
      if (!ok) return;
      await fetch(`/api/publications/${id}/auth/disconnect`, { method: 'POST' });
      setPubStatusMsg('Disconnected publisher session.');
      await loadDashboard(currentDate);
    }
  } finally {
    btn.disabled = false;
  }
});

// Add Publication dialog
const addPubDialog = document.getElementById('add-pub-dialog');
const addPubForm = document.getElementById('add-pub-form');
const addPubSelect = document.getElementById('add-pub-select');
const addPubFeedback = document.getElementById('add-pub-feedback');

function renderCatalogEditions() {
  const container = document.getElementById('add-pub-editions');
  if (!container || !addPubSelect) return;
  const cat = latestCatalog[addPubSelect.value];
  if (!cat) return;
  container.innerHTML = cat.editions
    .map(
      (ed) => `
      <label>
        <input type="checkbox" name="editionIds" value="${esc(ed.editionId)}">
        <span>${esc(ed.editionName)} <small style="color:var(--muted)">(eid=${esc(ed.editionId)})</small></span>
      </label>
    `
    )
    .join('');
}

addPubSelect?.addEventListener('change', renderCatalogEditions);

addPubForm?.addEventListener('change', (e) => {
  if (e.target.name === 'addMode') {
    const isUrl = e.target.value === 'url';
    document.getElementById('add-mode-catalog').hidden = isUrl;
    document.getElementById('add-mode-url').hidden = !isUrl;
  }
});

// Fallback for browsers without Invoker Commands
if (!('commandForElement' in HTMLButtonElement.prototype)) {
  document.getElementById('open-add-pub-btn')?.addEventListener('click', () => {
    addPubDialog?.showModal();
  });
}

document.getElementById('close-add-pub-btn')?.addEventListener('click', () => {
  addPubDialog?.close();
});

addPubForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = document.getElementById('submit-add-pub-btn');
  submitBtn.disabled = true;
  addPubFeedback.textContent = 'Validating…';
  try {
    const fd = new FormData(addPubForm);
    const mode = fd.get('addMode');
    const body =
      mode === 'url'
        ? { mode: 'url', url: fd.get('url') }
        : { mode: 'catalog', publisherKey: fd.get('publisherKey'), editionIds: fd.getAll('editionIds') };

    const res = await fetch('/api/publications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      addPubFeedback.textContent = `Error: ${data.error || 'Failed to add publication'}`;
    } else {
      addPubFeedback.textContent = data.message || 'Added.';
      await loadDashboard(currentDate);
      setTimeout(() => {
        addPubDialog?.close();
        addPubFeedback.textContent = '';
      }, 900);
    }
  } catch (err) {
    addPubFeedback.textContent = `Error: ${err.message}`;
  } finally {
    submitBtn.disabled = false;
  }
});

controlsForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateInput.value)) {
    loadDashboard(dateInput.value);
  }
});

dateInput.addEventListener('change', () => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateInput.value) && dateInput.value !== currentDate) {
    loadDashboard(dateInput.value);
  }
});

scanNowBtn.addEventListener('click', async () => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateInput.value) ? dateInput.value : currentDate;
  if (date && date !== currentDate) {
    await loadDashboard(date);
  }
  scanNowBtn.disabled = true;
  scanNowBtn.textContent = 'Starting…';
  const res = await fetch('/api/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date }),
  });
  const payload = await res.json();
  if (res.status === 202 && payload.scanId) {
    startScanPolling(payload.scanId);
  } else if (res.status === 409 && payload.activeScan?.scanId) {
    if (payload.activeScan.issueDate === date) {
      startScanPolling(payload.activeScan.scanId);
    } else {
      scanNowBtn.disabled = false;
      scanNowBtn.textContent = 'Scan now';
      const msg = `A scan for ${payload.activeScan.issueDate} is still running. Please wait for it to finish before scanning ${date}.`;
      if (progressHeadline) progressHeadline.textContent = msg;
      if (progressSection) progressSection.hidden = false;
    }
  } else {
    scanNowBtn.disabled = false;
    scanNowBtn.textContent = 'Scan now';
  }
});

document.addEventListener('click', async (e) => {
  const clipBtn = e.target.closest('[data-clipping-url]');
  if (clipBtn) {
    const modal = document.getElementById('clipping-modal');
    const titleEl = document.getElementById('clipping-modal-title');
    const subEl = document.getElementById('clipping-modal-sub');
    const imgEl = document.getElementById('clipping-modal-img');
    const dlEl = document.getElementById('clipping-modal-download');
    const origEl = document.getElementById('clipping-modal-original');
    const pub = clipBtn.dataset.clippingPublisher || 'Newspaper';
    const lbl = clipBtn.dataset.clippingLabel || '';
    const kind = clipBtn.dataset.clippingKind === 'mention_crop' ? ' · Mention crop' : '';
    if (titleEl) titleEl.textContent = `${pub} clipping`;
    if (subEl) subEl.textContent = `${lbl}${kind}`;
    if (imgEl) imgEl.src = clipBtn.dataset.clippingUrl;
    if (dlEl) dlEl.href = clipBtn.dataset.clippingDownload || clipBtn.dataset.clippingUrl;
    if (origEl) {
      origEl.href = clipBtn.dataset.pageUrl || '#';
      origEl.hidden = !clipBtn.dataset.pageUrl;
    }
    modal?.showModal();
    return;
  }

  const btn = e.target.closest('[data-review-id]');
  if (!btn) return;
  const id = btn.dataset.reviewId;
  const action = btn.dataset.action;
  if (action === 'dismiss') {
    const ok = await confirmAction({
      title: 'Dismiss this mention?',
      message: 'This item will be removed from Needs Review and excluded from digests.',
      confirmLabel: 'Dismiss',
    });
    if (!ok) return;
  }
  btn.disabled = true;
  await fetch(`/api/mentions/${id}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  await loadDashboard(currentDate);
});

document.getElementById('close-clipping-modal-btn')?.addEventListener('click', () => {
  document.getElementById('clipping-modal')?.close();
});
document.getElementById('clipping-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});

const confirmActionDialog = document.getElementById('confirm-action-dialog');
function confirmAction({ title, message, confirmLabel = 'Confirm' }) {
  if (!confirmActionDialog) return Promise.resolve(true);
  const titleEl = document.getElementById('confirm-action-title');
  const copyEl = document.getElementById('confirm-action-copy');
  const okBtn = document.getElementById('confirm-action-ok-btn');
  if (titleEl) titleEl.textContent = title || 'Confirm action?';
  if (copyEl) copyEl.textContent = message || '';
  if (okBtn) okBtn.textContent = confirmLabel;
  confirmActionDialog.returnValue = '';
  return new Promise((resolve) => {
    const onClose = () => {
      const choice = confirmActionDialog.returnValue;
      confirmActionDialog.returnValue = '';
      resolve(choice === 'confirm');
    };
    confirmActionDialog.addEventListener('close', onClose, { once: true });
    confirmActionDialog.showModal();
  });
}

const stopScanDialog = document.getElementById('stop-scan-dialog');
function openStopScanDialog() {
  if (!stopScanDialog) return;
  stopScanDialog.returnValue = '';
  stopScanDialog.showModal();
}
document.getElementById('stop-scan-btn')?.addEventListener('click', openStopScanDialog);
document.getElementById('stop-exclusive-scan-btn')?.addEventListener('click', openStopScanDialog);

stopScanDialog?.addEventListener('close', async () => {
  const choice = stopScanDialog.returnValue;
  stopScanDialog.returnValue = '';
  if (choice !== 'confirm') return;

  for (const id of ['stop-scan-btn', 'stop-exclusive-scan-btn']) {
    const b = document.getElementById(id);
    if (b) {
      b.disabled = true;
      b.textContent = 'Stopping…';
    }
  }
  setBanner('Stopping current scan…', true);
  try {
    const res = await fetch('/api/scan/stop', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      setBanner(data.reason || data.error || 'No scan is currently running.', true);
      stopScanPolling();
      stopElapsedTicker();
      await loadDashboard(currentDate);
    } else {
      setBanner('Stop requested — finishing current step and saving scanned pages…', true);
    }
  } catch (err) {
    setBanner(`Failed to stop scan: ${err.message}`, true);
  }
});

uploadForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const submitBtn = document.getElementById('upload-submit-btn');
  submitBtn.disabled = true;
  uploadResult.textContent = 'Running OCR on uploaded file…';
  try {
    const fd = new FormData(uploadForm);
    const res = await fetch('/api/upload', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) {
      uploadResult.textContent = `Error: ${data.error || 'Upload failed'}`;
    } else {
      const matched = data.results.filter((r) => r.matched).length;
      uploadResult.textContent = `Scanned ${data.results.length} page(s). ${matched} match(es) found.`;
      await loadDashboard(data.issueDate);
    }
  } catch (err) {
    uploadResult.textContent = `Error: ${err.message}`;
  } finally {
    submitBtn.disabled = false;
  }
});

let allHistoryItems = [];

function populateHistoryPaperFilter(historyItems, publications) {
  const select = document.getElementById('history-paper-filter');
  if (!select) return;
  const current = select.value;
  const papers = [...new Set([
    ...historyItems.map((m) => m.publisher),
    ...publications.map((p) => p.publisher),
  ].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  select.innerHTML = `<option value="">All papers</option>${papers.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}`;
  if (current && papers.includes(current)) {
    select.value = current;
  }
}

function renderHistoryTable() {
  const tbody = document.getElementById('history-tbody');
  if (!tbody) return;
  const fromDate = document.getElementById('history-from-date')?.value || '';
  const toDate = document.getElementById('history-to-date')?.value || '';
  const paper = document.getElementById('history-paper-filter')?.value || '';
  const countEl = document.getElementById('history-filter-count');

  const filtered = allHistoryItems.filter((m) => {
    if (fromDate && m.issue_date < fromDate) return false;
    if (toDate && m.issue_date > toDate) return false;
    if (paper && m.publisher !== paper) return false;
    return true;
  });

  if (countEl) {
    countEl.textContent = allHistoryItems.length
      ? `Showing ${filtered.length} of ${allHistoryItems.length}`
      : '';
  }

  tbody.innerHTML = filtered.length
    ? filtered
      .map((m) => {
        const sources = (m.sources && m.sources.length) ? m.sources : [{
          edition: m.edition,
          page_id: m.page_id,
          page_label: m.page_label,
          page_url: m.page_url,
          cached_image_url: m.cached_image_url,
          article_url: m.article_url,
        }];
        const edBadges = sources
          .map((s) => `<span class="history-edition-pill">${esc(formatSourceLinkLabel(s))}</span>`)
          .join('');
        const firstClip = (m.clippings && m.clippings[0]) || (m.clipping_url ? {
          clipping_url: m.clipping_url,
          clipping_download_url: m.clipping_download_url || `${m.clipping_url}&download=1`,
          clipping_kind: m.clipping_kind || 'article',
          page_url: sources[0]?.page_url || m.page_url,
          label: formatSourceLinkLabel(sources[0] || m),
        } : null);
        const clipBtnHtml = firstClip
          ? `<button type="button" class="history-clip-btn"
                data-clipping-url="${esc(firstClip.clipping_url)}"
                data-clipping-download="${esc(firstClip.clipping_download_url)}"
                data-clipping-label="${esc(firstClip.label)}"
                data-clipping-publisher="${esc(m.publisher)}"
                data-clipping-kind="${esc(firstClip.clipping_kind || 'article')}"
                data-page-url="${esc(firstClip.page_url || sources[0]?.page_url || '')}">
                <img src="${esc(firstClip.clipping_url)}" alt="${esc(m.publisher)} clipping" loading="lazy">
                <span>View clipping</span>
              </button>`
          : '';
        const linksHtml = sources
          .map((s) => {
            const lbl = formatSourceLinkLabel(s);
            return `
                <div class="history-source-row">
                  <a class="source-link-primary" href="${esc(s.page_url)}" target="_blank" rel="noopener noreferrer">${esc(lbl)} ${EXT_ICON}</a>
                  ${s.cached_image_url ? `<a class="source-link-secondary" href="${esc(s.cached_image_url)}" target="_blank" rel="noopener noreferrer">Cached page</a>` : ''}
                  ${s.article_url ? `<a class="source-link-secondary" href="${esc(s.article_url)}" target="_blank" rel="noopener noreferrer">Article</a>` : ''}
                </div>
              `;
          })
          .join('');
        const garbled = looksGarbledOcr(m.excerpt);
        return `
      <tr class="history-row">
        <td class="history-date-cell" data-label="Issue Date">
          <span class="history-date-main">${esc(formatReadableDate(m.issue_date))}</span>
          <span class="history-date-iso">${esc(m.issue_date)}</span>
        </td>
        <td class="history-pub-cell" data-label="Newspaper">
          <strong class="history-pub-name">${esc(m.publisher)}</strong>
          <div class="history-editions">${edBadges}</div>
        </td>
        <td class="history-story-cell" data-label="Story">
          ${m.headline ? `<div class="history-headline">${esc(m.headline)}</div>` : ''}
          ${garbled ? `<span class="ocr-label" style="margin-bottom:4px;display:inline-block;">OCR excerpt</span>` : ''}
          <p class="history-excerpt">${highlightMatchedName(m.excerpt || '')}</p>
        </td>
        <td class="history-links-cell" data-label="Clipping & Sources">
          ${clipBtnHtml}
          <div class="history-sources-list">${linksHtml}</div>
        </td>
      </tr>
    `;
      })
      .join('')
    : `<tr><td colspan="4">${allHistoryItems.length ? 'No mentions match the selected filters.' : 'No confirmed mentions recorded yet.'}</td></tr>`;
}

document.getElementById('history-from-date')?.addEventListener('change', renderHistoryTable);
document.getElementById('history-to-date')?.addEventListener('change', renderHistoryTable);
document.getElementById('history-paper-filter')?.addEventListener('change', renderHistoryTable);
document.getElementById('history-filter-clear')?.addEventListener('click', () => {
  const f = document.getElementById('history-from-date');
  const t = document.getElementById('history-to-date');
  const p = document.getElementById('history-paper-filter');
  if (f) f.value = '';
  if (t) t.value = '';
  if (p) p.value = '';
  renderHistoryTable();
});

// Default to 2026-11-28 if no scan exists for today, or load today
loadDashboard();

// Keywords tab & Exclusive Search
async function loadKeywordsDefaults() {
  const box = document.getElementById('keywords-defaults-box');
  if (!box) return;
  try {
    const data = await fetch('/api/keywords').then((r) => r.json());
    const d = data.defaults || {};
    const chips = (arr, cls = '') =>
      (arr || []).map((k) => `<span class="keyword-chip ${cls}">${esc(k)}</span>`).join('');
    box.innerHTML = `
      <div class="kw-group">
        <strong>Confirmed Exact (Telugu)</strong>
        <div class="keyword-chips">${chips(d.exactTelugu, 'kw-ok')}</div>
      </div>
      <div class="kw-group">
        <strong>Confirmed Exact (English)</strong>
        <div class="keyword-chips">${chips(d.exactEnglish, 'kw-ok')}</div>
      </div>
      <div class="kw-group">
        <strong>Needs Review (Partial Matches)</strong>
        <div class="keyword-chips">${chips(d.needsReviewPartials, 'kw-warn')}</div>
      </div>
      <div class="kw-group">
        <strong>Fuzzy OCR Variants (Needs Review)</strong>
        <div class="keyword-chips">${chips([...(d.fuzzyTeluguVariants || []), ...(d.fuzzyEnglishVariants || [])])}</div>
      </div>
    `;
  } catch {
    box.textContent = 'Could not load keywords.';
  }
}

function renderExclusiveResults(results, keywords) {
  const container = document.getElementById('exclusive-search-results');
  if (!container) return;
  container.innerHTML = renderExclusiveResultCards(results, keywords);
}

function renderExclusiveResultCards(results, keywords) {
  if (!results || results.length === 0) {
    return '<div class="empty-box"><p>No pages matched those exclusive keywords.</p></div>';
  }
  const terms = String(keywords || '').split(',').map((t) => t.trim()).filter(Boolean);
  const hl = (txt) => {
    let out = esc(txt || '');
    for (const term of terms) {
      if (!term) continue;
      const safeRe = new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
      out = out.replace(safeRe, '<mark class="name-highlight">$1</mark>');
    }
    return out;
  };
  return results
    .map((r) => {
      const clipHtml = r.clipping_url
        ? `
          <div class="clippings-strip">
            <div class="clipping-item">
              <button
                type="button"
                class="clipping-preview-btn"
                data-clipping-url="${esc(r.clipping_url)}"
                data-clipping-download="${esc(r.clipping_download_url || `${r.clipping_url}&download=1`)}"
                data-publisher="${esc(r.publisher)}"
                data-edition="${esc(r.edition || '')}"
                data-page-label="${esc(r.page_label || r.pageLabel || r.page_id || '')}"
                data-page-url="${esc(r.page_url || r.pageUrl || '')}"
                data-clipping-kind="${esc(r.clipping_kind || 'article')}"
              >
                <img src="${esc(r.clipping_url)}" alt="${esc(r.publisher)} clipping" loading="lazy">
                <span class="clipping-caption">
                  <span>${esc(formatSourceLinkLabel(r))}</span>
                  <span class="clipping-kind-pill">${r.clipping_kind === 'mention_crop' ? 'Mention crop' : 'Article clipping'}</span>
                </span>
              </button>
            </div>
          </div>
        `
        : '';
      return `
        <article class="mention-card">
          <div class="mention-meta">
            <span class="mention-publisher pub-title-with-logo">${renderPublisherLogo(r.publisher, 'sm')}<span>${esc(r.publisher)}</span></span>
            <span class="pill pill-ok">${esc(r.matched_keyword || terms[0] || '')}</span>
          </div>
          ${r.headline ? `<h3 class="mention-headline">${esc(r.headline)}</h3>` : ''}
          ${clipHtml}
          <div class="excerpt-wrap">
            <p class="mention-excerpt">${hl(r.excerpt)}</p>
          </div>
          <div class="source-links-list">
            ${(r.sources?.length ? r.sources : [r])
              .map(
                (s) => `
              <div class="source-link-row">
                <a class="source-link-primary" href="${esc(s.page_url || s.pageUrl || '#')}" target="_blank" rel="noopener noreferrer">${esc(formatSourceLinkLabel(s))} · Open original page ${EXT_ICON}</a>
              </div>`
              )
              .join('')}
          </div>
        </article>
      `;
    })
    .join('');
}

function renderExclusiveHistory(runs) {
  const badge = document.getElementById('badge-exclusive-history');
  if (badge) badge.textContent = (runs || []).length;
  const listEl = document.getElementById('history-exclusive-list');
  if (!listEl) return;
  if (!runs || runs.length === 0) {
    listEl.innerHTML = '<div class="empty-box"><p>No exclusive scan results saved yet. Run an Exclusive Search or Scheduled Automation to see results here.</p></div>';
    return;
  }
  listEl.innerHTML = runs
    .map((run, idx) => {
      const kwChips = String(run.keywords || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
        .map((k) => `<span class="spotlight-term-pill">${esc(k)}</span>`)
        .join('');
      const modeLabel = run.mode === 'live' ? 'Live Scan' : run.mode === 'automation' ? 'Scheduled Auto' : 'Scanned Cache';
      const when = run.created_at ? new Date(run.created_at).toLocaleString() : '';
      return `
        <details class="exclusive-history-accordion" ${idx === 0 ? 'open' : ''}>
          <summary class="exclusive-history-summary">
            <div class="exclusive-history-top">
              <div class="exclusive-history-keywords">${kwChips}</div>
              <div class="exclusive-history-meta">
                <span class="pill">${esc(run.issue_date)}</span>
                <span class="pill">${esc(modeLabel)}</span>
                <span class="pill pill-ok">${run.match_count} match${run.match_count === 1 ? '' : 'es'}</span>
                ${when ? `<span class="exclusive-history-time">${esc(when)}</span>` : ''}
              </div>
            </div>
          </summary>
          <div class="exclusive-history-body cards-grid">
            ${renderExclusiveResultCards(run.matches || [], run.keywords)}
          </div>
        </details>
      `;
    })
    .join('');
}

function switchHistorySubtab(which) {
  const mTab = document.getElementById('hist-tab-mentions');
  const eTab = document.getElementById('hist-tab-exclusive');
  const mPanel = document.getElementById('hist-panel-mentions');
  const ePanel = document.getElementById('hist-panel-exclusive');
  const isEx = which === 'exclusive';
  if (mTab) {
    mTab.classList.toggle('is-active', !isEx);
    mTab.setAttribute('aria-selected', String(!isEx));
  }
  if (eTab) {
    eTab.classList.toggle('is-active', isEx);
    eTab.setAttribute('aria-selected', String(isEx));
  }
  if (mPanel) mPanel.hidden = isEx;
  if (ePanel) ePanel.hidden = !isEx;
}

document.getElementById('hist-tab-mentions')?.addEventListener('click', () => {
  switchHistorySubtab('mentions');
  if (currentPage === 'history' && window.location.hash !== '#mentions') {
    history.replaceState(null, '', '#mentions');
  }
});
document.getElementById('hist-tab-exclusive')?.addEventListener('click', () => {
  switchHistorySubtab('exclusive');
  if (currentPage === 'history' && window.location.hash !== '#exclusive') {
    history.replaceState(null, '', '#exclusive');
  }
  loadDashboard(currentDate);
});

function openClippingModalFromBtn(clipBtn) {
  const modal = document.getElementById('clipping-modal');
  const imgEl = document.getElementById('clipping-modal-img');
  const titleEl = document.getElementById('clipping-modal-title');
  const subEl = document.getElementById('clipping-modal-sub');
  const dlEl = document.getElementById('clipping-modal-download');
  const origEl = document.getElementById('clipping-modal-original');
  if (imgEl) {
    imgEl.src = clipBtn.dataset.clippingUrl;
    imgEl.alt = `${clipBtn.dataset.publisher || 'Newspaper'} clipping`;
  }
  if (titleEl) {
    titleEl.textContent = clipBtn.dataset.clippingKind === 'mention_crop'
      ? `${clipBtn.dataset.publisher} — Mention crop`
      : `${clipBtn.dataset.publisher} clipping`;
  }
  if (subEl) {
    subEl.textContent = [clipBtn.dataset.edition, clipBtn.dataset.pageLabel].filter(Boolean).join(' · ');
  }
  if (dlEl) dlEl.href = clipBtn.dataset.clippingDownload || clipBtn.dataset.clippingUrl;
  if (origEl) {
    origEl.href = clipBtn.dataset.pageUrl || '#';
    origEl.hidden = !clipBtn.dataset.pageUrl;
  }
  modal?.showModal();
}

document.getElementById('exclusive-search-results')?.addEventListener('click', (e) => {
  const clipBtn = e.target.closest('[data-clipping-url]');
  if (clipBtn) openClippingModalFromBtn(clipBtn);
});
document.getElementById('history-exclusive-list')?.addEventListener('click', (e) => {
  const clipBtn = e.target.closest('[data-clipping-url]');
  if (clipBtn) openClippingModalFromBtn(clipBtn);
});

function syncExclusiveLockUI() {
  const token = sessionStorage.getItem('exclusive_search_token') || '';
  const lockEl = document.getElementById('exclusive-lock-screen');
  const unlockedEl = document.getElementById('exclusive-unlocked-view');
  if (lockEl) lockEl.hidden = Boolean(token);
  if (unlockedEl) unlockedEl.hidden = !token;
  if (token) {
    initAutomationDefaults();
    loadExclusiveAutomations();
  }
}

document.getElementById('tab-keywords')?.addEventListener('click', () => {
  syncExclusiveLockUI();
  if (!sessionStorage.getItem('exclusive_search_token')) {
    setTimeout(() => document.getElementById('exclusive-password-input')?.focus(), 50);
  }
});

document.getElementById('exclusive-unlock-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pwInput = document.getElementById('exclusive-password-input');
  const errEl = document.getElementById('exclusive-unlock-error');
  const btn = document.getElementById('exclusive-unlock-btn');
  if (errEl) errEl.textContent = '';
  btn.disabled = true;
  try {
    const res = await fetch('/api/exclusive-search/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwInput?.value || '' }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (errEl) errEl.textContent = data.error || 'Incorrect password.';
      pwInput?.select();
      return;
    }
    sessionStorage.setItem('exclusive_search_token', data.token);
    if (pwInput) pwInput.value = '';
    syncExclusiveLockUI();
  } catch (err) {
    if (errEl) errEl.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

syncExclusiveLockUI();

function getTomorrowIso() {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

function initAutomationDefaults() {
  const dateEl = document.getElementById('auto-date-input');
  if (dateEl && !dateEl.value) dateEl.value = getTomorrowIso();
  const kwEl = document.getElementById('auto-keywords-input');
  const searchKw = document.getElementById('exclusive-keywords-input')?.value?.trim();
  if (kwEl && !kwEl.value && searchKw) kwEl.value = searchKw;
}

let cachedAutomations = [];

function renderExclusiveAutomations(list) {
  cachedAutomations = list || [];
  const box = document.getElementById('exclusive-automations-list');
  if (!box) return;
  if (!cachedAutomations.length) {
    box.innerHTML = '<p class="automation-empty">No scheduled exclusive searches yet. Add one above for tomorrow or daily.</p>';
    return;
  }
  box.innerHTML = cachedAutomations
    .map((a) => {
      const schedLabel = a.schedule_mode === 'daily'
        ? 'Every day (Daily)'
        : `Once on ${a.target_date || '—'}`;
      const statusPill = a.enabled
        ? '<span class="pill pill-ok">Active</span>'
        : `<span class="pill">${a.last_run_date ? 'Completed' : 'Paused'}</span>`;
      const runInfo = a.last_run_date
        ? `Last run: ${a.last_run_date} · ${a.last_match_count} match${a.last_match_count === 1 ? '' : 'es'}`
        : 'Waiting for scheduled scan';
      return `
        <article class="automation-row">
          <div class="automation-row-main">
            <div class="automation-row-title">
              <strong>${esc(a.keywords)}</strong>
              <span class="pill">${esc(schedLabel)}</span>
              ${statusPill}
            </div>
            <div class="automation-row-meta">${esc(runInfo)}</div>
          </div>
          <div class="automation-row-actions">
            ${a.last_results?.length ? `<button type="button" class="btn btn-secondary btn-sm" data-auto-action="view" data-auto-id="${a.id}">View (${a.last_results.length})</button>` : ''}
            <button type="button" class="btn btn-secondary btn-sm" data-auto-action="run" data-auto-id="${a.id}">Run now</button>
            <button type="button" class="btn btn-secondary btn-sm" data-auto-action="toggle" data-auto-id="${a.id}">${a.enabled ? 'Pause' : 'Enable'}</button>
            <button type="button" class="btn btn-danger btn-sm" data-auto-action="delete" data-auto-id="${a.id}">Delete</button>
          </div>
        </article>
      `;
    })
    .join('');
}

async function loadExclusiveAutomations() {
  const token = sessionStorage.getItem('exclusive_search_token') || '';
  if (!token) return;
  try {
    const res = await fetch('/api/exclusive-automations', {
      headers: { 'x-exclusive-token': token },
    });
    if (res.status === 401) {
      sessionStorage.removeItem('exclusive_search_token');
      syncExclusiveLockUI();
      return;
    }
    const data = await res.json();
    if (res.ok) renderExclusiveAutomations(data.automations || []);
  } catch {
    // Ignore transient errors
  }
}

document.getElementById('auto-mode-select')?.addEventListener('change', (e) => {
  const dateEl = document.getElementById('auto-date-input');
  if (dateEl) dateEl.hidden = e.target.value === 'daily';
});

document.getElementById('exclusive-automation-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const kwEl = document.getElementById('auto-keywords-input');
  const modeEl = document.getElementById('auto-mode-select');
  const dateEl = document.getElementById('auto-date-input');
  const statusEl = document.getElementById('exclusive-automation-status');
  const keywords = kwEl?.value?.trim() || '';
  const scheduleMode = modeEl?.value || 'once';
  const targetDate = dateEl?.value || getTomorrowIso();
  if (!keywords) return;
  if (statusEl) statusEl.textContent = 'Saving automation…';
  try {
    const res = await fetch('/api/exclusive-automations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-exclusive-token': sessionStorage.getItem('exclusive_search_token') || '',
      },
      body: JSON.stringify({ keywords, scheduleMode, targetDate }),
    });
    if (res.status === 401) {
      sessionStorage.removeItem('exclusive_search_token');
      syncExclusiveLockUI();
      return;
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (kwEl) kwEl.value = '';
    if (statusEl) {
      statusEl.textContent = scheduleMode === 'daily'
        ? `Saved daily automation for "${keywords}".`
        : `Saved automation for "${keywords}" on ${targetDate}.`;
    }
    await loadExclusiveAutomations();
  } catch (err) {
    if (statusEl) statusEl.textContent = `Error: ${err.message}`;
  }
});

document.getElementById('exclusive-automations-list')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-auto-action]');
  if (!btn) return;
  const id = Number(btn.dataset.autoId);
  const action = btn.dataset.autoAction;
  const statusEl = document.getElementById('exclusive-automation-status');
  const token = sessionStorage.getItem('exclusive_search_token') || '';

  if (action === 'view') {
    const auto = cachedAutomations.find((a) => a.id === id);
    if (!auto) return;
    const mapped = (auto.last_results || []).map((r) => ({
      publisher: r.publisher,
      edition: r.edition,
      page_label: r.pageLabel,
      page_url: r.pageUrl,
      headline: r.headline,
      excerpt: r.excerpt,
      matched_keyword: (r.matchedTerms || [])[0] || auto.keywords,
      clipping_url: r.clipping_url || null,
      clipping_download_url: r.clipping_download_url || null,
      clipping_kind: r.clipping_kind || null,
    }));
    renderExclusiveResults(mapped, auto.keywords);
    document.getElementById('exclusive-search-results')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }

  if (action === 'delete') {
    const auto = cachedAutomations.find((a) => a.id === id);
    const ok = await confirmAction({
      title: 'Delete scheduled automation?',
      message: `Remove "${auto?.keywords || 'this automation'}" and its saved match history?`,
      confirmLabel: 'Delete',
    });
    if (!ok) return;
  } else if (action === 'toggle') {
    const auto = cachedAutomations.find((a) => a.id === id);
    if (auto?.enabled) {
      const ok = await confirmAction({
        title: 'Pause scheduled automation?',
        message: `"${auto.keywords}" will not run on future scans until you re-enable it.`,
        confirmLabel: 'Pause',
      });
      if (!ok) return;
    }
  }

  btn.disabled = true;
  try {
    if (action === 'delete') {
      await fetch(`/api/exclusive-automations/${id}`, {
        method: 'DELETE',
        headers: { 'x-exclusive-token': token },
      });
    } else if (action === 'toggle') {
      await fetch(`/api/exclusive-automations/${id}/toggle`, {
        method: 'POST',
        headers: { 'x-exclusive-token': token },
      });
    } else if (action === 'run') {
      const date = document.getElementById('exclusive-date-input')?.value || currentDate;
      const res = await fetch(`/api/exclusive-automations/${id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-exclusive-token': token },
        body: JSON.stringify({ date }),
      });
      const data = await res.json();
      if (statusEl) {
        statusEl.textContent = `Ran against ${data.scannedPagesCount || 0} scanned pages on ${data.issueDate}: ${(data.matches || []).length} match(es).`;
      }
      const mapped = (data.matches || []).map((r) => ({
        publisher: r.publisher,
        edition: r.edition,
        page_label: r.pageLabel,
        page_url: r.pageUrl,
        headline: r.headline,
        excerpt: r.excerpt,
        matched_keyword: (r.matchedTerms || [])[0] || '',
        clipping_url: r.clipping_url || null,
        clipping_download_url: r.clipping_download_url || null,
        clipping_kind: r.clipping_kind || null,
      }));
      renderExclusiveResults(mapped, data.automation?.keywords || '');
      loadDashboard(currentDate);
    }
    await loadExclusiveAutomations();
  } finally {
    btn.disabled = false;
  }
});

function updateExclusiveTermsPreview() {
  const input = document.getElementById('exclusive-keywords-input');
  const box = document.getElementById('exclusive-terms-preview');
  if (!input || !box) return;
  const terms = input.value
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  box.innerHTML = terms.length
    ? terms.map((t) => `<span class="spotlight-term-pill">${esc(t)}</span>`).join('')
    : '';
}

document.getElementById('exclusive-keywords-input')?.addEventListener('input', updateExclusiveTermsPreview);

function renderExclusiveProgress(scanInfo) {
  const panel = document.getElementById('exclusive-progress-panel');
  const spinner = document.getElementById('exclusive-spinner');
  const headline = document.getElementById('exclusive-progress-headline');
  const elapsed = document.getElementById('exclusive-progress-elapsed');
  const counts = document.getElementById('exclusive-progress-counts');
  const bar = document.getElementById('exclusive-progress-bar');
  const pubsList = document.getElementById('exclusive-progress-publishers');
  if (!panel || !scanInfo?.progress) return;

  const p = scanInfo.progress;
  const isRunning = scanInfo.status === 'running';
  const stopExBtn = document.getElementById('stop-exclusive-scan-btn');
  panel.hidden = false;
  if (spinner) spinner.hidden = !isRunning;
  if (stopExBtn) {
    stopExBtn.hidden = !isRunning;
    if (isRunning && !scanInfo.stopRequested) {
      stopExBtn.disabled = false;
      stopExBtn.textContent = 'Stop scan';
    }
  }
  if (headline) headline.textContent = p.headlineMessage || 'Scanning…';
  if (elapsed) elapsed.textContent = formatElapsed(p.startedAt, isRunning ? null : p.finishedAt);
  if (counts) {
    counts.textContent = p.totalDiscovered > 0
      ? `${p.processedPages} of ${p.totalDiscovered} pages processed`
      : 'Discovering…';
  }
  if (bar) {
    if (p.totalDiscovered > 0) {
      bar.max = p.totalDiscovered;
      bar.value = p.processedPages;
    } else {
      bar.removeAttribute('value');
    }
  }
  if (pubsList) {
    pubsList.innerHTML = Object.entries(p.publishers || {})
      .map(([name, info]) => `<li class="progress-pub-row">${formatPublisherLiveLine(name, info)}</li>`)
      .join('');
  }
}

document.getElementById('exclusive-search-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const keywords = document.getElementById('exclusive-keywords-input')?.value?.trim() || '';
  const date = document.getElementById('exclusive-date-input')?.value || currentDate;
  const statusEl = document.getElementById('exclusive-search-status');
  const progressPanel = document.getElementById('exclusive-progress-panel');
  if (progressPanel) progressPanel.hidden = true;
  if (!keywords) return;
  statusEl.textContent = 'Searching scanned pages…';
  try {
    const res = await fetch('/api/exclusive-search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-exclusive-token': sessionStorage.getItem('exclusive_search_token') || '',
      },
      body: JSON.stringify({ date, keywords, liveScan: false }),
    });
    if (res.status === 401) {
      sessionStorage.removeItem('exclusive_search_token');
      syncExclusiveLockUI();
      return;
    }
    const data = await res.json();
    if (!res.ok) {
      statusEl.textContent = `Error: ${data.error || 'Search failed'}`;
      return;
    }
    statusEl.textContent = data.totalPagesSearched === 0
      ? `No scanned pages stored for ${data.date} yet. Click "Live Scan" to scan directly.`
      : `Searched ${data.totalPagesSearched} scanned page(s) for ${data.date} — ${data.results.length} match(es).`;
    renderExclusiveResults(data.results, keywords);
    loadDashboard(currentDate);
  } catch (err) {
    statusEl.textContent = `Error: ${err.message}`;
  }
});

let activeExclusiveScanId = null;
let exclusivePollTimer = null;

function startExclusiveScanPolling(scanId, keywords = '') {
  if (exclusivePollTimer) {
    clearInterval(exclusivePollTimer);
    exclusivePollTimer = null;
  }
  activeExclusiveScanId = scanId;
  const btn = document.getElementById('exclusive-live-scan-btn');
  const statusEl = document.getElementById('exclusive-search-status');
  const kwInput = document.getElementById('exclusive-keywords-input');
  if (keywords && kwInput && !kwInput.value) {
    kwInput.value = keywords;
    updateExclusiveTermsPreview();
  }
  if (btn) btn.disabled = true;

  let lastMatchesCount = -1;
  const pollOnce = async () => {
    try {
      const s = await fetch(`/api/scans/${encodeURIComponent(scanId)}`).then((r) => r.json());
      renderExclusiveProgress(s);
      const liveMatches = s.summary?.exclusiveMatches || s.progress?.exclusiveMatches || [];
      if (liveMatches.length !== lastMatchesCount && liveMatches.length > 0) {
        lastMatchesCount = liveMatches.length;
        renderExclusiveResults(liveMatches, keywords);
      }
      if (s.status !== 'running') {
        clearInterval(exclusivePollTimer);
        exclusivePollTimer = null;
        activeExclusiveScanId = null;
        if (btn) btn.disabled = false;
        const finalMatches = s.summary?.exclusiveMatches || liveMatches;
        if (statusEl) {
          statusEl.textContent = s.status === 'stopped'
            ? `Live exclusive scan stopped · ${s.summary?.totalScanned || 0} pages scanned · ${finalMatches.length} match(es).`
            : `Live exclusive scan finished · ${s.summary?.totalScanned || 0} pages scanned · ${finalMatches.length} match(es).`;
        }
        renderExclusiveResults(finalMatches, keywords);
        loadDashboard(currentDate);
      }
    } catch { }
  };
  pollOnce();
  exclusivePollTimer = setInterval(pollOnce, 2000);
}

document.getElementById('exclusive-live-scan-btn')?.addEventListener('click', async () => {
  const keywords = document.getElementById('exclusive-keywords-input')?.value?.trim() || '';
  const date = document.getElementById('exclusive-date-input')?.value || currentDate;
  const statusEl = document.getElementById('exclusive-search-status');
  const btn = document.getElementById('exclusive-live-scan-btn');
  const resultsEl = document.getElementById('exclusive-search-results');
  if (!keywords) {
    statusEl.textContent = 'Please enter comma-separated keywords first.';
    return;
  }
  btn.disabled = true;
  if (resultsEl) resultsEl.innerHTML = '';
  statusEl.textContent = '';
  try {
    const res = await fetch('/api/exclusive-search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-exclusive-token': sessionStorage.getItem('exclusive_search_token') || '',
      },
      body: JSON.stringify({ date, keywords, liveScan: true }),
    });
    if (res.status === 401) {
      sessionStorage.removeItem('exclusive_search_token');
      syncExclusiveLockUI();
      btn.disabled = false;
      return;
    }
    const data = await res.json();
    if (!res.ok) {
      statusEl.textContent = `Error: ${data.error || 'Could not start exclusive scan'}`;
      btn.disabled = false;
      return;
    }
    startExclusiveScanPolling(data.scanId, keywords);
  } catch (err) {
    statusEl.textContent = `Error: ${err.message}`;
    btn.disabled = false;
  }
});

document.getElementById('sync-hostinger-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const feedback = document.getElementById('sync-feedback');
  const btn = document.getElementById('sync-push-btn');
  btn.disabled = true;
  feedback.textContent = 'Pushing scan results & clippings to Hostinger…';
  try {
    const res = await fetch('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remoteUrl: document.getElementById('sync-remote-url')?.value?.trim(),
        username: document.getElementById('sync-username')?.value?.trim(),
        password: document.getElementById('sync-password')?.value,
        date: document.getElementById('sync-date-input')?.value || currentDate,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      feedback.textContent = `Error: ${data.error || 'Sync failed'}`;
    } else {
      feedback.textContent = `Synced ${data.issueDate}: ${data.scannedPagesImported} pages, ${data.mentionsImported} mentions, ${data.clippingsWritten} clippings.`;
    }
  } catch (err) {
    feedback.textContent = `Error: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

loadKeywordsDefaults();
