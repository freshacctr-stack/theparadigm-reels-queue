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
  // Instagram Login tokens start with IG... and use graph.instagram.com (no Facebook Page needed!)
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
  // Returns "YYYY-MM-DD HH:MM" in Europe/Berlin timezone (DST-safe)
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

async function verifyToken(env) {
  if (env.MAKE_WEBHOOK_URL && !env.IG_ACCESS_TOKEN) {
    console.log(`MAKE.COM WEBHOOK MODE CONFIGURED: ${env.MAKE_WEBHOOK_URL.replace(/\/[^/]+$/, '/********')}`);
    return;
  }
  if (!env.IG_USER_ID || !env.IG_ACCESS_TOKEN) {
    throw new Error('Missing IG_USER_ID or IG_ACCESS_TOKEN.');
  }
  const apiBase = getApiBase(env);
  const fields = apiBase.includes('graph.instagram.com')
    ? 'user_id,username,name,account_type,followers_count,media_count'
    : 'id,username,name,followers_count,media_count';
  const nodeId = apiBase.includes('graph.instagram.com') && env.IG_USER_ID === 'me' ? 'me' : encodeURIComponent(env.IG_USER_ID);
  const url = `${apiBase}/${nodeId}?fields=${fields}&access_token=${encodeURIComponent(env.IG_ACCESS_TOKEN)}`;
  const profile = await graphFetch(url);
  console.log(`OFFICIAL META GRAPH API CONNECTION VERIFIED (${apiBase}):`);
  console.log(JSON.stringify(profile, null, 2));
}

async function refreshToken(env) {
  if (!env.IG_ACCESS_TOKEN) {
    throw new Error('Missing IG_ACCESS_TOKEN for refresh.');
  }
  const apiBase = getApiBase(env);
  let url;
  if (apiBase.includes('graph.instagram.com')) {
    url = `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(env.IG_ACCESS_TOKEN)}`;
  } else {
    if (!env.META_APP_ID || !env.META_APP_SECRET) {
      throw new Error('Missing META_APP_ID or META_APP_SECRET for Facebook token refresh.');
    }
    url = `${apiBase}/oauth/access_token?grant_type=fb_exchange_token&client_id=${encodeURIComponent(env.META_APP_ID)}&client_secret=${encodeURIComponent(env.META_APP_SECRET)}&fb_exchange_token=${encodeURIComponent(env.IG_ACCESS_TOKEN)}`;
  }
  const data = await graphFetch(url);
  console.log(`Token refreshed! Expires in ~${Math.round((data.expires_in || 0) / 86400)} days.`);
  if (fs.existsSync(ENV_PATH) && data.access_token) {
    let raw = fs.readFileSync(ENV_PATH, 'utf8');
    if (/^IG_ACCESS_TOKEN=/m.test(raw)) {
      raw = raw.replace(/^IG_ACCESS_TOKEN=.*$/m, `IG_ACCESS_TOKEN=${data.access_token}`);
    } else {
      raw += `\nIG_ACCESS_TOKEN=${data.access_token}\n`;
    }
    fs.writeFileSync(ENV_PATH, raw, 'utf8');
    console.log('Updated local .env with refreshed IG_ACCESS_TOKEN.');
  }
}

async function publishViaMakeWebhook(item, env) {
  if (!item.video_url) {
    throw new Error(`Item ${item.id} has no public HTTPS video_url yet (status=${item.status}).`);
  }
  console.log(`[Make.com] Sending Reel ${item.id} to official Make Webhook...`);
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

async function publishReelOfficial(item, env) {
  if (env.MAKE_WEBHOOK_URL) {
    return await publishViaMakeWebhook(item, env);
  }
  const { IG_USER_ID, IG_ACCESS_TOKEN } = env;
  if (!IG_USER_ID || !IG_ACCESS_TOKEN) {
    throw new Error('Missing IG_USER_ID or IG_ACCESS_TOKEN.');
  }
  if (!item.video_url) {
    throw new Error(`Item ${item.id} has no public HTTPS video_url yet (status=${item.status}).`);
  }
  const apiBase = getApiBase(env);

  console.log(`[1/3] Creating official Instagram REELS container via ${apiBase} for ${item.id}...`);
  const createParams = {
    media_type: 'REELS',
    video_url: item.video_url,
    caption: item.caption || '',
    share_to_feed: 'true',
    access_token: IG_ACCESS_TOKEN,
  };
  if (item.cover_url) createParams.cover_url = item.cover_url;
  const createBody = new URLSearchParams(createParams);
  const created = await graphFetch(`${apiBase}/${encodeURIComponent(IG_USER_ID)}/media`, {
    method: 'POST',
    body: createBody,
  });
  const creationId = created.id;
  console.log(`  Container created: ${creationId}`);

  console.log(`[2/3] Polling Meta video ingestion status...`);
  let ready = false;
  for (let attempt = 1; attempt <= 36; attempt++) {
    await sleep(5000);
    const st = await graphFetch(
      `${apiBase}/${encodeURIComponent(creationId)}?fields=status_code,status&access_token=${encodeURIComponent(IG_ACCESS_TOKEN)}`
    );
    console.log(`  Poll ${attempt}/36: ${st.status_code} ${st.status ? `(${st.status})` : ''}`);
    if (st.status_code === 'FINISHED') {
      ready = true;
      break;
    }
    if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') {
      throw new Error(`Meta media processing failed: ${JSON.stringify(st)}`);
    }
  }
  if (!ready) throw new Error('Timed out waiting for Meta video processing (3 minutes).');

  console.log(`[3/3] Publishing Reel ${creationId} via official Meta Graph API...`);
  const pubBody = new URLSearchParams({
    creation_id: creationId,
    access_token: IG_ACCESS_TOKEN,
  });
  const pub = await graphFetch(`${apiBase}/${encodeURIComponent(IG_USER_ID)}/media_publish`, {
    method: 'POST',
    body: pubBody,
  });
  console.log(`  PUBLISHED! ig_media_id=${pub.id}`);
  return pub.id;
}

