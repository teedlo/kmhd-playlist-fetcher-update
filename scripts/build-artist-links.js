#!/usr/bin/env node
'use strict';
// Finds each artist's own Bandcamp page and official website (where fans can
// buy music and merch) from MusicBrainz's free URL relationships (CC0).
// Plain links to the artist's own pages: no affiliate or tracking codes.
//
// Reads every artist in enrich/ (most-played first), looks each up once
// (search by exact name, then one detail call for url-rels) and keeps:
//   artist-links.json         full cache incl. "checked, nothing" (not deployed)
//   artist-links/index.json   what the pages load: { "<lowercase artist>": [bandcamp, website] }
// "" = none. Only https links are kept. Resumable; never re-queries an artist.
//
// Usage: node scripts/build-artist-links.js [--max-lookups N] [--interval-ms N]
//        [--time-budget-ms N] [--enrich-dir D] [--cache F] [--out-dir D]

const fs = require('fs');
const path = require('path');
const Relations = require('./build-relations.js');

const ROOT = path.resolve(__dirname, '..');
const USER_AGENT = 'kmhd-playlist-fetcher-update/1.0 (pge@teedlo.com)';
const MB_ARTIST = 'https://musicbrainz.org/ws/2/artist';

function lucene(s) { return String(s).replace(/["\\]/g, '\\$&'); }
const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function searchUrl(name) {
    return `${MB_ARTIST}?query=${encodeURIComponent(`artist:"${lucene(name)}"`)}&fmt=json&limit=5`;
}
function detailUrl(mbid) {
    return `${MB_ARTIST}/${encodeURIComponent(mbid)}?inc=url-rels&fmt=json`;
}

// Only an exact (case-insensitive) name match with a high score counts; if
// two artists tie on the name it is ambiguous and we skip it rather than
// link the wrong band.
function pickArtist(data, name, threshold = 95) {
    const hits = ((data && data.artists) || []).filter(a =>
        (a.score || 0) >= threshold && norm(a.name) === norm(name));
    return hits.length === 1 ? hits[0] : null;
}

function safeHttps(u) {
    try {
        const url = new URL(u);
        return url.protocol === 'https:' ? url.href : '';
    } catch (e) { return ''; }
}

// -> [bandcamp, website]
function extractLinks(detail) {
    let bandcamp = '', site = '';
    for (const r of (detail && detail.relations) || []) {
        const u = r && r.url && r.url.resource;
        if (!u || r.ended) continue;
        if (r.type === 'bandcamp' && !bandcamp) bandcamp = safeHttps(u);
        else if (r.type === 'official homepage' && !site) site = safeHttps(u);
    }
    // Bandcamp sometimes sits under "social network"/"purchase for download".
    if (!bandcamp) {
        for (const r of (detail && detail.relations) || []) {
            const u = r && r.url && r.url.resource;
            if (u && !r.ended && /^https:\/\/[^/]*\.bandcamp\.com(\/|$)/.test(u)) { bandcamp = safeHttps(u); break; }
        }
    }
    return [bandcamp, site];
}

function artistsByPopularity(enrichDir) {
    const counts = new Map();
    for (const { artist } of Relations.enrichKeys(enrichDir).values()) {
        counts.set(artist, (counts.get(artist) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(e => e[0]);
}

function loadCache(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).artists || {}; } catch (e) { return {}; }
}

function writeOutputs(cache, cacheFile, outDir) {
    const sorted = Object.fromEntries(Object.keys(cache).sort().map(k => [k, cache[k]]));
    fs.writeFileSync(cacheFile, JSON.stringify({
        note: 'Built by scripts/build-artist-links.js from MusicBrainz url-rels (CC0). [bandcamp, website]; null = checked, no confident match. Do not edit by hand.',
        artists: sorted
    }) + '\n');
    const lite = {};
    for (const [k, v] of Object.entries(sorted)) if (v && (v[0] || v[1])) lite[k] = v;
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(lite) + '\n');
    return Object.keys(lite).length;
}

async function main(argv) {
    const o = { maxLookups: 3000, intervalMs: 1500, timeBudgetMs: 9000000,
        enrichDir: path.join(ROOT, 'enrich'), cache: path.join(ROOT, 'artist-links.json'),
        outDir: path.join(ROOT, 'artist-links') };
    for (let i = 0; i < argv.length; i += 2) {
        const k = argv[i].replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase());
        o[k] = /Dir$|cache/.test(k) ? argv[i + 1] : Number(argv[i + 1]);
    }
    const cache = loadCache(o.cache);
    const call = Relations.makeThrottledCall({ intervalMs: o.intervalMs, userAgent: USER_AGENT, log: console.log });
    const started = Date.now();
    let looked = 0;
    try {
        for (const artist of artistsByPopularity(o.enrichDir)) {
            const key = norm(artist);
            if (key in cache) continue;
            if (looked >= o.maxLookups || Date.now() - started > o.timeBudgetMs) break;
            looked++;
            const s = await call(searchUrl(artist));
            if (s.skipped) continue;
            const hit = pickArtist(s.data, artist);
            if (!hit) { cache[key] = null; continue; }
            const d = await call(detailUrl(hit.id));
            if (d.skipped) continue;
            const links = extractLinks(d.data);
            cache[key] = (links[0] || links[1]) ? links : null;
            if (looked % 50 === 0) writeOutputs(cache, o.cache, o.outDir);
        }
    } catch (e) {
        if (!(e instanceof Relations.LookupUnavailable)) throw e;
        console.log(e.message);
    }
    const n = writeOutputs(cache, o.cache, o.outDir);
    console.log(`looked up ${looked}; ${n} artists with links; ${Object.keys(cache).length} checked`);
    return 0;
}

module.exports = { pickArtist, extractLinks, safeHttps, searchUrl, detailUrl };
if (require.main === module) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(e); process.exitCode = 1; });
