// KMHD playlist API cache — Cloudflare Worker
//
// This is a copy of the LIVE Worker (kmhd-playlist-cache, version 08497349,
// copied 2026-12-14) with one change: PURGE_KEY comes from the Worker's
// environment (`npx wrangler secret put PURGE_KEY`, or dashboard -> Settings
// -> Variables and Secrets) instead of being written into the code. The live
// dashboard copy still has it inline. Keep this file and the dashboard in step.
//
// Not an open proxy: the only upstream it fetches is KMHD's playlist
// endpoint, built from a date that must match YYYY-MM-DD.
//
// Sits in front of https://www.kmhd.org/pf/api/v3/content/fetch/playlist
// and caches each day's response at Cloudflare's edge, shared across every
// visitor (instead of each visitor's browser having to hit KMHD's API
// separately).
//
// CACHE LIFETIME — tiered by how old the date is, measured relative to
// *today* (whenever "today" happens to be), so the boundary rolls forward
// automatically every day with nothing to update or redeploy:
//   - today / yesterday: 1 hour — KMHD's log for "today" is still being written
//   - within the last 3 days (but not today/yesterday): 24 hours — KMHD has
//     occasionally been observed to backfill a day's data a little late, so
//     this stays short enough to self-heal reasonably soon
//   - more than 3 days old: 6 months — those dates are long since settled
//     and essentially never change (this matters a lot for "By Show", which
//     revisits old dates constantly as people page back through history)
//
// MANUALLY CLEARING THE CACHE — two ways, both free, no dashboard needed:
//   - One specific date: visit
//       https://kmhd-playlist-cache.teedlo.workers.dev/?day=YYYY-MM-DD&purge=<PURGE_KEY>
//     This forces a fresh fetch from KMHD and overwrites just that date's
//     cached entry.
//   - Everything at once: change CACHE_VERSION below to a new value (e.g.
//     'v1' -> 'v2') and redeploy. Every cache lookup includes the version,
//     so this instantly makes all old entries unreachable.
//
// PREHEATING — see the `scheduled` handler below. It only runs if a Cron
// Trigger is added in the dashboard (Settings -> Trigger Events -> Cron
// Triggers, e.g. "0 * * * *"); pasting the code alone doesn't turn it on.
//
// DEPLOY: `npx wrangler deploy` from this folder (wrangler.toml), or paste
// this file into the dashboard editor ("Edit code") and Deploy.

const ALLOWED_ORIGIN = 'https://teedlo.com';
const WORKER_BASE_URL = 'https://kmhd-playlist-cache.teedlo.workers.dev/';

// Bump this string (and redeploy) to invalidate the entire cache at once.
const CACHE_VERSION = 'v1';

// Set per request from env.PURGE_KEY. With no key configured, purging and
// enrich writes are simply off.
let PURGE_KEY = null;

const RECENT_TTL_SECONDS = 60 * 60;              // 1 hour — today / yesterday
const RECENT_WINDOW_DAYS = 1;                    // "recent" = today or yesterday
const MEDIUM_TTL_SECONDS = 24 * 60 * 60;         // 24 hours — within the settling window below
const SETTLING_WINDOW_DAYS = 3;                  // "still might backfill" window
const OLD_TTL_SECONDS = 6 * 30 * 24 * 60 * 60;   // ~6 months — older than the settling window

// ---- shared iTunes-enrichment cache (album art / Apple Music links / genre) ----
// A track's iTunes metadata essentially never changes once it's out, so this
// is cached for a long time and shared across every visitor.
const ENRICH_TTL_SECONDS = 180 * 24 * 60 * 60;   // ~6 months
const ENRICH_CACHE_VERSION = 'e1';               // bump to invalidate just the enrichment cache

