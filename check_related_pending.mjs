// SALT OKUMA: "İlgili video" bağlanmamış Short'ları listeler. Hiçbir şey değiştirmez.
//   node check_related_pending.mjs              -> yayına < 6 saat kalmış (veya yayın saati geçmiş) ve bağlı olmayanlar
//   node check_related_pending.mjs --hours 24   -> pencereyi değiştir
//   node check_related_pending.mjs --all        -> zamana bakmadan bağlı olmayan tüm Short'lar
//   node check_related_pending.mjs --api        -> ek olarak YouTube Data API'den (videos.list, salt okuma)
//                                                  kuyruktaki planlı Short'ların privacyStatus/publishAt değerlerini gösterir
// Exit code: her zaman 0 (otomasyon akışını bozmaz). JSON özet için --json.
import {
  loadEnv, loadQueue, needsRelated, publishTimeMs, berlinString, studioUrl, getAccessToken, fetchVideos,
} from './yt_related_lib.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const hoursArg = argv.includes('--hours') ? Number(argv[argv.indexOf('--hours') + 1]) : 6;
const HOURS = Number.isFinite(hoursArg) && hoursArg > 0 ? hoursArg : 6;

async function main() {
  const queue = loadQueue();
  const now = Date.now();
  const items = queue.items || [];
  const notAttached = items.filter(needsRelated);
  const pending = notAttached.filter((x) => {
    if (has('--all')) return true;
    const t = publishTimeMs(x);
    return Number.isFinite(t) && t - now < HOURS * 3600 * 1000;
  }).sort((a, b) => publishTimeMs(a) - publishTimeMs(b));

  let meta = {};
  if (has('--api')) {
    try {
      const env = loadEnv();
      const token = await getAccessToken(env);
      const scheduled = items.filter((x) => x.yt_short_id && x.yt_status === 'scheduled');
      meta = await fetchVideos(scheduled.flatMap((x) => [x.yt_short_id, x.youtube_video_id]), token);
      console.log('=== YouTube API (videos.list, salt okuma) — planlı Short\'lar ===');
      for (const x of scheduled) {
        const m = meta[x.yt_short_id];
        const expected = x.yt_publish_at || null;
        const ok = m && m.privacyStatus === 'private' && m.publishAt && expected && Date.parse(m.publishAt) === Date.parse(expected);
        console.log(`- ${x.yt_short_id} (${x.id}): privacyStatus=${m?.privacyStatus ?? 'BULUNAMADI'} publishAt=${m?.publishAt ?? '-'} | kuyruk=${expected ?? '-'} ${ok ? 'OK' : 'FARKLI/KONTROL ET'} | ilgili bağlı: ${x.yt_related_attached === true ? 'evet' : 'HAYIR'}`);
      }
      console.log('');
    } catch (e) {
      console.warn(`[UYARI] API kontrolü yapılamadı: ${e.message}\n`);
    }
  }

  if (has('--json')) {
    console.log(JSON.stringify({
      window_hours: has('--all') ? null : HOURS,
      pending: pending.map((x) => ({
        id: x.id, yt_short_id: x.yt_short_id, publish_at: x.yt_publish_at || null,
        related_video_id: x.youtube_video_id, studio_url: studioUrl(x.yt_short_id),
      })),
      not_attached_total: notAttached.length,
    }, null, 2));
    return;
  }

  if (!pending.length) {
    const later = notAttached.length - pending.length;
    console.log(`Hepsi bağlı: ${has('--all') ? 'bağlanmamış' : `yayına ${HOURS} saatten az kalmış ve bağlanmamış`} Short yok.` +
      (later > 0 ? ` (Daha ileri tarihli ${later} Short henüz bağlı değil: node attach_related_video.mjs)` : ''));
    return;
  }

  console.log(`DİKKAT: ${pending.length} Short'un "İlgili video" alanı bağlı değil${has('--all') ? '' : ` (yayına < ${HOURS} saat ya da yayın saati geçmiş)`}:`);
  for (const x of pending) {
    const t = publishTimeMs(x);
    const diffH = (t - now) / 3600000;
    const when = Number.isFinite(t) ? `${berlinString(t)} Berlin (${diffH >= 0 ? `${diffH.toFixed(1)} saat kaldı` : 'YAYINDA'})` : 'zaman bilinmiyor';
    const title = meta[x.youtube_video_id]?.title;
    console.log(`- ${x.id}\n    yayın: ${when}\n    Studio: ${studioUrl(x.yt_short_id)}\n    ilgili video: ${x.youtube_video_id}${title ? ` "${title}"` : ''} (https://youtu.be/${x.youtube_video_id})`);
  }
  console.log('\nOtomatik bağlamak için: node attach_related_video.mjs   (tek kayıt: --id <id>)');
}

main().catch((e) => { console.error(`[HATA] ${e.message}`); process.exit(0); });
