#!/usr/bin/env node
// scripts/build-station-stats.js
//
// Precomputes station-stats.html: KMHD-wide leaderboards for every year
// and every month, from the day files build-show-stats.js keeps in plays/
// (so no KMHD or iTunes calls of its own; run it right after that script).
// Genre and release year come from enrich/, like the show pages.
//
// Writes station-stats/<YYYY>.json and station-stats/<YYYY-MM>.json, plus
// station-stats/index.json (every period with its play count and date
// range, newest first) for the page's period picker. Every file in plays/
// counts, not just the last 730 days, so older periods stay put.
//
// Usage:
//   node scripts/build-station-stats.js            # write station-stats/
//   node scripts/build-station-stats.js --dry-run  # report only
//
// No dependencies.

'use strict';

const fs = require('fs');
const path = require('path');
const PlaylistUtils = require('../playlist-utils.js');
const buildEnrich = require('./build-enrich.js');
const { vote, withId, addDecadeTrack, decadeFile } = require('./build-show-stats.js');

const ROOT = path.resolve(__dirname, '..');
// Station-wide stats use every day in plays/ from here (KMHD's archive begins in December 2013).
const STATS_START = '2013-01-01';
const PLAYS_DIR = path.join(ROOT, 'plays');
const OUT_DIR = path.join(ROOT, 'station-stats');
const TOP_ARTISTS = 100, TOP_TRACKS = 200, TOP_ALBUMS = 100;
const NOTE = 'Built by scripts/build-station-stats.js from plays/ and enrich/. Do not edit by hand.';

// KMHD sometimes wraps a name containing a comma in literal quotes
// ("Earth, Wind & Fire"); show it without them.
function cleanName(s) {
    const t = String(s || '').trim();
    return /^".*"$/.test(t) ? t.slice(1, -1).trim() : t;
}

function readAllDays(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) >= STATS_START).sort().map(f => {
        try {
            const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
            return data && Array.isArray(data.plays) ? { date: f.slice(0, 10), plays: data.plays } : null;
        } catch (e) { return null; }
    }).filter(Boolean);
}

function bump(map, key, make) {
    const rec = map.get(key) || make();
    rec.count++;
    map.set(key, rec);
    return rec;
}

// days: [{date, plays}] in date order, all inside one period. seriesKey
// buckets the "plays over time" chart: by month for a year, by day for a
// month. known: Map enrichKey -> compact enrich entry.
function computePeriodStats(period, days, known, seriesKey, extras) {
    const byDecade = new Map();
    const artists = new Map(), tracks = new Map(), albums = new Map();
    const genres = new Map(), decades = new Map(), series = new Map();
    let total = 0, genreKnown = 0, yearKnown = 0;
    const dates = [];

    days.forEach(day => {
        let any = false;
        day.plays.forEach(([, rawArtist, rawTitle, rawAlbum, kmhdYear]) => {
            if (PlaylistUtils.isStationLegalId(rawTitle)) return;
            const artist = cleanName(rawArtist), title = cleanName(rawTitle), album = cleanName(rawAlbum);
            if (!artist && !title) return;
            any = true;
            total++;
            const bucket = seriesKey(day.date);
            series.set(bucket, (series.get(bucket) || 0) + 1);
            const info = known.get(PlaylistUtils.enrichKey({ artist: rawArtist, title: rawTitle }))
                || known.get(PlaylistUtils.enrichKey({ artist, title })) || null;
            const a = PlaylistUtils.normalizeArtistKey(artist);
            if (a) {
                vote(bump(artists, a, () => ({ label: artist, count: 0, ids: new Map() })), info && info.r);
                if (title) {
                    const rec = bump(tracks, a + '|' + title.toLowerCase(),
                        () => ({ title, artist, count: 0, t: null, c: null }));
                    if (!rec.t && info && info.t && info.c) { rec.t = info.t; rec.c = info.c; }
                }
                if (album) vote(bump(albums, a + '|' + album.toLowerCase(), () => ({ album, artist, count: 0, ids: new Map() })), info && info.c);
            }
            const genre = info && info.g;
            if (genre) { genres.set(genre, (genres.get(genre) || 0) + 1); genreKnown++; }
            const year = Number(kmhdYear || (info && info.y)) || null;
            if (year) {
                const decade = Math.floor(year / 10) * 10;
                decades.set(decade, (decades.get(decade) || 0) + 1);
                yearKnown++;
                if (a && title) addDecadeTrack(byDecade, decade, a + '|' + title.toLowerCase(), title, artist, year, info);
            }
        });
        if (any) dates.push(day.date);
    });

    if (extras) extras.decadeTracks = decadeFile(byDecade);
    const top = (map, n) => Array.from(map.values())
        .sort((x, y) => y.count - x.count || String(x.label || x.title || x.album).localeCompare(String(y.label || y.title || y.album)))
        .slice(0, n);
    return {
        note: NOTE,
        period,
        firstDate: dates[0] || null,
        lastDate: dates[dates.length - 1] || null,
        days: dates.length,
        total, genreKnown, yearKnown,
        uniqueArtists: artists.size,
        uniqueTracks: tracks.size,
        uniqueAlbums: albums.size,
        // Artists played exactly once this period: a rough
        // "how deep does the station dig" number.
        oneOffArtists: Array.from(artists.values()).filter(r => r.count === 1).length,
        series: Array.from(series).sort((x, y) => (x[0] < y[0] ? -1 : 1)),
        artists: top(artists, TOP_ARTISTS).map(r => withId([r.label, r.count], r)),
        tracks: top(tracks, TOP_TRACKS).map(r => (r.t ? [r.title, r.artist, r.count, r.t, r.c] : [r.title, r.artist, r.count])),
        albums: top(albums, TOP_ALBUMS).map(r => withId([r.album, r.artist, r.count], r)),
        genres: Array.from(genres).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])),
        decades: Array.from(decades).sort((x, y) => x[0] - y[0])
    };
}

