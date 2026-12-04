import { getSharedBrowser, toSlashDate, todayKolkataIso } from './adapters/utils.js';
import { upsertPublication } from './db.js';
import { getAuthFilePath, hasSavedAuth } from './auth.js';

export const SUPPORTED_CATALOG = {
  eenadu: {
    publisher: 'Eenadu',
    adapterKey: 'eenadu',
    requiresAuth: false,
    editions: [
      { editionId: '10', editionName: 'AMARAVATI GUNTUR', editionSlug: null, sourceUrl: 'https://epaper.eenadu.net/Home/Index?eid=10' },
      { editionId: '2', editionName: 'VIJAYAWADA', editionSlug: null, sourceUrl: 'https://epaper.eenadu.net/Home/Index?eid=2' },
      { editionId: '1', editionName: 'ANDHRA PRADESH MAIN', editionSlug: null, sourceUrl: 'https://epaper.eenadu.net/Home/Index?eid=1' },
      { editionId: '3', editionName: 'VISAKHAPATNAM', editionSlug: null, sourceUrl: 'https://epaper.eenadu.net/Home/Index?eid=3' },
      { editionId: '7', editionName: 'TIRUPATI', editionSlug: null, sourceUrl: 'https://epaper.eenadu.net/Home/Index?eid=7' },
    ],
  },
  andhrajyothy: {
    publisher: 'ABN Andhra Jyothy',
    adapterKey: 'andhrajyothy',
    requiresAuth: false,
    editions: [
      { editionId: '1', editionName: 'Guntur (Main & District)', editionSlug: 'Guntur_Main', sourceUrl: 'https://epaper.andhrajyothy.com/Guntur_Main?eid=1&device=desktop&view=3' },
      { editionId: '2', editionName: 'Vijayawada', editionSlug: 'Vijayawada_Main', sourceUrl: 'https://epaper.andhrajyothy.com/Vijayawada_Main?eid=2&device=desktop&view=3' },
      { editionId: '15', editionName: 'Andhra Pradesh Main', editionSlug: 'Andhra_Pradesh', sourceUrl: 'https://epaper.andhrajyothy.com/Andhra_Pradesh?eid=15&device=desktop&view=3' },
    ],
  },
  sakshi: {
    publisher: 'Sakshi',
    adapterKey: 'sakshi',
    requiresAuth: true,
    editions: [
      { editionId: '32', editionName: 'Guntur', editionSlug: 'Guntur', sourceUrl: 'https://epaper.sakshi.com/Guntur?eid=32&device=desktop&view=3' },
      { editionId: '31', editionName: 'Vijayawada', editionSlug: 'Vijayawada', sourceUrl: 'https://epaper.sakshi.com/Vijayawada?eid=31&device=desktop&view=3' },
      { editionId: '1', editionName: 'Andhra Pradesh Main', editionSlug: 'Andhra_Pradesh', sourceUrl: 'https://epaper.sakshi.com/Andhra_Pradesh?eid=1&device=desktop&view=3' },
    ],
  },
  visalaandhra: {
    publisher: 'Visalaandhra',
    adapterKey: 'visalaandhra',
    requiresAuth: false,
    editions: [
      { editionId: '12', editionName: 'Guntur', editionSlug: 'Guntur', sourceUrl: 'https://epaper.visalaandhra.com/Guntur?eid=12&device=desktop&view=3' },
    ],
  },
  surya: {
    publisher: 'Surya',
    adapterKey: 'surya',
    requiresAuth: false,
    editions: [
      { editionId: '8', editionName: 'Andhra Pradesh', editionSlug: 'andhra-pradesh', sourceUrl: 'https://www.suryaepaper.com/category/8/andhra-pradesh' },
      { editionId: '14', editionName: 'Guntur', editionSlug: 'guntur', sourceUrl: 'https://www.suryaepaper.com/category/14/guntur' },
    ],
  },
  vaartha: {
    publisher: 'Vaartha',
    adapterKey: 'vaartha',
    requiresAuth: false,
    editions: [
      { editionId: '15', editionName: 'Guntur Main', editionSlug: 'guntur-main', sourceUrl: 'https://epaper.vaartha.com/category/15/guntur-main' },
      { editionId: '63', editionName: 'Guntur Tab', editionSlug: 'guntur-main-tab', sourceUrl: 'https://epaper.vaartha.com/category/63/guntur-main-tab' },
    ],
  },
  prajasakti: {
    publisher: 'Prajasakti',
    adapterKey: 'prajasakti',
    requiresAuth: false,
    editions: [
      { editionId: 'guntur-57', editionName: 'Guntur', editionSlug: 'guntur-57', sourceUrl: 'https://epaper.prajasakti.com/supplement/guntur-57' },
    ],
  },
  prabhanews: {
    publisher: 'Andhra Prabha',
    adapterKey: 'prabhanews',
    requiresAuth: false,
    editions: [
      { editionId: 'Andhra Pradesh Mains', editionName: 'Guntur Main', editionSlug: 'Guntur Main', sourceUrl: 'https://epaper.prabhanews.com/viewer/?section=Andhra+Pradesh+Mains&edition=Guntur+Main&page=1' },
      { editionId: 'Andhra Pradesh Districts', editionName: 'Guntur', editionSlug: 'Guntur', sourceUrl: 'https://epaper.prabhanews.com/viewer/?section=Andhra+Pradesh+Districts&edition=Guntur&page=1' },
    ],
  },
  journalistfile: {
    publisher: 'Journalist File',
    adapterKey: 'journalistfile',
    requiresAuth: false,
    editions: [
      { editionId: 'main', editionName: 'Main', editionSlug: 'journalist-file', sourceUrl: 'https://www.journalistfile.com/epaper/' },
    ],
  },
  goodmorningandhra: {
    publisher: 'Good Morning Andhra',
    adapterKey: 'goodmorningandhra',
    requiresAuth: false,
    editions: [
      { editionId: 'main', editionName: 'Main', editionSlug: 'goodmorningandhra', sourceUrl: 'https://epaper.goodmorningandhraonline.com/' },
    ],
  },
  greatandhra: {
    publisher: 'Great Andhra',
    adapterKey: 'greatandhra',
    requiresAuth: false,
    language: 'English',
    editions: [
      { editionId: '13', editionName: 'Main Edition', editionSlug: 'main-edition', sourceUrl: 'https://epaper.greatandhra.com/' },
    ],
  },
  thehansindia: {
    publisher: 'The Hans India',
    adapterKey: 'thehansindia',
    requiresAuth: false,
    language: 'English',
    editions: [
      { editionId: '4', editionName: 'VIJAYAWADA', editionSlug: 'Vijayawada', sourceUrl: 'https://epaper.thehansindia.com/Home/Index?eid=4' },
    ],
  },
  andhrapatrika: {
    publisher: 'Andhra Patrika',
    adapterKey: 'andhrapatrika',
    requiresAuth: false,
    language: 'Telugu',
    editions: [
      { editionId: 'vja-main', editionName: 'VJA Main Edition', editionSlug: 'andhrapatrika-vja-main-edition-telugu-daily', sourceUrl: 'https://www.andhrapatrikaa.com/' },
    ],
  },
  capitalvoice: {
    publisher: 'Capital Voice',
    adapterKey: 'capitalvoice',
    requiresAuth: false,
    language: 'Telugu',
    editions: [
      { editionId: 'main', editionName: 'MAIN', editionSlug: 'main', sourceUrl: 'https://epaper.capitalvoice.in/' },
    ],
  },
  penpower: {
    publisher: 'Pen Power',
    adapterKey: 'penpower',
    requiresAuth: false,
    language: 'Telugu',
    editions: [
      { editionId: '22', editionName: 'Guntur', editionSlug: 'guntur', sourceUrl: 'https://epaper.penpower.in/paper.php?edition=22' },
    ],
  },
};

