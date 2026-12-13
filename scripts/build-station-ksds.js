#!/usr/bin/env node
// scripts/build-station-ksds.js
//
// PRIVATE TEST, not deployed: can the KMHD playlist treatment (exact Apple
// Music links + album art) work for a second station? KSDS Jazz 88.3 (San
// Diego) publishes a public RSS feed of its last 100 tracks, powered by
// Live Radio Log: https://www.jazz88.org/rss/playlist/
//
// Each <item><title> packs everything into one string:
//   "12/12/2026 4:36:00 PM-The Stolen Moment-Oliver Nelson - Blues And The Abstract Truth"
//    <air time>          -<track>          -<artist>     - <album>
// Track and artist are joined by a bare "-", so a hyphen inside either one
// is ambiguous. We try each split point (last hyphen first, since track
// titles carry hyphens more often than artist names) and keep the first
// one iTunes recognises.
//
// Writes stations/ksds/latest.json. Reuses earlier lookups from that file,
// so reruns only look up tracks not seen before. Nothing here touches the
// KMHD pages or the deploy list.
//
// Usage: node scripts/build-station-ksds.js [--out stations/ksds/latest.json] [--interval-ms 3500]

'use strict';
const fs = require('fs');
const path = require('path');
const { makeThrottledLookup, LookupUnavailable } = require('./build-enrich.js');

const FEED = 'https://www.jazz88.org/rss/playlist/';
const DEFAULT_OUT = path.join(__dirname, '..', 'stations', 'ksds', 'latest.json');

function decodeXml(s) {
    return String(s || '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
        .trim();
}

const TIME_PREFIX = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):\d{2} ([AP]M)-/;

// "12/12/2026 4:36:00 PM-Track-Artist - Album" -> parsed parts, or null.
// `splits` lists every {title, artist} reading of the "Track-Artist" part,
// most likely first.
function parseTitle(raw) {
    const s = decodeXml(raw);
    const m = s.match(TIME_PREFIX);
    if (!m) return null;
    let hour = +m[4] % 12;
    if (m[6] === 'PM') hour += 12;
    const local = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}T${String(hour).padStart(2, '0')}:${m[5]}`;
    let rest = s.slice(m[0].length);
    let album = '';
    const albumSep = rest.lastIndexOf(' - ');
    if (albumSep > 0) {
        album = rest.slice(albumSep + 3).trim();
        rest = rest.slice(0, albumSep);
    }
    const splits = [];
    for (let i = rest.length - 1; i > 0; i--) {
        if (rest[i] !== '-') continue;
        const title = rest.slice(0, i).trim();
        const artist = rest.slice(i + 1).trim().replace(/~/g, ' & ');
        if (title && artist) splits.push({ title, artist });
    }
    if (!splits.length) return null;
    return { local, album, ...splits[0], splits };
}

function parseFeed(xml) {
    return String(xml).split('<item>').slice(1).map(chunk => {
        const title = (chunk.match(/<title>([\s\S]*?)<\/title>/) || [])[1];
        const parsed = parseTitle(title);
        if (!parsed) return null;
        const img = (chunk.match(/<img src="([^"]*)"/) || [])[1] || '';
        parsed.stationArt = /\/s\/\d+\.jpg$/.test(img) ? img : null; // "/s/.jpg" means none
        return parsed;
    }).filter(Boolean);
}

function keyOf(t) {
    return `${t.artist}|${t.title}`.toLowerCase();
}

function loadKnown(file) {
    const known = new Map();
    try {
        const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const t of prev.tracks || []) {
            if (t.rawKey && 'apple' in t) known.set(t.rawKey, { title: t.title, artist: t.artist, apple: t.apple });
        }
    } catch (e) { /* first run */ }
    return known;
}

async function main(argv) {
    const args = { out: DEFAULT_OUT, intervalMs: 3500 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--out') args.out = argv[++i];
        else if (argv[i] === '--interval-ms') args.intervalMs = +argv[++i];
    }
    const res = await fetch(FEED, { headers: { 'User-Agent': 'kmhd-playlist-test (private prototype)' } });
    if (!res.ok) throw new Error(`KSDS feed answered ${res.status}`);
    const items = parseFeed(await res.text());
    console.log(`KSDS feed: ${items.length} tracks`);

    const known = loadKnown(args.out);
    const lookup = makeThrottledLookup({ intervalMs: args.intervalMs, log: console.log });
    const stats = { known: 0, matched: 0, unmatched: 0 };
    const tracks = [];
    for (const item of items) {
        const rawKey = item.splits.map(keyOf).join('/');
        let hit = known.get(rawKey);
        if (hit) stats.known++;
        else {
            hit = { title: item.title, artist: item.artist, apple: null };
            try {
                for (const cand of item.splits.slice(0, 3)) {
                    const r = await lookup(cand);
                    if (r.entry) { hit = { ...cand, apple: r.entry }; break; }
                }
            } catch (e) {
                if (!(e instanceof LookupUnavailable)) throw e;
                console.log(e.message);
                break;
            }
            known.set(rawKey, hit);
            if (hit.apple) stats.matched++; else stats.unmatched++;
        }
        tracks.push({ local: item.local, title: hit.title, artist: hit.artist, album: item.album, stationArt: item.stationArt, rawKey, apple: hit.apple });
    }
    const out = { station: 'KSDS Jazz 88.3 San Diego', source: FEED, note: 'Private test, not published.', count: tracks.length, tracks };
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(out, null, 1) + '\n');
    console.log(`wrote ${args.out}:`, stats);
    return 0;
}

module.exports = { parseTitle, parseFeed, decodeXml };

if (require.main === module) {
    main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(e && e.stack || e); process.exitCode = 1; });
}