const worker = {
  async fetch(request, env, ctx) {
    PURGE_KEY = (env && env.PURGE_KEY) || null;
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    if (url.searchParams.get('type') === 'enrich') {
      if (request.method === 'POST') {
        return handleEnrichStore(request, url, ctx);
      }
      if (request.method === 'GET') {
        return handleEnrich(url, ctx);
      }
      return new Response('Method not allowed', { status: 405, headers: corsHeaders() });
    }

    if (request.method !== 'GET') {
      return new Response('Method not allowed', { status: 405, headers: corsHeaders() });
    }

    const day = url.searchParams.get('day');
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      return json({ error: 'day must be YYYY-MM-DD' }, 400);
    }

    const forceRefresh = !!PURGE_KEY && url.searchParams.get('purge') === PURGE_KEY;
    const cache = caches.default;
    const cacheKey = cacheKeyFor(day);

    if (!forceRefresh) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const r = new Response(cached.body, cached);
        r.headers.set('X-Cache', 'HIT');
        return r;
      }
    }

    let upstream;
    try {
      upstream = await fetch(kmhdUrlFor(day), { headers: { 'User-Agent': 'kmhd-playlist-cache-worker' } });
    } catch (e) {
      return json({ error: 'upstream fetch failed' }, 502);
    }

    const bodyText = await upstream.text();
    const headers = corsHeaders();
    headers.set('Content-Type', 'application/json');
    headers.set('Cache-Control', `public, max-age=${ttlForDay(day)}`);
    headers.set('X-Cache', forceRefresh ? 'PURGED' : 'MISS');

    const response = new Response(bodyText, { status: upstream.status, headers });

    if (upstream.ok) {
      // Cache API reads Cache-Control off the stored response to decide TTL.
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }

    return response;
  },

  // Runs on whatever schedule is set up as a Cron Trigger (see PREHEATING).
  async scheduled(event, env, ctx) {
    const today = new Date().toISOString().split('T')[0];
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    ctx.waitUntil(Promise.all([today, yesterday].map(preheatDay)));
  }
};

async function preheatDay(day) {
  try {
    const upstream = await fetch(kmhdUrlFor(day), { headers: { 'User-Agent': 'kmhd-playlist-cache-worker' } });
    if (!upstream.ok) return;   // best-effort
    const bodyText = await upstream.text();
    const headers = corsHeaders();
    headers.set('Content-Type', 'application/json');
    headers.set('Cache-Control', `public, max-age=${ttlForDay(day)}`);
    headers.set('X-Cache', 'PREHEAT');
    const response = new Response(bodyText, { status: upstream.status, headers });
    await caches.default.put(cacheKeyFor(day), response);
  } catch (e) {
    // best-effort — nothing else to do
  }
}

// GET: read-only cache lookup. This Worker does NOT call iTunes itself:
// iTunes rate-limits Cloudflare's shared Worker IPs, so visitor browsers do
// the lookup and push results in via handleEnrichStore.
async function handleEnrich(url, ctx) {
  const title = url.searchParams.get('title');
  const artist = url.searchParams.get('artist');
  if (!title || !artist) {
    return json({ error: 'title and artist are required' }, 400);
  }

  const cache = caches.default;
  const cacheKey = enrichCacheKeyFor(title, artist);

  const cached = await cache.match(cacheKey);
  if (cached) {
    // Re-clean on the way out too, for entries stored before cleanEnrich existed.
    let data = null; try { data = cleanEnrich(await cached.json()); } catch (e) {}
    const r = json(data, 200);
    r.headers.set('Cache-Control', `public, max-age=${ENRICH_TTL_SECONDS}`);
    r.headers.set('X-Cache', 'HIT');
    return r;
  }

  return json(null, 200);
}

