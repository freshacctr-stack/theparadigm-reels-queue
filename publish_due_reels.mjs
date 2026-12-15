import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUEUE_PATH = path.join(__dirname, 'queue.json');
const ENV_PATH = path.join(__dirname, '.env');
const DEFAULT_FB_GRAPH = 'https://graph.facebook.com/v21.0';
const DEFAULT_IG_GRAPH = 'https://graph.instagram.com/v21.0';
const TZ = 'Europe/Berlin';

function getApiBase(env) {
  if (env.IG_API_HOST) return env.IG_API_HOST.replace(/\/+$/, '');
  const tok = env.IG_ACCESS_TOKEN || '';
  if (tok.startsWith('IG')) return DEFAULT_IG_GRAPH;
  return DEFAULT_FB_GRAPH;
}

function loadEnv() {
  const env = { ...process.env };
  if (fs.existsSync(ENV_PATH)) {
    for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

function nowBerlinYmdHm() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value || '00';
  const hh = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')} ${hh}:${get('minute')}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function graphFetch(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(`Meta Graph API Error (${res.status}): ${JSON.stringify(data.error || data)}`);
  }
  return data;
}

// ============================================================================
// INSTAGRAM OFFICIAL PUBLISHING (Make.com Webhook OR Direct Meta Graph API)
// ============================================================================
async function publishViaMakeWebhook(item, env) {
  if (!item.video_url) {
    throw new Error(`Item ${item.id} has no public HTTPS video_url yet.`);
  }
  console.log(`[Instagram / Make.com] Sending Reel ${item.id} to official Make Webhook...`);
  const res = await fetch(env.MAKE_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: item.id,
      figure: item.figure,
      style: item.style,
      scheduled_local: item.scheduled_local,
      video_url: item.video_url,
      cover_url: item.cover_url || '',
      caption: item.caption || '',
      share_to_feed: true,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Make.com Webhook Error (${res.status}): ${text}`);
  }
  console.log(`  Make.com Webhook accepted (${res.status}): ${text.slice(0, 200)}`);
  return `make:${Date.now()}`;
}

async function publishInstagramOfficial(item, env) {
  if (env.MAKE_WEBHOOK_URL) {
    return await publishViaMakeWebhook(item, env);
  }
  const { IG_USER_ID, IG_ACCESS_TOKEN } = env;
  if (!IG_USER_ID || !IG_ACCESS_TOKEN) {
    throw new Error('Missing MAKE_WEBHOOK_URL or IG_USER_ID/IG_ACCESS_TOKEN.');
  }
  const apiBase = getApiBase(env);
  const createParams = {
    media_type: 'REELS',
    video_url: item.video_url,
    caption: item.caption || '',
    share_to_feed: 'true',
    access_token: IG_ACCESS_TOKEN,
  };
  if (item.cover_url) createParams.cover_url = item.cover_url;
  const created = await graphFetch(`${apiBase}/${encodeURIComponent(IG_USER_ID)}/media`, {
    method: 'POST',
    body: new URLSearchParams(createParams),
  });
  const creationId = created.id;
  for (let attempt = 1; attempt <= 36; attempt++) {
    await sleep(5000);
    const st = await graphFetch(`${apiBase}/${encodeURIComponent(creationId)}?fields=status_code,status&access_token=${encodeURIComponent(IG_ACCESS_TOKEN)}`);
    if (st.status_code === 'FINISHED') break;
    if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') {
      throw new Error(`Meta media processing failed: ${JSON.stringify(st)}`);
    }
    if (attempt === 36) throw new Error('Timed out waiting for Meta video processing.');
  }
  const pub = await graphFetch(`${apiBase}/${encodeURIComponent(IG_USER_ID)}/media_publish`, {
    method: 'POST',
    body: new URLSearchParams({ creation_id: creationId, access_token: IG_ACCESS_TOKEN }),
  });
  return pub.id;
}

// ============================================================================
// YOUTUBE SHORTS OFFICIAL PUBLISHING (YouTube Data API v3 Resumable Upload!)
// ============================================================================
async function getYouTubeAccessToken(env) {
  if (!env.YT_CLIENT_ID || !env.YT_CLIENT_SECRET || !env.YT_REFRESH_TOKEN) {
    return null;
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.YT_CLIENT_ID,
      client_secret: env.YT_CLIENT_SECRET,
      refresh_token: env.YT_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`YouTube OAuth refresh failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

async function verifyYouTube(env) {
  const token = await getYouTubeAccessToken(env);
  if (!token) {
    console.log('YOUTUBE NOT CONFIGURED YET (missing YT_CLIENT_ID / YT_CLIENT_SECRET / YT_REFRESH_TOKEN).');
    return;
  }
  const res = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`YouTube channel verify failed (${res.status}): ${JSON.stringify(data)}`);
  const ch = (data.items || [])[0];
  console.log('OFFICIAL YOUTUBE DATA API v3 CONNECTION VERIFIED:');
  console.log(JSON.stringify({
    channel_id: ch?.id,
    title: ch?.snippet?.title,
    custom_url: ch?.snippet?.customUrl,
    video_count: ch?.statistics?.videoCount,
  }, null, 2));
}

async function publishYouTubeShortOfficial(item, env) {
  const token = await getYouTubeAccessToken(env);
  if (!token) {
    console.log(`  [YouTube] Skipped for ${item.id} (YouTube OAuth secrets not configured yet).`);
    return null;
  }
  const srcUrl = item.yt_video_url || item.video_url;
  if (!srcUrl) throw new Error(`Item ${item.id} has no yt_video_url or video_url.`);

  console.log(`[YouTube Shorts] Downloading MP4 from Release (${srcUrl})...`);
  const vidRes = await fetch(srcUrl, { redirect: 'follow' });
  if (!vidRes.ok) throw new Error(`Failed to fetch YouTube Short MP4 (${vidRes.status})`);
  const vidBuf = Buffer.from(await vidRes.arrayBuffer());
  console.log(`  Downloaded ${(vidBuf.length / 1048576).toFixed(2)} MB.`);

  const ytTitle = (item.yt_title || `${item.figure} Dark History #shorts`).slice(0, 100);
  const fullLink = item.youtube_video_id ? `https://www.youtube.com/watch?v=${item.youtube_video_id}` : 'https://www.youtube.com/@theparadigmw';
  const ytDesc = item.yt_description || `${item.caption || ''}\n\nWatch the full episode here: ${fullLink}\n\n#shorts #darkhistory #history`;
  const ytTags = item.yt_tags || ['shorts', 'dark history', 'history', item.figure, 'The Paradigm'];

  const metadata = {
    snippet: {
      title: ytTitle,
      description: ytDesc,
      tags: ytTags,
      categoryId: '27', // Education
      defaultLanguage: 'en',
    },
    status: {
      privacyStatus: 'public',
      selfDeclaredMadeForKids: false,
    },
  };

  console.log(`[YouTube Shorts] Starting official resumable upload: "${ytTitle}"...`);
  const initRes = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(vidBuf.length),
        'X-Upload-Content-Type': 'video/mp4',
      },
      body: JSON.stringify(metadata),
    }
  );
  if (!initRes.ok) {
    throw new Error(`YouTube upload init failed (${initRes.status}): ${await initRes.text()}`);
  }
  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) throw new Error('YouTube did not return a resumable upload Location header.');

  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Length': String(vidBuf.length),
      'Content-Type': 'video/mp4',
    },
    body: vidBuf,
  });
  const pubData = await putRes.json().catch(() => ({}));
  if (!putRes.ok || !pubData.id) {
    throw new Error(`YouTube upload PUT failed (${putRes.status}): ${JSON.stringify(pubData)}`);
  }
  console.log(`  YOUTUBE SHORT PUBLISHED! https://youtube.com/shorts/${pubData.id}`);
  return pubData.id;
}

