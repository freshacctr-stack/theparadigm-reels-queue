// YouTube Shorts "İlgili video" (Related video) bağlayıcı.
// YouTube Data API v3 bu alanı ayarlayamaz; bu script alanı YouTube Studio arayüzünden, görünür bir
// tarayıcı penceresinde, insani hızda doldurur ve reload ile doğrular.
//
// Kullanım:
//   node attach_related_video.mjs                 -> bekleyen tüm Short'lar (yt_short_id var, yt_related_attached !== true)
//   node attach_related_video.mjs --id <queueId>  -> tek kayıt
//   node attach_related_video.mjs --dry-run       -> hiçbir şey kaydetmez, alanı okuyup raporlar
//   node attach_related_video.mjs --login         -> tarayıcıyı açar, Google girişini kullanıcı ELLE yapar
//   node attach_related_video.mjs --mark-attached <queueId> -> Studio'da kontrol eder, doğruysa işaretler
//   node attach_related_video.mjs --plan          -> tarayıcı açmadan sadece bekleyenleri listeler
//   Ek: --keep-open (pencereyi kapatma), --no-push (queue.json'u sadece yerelde güncelle)
//
// Tarayıcı: varsayılan Opera GX, ayrı kalıcı profil (studio_profile) + CDP (port 9334). Playwright
// Opera'yı başlatmaz; Opera normal açılır, Playwright bağlanır (Google girişi normal tarayıcıdaki gibi).
// Kurulu Chrome/Edge kullanmak için .env: STUDIO_BROWSER=chrome  ya da  STUDIO_BROWSER=msedge
//
// Güvenlik: şifre/e-posta asla girilmez; giriş sayfası, captcha, limit ya da beklenmeyen durumda script
// DURUR, Türkçe mesaj + elle yapılacak Studio linkini yazar ve exit code 2 ile çıkar.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import {
  ROOT, loadEnv, loadQueue, needsRelated, getAccessToken, fetchVideos,
  commitAndPushQueuePatches, studioUrl, publishTimeMs, berlinString,
} from './yt_related_lib.mjs';

const PLAYWRIGHT_PATH = 'C:\\Users\\bahti\\.gemini\\antigravity\\scratch\\son-durak-reel\\node_modules\\playwright';
const PROFILE_DIR = path.join(ROOT, 'studio_profile');
const CDP_PORT = 9334; // Tarih Asistani 9333 kullanıyor; çakışmasın
const VIEWPORT = { width: 1600, height: 1000 };
const EXIT_STOP = 2;

class StopError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (['id', 'mark-attached'].includes(key) && next && !next.startsWith('--')) { out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const human = (min = 700, max = 1600) => sleep(min + Math.floor(Math.random() * (max - min)));
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

export function titlesMatch(fieldValue, title) {
  const a = norm(fieldValue);
  const b = norm(title);
  if (!a || !b) return false;
  if (a === b) return true;
  const cut = a.replace(/(…|\.\.\.)$/, '').trim(); // kısaltılmış gösterim
  return cut.length >= 15 && b.startsWith(cut);
}

export function parseRelatedField(innerText) {
  const lines = String(innerText || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const value = lines.slice(1).join(' ').trim();
  const empty = !value || /^(hiçbiri|none|yok)$/i.test(value);
  return { label: lines[0] || '', value: empty ? '' : value, empty };
}

function manualHint(item, longTitle) {
  return [
    '  ELLE YAPILACAK:',
    `    1) ${studioUrl(item.yt_short_id)} adresini aç`,
    '    2) Sağ panelde Görünürlük kutusunun altındaki "İlgili video" alanına tıkla',
    `    3) "${longTitle || '(başlık alınamadı)'}" videosunu seç (https://youtu.be/${item.youtube_video_id})`,
    '    4) Sağ üstteki "Kaydet" düğmesine bas',
  ].join('\n');
}

// ---------------- browser ----------------
function findOpera(env) {
  const local = process.env.LOCALAPPDATA || '';
  const pf = process.env.ProgramFiles || '';
  const cands = [
    env.OPERA_PATH,
    path.join(local, 'Programs', 'Opera GX', 'opera.exe'),
    path.join(local, 'Programs', 'Opera', 'opera.exe'),
    path.join(pf, 'Opera GX', 'opera.exe'),
    path.join(pf, 'Opera', 'opera.exe'),
  ];
  return cands.find((c) => c && fs.existsSync(c)) || null;
}

async function cdpAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return Boolean(j.webSocketDebuggerUrl);
  } catch { return false; }
}