async function cleanupReleaseAsset(item, env) {
  if (!env.GITHUB_REPO || !env.GITHUB_TOKEN) return;
  for (const [idKey, urlKey] of [['release_asset_id', 'video_url'], ['cover_asset_id', 'cover_url']]) {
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

async function main() {
  const args = new Set(process.argv.slice(2));
  const env = loadEnv();

  if (args.has('--verify-token')) {
    await verifyToken(env);
    return;
  }
  if (args.has('--refresh-token')) {
    await refreshToken(env);
    return;
  }

  const dryRun = args.has('--dry-run');
  const forceNext = args.has('--force-next');
  const nowStr = nowBerlinYmdHm();
  const queue = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));

  // Clean up temporary Release assets for Reels published > 1 hour ago (avoids deleting while Make/Instagram is still ingesting!)
  let cleanedOld = false;
  if (!dryRun) {
    const oneHourMs = 60 * 60 * 1000;
    for (const oldItem of queue.items || []) {
      if (
        oldItem.status === 'published' &&
        (oldItem.release_asset_id || oldItem.cover_asset_id) &&
        oldItem.published_at &&
        Date.now() - new Date(oldItem.published_at).getTime() > oneHourMs
      ) {
        await cleanupReleaseAsset(oldItem, env);
        cleanedOld = true;
      }
    }
  }

  const queued = (queue.items || []).filter((x) => x.status === 'queued' && x.video_url);
  const due = forceNext
    ? queued.slice(0, 1)
    : queued.filter((x) => (x.scheduled_local || '9999-99-99 99:99') <= nowStr);

  console.log(`Now (${TZ}): ${nowStr} | Queued in cloud: ${queued.length} | Due now: ${due.length}`);

  if (dryRun) {
    console.log(JSON.stringify({
      mode: 'DRY_RUN',
      now_berlin: nowStr,
      due_ids: due.map((x) => ({ id: x.id, scheduled_local: x.scheduled_local, style: x.style })),
      all_pending: (queue.items || [])
        .filter((x) => x.status !== 'published')
        .map((x) => ({ id: x.id, status: x.status, scheduled_local: x.scheduled_local, style: x.style })),
    }, null, 2));
    return;
  }

  if (due.length === 0) {
    if (cleanedOld) {
      queue.updated_at = new Date().toISOString();
      fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
    }
    console.log('No Reels due right now. Exiting cleanly.');
    return;
  }

  // Publish at most 1 Reel per trigger (strictly protects rate limits & spacing)
  const item = due[0];
  try {
    const igMediaId = await publishReelOfficial(item, env);
    item.status = 'published';
    item.ig_media_id = igMediaId;
    item.published_at = new Date().toISOString();
    // Only delete immediately in direct Meta Graph mode (where polling already confirmed FINISHED).
    // In Make Webhook mode, keep the asset alive for 1+ hour so Make & Instagram finish ingestion safely.
    if (!env.MAKE_WEBHOOK_URL) {
      await cleanupReleaseAsset(item, env);
    }
  } catch (e) {
    console.error(`Publish failed for ${item.id}:`, e.message);
    item.last_error = e.message;
    item.failed_at = new Date().toISOString();
    queue.updated_at = new Date().toISOString();
    fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
    process.exit(1);
  }

  queue.updated_at = new Date().toISOString();
  fs.writeFileSync(QUEUE_PATH, JSON.stringify(queue, null, 2) + '\n', 'utf8');
  console.log(`Queue updated cleanly. Published: ${item.id}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
