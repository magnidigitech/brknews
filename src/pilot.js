import { runScan } from './scanner.js';
import { db, getMentions } from './db.js';

const PILOT_DATE = '2026-11-28';

console.log(`Starting Phase 1 Pilot for ${PILOT_DATE}...\n`);
const result = await runScan(PILOT_DATE, {
  triggerType: 'pilot',
  onProgress: ({ pageRes }) => {
    const len = pageRes.text ? pageRes.text.length : 0;
    console.log(
      `  [${pageRes.publisher}] ${pageRes.edition} | ${pageRes.pageLabel} (ID: ${pageRes.pageId}) -> ${pageRes.status} (${len} chars)`
    );
  },
});

console.log('\n=== PILOT SUMMARY ===');
console.log('Overall status:', result.status);
for (const s of result.sourceResults) {
  console.log(`\nPublisher: ${s.publisher}`);
  console.log(`  Edition: ${s.edition}`);
  console.log(`  Status: ${s.status} — ${s.message}`);
  console.log(`  Pages discovered: ${s.pagesDiscovered}, scanned: ${s.pagesScanned}, failed: ${s.pagesFailed}`);
  console.log(`  Sample verified URL: ${s.sampleUrl || 'N/A'}`);
  console.log(`  Page IDs: ${s.pageIds.map((p) => `${p.pageId} (${p.pageLabel})`).join(', ')}`);
}

const mentions = getMentions({ issueDate: PILOT_DATE });
console.log(`\nMentions/Review items found for ${PILOT_DATE}:`, mentions.length);
for (const m of mentions) {
  console.log(`  - [${m.review_status}] ${m.publisher} ${m.page_label} (${m.page_id}): ${m.match_reason}`);
  console.log(`    URL: ${m.page_url}`);
  console.log(`    Excerpt: ${m.excerpt}`);
}

const pageStats = db
  .prepare(`SELECT publisher, COUNT(*) as cnt, MIN(ocr_chars) as min_c, MAX(ocr_chars) as max_c FROM scanned_pages WHERE issue_date = ? GROUP BY publisher`)
  .all(PILOT_DATE);
console.log('\nOCR Readability stats:', pageStats);