async function openBrowser(env, startUrl) {
  const require = createRequire(import.meta.url);
  let chromium;
  try { ({ chromium } = require(PLAYWRIGHT_PATH)); } catch {
    throw new StopError('setup', `Playwright bulunamadı: ${PLAYWRIGHT_PATH}`);
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const want = (env.STUDIO_BROWSER || 'opera').toLowerCase();

  if (want === 'chrome' || want === 'msedge') {
    const context = await chromium.launchPersistentContext(PROFILE_DIR, {
      channel: want, headless: false, viewport: VIEWPORT, slowMo: 120,
    }).catch((e) => { throw new StopError('setup', `${want} başlatılamadı: ${e.message.split('\n')[0]}`); });
    return { context, close: async () => context.close().catch(() => {}), launched: true };
  }

  const opera = findOpera(env);
  if (!opera) throw new StopError('setup', 'Opera GX bulunamadı. .env içine OPERA_PATH ya da STUDIO_BROWSER=chrome yaz.');
  let launched = false;
  if (!(await cdpAlive(CDP_PORT))) {
    const args = [`--user-data-dir=${PROFILE_DIR}`, `--remote-debugging-port=${CDP_PORT}`,
      '--no-first-run', '--no-default-browser-check', `--window-size=${VIEWPORT.width},${VIEWPORT.height + 120}`, startUrl];
    const child = spawn(opera, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    launched = true;
    let ok = false;
    for (let i = 0; i < 80 && !ok; i++) { await sleep(500); ok = await cdpAlive(CDP_PORT); }
    if (!ok) throw new StopError('setup', 'Opera açıldı ama bağlantı kurulamadı. studio_profile ile açık bir Opera penceresi varsa kapatıp tekrar dene.');
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const context = browser.contexts()[0] || (await browser.newContext());
  const close = async () => {
    try {
      if (launched) { const s = await browser.newBrowserCDPSession(); await s.send('Browser.close'); }
    } catch { /* ignore */ }
    await browser.close().catch(() => {});
  };
  return { context, close, launched };
}

async function getPage(context) {
  const pages = context.pages();
  const page = pages.find((p) => /studio\.youtube\.com|accounts\.google\.com/.test(p.url())) || pages[0] || (await context.newPage());
  await page.setViewportSize(VIEWPORT).catch(() => {});
  await page.bringToFront().catch(() => {});
  return page;
}

async function checkBlockers(page) {
  const url = page.url();
  if (/accounts\.google\.com|ServiceLogin|\/signin/i.test(url)) {
    throw new StopError('login', 'YouTube Studio oturumu yok (Google giriş sayfasına yönlendi). Önce bir kez: node attach_related_video.mjs --login');
  }
  if (/google\.com\/sorry|\/sorry\/index|recaptcha|challenge/i.test(url)) {
    throw new StopError('captcha', 'Google doğrulama/captcha sayfası çıktı. Captcha otomatik çözülmez; script durdu.');
  }
  const captcha = await page.$('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA" i]').catch(() => null);
  if (captcha && (await captcha.isVisible().catch(() => false))) {
    throw new StopError('captcha', 'Sayfada captcha göründü. Captcha otomatik çözülmez; script durdu.');
  }
  const bodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 5000)).catch(() => '');
  if (/unusual traffic|olağandışı trafik|daily (upload )?limit|günlük sınır|too many requests|çok fazla istek/i.test(bodyText)) {
    throw new StopError('limit', 'Studio limit/olağandışı trafik uyarısı gösteriyor; script durdu.');
  }
}

async function openShortEditor(page, shortId) {
  await page.goto(studioUrl(shortId), { waitUntil: 'domcontentloaded', timeout: 60000 })
    .catch((e) => { throw new StopError('error', `Studio açılamadı: ${e.message.split('\n')[0]}`); });
  const field = page.locator('#linked-video-editor-link');
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    await checkBlockers(page);
    if (await field.count().catch(() => 0)) {
      await field.first().scrollIntoViewIfNeeded().catch(() => {});
      if (await field.first().isVisible().catch(() => false)) return field.first();
    }
    await sleep(1000);
  }
  await checkBlockers(page);
  throw new StopError('error', 'Studio düzenleme sayfasında "İlgili video" alanı bulunamadı (yanlış kanal hesabı, video Short değil ya da Studio arayüzü değişti).');
}