// All periods present in days: years then months, each with its days.
function groupPeriods(days) {
    const groups = new Map();
    const add = (key, day) => { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(day); };
    days.forEach(day => { add('all', day); add(day.date.slice(0, 4), day); add(day.date.slice(0, 7), day); });
    return groups;
}

function buildAll(days, known) {
    const out = [];
    groupPeriods(days).forEach((periodDays, period) => {
        // 'all' = every day in plays/ (artists/tracks/albums counted once
        // across all years), charted by year; a year by month; a month by day.
        const isAll = period === 'all';
        const isYear = period.length === 4;
        const extras = {};
        const stats = computePeriodStats(period, periodDays, known,
            isAll ? d => d.slice(0, 4) : isYear ? d => d.slice(0, 7) : d => d, extras);
        if (isAll) {
            // Which years are in, and how complete: [year, days, first, last].
            const years = new Map();
            periodDays.forEach(d => {
                if (!d.plays.length) return;
                const y = d.date.slice(0, 4);
                const r = years.get(y) || [y, 0, d.date, d.date];
                r[1]++; r[3] = d.date; years.set(y, r);
            });
            stats.years = Array.from(years.values());
        }
        if (stats.total) out.push(Object.defineProperty(stats, 'decadeTracks', { value: extras.decadeTracks, enumerable: false }));
    });
    out.sort((x, y) => (x.period.length - y.period.length) || (x.period < y.period ? 1 : -1));
    const index = {
        note: NOTE,
        periods: out.map(s => [s.period, s.total, s.firstDate, s.lastDate, s.days])
    };
    return { stats: out, index };
}

function main(argv) {
    const dryRun = argv.includes('--dry-run');
    const days = readAllDays(PLAYS_DIR);
    const known = buildEnrich.loadKnown(buildEnrich.ENRICH_DIR);
    const { stats, index } = buildAll(days, known);
    if (!dryRun) fs.mkdirSync(OUT_DIR, { recursive: true });
    stats.forEach(s => {
        console.log(`${s.period}: ${s.total} plays, ${s.uniqueArtists} artists, ${s.days} day(s)`);
        if (dryRun) return;
        fs.writeFileSync(path.join(OUT_DIR, `${s.period}.json`), JSON.stringify(s) + '\n');
        fs.mkdirSync(path.join(OUT_DIR, 'decades'), { recursive: true });
        fs.writeFileSync(path.join(OUT_DIR, 'decades', `${s.period}.json`), JSON.stringify(s.decadeTracks) + '\n');
    });
    if (!dryRun) fs.writeFileSync(path.join(OUT_DIR, 'index.json'), JSON.stringify(index) + '\n');
    return 0;
}

module.exports = { cleanName, computePeriodStats, groupPeriods, buildAll };

if (require.main === module) {
    try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
        console.error(e && e.stack || e);
        process.exitCode = 1;
    }
}
