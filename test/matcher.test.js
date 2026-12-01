import test from 'node:test';
import assert from 'node:assert/strict';
import { matchMentions, matchRegions, matchExclusiveKeywords, normalizeText } from '../src/matcher.js';
import { groupMentionsByStory } from '../src/grouping.js';

test('normalizes Unicode, zero-width chars, and line breaks', () => {
  const raw = 'రాజ్యసభ\u200c సభ్యుడు\n  భాష్యం\u200d\nరామకృష్ణ  గుంటూరులో   మాట్లాడారు.';
  const norm = normalizeText(raw);
  assert.equal(norm, 'రాజ్యసభ సభ్యుడు భాష్యం రామకృష్ణ గుంటూరులో మాట్లాడారు.');
});

test('matches exact Telugu name across line breaks', () => {
  const raw = 'గుంటూరు అభివృద్ధిపై\nరాజ్యసభ ఎంపీ భాష్యం\nరామకృష్ణ సమీక్ష నిర్వహించారు.';
  const res = matchMentions(raw);
  assert.equal(res.matched, true);
  assert.equal(res.matchType, 'exact');
  assert.ok(res.excerpt.includes('భాష్యం రామకృష్ణ'));
  assert.ok(res.headline);
});

test('matches exact English name case-insensitively', () => {
  const raw = 'Special report:\nRajya Sabha MP BHASHYAM\nRAMAKRISHNA attended the meeting in Guntur.';
  const res = matchMentions(raw);
  assert.equal(res.matched, true);
  assert.equal(res.matchType, 'exact');
  assert.match(res.reason, /Exact English/i);
});

test('routes partial match "ఎంపీ రామకృష్ణ" to review queue', () => {
  const raw = 'గుంటూరులో జరిగిన కార్యక్రమంలో ఎంపీ రామకృష్ణ పాల్గొన్నారు.';
  const res = matchMentions(raw);
  assert.equal(res.matched, true);
  assert.equal(res.matchType, 'review');
  assert.match(res.reason, /ఎంపీ రామకృష్ణ/);
});

test('routes uncertain OCR variant to review queue', () => {
  const raw = 'స్థానిక సమస్యలపై భాష్యం రానుకృష్ణ అధికారులతో చర్చించారు.';
  const res = matchMentions(raw);
  assert.equal(res.matched, true);
  assert.equal(res.matchType, 'review');
  assert.match(res.reason, /Uncertain Telugu OCR/);
});

test('returns matched=false when unrelated', () => {
  const raw = 'గుంటూరు జిల్లాలో వర్షాలు కురిశాయి. రైతులు ఆనందం వ్యక్తం చేశారు.';
  const res = matchMentions(raw);
  assert.equal(res.matched, false);
});

test('does not false-match bare Bhashyam in English ads', () => {
  const raw = 'Admissions open at Bhashyam Blooms School, Guntur.';
  const res = matchMentions(raw);
  assert.equal(res.matched, false);
});

test('matchRegions ties headline to matching region and leaves blank if no clean heading above', () => {
  const res = matchRegions([
    { regionId: 'col_1_row_1', text: 'వేరే వార్త శీర్షిక\nగుంటూరులో వర్షాలు.' },
    { regionId: 'col_2_row_2', text: 'ఈ వాక్యం పూర్తిగా పంక్తి చివర చుక్కతో ముగుస్తుంది.\nశ్రీ భాష్యం రామకృష్ణ మాట్లాడారు.' },
  ]);
  assert.equal(res.matched, true);
  assert.equal(res.regionId, 'col_2_row_2');
  assert.equal(res.headline, null);
});

test('ignores edition/date headers when choosing headline', () => {
  const raw = 'గుంటూరు తి ఆదివారం 29, నవంబరు 2026\nమాట్లాడుతున్న ఎంపీ భాష్యం రామకృష్ణ, మేయర్ అపర్ణ.';
  const res = matchMentions(raw);
  assert.equal(res.matched, true);
  assert.equal(res.headline, null);
});