async function readField(page) {
  const txt = await page.locator('#linked-video-editor-link').first().innerText().catch(() => '');
  return parseRelatedField(txt);
}

async function pickInDialog(page, longId, longTitle) {
  const trigger = page.locator('#linked-video-editor-link ytcp-dropdown-trigger').first();
  await trigger.scrollIntoViewIfNeeded().catch(() => {});
  await human();
  await trigger.click();
  const dialog = page.locator('ytcp-video-pick-dialog');
  try {
    await dialog.first().waitFor({ state: 'visible', timeout: 15000 });
  } catch {
    // bazı arayüzlerde önce küçük bir menü çıkabilir
    const item = page.locator('tp-yt-paper-item, ytcp-text-menu tp-yt-paper-item')
      .filter({ hasText: /video seç|belirli bir video|select.*video|choose.*video/i }).first();
    if (await item.count()) { await human(); await item.click(); }
    await dialog.first().waitFor({ state: 'visible', timeout: 15000 })
      .catch(() => { throw new StopError('error', '"Belirli bir video seçin" diyaloğu açılmadı.'); });
  }
  await checkBlockers(page);

  const findCard = () => page.evaluate((id) => {
    const cards = [...document.querySelectorAll('ytcp-video-pick-dialog ytcp-entity-card[role=option]')];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const th = c.querySelector('div.thumbnail');
      const bg = (th && (th.getAttribute('style') || '')) + ' ' + (th ? getComputedStyle(th).backgroundImage : '');
      const m = bg.match(/vi\/([^/]+)\//);
      if (m && m[1] === id) return { index: i, title: (c.querySelector('div.title')?.innerText || '').trim(), total: cards.length };
    }
    return { index: -1, total: cards.length };
  }, longId);

  const search = page.locator('ytcp-video-pick-dialog input#search-yours').first();
  const queries = [];
  if (longTitle) {
    queries.push(longTitle.slice(0, 40));
    queries.push(longTitle.split(/\s+/).slice(0, 3).join(' '));
  }
  queries.push(''); // son çare: filtresiz listede ara

  let found = { index: -1, total: 0 };
  for (const q of queries) {
    if (await search.count()) {
      await search.click();
      await search.fill('');
      if (q) await search.pressSequentially(q, { delay: 70 });
    }
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      await sleep(800);
      found = await findCard();
      if (found.index >= 0) break;
    }
    if (found.index >= 0) break;
  }
  if (found.index < 0) {
    await page.keyboard.press('Escape').catch(() => {});
    throw new StopError('error', `Diyalogda ilgili video kartı (id ${longId}) bulunamadı (${found.total} kart görüldü).`);
  }
  const card = page.locator('ytcp-video-pick-dialog ytcp-entity-card[role=option]').nth(found.index);
  await card.scrollIntoViewIfNeeded().catch(() => {});
  await human();
  await card.click();
  await dialog.first().waitFor({ state: 'hidden', timeout: 15000 })
    .catch(() => { throw new StopError('error', 'Video seçildi ama diyalog kapanmadı.'); });
  return found.title;
}

async function saveChanges(page) {
  const save = page.locator('ytcp-button#save').first();
  const until = Date.now() + 20000;
  while (Date.now() < until && (await save.getAttribute('aria-disabled').catch(() => 'true')) !== 'false') await sleep(500);
  if ((await save.getAttribute('aria-disabled').catch(() => 'true')) !== 'false') {
    throw new StopError('error', '"Kaydet" düğmesi aktif olmadı.');
  }
  await human();
  await save.click();
  const toast = page.locator('tp-yt-paper-toast#paper-toast');
  const t2 = Date.now() + 30000;
  let toastText = '';
  while (Date.now() < t2) {
    toastText = (await toast.innerText().catch(() => '')).trim();
    if (/kaydedildi|saved/i.test(toastText)) return toastText;
    if (/hata|error|başarısız|failed|couldn.t|yapılamadı/i.test(toastText)) throw new StopError('error', `Studio kaydetme hatası: ${toastText}`);
    if ((await save.getAttribute('aria-disabled').catch(() => 'false')) === 'true' && Date.now() > t2 - 25000) return toastText || '(toast okunamadı, Kaydet pasif oldu)';
    await sleep(700);
  }
  throw new StopError('error', 'Kaydetme onayı gelmedi.');
}