// ============================================================================
// CLEANUP & MAIN ORCHESTRATOR
// ============================================================================
async function cleanupReleaseAssets(item, env) {
  if (!env.GITHUB_REPO || !env.GITHUB_TOKEN) return;
  for (const [idKey, urlKey] of [
    ['release_asset_id', 'video_url'],
    ['cover_asset_id', 'cover_url'],
    ['yt_asset_id', 'yt_video_url'],
  ]) {
    const assetId = item[idKey];
    if (!assetId) continue;
    try {
      const res = await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/releases/assets/${assetId}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
          },
        }
      );
      if (res.ok || res.status === 404) {
        console.log(`  Cleaned up temporary release asset #${assetId} (${idKey}).`);
        item[idKey] = null;
        item[urlKey] = null;
      }
    } catch (e) {
      console.warn(`  [WARN] Could not cleanup release asset ${idKey}: ${e.message}`);
    }
  }
}

async function verifyToken(env) {
  if (env.MAKE_WEBHOOK_URL) {
    console.log(`INSTAGRAM (MAKE.COM WEBHOOK) CONFIGURED: ${env.MAKE_WEBHOOK_URL.replace(/\/[^/]+$/, '/********')}`);
  } else if (env.IG_USER_ID && env.IG_ACCESS_TOKEN) {
    const apiBase = getApiBase(env);
    const url = `${apiBase}/${encodeURIComponent(env.IG_USER_ID)}?fields=id,username&access_token=${encodeURIComponent(env.IG_ACCESS_TOKEN)}`;
    console.log('INSTAGRAM DIRECT META API:', JSON.stringify(await graphFetch(url)));
  } else {
    console.log('INSTAGRAM NOT CONFIGURED.');
  }
  await verifyYouTube(env);
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const env = loadEnv();

  if (args.has('--verify-token') || args.has('--verify-youtube')) {
    await verifyToken(env);
    return;
  }

  const dryRun = args.has('--dry-run');
  const forceNext = args.has('--force-next');
  const nowStr = nowBerlinYmdHm();
  const queue = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));

  // Deferred cleanup: delete Release assets only for items published > 1h ago
  let changed = false;
  if (!dryRun) {
    const oneHourMs = 60 * 60 * 1000;
    for (const oldItem of queue.items || []) {
      const hasAssets = oldItem.release_asset_id || oldItem.cover_asset_id || oldItem.yt_asset_id;
      if (
        oldItem.status === 'published' &&
        hasAssets &&
        oldItem.published_at &&
        Date.now() - new Date(oldItem.published_at).getTime() > oneHourMs
      ) {
        await cleanupReleaseAssets(oldItem, env);
        changed = true;
      }
    }
  }

  const queued = (queue.items || []).filter((x) => x.status === 'queued' && (x.video_url || x.yt_video_url));
  const due = forceNext
    ? queued.slice(0, 1)
    : queued.filter((x) => (x.scheduled_local || '9999-99-99 99:99') <= nowStr);

  console.log(`Now (${TZ}): ${nowStr} | Queued in cloud: ${queued.length} | Due now: ${due.length}`);

  if (dryRun) {
    console.log(JSON.stringify({
      mode: 'DRY_RUN',
      now_berlin: nowStr,
      yt_configured: Boolean(env.YT_CLIENT_ID && env.YT_CLIENT_SECRET && env.YT_REFRESH_TOKEN),
      ig_configured: Boolean(env.MAKE_WEBHOOK_URL || (env.IG_USER_ID && env.IG_ACCESS_TOKEN)),
      due_ids: due.map((x) => ({ id: x.id, scheduled_local: x.scheduled_local, style: x.style })),
      all_pending: (queue.items || [])
        .filter((x) => x.status !== 'published')
        .map((x) => ({
          id: x.id,
          status: x.status,
          scheduled_local: x.scheduled_local,
          style: x.style,
          has_ig_video: Boolean(x.video_url),
          has_yt_video: Boolean(x.yt_video_url),
          yt_title: x.yt_title || null,
        })),
    }, null, 2));
    return;
  }

  if (due.length === 0) {
    if (changed) {
      queue.updated_at = new Date().toISOString();
      fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
    }
    console.log('No Reels/Shorts due right now. Exiting cleanly.');
    return;
  }

  // Publish at most 1 slot per trigger across BOTH Instagram Reels & YouTube Shorts
  const item = due[0];
  let anyError = null;

  // 1. Instagram Reels
  if (item.ig_status !== 'published' && item.video_url && (env.MAKE_WEBHOOK_URL || env.IG_ACCESS_TOKEN)) {
    try {
      const igMediaId = await publishInstagramOfficial(item, env);
      item.ig_media_id = igMediaId;
      item.ig_status = 'published';
      item.ig_published_at = new Date().toISOString();
      changed = true;
    } catch (e) {
      console.error(`Instagram publish failed for ${item.id}:`, e.message);
      item.ig_error = e.message;
      anyError = e;
    }
  }

  // 2. YouTube Shorts (trimmed version without Instagram "Link in bio" outro!)
  // Skip if already 'published' OR 'scheduled' (pre-uploaded with Related Video attached in YouTube Studio!)
  const ytConfigured = Boolean(env.YT_CLIENT_ID && env.YT_CLIENT_SECRET && env.YT_REFRESH_TOKEN);
  if (ytConfigured && item.yt_status !== 'published' && item.yt_status !== 'scheduled' && (item.yt_video_url || item.video_url)) {
    try {
      const ytShortId = await publishYouTubeShortOfficial(item, env);
      if (ytShortId) {
        item.yt_short_id = ytShortId;
        item.yt_status = 'published';
        item.yt_published_at = new Date().toISOString();
        changed = true;
      }
    } catch (e) {
      console.error(`YouTube Shorts publish failed for ${item.id}:`, e.message);
      item.yt_error = e.message;
      anyError = e;
    }
  }

  // Mark slot fully published once all configured platforms succeeded
  const igDone = !env.MAKE_WEBHOOK_URL && !env.IG_ACCESS_TOKEN ? true : item.ig_status === 'published';
  const ytDone = !ytConfigured ? true : (item.yt_status === 'published' || item.yt_status === 'scheduled');
  if (igDone && ytDone) {
    item.status = 'published';
    item.published_at = new Date().toISOString();
    changed = true;
  }

  if (changed) {
    queue.updated_at = new Date().toISOString();
    fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
  }
  if (anyError) process.exit(1);
  console.log(`Queue updated cleanly. Published slot: ${item.id} (IG=${item.ig_status || 'skip'}, YT=${item.yt_status || 'skip'})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
