import { performance } from 'node:perf_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { matchRegions } from '../src/matcher.js';

const execFileAsync = promisify(execFile);
const TESSDATA_DIR = process.env.TESSDATA_PREFIX || '/opt/homebrew/share/tessdata';

async function runTess(imgPath, psm = 3) {
  const { stdout } = await execFileAsync(
    'tesseract',
    [path.resolve(imgPath), 'stdout', '-l', 'tel+eng', '--psm', String(psm)],
    { env: { ...process.env, TESSDATA_PREFIX: TESSDATA_DIR }, maxBuffer: 25 * 1024 * 1024 }
  );
  return stdout || '';
}

async function bench2x2(imgPath, workers) {
  const absPath = path.resolve(imgPath);
  const t0 = performance.now();
  const { stdout: dimOut } = await execFileAsync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', absPath]);
  const W = Number(/pixelWidth:\s*(\d+)/.exec(dimOut)?.[1] || 0);
  const H = Number(/pixelHeight:\s*(\d+)/.exec(dimOut)?.[1] || 0);

  const tmpDir = path.join('data', 'cache', `.bench_2x2_${workers}`);
  await fs.mkdir(tmpDir, { recursive: true });
  const cw = Math.round(W * 0.54);
  const ch = Math.round(H * 0.54);
  const specs = [
    { id: 'q_0_0', ox: 0, oy: 0 },
    { id: 'q_0_1', ox: W - cw, oy: 0 },
    { id: 'q_1_0', ox: 0, oy: H - ch },
    { id: 'q_1_1', ox: W - cw, oy: H - ch },
  ];

  const cropStart = performance.now();
  await Promise.all(
    specs.map((s) =>
      execFileAsync('sips', ['-c', String(ch), String(cw), '--cropOffset', String(s.oy), String(s.ox), absPath, '--out', path.join(tmpDir, `${s.id}.jpg`)])
    )
  );
  const cropMs = performance.now() - cropStart;

  const ocrStart = performance.now();
  const regions = [];
  for (let i = 0; i < specs.length; i += workers) {
    const batch = specs.slice(i, i + workers);
    const res = await Promise.all(
      batch.map(async (s) => {
        const p = path.join(tmpDir, `${s.id}.jpg`);
        let text = await runTess(p, 3);
        if (text.trim().length < 50) {
          const sp = await runTess(p, 11);
          if (sp.trim().length > text.trim().length) text = sp;
        }
        return { regionId: s.id, text };
      })
    );
    regions.push(...res);
  }
  const ocrMs = performance.now() - ocrStart;
  await fs.rm(tmpDir, { recursive: true, force: true });

  const match = matchRegions(regions);
  return {
    workers,
    totalMs: Math.round(performance.now() - t0),
    cropMs: Math.round(cropMs),
    ocrMs: Math.round(ocrMs),
    chars: regions.reduce((a, r) => a + r.text.length, 0),
    matched: match.matched,
    reason: match.reason,
  };
}

for (const img of [
  'data/cache/eenadu/2026-11-29/3674075.png',
  'data/cache/andhrajyothy/2026-11-29/1568347.png',
]) {
  console.log('\nImage:', img);
  console.log('  2x2 (2 workers):', await bench2x2(img, 2));
  console.log('  2x2 (4 workers):', await bench2x2(img, 4));
}
