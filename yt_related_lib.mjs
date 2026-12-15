// Shared helpers for the YouTube Shorts "Related video" (İlgili video) automation.
// Used by attach_related_video.mjs and check_related_pending.mjs.
// Secrets are read from .env / process.env and are NEVER printed.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const QUEUE_PATH = path.join(ROOT, 'queue.json');
const ENV_PATH = path.join(ROOT, '.env');
const TZ = 'Europe/Berlin';

export function loadEnv() {
  const env = { ...process.env };
  if (fs.existsSync(ENV_PATH)) {
    for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

export function loadQueue(file = QUEUE_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function saveQueue(q, file = QUEUE_PATH) {
  q.updated_at = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify(q, null, 2) + '\n', 'utf8');
}

// "YYYY-MM-DD HH:MM" Europe/Berlin -> ISO UTC (DST-safe), same logic as schedule_yt_short.mjs
export function berlinLocalToUtcIso(localStr) {
  const [dPart, tPart] = String(localStr).split(' ');
  const [y, mo, d] = dPart.split('-').map(Number);
  const [h, mi] = (tPart || '00:00').split(':').map(Number);
  const guess = new Date(Date.UTC(y, mo - 1, d, h, mi, 0));
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(guess);
  const g = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
  const gh = g('hour') === 24 ? 0 : g('hour');
  const shownAsUtc = Date.UTC(g('year'), g('month') - 1, g('day'), gh, g('minute'), 0);
  return new Date(guess.getTime() - (shownAsUtc - guess.getTime())).toISOString();
}

export function publishTimeMs(item) {
  if (item.yt_publish_at) return Date.parse(item.yt_publish_at);
  if (item.scheduled_local) return Date.parse(berlinLocalToUtcIso(item.scheduled_local));
  return NaN;
}

export function berlinString(ms) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms));
}

export const studioUrl = (id) => `https://studio.youtube.com/video/${id}/edit`;

// A Short still needs its Related video: uploaded to YouTube (yt_short_id), long video known,
// not yet marked attached, and not uploaded by the "publish now" path (yt_status published).
export function needsRelated(item) {
  return Boolean(
    item.yt_short_id &&
    item.youtube_video_id &&
    item.yt_related_attached !== true &&
    ['scheduled', 'queued'].includes(item.yt_status) &&
    item.status !== 'failed' && item.status !== 'cancelled'
  );
}

export async function getAccessToken(env) {
  if (!env.YT_CLIENT_ID || !env.YT_CLIENT_SECRET || !env.YT_REFRESH_TOKEN) {
    throw new Error('YouTube API bilgileri (.env YT_CLIENT_ID / YT_CLIENT_SECRET / YT_REFRESH_TOKEN) eksik.');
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
    // only the error code, never the request/response secrets
    throw new Error(`YouTube OAuth başarısız (${res.status} ${data.error || ''})`.trim());
  }
  return data.access_token;
}

// Read-only videos.list. Returns { [id]: { title, privacyStatus, publishAt } }
export async function fetchVideos(ids, token) {
  const out = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 50) {
    const chunk = uniq.slice(i, i + 50);
    const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id=${chunk.join(',')}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`videos.list başarısız (${res.status} ${data?.error?.message || ''})`);
    for (const v of data.items || []) {
      out[v.id] = {
        title: v.snippet?.title || null,
        privacyStatus: v.status?.privacyStatus || null,
        publishAt: v.status?.publishAt || null,
        uploadStatus: v.status?.uploadStatus || null,
      };
    }
  }
  return out;
}

// ---------- git (token never printed) ----------
function redactor(env) {
  const secrets = [];
  if (env.GITHUB_TOKEN) {
    secrets.push(env.GITHUB_TOKEN, Buffer.from(`x-access-token:${env.GITHUB_TOKEN}`).toString('base64'));
  }
  return (s) => {
    let t = String(s || '');
    for (const x of secrets) t = t.split(x).join('***');
    return t.replace(/AUTHORIZATION: basic \S+/gi, 'AUTHORIZATION: basic ***');
  };
}