// ---------------- main ----------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = loadEnv();
  const dryRun = Boolean(args['dry-run']);
  const queue = loadQueue();
  const items = queue.items || [];

  if (args.login) return loginFlow(env);

  let targets;
  let markOnly = false;
  if (args['mark-attached']) {
    markOnly = true;
    const it = items.find((x) => x.id === args['mark-attached']);
    if (!it) { console.error(`Kuyrukta yok: ${args['mark-attached']}`); process.exit(1); }
    if (!it.yt_short_id || !it.youtube_video_id) { console.error(`${it.id}: yt_short_id ya da youtube_video_id yok.`); process.exit(1); }
    targets = [it];
  } else if (args.id) {
    const it = items.find((x) => x.id === args.id);
    if (!it) { console.error(`Kuyrukta yok: ${args.id}`); process.exit(1); }
    if (it.yt_related_attached === true) { console.log(`${it.id}: ilgili video zaten bağlı (${it.yt_related_video_id || it.youtube_video_id}). Yapılacak bir şey yok.`); return; }
    if (!needsRelated(it)) { console.log(`${it.id}: bağlanacak durumda değil (yt_short_id=${it.yt_short_id || '-'}, youtube_video_id=${it.youtube_video_id || '-'}, yt_status=${it.yt_status || '-'}).`); return; }
    targets = [it];
  } else {
    targets = items.filter(needsRelated);
  }

  if (!targets.length) { console.log('Bağlanmayı bekleyen Short yok — hepsi bağlı.'); return; }

  // Uzun videoların başlıkları (diyalog araması + doğrulama için) — salt okuma API
  let meta = {};
  try {
    const token = await getAccessToken(env);
    meta = await fetchVideos(targets.flatMap((t) => [t.youtube_video_id, t.yt_short_id]), token);
  } catch (e) {
    console.warn(`[UYARI] YouTube API'den başlık alınamadı (${e.message}); diyalogda video id ile eşleştirilecek.`);
  }

  console.log(`=== İlgili video ${markOnly ? 'kontrolü (--mark-attached)' : dryRun ? 'okuma (--dry-run)' : 'bağlama'}: ${targets.length} Short ===`);
  for (const t of targets) {
    const when = Number.isFinite(publishTimeMs(t)) ? berlinString(publishTimeMs(t)) : '?';
    console.log(`- ${t.id} | Short ${t.yt_short_id} | yayın ${when} Berlin | ilgili: ${t.youtube_video_id} "${meta[t.youtube_video_id]?.title || '?'}"`);
  }
  if (args.plan) return;

  const { context, close } = await openBrowser(env, studioUrl(targets[0].yt_short_id));
  const patches = {};
  let stop = null;
  try {
    const page = await getPage(context);
    for (const item of targets) {
      const longTitle = meta[item.youtube_video_id]?.title || null;
      console.log(`\n[${item.id}] ${studioUrl(item.yt_short_id)}`);
      try {
        await openShortEditor(page, item.yt_short_id);
        await human(1200, 2200);
        const before = await readField(page);
        const already = !before.empty && longTitle && titlesMatch(before.value, longTitle);
        console.log(`  Mevcut "İlgili video": ${before.empty ? '(boş)' : `"${before.value}"`}${already ? '  -> zaten doğru' : ''}`);

        if (dryRun) continue;
        if (markOnly && !longTitle) throw new StopError('error', 'Uzun videonun başlığı API\'den alınamadığı için doğrulama yapılamadı.');
        if (markOnly && !already) throw new StopError('error', `Alan beklenen video değil (beklenen: "${longTitle}").`);

        let pickedTitle = longTitle;
        if (!already) {
          if (!before.empty) console.log('  Alan başka bir videoya bağlı; doğru videoyla değiştiriliyor.');
          const cardTitle = await pickInDialog(page, item.youtube_video_id, longTitle);
          pickedTitle = longTitle || cardTitle;
          await human();
          const mid = await readField(page);
          if (!titlesMatch(mid.value, pickedTitle)) throw new StopError('error', `Seçimden sonra alan beklenmeyen değerde: "${mid.value}"`);
          const toast = await saveChanges(page);
          console.log(`  Kaydedildi: ${toast}`);
          await human(1500, 2500);
          // kesin doğrulama: reload
          await openShortEditor(page, item.yt_short_id);
          await human(1200, 2000);
          const after = await readField(page);
          if (!titlesMatch(after.value, pickedTitle)) throw new StopError('error', `Reload sonrası doğrulama başarısız: alan "${after.value || '(boş)'}"`);
          console.log(`  DOĞRULANDI (reload): "${after.value}"`);
        }
        patches[item.id] = {
          yt_related_attached: true,
          yt_related_video_id: item.youtube_video_id,
          yt_related_attached_at: new Date().toISOString(),
          yt_related_attached_by: markOnly ? 'attach_related_video-check' : 'attach_related_video',
        };
      } catch (e) {
        stop = { item, longTitle, error: e };
        break; // hata görünce DUR
      }
      await human(1500, 3000);
    }
  } finally {
    if (!args['keep-open']) await close();
  }

  const ids = Object.keys(patches);
  if (ids.length) {
    const res = args['no-push']
      ? commitAndPushQueuePatches(patches, '', env, { localOnly: true })
      : commitAndPushQueuePatches(patches, `Attach YouTube Shorts related video: ${ids.join(', ')}`, env);
    console.log(`\nİşaretlendi (yt_related_attached=true): ${ids.join(', ')} — ${res.message}`);
  }

  if (stop) {
    const { item, longTitle, error } = stop;
    console.error(`\n[DURDU] ${item.id}: ${error.message}`);
    console.error(manualHint(item, longTitle));
    const rest = targets.slice(targets.indexOf(item) + 1);
    if (rest.length) console.error(`  İşlenmeden kalanlar: ${rest.map((r) => r.id).join(', ')}`);
    process.exit(EXIT_STOP);
  }
  console.log(dryRun ? '\nDry-run bitti: hiçbir şey kaydedilmedi.' : '\nTamam.');
}

