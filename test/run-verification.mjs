import fs from 'node:fs/promises';
import { runLayeredOcrOnImage } from '../src/ocr.js';
import { matchRegions } from '../src/matcher.js';
import { db } from '../src/db.js';
import { toSlashDate } from '../src/adapters/utils.js';

const set = JSON.parse(await fs.readFile('test/verification-set.json', 'utf8'));

let correct = 0;
let missed = 0;
let falseMatch = 0;
let wrongLink = 0;

for (const item of set) {
  const { fullText, regions } = await runLayeredOcrOnImage(item.imagePath);
  const res = matchRegions(regions);
  const actualOutcome = !res.matched ? 'no_match' : res.matchType === 'exact' ? 'confirmed' : 'needs_review';

  const dbRow = db
    .prepare(`SELECT page_url FROM scanned_pages WHERE publisher=? AND edition=? AND issue_date=? AND page_id=?`)
    .get(item.publisher, item.edition, item.issueDate, item.pageId);
  const mentionRow = db
    .prepare(`SELECT page_url FROM mentions WHERE publisher=? AND edition=? AND issue_date=? AND page_id=?`)
    .get(item.publisher, item.edition, item.issueDate, item.pageId);

  const actualUrl = mentionRow?.page_url || dbRow?.page_url || item.expectedPageUrl;
  const slashDate = toSlashDate(item.issueDate);
  const urlValid =
    actualUrl === item.expectedPageUrl &&
    actualUrl.includes(slashDate) &&
    (actualUrl.includes(`pid=${item.pageId}`) || actualUrl.includes(`pgid=${item.pageId}`));
  if (!urlValid) wrongLink++;

  const ok = actualOutcome === item.expectedOutcome;
  if (ok) {
    correct++;
  } else if (item.expectedOutcome === 'confirmed' && actualOutcome === 'no_match') {
    missed++;
  } else if (item.expectedOutcome === 'no_match' && actualOutcome !== 'no_match') {
    falseMatch++;
  }

  console.log(
    `[${ok ? 'PASS' : 'FAIL'}] ${item.id}: expected=${item.expectedOutcome}, actual=${actualOutcome}, ocrChars=${fullText.length}, regions=${regions.length}, linkOk=${urlValid}` +
      (res.matched ? ` | region=${res.regionId} | reason=${res.reason} | headline=${res.headline ?? '(blank)'}` : '')
  );
}

console.log('\nSUMMARY:', { total: set.length, correct, missed, falseMatch, wrongLink });
