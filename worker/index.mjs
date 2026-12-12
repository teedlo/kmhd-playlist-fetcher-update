// Cloudflare Worker: kmhd-playlist-cache.teedlo.workers.dev
//
// A shared edge cache in front of KMHD's playlist API, plus a small shared
// cache of Apple Music lookups. It is deliberately NOT a general proxy:
//   - the only upstream it ever fetches is KMHD's playlist endpoint, built
//     here from a validated date (no URL, host or path comes from the caller);
//   - only GET / POST / OPTIONS on "/" with the exact query shapes below;
//   - CORS is granted only to the origins in ALLOWED_ORIGINS;
//   - enrich writes need the shared key and may only contain Apple links.
//
// API (unchanged from what the pages and scripts/build-enrich.js call):
//   GET  /?day=YYYY-MM-DD                         -> KMHD playlist JSON array
//   GET  /?type=enrich&title=..&artist=..         -> cached lookup, or null
//   POST /?type=enrich  {title, artist, key, data} -> 204
//
// Bindings (worker/wrangler.toml): KV namespace ENRICH, secret PURGE_KEY.

export const ALLOWED_ORIGINS = ['https://teedlo.com', 'https://playlist.teedlo.com'];
const KMHD_API = 'https://www.kmhd.org/pf/api/v3/content/fetch/playlist';
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_FIELD = 300;          // title / artist length cap
const MAX_BODY = 4096;          // enrich POST body cap, bytes
const ENRICH_TTL = 30 * 24 * 3600;
const LINK_HOSTS = ['music.apple.com', 'itunes.apple.com', 'audio-ssl.itunes.apple.com'];
const ENRICH_URL_FIELDS = ['artworkUrl100', 'previewUrl', 'trackViewUrl', 'artistViewUrl', 'collectionViewUrl'];
const ENRICH_TEXT_FIELDS = ['collectionName', 'primaryGenreName', 'releaseDate'];

function corsHeaders(request) {
  const origin = request.headers.get('Origin');
  const h = { 'Vary': 'Origin' };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function reply(request, status, body, extra) {
  const headers = { ...corsHeaders(request), 'X-Content-Type-Options': 'nosniff', ...extra };
  if (body !== null && body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
  return new Response(body === null || body === undefined ? null : JSON.stringify(body), { status, headers });
}

export function isValidDay(day) {
  if (!DAY_RE.test(day || '')) return false;
  const d = new Date(day + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === day && day >= '2000-01-01';
}

function todayPacific() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
}

// Only https links on Apple hosts survive; anything else is dropped.
function safeAppleUrl(url, field) {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname;
  const ok = field === 'artworkUrl100'
    ? host === 'mzstatic.com' || host.endsWith('.mzstatic.com')
    : LINK_HOSTS.includes(host) || (field === 'previewUrl' && host.endsWith('.itunes.apple.com'));
  return ok ? u.href : null;
}

export function cleanEnrich(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const out = {};
  for (const f of ENRICH_URL_FIELDS) out[f] = safeAppleUrl(data[f], f);
  for (const f of ENRICH_TEXT_FIELDS) {
    const v = data[f];
    out[f] = typeof v === 'string' && v.length <= 200 ? v : null;
  }
  return out.trackViewUrl ? out : null;   // a lookup without a track link isn't worth sharing
}

function enrichKey(title, artist) {
  return 'e:' + (artist || '').trim().toLowerCase() + '|' + (title || '').trim().toLowerCase();
}

function validField(s) {
  return typeof s === 'string' && s.trim().length > 0 && s.length <= MAX_FIELD;
}

async function handleDay(request, day, ctx) {
  if (!isValidDay(day)) return reply(request, 400, { error: 'bad day' });
  const cache = caches.default;
  const cacheKey = new Request('https://kmhd-cache.internal/day/' + day);
  let res = await cache.match(cacheKey);
  if (!res) {
    const upstream = KMHD_API + '?query=' + encodeURIComponent(JSON.stringify({ day }));
    let data;
    try {
      const r = await fetch(upstream, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return reply(request, 502, { error: 'upstream ' + r.status });
      data = await r.json();
    } catch (e) {
      return reply(request, 502, { error: 'upstream failed' });
    }
    if (!Array.isArray(data)) return reply(request, 502, { error: 'upstream not a playlist' });
    // Today's (and future) playlists still change; older days are fixed.
    const maxAge = day >= todayPacific() ? 300 : 86400;
    res = new Response(JSON.stringify(data), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + maxAge }
    });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
  }
  const body = await res.text();
  return new Response(body, {
    headers: {
      ...corsHeaders(request),
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': res.headers.get('Cache-Control') || 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

async function handleEnrichGet(request, params, env) {
  const title = params.get('title'), artist = params.get('artist');
  if (!validField(title) || !validField(artist)) return reply(request, 400, { error: 'bad title/artist' });
  if (!env.ENRICH) return reply(request, 200, null);
  const hit = await env.ENRICH.get(enrichKey(title, artist), 'json');
  return reply(request, 200, hit ? cleanEnrich(hit) : null, { 'Cache-Control': 'public, max-age=3600' });
}

async function handleEnrichPost(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return reply(request, 403, { error: 'origin not allowed' });
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) return reply(request, 413, { error: 'too large' });
  const text = await request.text();
  if (text.length > MAX_BODY) return reply(request, 413, { error: 'too large' });
  let body;
  try { body = JSON.parse(text); } catch (e) { return reply(request, 400, { error: 'bad json' }); }
  if (!env.PURGE_KEY || !body || body.key !== env.PURGE_KEY) return reply(request, 403, { error: 'bad key' });
  if (!validField(body.title) || !validField(body.artist)) return reply(request, 400, { error: 'bad title/artist' });
  const clean = cleanEnrich(body.data);
  if (!clean) return reply(request, 400, { error: 'bad data' });
  if (env.ENRICH) await env.ENRICH.put(enrichKey(body.title, body.artist), JSON.stringify(clean), { expirationTtl: ENRICH_TTL });
  return reply(request, 204, null);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/') return reply(request, 404, { error: 'not found' });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request) });

    const p = url.searchParams;
    const keys = [...new Set(p.keys())].sort().join(',');
    if (request.method === 'GET' && keys === 'day') return handleDay(request, p.get('day'), ctx);
    if (request.method === 'GET' && keys === 'artist,title,type' && p.get('type') === 'enrich') return handleEnrichGet(request, p, env);
    if (request.method === 'POST' && keys === 'type' && p.get('type') === 'enrich') return handleEnrichPost(request, env);
    if (request.method !== 'GET' && request.method !== 'POST') return reply(request, 405, { error: 'method not allowed' }, { 'Allow': 'GET, POST, OPTIONS' });
    return reply(request, 400, { error: 'unsupported request' });
  }
};