async function loginFlow(env) {
  console.log('Tarayıcı açılıyor. Google/YouTube girişini pencerede ELLE yap (şifre bu scripte hiç girilmez).');
  console.log('Giriş bitip YouTube Studio açılınca script bunu algılar ve oturum studio_profile klasöründe kalır. En fazla 10 dk beklenir.');
  const { context, close } = await openBrowser(env, 'https://studio.youtube.com/');
  try {
    const page = await getPage(context);
    if (!/studio\.youtube\.com|accounts\.google\.com/.test(page.url())) {
      await page.goto('https://studio.youtube.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    const until = Date.now() + 10 * 60 * 1000;
    while (Date.now() < until) {
      const url = page.url();
      if (/studio\.youtube\.com\/channel\//.test(url) || (await page.$('ytcp-app #avatar-btn, ytcp-entity-page-header').catch(() => null))) {
        const ch = (url.match(/channel\/([A-Za-z0-9_-]+)/) || [])[1];
        console.log(`Giriş algılandı${ch ? ` (kanal ${ch})` : ''}. Oturum kaydedildi.`);
        if (ch && ch !== 'UCaouk-OBJoxUjfoOKe1UKuA') console.warn('[UYARI] Açılan kanal The Paradigm (UCaouk-OBJoxUjfoOKe1UKuA) değil; Studio\'da doğru kanala geç.');
        await sleep(3000);
        return;
      }
      await sleep(2000);
    }
    console.error('10 dk içinde giriş algılanmadı. Tekrar dene: node attach_related_video.mjs --login');
    process.exit(EXIT_STOP);
  } finally {
    await close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    if (e instanceof StopError) console.error(`[DURDU] ${e.message}`);
    else console.error(`[HATA] ${e.message}`);
    process.exit(EXIT_STOP);
  });
}