function git(args, env, { auth = false } = {}) {
  const full = [];
  if (auth && env.GITHUB_TOKEN) {
    const b64 = Buffer.from(`x-access-token:${env.GITHUB_TOKEN}`).toString('base64');
    full.push('-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`);
  }
  full.push(...args);
  try {
    return execFileSync('git', full, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    const red = redactor(env);
    const err = new Error(`git ${args[0]} başarısız: ${red(e.stderr || e.message).trim().split('\n').slice(-3).join(' | ')}`);
    err.gitFailed = true;
    throw err;
  }
}

/**
 * Applies field patches ({ [queueItemId]: {field: value} }) on top of the LATEST origin/main queue.json,
 * commits and pushes. GitHub Actions also commits queue.json, so we always fetch first and fast-forward
 * (or rebase local commits) before applying, then retry once if the push races.
 * Returns { pushed: boolean, message }.
 */
export function commitAndPushQueuePatches(patches, commitMsg, env, { dryRun = false, localOnly = false } = {}) {
  const applyPatches = () => {
    const q = loadQueue();
    let changed = 0;
    for (const [id, fields] of Object.entries(patches)) {
      const it = (q.items || []).find((x) => x.id === id);
      if (!it) continue;
      // re-marking the same video must not create a new commit just because the timestamp differs
      const differs = Object.entries(fields).some(([k, v]) => k !== 'yt_related_attached_at' && JSON.stringify(it[k]) !== JSON.stringify(v));
      if (!differs) continue;
      Object.assign(it, fields);
      changed++;
    }
    if (changed) saveQueue(q);
    return changed;
  };

  if (dryRun) return { pushed: false, message: 'dry-run: queue.json değiştirilmedi' };
  if (localOnly) { applyPatches(); return { pushed: false, message: 'queue.json sadece yerelde güncellendi (--no-push)' }; }
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    applyPatches();
    return { pushed: false, message: 'git deposu yok; queue.json sadece yerelde güncellendi' };
  }

  let wroteUncommitted = false;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // Our changes are held in memory as patches. If queue.json has someone else's uncommitted
      // edits, never discard them: update locally only and let the owner of those edits push.
      const dirty = git(['status', '--porcelain', '--', 'queue.json'], env);
      if (dirty) {
        applyPatches();
        return { pushed: false, message: 'queue.json başka bir işlemden commit edilmemiş değişiklik içeriyor; işaret sadece yerelde yazıldı (push edilmedi)' };
      }
      git(['fetch', 'origin', 'main'], env, { auth: true });
      const behind = Number(git(['rev-list', '--count', 'HEAD..origin/main'], env));
      const ahead = Number(git(['rev-list', '--count', 'origin/main..HEAD'], env));
      if (behind > 0) {
        if (ahead === 0) git(['merge', '--ff-only', 'origin/main'], env);
        else {
          try { git(['rebase', 'origin/main'], env); } catch (e) {
            try { git(['rebase', '--abort'], env); } catch { /* ignore */ }
            throw e;
          }
        }
      }
      const changed = applyPatches();
      wroteUncommitted = changed > 0;
      if (changed) {
        git(['add', 'queue.json'], env);
        const staged = git(['diff', '--cached', '--name-only', '--', 'queue.json'], env);
        if (staged) git(['commit', '-m', commitMsg, '--', 'queue.json'], env);
      }
      wroteUncommitted = false;
      const unpushed = Number(git(['rev-list', '--count', 'origin/main..HEAD'], env));
      if (!unpushed) return { pushed: false, message: 'değişiklik yok (zaten işaretli ve GitHub ile aynı)' };
      git(['push', 'origin', 'HEAD:main'], env, { auth: true });
      return { pushed: true, message: 'queue.json commit + push edildi' };
    } catch (e) {
      if (attempt === 2) {
        // last resort: keep the local update so nothing is lost (a local commit, if made, is pushed next time)
        try { if (!git(['status', '--porcelain', '--', 'queue.json'], env)) applyPatches(); } catch { /* ignore */ }
        return { pushed: false, message: `git push başarısız, queue.json sadece yerelde güncel: ${e.message}` };
      }
      // queue.json was clean before we wrote it, so undoing our own uncommitted write is safe
      if (wroteUncommitted) { try { git(['checkout', '--', 'queue.json'], env); } catch { /* ignore */ } wroteUncommitted = false; }
      // attempt 2 rebases a possible unpushed local commit onto the new origin/main and pushes it
    }
  }
  return { pushed: false, message: 'bilinmeyen git durumu' };
}
