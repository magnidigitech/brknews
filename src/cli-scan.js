import { runScan } from './scanner.js';
import { todayKolkataIso, closeSharedBrowser } from './adapters/utils.js';

const date = process.argv[2] && /^\d{4}-\d{2}-\d{2}$/.test(process.argv[2])
  ? process.argv[2]
  : todayKolkataIso();

console.log(`Running CLI scan for ${date}...`);
try {
  const res = await runScan(date, {
    triggerType: 'scheduled',
    onProgress: ({ pageRes }) => {
      console.log(`[${pageRes.publisher}] ${pageRes.pageLabel} (${pageRes.pageId}): ${pageRes.status}`);
    },
  });
  console.log('Scan finished:', JSON.stringify(res.summary, null, 2));
} finally {
  await closeSharedBrowser();
}