export function parseEditionUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('Please enter a valid http/https e-paper URL.');
  }
  const host = u.hostname.toLowerCase();
  const eid = u.searchParams.get('eid') || '';
  const slug = u.pathname.replace(/^\/+|\/+$/g, '').split('/')[0] || '';

  if (host.includes('eenadu.net')) {
    const known = SUPPORTED_CATALOG.eenadu.editions.find((e) => e.editionId === eid);
    return {
      publisher: 'Eenadu',
      adapterKey: 'eenadu',
      editionId: eid || '10',
      editionSlug: null,
      editionName: known?.editionName || `Edition ${eid || '10'}`,
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('andhrajyothy.com')) {
    const known = SUPPORTED_CATALOG.andhrajyothy.editions.find((e) => e.editionId === eid || e.editionSlug === slug);
    return {
      publisher: 'ABN Andhra Jyothy',
      adapterKey: 'andhrajyothy',
      editionId: eid || known?.editionId || '1',
      editionSlug: slug || known?.editionSlug || 'Guntur_Main',
      editionName: known?.editionName || (slug ? slug.replace(/_/g, ' ') : `Edition ${eid || '1'}`),
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('sakshi.com')) {
    const known = SUPPORTED_CATALOG.sakshi.editions.find((e) => e.editionId === eid || e.editionSlug === slug);
    return {
      publisher: 'Sakshi',
      adapterKey: 'sakshi',
      editionId: eid || known?.editionId || '32',
      editionSlug: slug || known?.editionSlug || 'Guntur',
      editionName: known?.editionName || (slug ? slug.replace(/_/g, ' ') : `Edition ${eid || '32'}`),
      sourceUrl: rawUrl,
      requiresAuth: true,
    };
  }
  if (host.includes('visalaandhra.com')) {
    const known = SUPPORTED_CATALOG.visalaandhra.editions.find((e) => e.editionId === eid || e.editionSlug === slug);
    return {
      publisher: 'Visalaandhra',
      adapterKey: 'visalaandhra',
      editionId: eid || known?.editionId || '12',
      editionSlug: slug || known?.editionSlug || 'Guntur',
      editionName: known?.editionName || (slug ? slug.replace(/_/g, ' ') : `Edition ${eid || '12'}`),
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('suryaepaper.com')) {
    const isGuntur = /\/guntur(\/|$)|\/category\/14\//i.test(rawUrl);
    return {
      publisher: 'Surya',
      adapterKey: 'surya',
      editionId: isGuntur ? '14' : '8',
      editionSlug: isGuntur ? 'guntur' : 'andhra-pradesh',
      editionName: isGuntur ? 'Guntur' : 'Andhra Pradesh',
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('vaartha.com')) {
    const isTab = /guntur-main-tab|\/category\/63\//i.test(rawUrl);
    return {
      publisher: 'Vaartha',
      adapterKey: 'vaartha',
      editionId: isTab ? '63' : '15',
      editionSlug: isTab ? 'guntur-main-tab' : 'guntur-main',
      editionName: isTab ? 'Guntur Tab' : 'Guntur Main',
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('prajasakti.com')) {
    const segs = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    const editionSlug = segs[0] === 'supplement' && segs[1] ? segs[1] : 'guntur-57';
    return {
      publisher: 'Prajasakti',
      adapterKey: 'prajasakti',
      editionId: editionSlug,
      editionSlug,
      editionName: 'Guntur',
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('prabhanews.com')) {
    const section = u.searchParams.get('section') || 'Andhra Pradesh Mains';
    const edition = u.searchParams.get('edition') || 'Guntur Main';
    return {
      publisher: 'Andhra Prabha',
      adapterKey: 'prabhanews',
      editionId: section,
      editionSlug: edition,
      editionName: edition,
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('journalistfile.com')) {
    return {
      publisher: 'Journalist File',
      adapterKey: 'journalistfile',
      editionId: 'main',
      editionSlug: 'journalist-file',
      editionName: 'Main',
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('goodmorningandhraonline.com')) {
    return {
      publisher: 'Good Morning Andhra',
      adapterKey: 'goodmorningandhra',
      editionId: 'main',
      editionSlug: 'goodmorningandhra',
      editionName: 'Main',
      sourceUrl: rawUrl,
      requiresAuth: false,
    };
  }
  if (host.includes('greatandhra.com')) {
    return {
      publisher: 'Great Andhra',
      adapterKey: 'greatandhra',
      editionId: '13',
      editionSlug: 'main-edition',
      editionName: 'Main Edition',
      sourceUrl: rawUrl,
      requiresAuth: false,
      language: 'English',
    };
  }
  if (host.includes('thehansindia.com')) {
    return {
      publisher: 'The Hans India',
      adapterKey: 'thehansindia',
      editionId: eid || '4',
      editionSlug: 'Vijayawada',
      editionName: eid === '4' || !eid ? 'VIJAYAWADA' : `Edition ${eid}`,
      sourceUrl: rawUrl,
      requiresAuth: false,
      language: 'English',
    };
  }
  if (host.includes('andhrapatrikaa.com')) {
    return {
      publisher: 'Andhra Patrika',
      adapterKey: 'andhrapatrika',
      editionId: 'vja-main',
      editionSlug: 'andhrapatrika-vja-main-edition-telugu-daily',
      editionName: 'VJA Main Edition',
      sourceUrl: rawUrl,
      requiresAuth: false,
      language: 'Telugu',
    };
  }
  if (host.includes('capitalvoice.in')) {
    return {
      publisher: 'Capital Voice',
      adapterKey: 'capitalvoice',
      editionId: 'main',
      editionSlug: 'main',
      editionName: 'MAIN',
      sourceUrl: rawUrl,
      requiresAuth: false,
      language: 'Telugu',
    };
  }
  if (host.includes('penpower.in')) {
    const editionParam = u.searchParams.get('edition') || '22';
    return {
      publisher: 'Pen Power',
      adapterKey: 'penpower',
      editionId: editionParam,
      editionSlug: editionParam === '22' ? 'guntur' : `edition-${editionParam}`,
      editionName: editionParam === '22' ? 'Guntur' : `Edition ${editionParam}`,
      sourceUrl: `https://epaper.penpower.in/paper.php?edition=${encodeURIComponent(editionParam)}`,
      requiresAuth: false,
      language: 'Telugu',
    };
  }

  return {
    publisher: host.replace(/^www\./, ''),
    adapterKey: 'unsupported',
    editionId: eid || 'custom',
    editionSlug: slug || null,
    editionName: slug ? slug.replace(/[-_]/g, ' ') : 'Main Edition',
    sourceUrl: rawUrl,
    requiresAuth: false,
  };
}

/**
 * Validate a pasted edition URL by loading its reader and discovering pages.
 */
export async function validatePastedEdition(rawUrl) {
  const parsed = parseEditionUrl(rawUrl);
  if (parsed.adapterKey === 'unsupported') {
    const pub = upsertPublication({
      ...parsed,
      enabled: false,
      accessStatus: 'adapter_needed',
    });
    return {
      publication: pub,
      validated: false,
      pagesDiscovered: 0,
      message: `Saved ${parsed.publisher} as "Adapter needed". Use Manual PDF/Image Upload until an adapter is added.`,
    };
  }

  const slashDate = toSlashDate(todayKolkataIso());
  let checkUrl = parsed.sourceUrl;
  if (parsed.adapterKey === 'eenadu') {
    checkUrl = `https://epaper.eenadu.net/Home/Index?date=${slashDate}&eid=${parsed.editionId}`;
  } else if (parsed.adapterKey === 'andhrajyothy') {
    checkUrl = `https://epaper.andhrajyothy.com/${parsed.editionSlug}?eid=${parsed.editionId}&edate=${slashDate}&device=desktop&view=3`;
  } else if (parsed.adapterKey === 'sakshi') {
    checkUrl = `https://epaper.sakshi.com/${parsed.editionSlug}?eid=${parsed.editionId}&edate=${slashDate}&device=desktop&view=3`;
  }

  const browser = await getSharedBrowser();
  const contextOptions = { viewport: { width: 1280, height: 800 } };
  if (hasSavedAuth(parsed.adapterKey)) {
    contextOptions.storageState = getAuthFilePath(parsed.adapterKey);
  }
  const context = await browser.newContext(contextOptions);
  try {
    const page = await context.newPage();
    await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);

    const isLogin =
      page.url().toLowerCase().includes('/login') ||
      (await page.locator('#txt_Normallogmobileno, #txt_soclogmobileno').count()) > 0;

    if (isLogin) {
      const pub = upsertPublication({
        ...parsed,
        enabled: true,
        requiresAuth: true,
        accessStatus: 'sign_in_required',
      });
      return {
        publication: pub,
        validated: false,
        pagesDiscovered: 0,
        message: `${parsed.publisher} (${parsed.editionName}) requires sign-in. Added with status "Sign-in required".`,
      };
    }

    const sel = parsed.adapterKey === 'eenadu' ? 'select#myPageList option' : 'select#ddl_Pages option';
    await page.waitForFunction((s) => document.querySelectorAll(s).length > 0, sel, { timeout: 12000 }).catch(() => {});
    const count = await page.evaluate((s) => document.querySelectorAll(s).length, sel);

    const pub = upsertPublication({
      ...parsed,
      enabled: count > 0,
      accessStatus: count > 0 ? 'ok' : 'unavailable',
    });

    return {
      publication: pub,
      validated: count > 0,
      pagesDiscovered: count,
      message:
        count > 0
          ? `Validated ${parsed.publisher} (${parsed.editionName}) — discovered ${count} pages.`
          : `Could not discover pages at ${checkUrl}.`,
    };
  } finally {
    await context.close();
  }
}
