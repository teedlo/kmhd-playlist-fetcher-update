#!/usr/bin/env node
// scripts/build-odesli.js
//
// Exact Spotify / Tidal / YouTube links for tracks we already have an exact
// Apple Music track id for, via Odesli (song.link), a free API that maps one
// streaming link to the same song on the other services.
//   https://api.song.link/v1-alpha.1/links?platform=appleMusic&type=song&id=<t>
// Odesli's public (keyless) limit is 10 requests a minute, so this asks at
// most one call every 7 s (about 8 a minute) and stops the run on the first
// 429. Newest days first, so the tracks people are looking at get links first.
//
// Files:
//   odesli.json       full cache, not deployed: { "<apple track id>": [spotifyId, tidalId, youtubeId] }
//                     ([] = Odesli answered but knows none of them; never asked again)
//   xlinks/DATE.json  what the pages load for a day: { "<enrich key>": [spotifyId, tidalId, youtubeId] }
//                     (ids are null where unknown; tracks with none are left out)
//
// Usage: node scripts/build-odesli.js [--max-calls 900] [--interval-ms 7000]
//        [--time-budget-ms 7200000] [--days 800] [--dry-run]
// No dependencies; Node 18+.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENRICH_DIR = path.join(ROOT, 'enrich');
const XLINKS_DIR = path.join(ROOT, 'xlinks');
const CACHE_FILE = path.join(ROOT, 'odesli.json');
const API = 'https://api.song.link/v1-alpha.1/links';

const SPOTIFY_RE = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([A-Za-z0-9]{22})(?:[?#].*)?$/;
const TIDAL_RE = /^https:\/\/(?:listen\.|www\.)?tidal\.com\/(?:browse\/)?track\/(\d{1,12})(?:[?#].*)?$/;
const YOUTUBE_RE = /^https:\/\/(?:www\.|music\.)?youtube\.com\/watch\?(?:[^#]*&)?v=([A-Za-z0-9_-]{11})(?:[&#].*)?$|^https:\/\/youtu\.be\/([A-Za-z0-9_-]{11})(?:[?#].*)?$/;

function matchId(re, url) {
    const m = typeof url === 'string' && re.exec(url);
    return m ? (m[1] || m[2] || null) : null;
}

// Odesli response -> [spotifyId, tidalId, youtubeId] (null where unknown).
function parseOdesli(json) {
    const by = (json && json.linksByPlatform) || {};
    const url = k => (by[k] && by[k].url) || '';
    return [
        matchId(SPOTIFY_RE, url('spotify')),
        matchId(TIDAL_RE, url('tidal')),
        matchId(YOUTUBE_RE, url('youtube'))
    ];
}

const hasAny = ids => Array.isArray(ids) && ids.some(Boolean);

// Every {date, key, t} in the given day files (objects { date, tracks }),
// newest day first, skipping tracks without an Apple track id.
function tracksNewestFirst(days) {
    const out = [];
    for (const day of [...days].sort((a, b) => (a.date < b.date ? 1 : -1))) {
        for (const [key, e] of Object.entries(day.tracks || {})) {
            if (e && e.t && e.c) out.push({ date: day.date, key, t: String(e.t) });
        }
    }
    return out;
}

// Unique track ids not yet in the cache, in that order.
function pendingIds(list, cache) {
    const seen = new Set();
    const ids = [];
    for (const { t } of list) {
        if (t in cache || seen.has(t)) continue;
        seen.add(t);
        ids.push(t);
    }
    return ids;
}

// xlinks/ contents for the days: { date: { key: ids } }, tracks with no ids left out.
function buildDayFiles(days, cache) {
    const out = {};
    for (const { date, key, t } of tracksNewestFirst(days)) {
        const ids = cache[t];
        if (!hasAny(ids)) continue;
        (out[date] = out[date] || {})[key] = ids;
    }
    return out;
}

// One Odesli call. Returns {ids} (ids = [] when Odesli has no match), or
// {stop: 'reason'} when the run should end (rate limited / server trouble).
async function lookup(t, fetchFn) {
    let delay = 4000;
    for (let attempt = 0; attempt < 3; attempt++) {
        let res;
        try {
            res = await fetchFn(`${API}?platform=appleMusic&type=song&id=${encodeURIComponent(t)}&userCountry=US&songIfSingle=true`);
        } catch (e) {
            res = null;
        }
        if (res && res.status === 404) return { ids: [] };
        if (res && res.status === 429) return { stop: 'rate limited (429)' };
        if (res && res.ok) {
            if (process.argv.includes('--debug')) { try { console.log('sample reply', t, JSON.stringify(await res.clone().json()).slice(0, 600)); } catch (e) { /* ignore */ } }
            try {
                const ids = parseOdesli(await res.json());
                return { ids: hasAny(ids) ? ids : [] };
            } catch (e) { /* fall through to retry */ }
        }
        if (res && res.status >= 400 && res.status < 500) {
            let body = '';
            try { body = (await res.text()).slice(0, 200); } catch (e) { /* ignore */ }
            return { stop: `Odesli answered ${res.status}: ${body}` };
        }
        await new Promise(r => setTimeout(r, delay));
        delay *= 2;
    }
    return { stop: 'Odesli not answering' };
}

function readDays() {
    return fs.readdirSync(ENRICH_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map(f => {
        const j = JSON.parse(fs.readFileSync(path.join(ENRICH_DIR, f), 'utf8'));
        return { date: f.slice(0, 10), tracks: j.tracks || {} };
    });
}

function arg(name, dflt) {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 ? process.argv[i + 1] : dflt;
}

async function main() {
    const maxCalls = Number(arg('max-calls', 900));
    const interval = Number(arg('interval-ms', 7000));
    const budget = Number(arg('time-budget-ms', 7200000));
    const keepDays = Number(arg('days', 800));
    const dry = process.argv.includes('--dry-run');
    const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};
    const days = readDays().sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, keepDays);
    const todo = pendingIds(tracksNewestFirst(days), cache);
    console.log(`${days.length} days, ${Object.keys(cache).length} tracks cached, ${todo.length} to look up (cap ${maxCalls})`);
    const started = Date.now();
    let calls = 0, found = 0, none = 0, stopped = '';
    for (const t of todo) {
        if (calls >= maxCalls) { stopped = 'call cap'; break; }
        if (Date.now() - started > budget) { stopped = 'time budget'; break; }
        const r = await lookup(t, (u) => fetch(u, { headers: { accept: 'application/json' } }));
        calls++;
        if (r.stop) { stopped = r.stop; break; }
        cache[t] = r.ids;
        if (hasAny(r.ids)) found++; else none++;
        if (calls % 25 === 0 && !dry) fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
        await new Promise(res => setTimeout(res, interval));
    }
    console.log(`${calls} calls: ${found} with links, ${none} with none${stopped ? `; stopped: ${stopped}` : ''}`);
    if (dry) return;
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
    fs.mkdirSync(XLINKS_DIR, { recursive: true });
    const files = buildDayFiles(days, cache);
    let written = 0;
    for (const [date, tracks] of Object.entries(files)) {
        const body = JSON.stringify({ date, tracks });
        const file = path.join(XLINKS_DIR, `${date}.json`);
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== body) { fs.writeFileSync(file, body); written++; }
    }
    const cached = Object.values(cache);
    console.log(`wrote ${written} day files (${Object.keys(files).length} days have links); cache: ${cached.length} tracks, ${cached.filter(hasAny).length} with at least one link`);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });

module.exports = { parseOdesli, tracksNewestFirst, pendingIds, buildDayFiles, lookup, matchId };