test('groupMentionsByStory groups same story per publisher/date and keeps separate stories separate', () => {
  const grouped = groupMentionsByStory([
    {
      id: 1,
      publisher: 'Eenadu',
      edition: 'AMARAVATI GUNTUR',
      issue_date: '2026-11-29',
      page_id: '3674075',
      page_label: '07: Page',
      page_url: 'https://epaper.eenadu.net/...pid=3674075',
      headline: 'హజ్ యాత్రికులకు కూటమి ప్రభుత్వం',
      excerpt: 'పవిత్ర హజ్ యాత్రికులకు కూటమి ప్రభుత్వం అన్నివిధాలా అండగా ఉంటుందని రాజ్యసభ సభ్యులు భాష్యం రామకృష్ణ పేర్కొన్నారు.',
      review_status: 'confirmed',
    },
    {
      id: 2,
      publisher: 'Eenadu',
      edition: 'AMARAVATI GUNTUR',
      issue_date: '2026-11-29',
      page_id: '3674080',
      page_label: '08: Page',
      page_url: 'https://epaper.eenadu.net/...pid=3674080',
      headline: 'హజ్ యాత్రికులకు కూటమి ప్రభుత్వం',
      excerpt: 'పట్టాభిపురం: పవిత్ర హజ్ యాత్రికులకు కూటమి ప్రభుత్వం అన్నివిధాలా అండగా ఉంటుందని రాజ్యసభ సభ్యులు భాష్యం రామకృష్ణ పేర్కొన్నారు.',
      review_status: 'confirmed',
    },
    {
      id: 3,
      publisher: 'Eenadu',
      edition: 'AMARAVATI GUNTUR',
      issue_date: '2026-11-29',
      page_id: '3674099',
      page_label: '02: Page',
      page_url: 'https://epaper.eenadu.net/...pid=3674099',
      headline: 'గుంటూరు రైల్వే ప్రాజెక్టులపై సమీక్ష',
      excerpt: 'గుంటూరు రైల్వే స్టేషన్ ఆధునీకరణ పనులను రాజ్యసభ సభ్యులు భాష్యం రామకృష్ణ పరిశీలించారు.',
      review_status: 'confirmed',
    },
  ]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].sources.length, 2);
  assert.equal(grouped[1].sources.length, 1);
});

test('preserves distinct eid and pgid per supplement in grouped 29 Nov Andhra Jyothy story', () => {
  const grouped = groupMentionsByStory([
    {
      id: 10,
      publisher: 'ABN Andhra Jyothy',
      edition: 'Guntur_Main',
      issue_date: '2026-11-29',
      page_id: '1568397',
      page_label: '7: Page',
      page_url: 'https://epaper.andhrajyothy.com/Guntur_Main?eid=1&edate=29/11/2026&pgid=1568397&device=desktop&view=3',
      headline: null,
      excerpt: 'రాజ్యసభ సభ్యుడు భాష్యం రామకృష్ణ, గుంటూరు మేయర్ కోవెలమూడి లక్ష్మీ అపర్ణ...',
      review_status: 'confirmed',
    },
    {
      id: 11,
      publisher: 'ABN Andhra Jyothy',
      edition: 'Guntur_District',
      issue_date: '2026-11-29',
      page_id: '1568347',
      page_label: '7: Page',
      page_url: 'https://epaper.andhrajyothy.com/Guntur_District?eid=3&edate=29/11/2026&pgid=1568347&device=desktop&view=3',
      headline: null,
      excerpt: 'రాజ్యసభ సభ్యుడు భాష్యం రామకృష్ణ, గుంటూరు మేయర్ కోవెలమూడి లక్ష్మీ అపర్ణ...',
      review_status: 'confirmed',
    },
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].sources.length, 2);
  const dist = grouped[0].sources.find((s) => s.edition === 'Guntur_District');
  const main = grouped[0].sources.find((s) => s.edition === 'Guntur_Main');
  assert.match(dist.page_url, /eid=3.*pgid=1568347/);
  assert.match(main.page_url, /eid=1.*pgid=1568397/);
});

test('matches Bhashyam Ramakrishna and Bhashyam Rama Krishna across case, spaces, and line breaks', () => {
  const m1 = matchMentions('Speaking at the event,   BHASHYAM   RAMA\n  KRISHNA   said funds were released.');
  assert.equal(m1.matched, true);
  assert.equal(m1.matchType, 'exact');

  const m2 = matchMentions('Rajya Sabha MP bhashyam\nramakrishna attended.');
  assert.equal(m2.matched, true);
  assert.equal(m2.matchType, 'exact');
});

test('routes MP Ramakrishna and MP Bhashyam to Needs Review', () => {
  const r1 = matchMentions('Earlier today MP Ramakrishna met officials.');
  assert.equal(r1.matched, true);
  assert.equal(r1.matchType, 'review');

  const r2 = matchMentions('Delegation led by MP   Bhashyam visited Guntur.');
  assert.equal(r2.matched, true);
  assert.equal(r2.matchType, 'review');
});

test('matchExclusiveKeywords searches only comma-separated terms irrespective of defaults', () => {
  const m1 = matchExclusiveKeywords('Guntur chilli farmers met at Amaravati market.', 'Polavaram, amaravati');
  assert.equal(m1.matched, true);
  assert.equal(m1.matchedKeyword, 'amaravati');

  // Does not match default Bhashyam Ramakrishna when not in exclusive list
  const m2 = matchExclusiveKeywords('MP Bhashyam Ramakrishna spoke in Guntur.', 'Polavaram, Vijayawada');
  assert.equal(m2.matched, false);
});