// POST body: { title, artist, key, data }. `key` must match PURGE_KEY.
// `data` is an enrichment object or null for a confirmed no-match.
async function handleEnrichStore(request, url, ctx) {
  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return json({ error: 'invalid JSON body' }, 400);
  }

  if (!PURGE_KEY || !payload || payload.key !== PURGE_KEY) {
    return json({ error: 'unauthorized' }, 401);
  }
  const { title, artist, data } = payload;
  if (!title || !artist) {
    return json({ error: 'title and artist are required' }, 400);
  }

  const cache = caches.default;
  const cacheKey = enrichCacheKeyFor(title, artist);

  const headers = corsHeaders();
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', `public, max-age=${ENRICH_TTL_SECONDS}`);
  headers.set('X-Cache', 'STORED');
  const response = new Response(JSON.stringify(cleanEnrich(data)), { status: 200, headers });

  ctx.waitUntil(cache.put(cacheKey, response.clone()));

  return json({ ok: true }, 200);
}

// Only known fields, and only https links on Apple hosts (art: mzstatic.com).
// The write key is visible in the page source, so data here is untrusted.
function cleanEnrich(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const url = (v, art) => {
    if (typeof v !== 'string' || v.length > 2048) return null;
    let u; try { u = new URL(v); } catch (e) { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    const h = u.hostname.toLowerCase();
    const ok = art ? (h === 'mzstatic.com' || h.endsWith('.mzstatic.com'))
                   : (h === 'music.apple.com' || h === 'itunes.apple.com' || h.endsWith('.itunes.apple.com'));
    return ok ? u.href : null;
  };
  const text = v => (typeof v === 'string' && v.length <= 300 ? v : null);
  const out = {
    artworkUrl100: url(data.artworkUrl100, true), previewUrl: url(data.previewUrl),
    trackViewUrl: url(data.trackViewUrl), artistViewUrl: url(data.artistViewUrl),
    collectionViewUrl: url(data.collectionViewUrl), collectionName: text(data.collectionName),
    primaryGenreName: text(data.primaryGenreName), releaseDate: text(data.releaseDate)
  };
  return out.trackViewUrl ? out : null;
}

function enrichCacheKeyFor(title, artist) {
  const norm = s => s.trim().toLowerCase();
  return new Request(
    `${WORKER_BASE_URL}?type=enrich&title=${encodeURIComponent(norm(title))}&artist=${encodeURIComponent(norm(artist))}&v=${ENRICH_CACHE_VERSION}`,
    { method: 'GET' }
  );
}

function cacheKeyFor(day) {
  // Including CACHE_VERSION in the key makes "bump the version" a total cache-clear.
  return new Request(`${WORKER_BASE_URL}?day=${encodeURIComponent(day)}&v=${CACHE_VERSION}`, { method: 'GET' });
}

function kmhdUrlFor(day) {
  return 'https://www.kmhd.org/pf/api/v3/content/fetch/playlist?query='
    + encodeURIComponent(JSON.stringify({ day }));
}

function ttlForDay(dayStr) {
  const dayMs = Date.parse(dayStr + 'T00:00:00Z');
  const todayMs = Date.parse(new Date().toISOString().split('T')[0] + 'T00:00:00Z');
  const ageDays = Math.round((todayMs - dayMs) / (24 * 60 * 60 * 1000));
  if (ageDays <= RECENT_WINDOW_DAYS) return RECENT_TTL_SECONDS;
  if (ageDays <= SETTLING_WINDOW_DAYS) return MEDIUM_TTL_SECONDS;
  return OLD_TTL_SECONDS;   // rolls forward automatically as "today" advances
}

function corsHeaders() {
  const h = new Headers();
  h.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type');
  return h;
}

function json(obj, status) {
  const headers = corsHeaders();
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(obj), { status: status || 200, headers });
}

// CORS for both hosts: echo the caller's Origin only when it is one of ours.
// Any other origin still gets ALLOWED_ORIGIN, as before.
const ALLOWED_ORIGINS = ['https://teedlo.com', 'https://playlist.teedlo.com'];
function withCors(request, res) {
  const origin = request.headers.get('Origin');
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return res;
  const out = new Response(res.body, res);
  out.headers.set('Access-Control-Allow-Origin', origin);
  out.headers.append('Vary', 'Origin');
  return out;
}
export default { ...worker, async fetch(request, env, ctx) { return withCors(request, await worker.fetch(request, env, ctx)); } };
