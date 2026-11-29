import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { launchBrowser } from '../src/adapters/utils.js';
import { runOcrOnImage } from '../src/ocr.js';
import { matchMentions } from '../src/matcher.js';

test('end-to-end Telugu+English OCR detects Sri Bhashyam Ramakrishna on a rendered newspaper column', async () => {
  const outPath = path.resolve(process.cwd(), 'data', 'cache', 'test_newspaper_column.png');
  await fs.mkdir(path.dirname(outPath), { recursive: true });

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 2 });
    await page.setContent(`
      <html>
        <body style="background:#f9f8f4; color:#111; font-family:'Noto Sans Telugu', sans-serif; padding:40px; max-width:520px;">
          <h2 style="font-size:28px; line-height:1.35; margin:0 0 14px;">గుంటూరు అభివృద్ధి పనులపై ఎంపీ సమీక్ష</h2>
          <p style="font-size:18px; line-height:1.65; margin:0 0 12px;">
            గుంటూరు, నవంబర్ 28: జిల్లాలోని మౌలిక వసతుల కల్పనపై రాజ్యసభ సభ్యుడు శ్రీ భాష్యం రామకృష్ణ అధికారులతో ప్రత్యేక సమావేశం నిర్వహించారు.
          </p>
          <p style="font-size:17px; line-height:1.6; margin:0;">
            Rajya Sabha MP Sri Bhashyam Ramakrishna reviewed ongoing civic and rail projects in Guntur district.
          </p>
        </body>
      </html>
    `);
    await page.screenshot({ path: outPath });
  } finally {
    await browser.close();
  }

  const ocrText = await runOcrOnImage(outPath);
  assert.ok(ocrText.length > 50, `Expected OCR text, got ${ocrText.length} chars`);

  const match = matchMentions(ocrText);
  assert.equal(match.matched, true, `Expected match in OCR text:\n${ocrText}`);
  assert.equal(match.matchType, 'exact', `Expected exact match, got ${match.matchType}: ${match.reason}`);
});
