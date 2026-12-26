#!/usr/bin/env node
// scripts/build-show-stats.js
//
// Precomputes the leaderboards behind show-stats.html (one stats page per
// KMHD show, like headnod-stats.html) into show-stats/<slug>.json.
//
// Two steps:
//   1. plays/YYYY-MM-DD.json: a compact copy of each day's KMHD playlist
//      (air time, artist, title, album, KMHD's release year). A finished
//      day never changes, so each day is fetched from KMHD once; only days
//      with no file yet, and the last two days, are fetched again. After
//      the first run that's about two KMHD requests a day. plays/ is a
//      build cache and is not deployed.
//   2. show-stats/<slug>.json for every show in shows-schedule.js: each
//      day's plays are filtered to the show's slot(s) for that weekday
//      (PlaylistUtils.trackInSlot) and tallied. Genre and release year
//      come from enrich/ (no iTunes calls here).
//
// Usage:
//   node scripts/build-show-stats.js                # last 730 days
//   node scripts/build-show-stats.js --days 60      # shorter window
//   node scripts/build-show-stats.js --from 2015-01-01 --to 2015-12-31   # also fetch any missing days in that range
//   node scripts/build-show-stats.js --concurrency 2 --delay-ms 1000   # gentler on KMHD for big backfills
//   node scripts/build-show-stats.js --stop-on-error   # stop requesting at the first KMHD error
//   node scripts/build-show-stats.js --dry-run      # fetch + report, write nothing
//   node scripts/build-show-stats.js --max-fetches 200   # cap KMHD requests this run
//
// No dependencies; Node 18+ (global fetch).

'use strict';

const fs = require('fs');
const path = require('path');
const PlaylistUtils = require('../playlist-utils.js');
const KmhdShows = require('../shows-schedule.js');
const buildEnrich = require('./build-enrich.js');

const ROOT = path.resolve(__dirname, '..');
const PLAYS_DIR = path.join(ROOT, 'plays');
const OUT_DIR = path.join(ROOT, 'show-stats');
const ENRICH_DIR = buildEnrich.ENRICH_DIR;

// Per-show stats start here: shows-schedule.js only knows today's lineup,
// so older days can't be cut to a show's slot. (plays/ and the station-wide
// stats can reach back further.)
const STATS_START = '2025-01-01';

const DEFAULTS = { from: null, to: null, days: 730, concurrency: 4, delayMs: 0, stopOnError: false, maxFetches: 1000, dryRun: false };
const TOP_ARTISTS = 100, TOP_TRACKS = 200, TOP_ALBUMS = 100;

const PLAYS_NOTE = 'Built by scripts/build-show-stats.js: one day of KMHD\'s playlist, compact. Each play is [HH:MM Pacific, artist, title, album, KMHD release year or null]. Build cache for show-stats/, not deployed. Do not edit by hand.';
const STATS_NOTE = 'Built by scripts/build-show-stats.js from plays/ and enrich/. Do not edit by hand.';

// ---------------- plays/ day files ----------------

// KMHD item -> [HH:MM, artist, title, album, year|null], or null for items
// with no usable air time.
function compactPlay(item) {
    const local = (item && item.start && item.start.local) || (item && item._start_time);
    const m = local ? String(local).match(/T(\d{2}:\d{2})/) : null;
    if (!m) return null;
    const { title, artist, album } = PlaylistUtils.mapItemFields(item);
    return [m[1], artist, title, album, PlaylistUtils.trackYear(item) || null];
}

function compactDay(date, items) {
    const plays = (items || []).map(compactPlay).filter(Boolean);
    plays.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return { note: PLAYS_NOTE, date, plays };
}

// One play per line, so a day's file diffs cleanly.
function serializeDay(day) {
    const lines = day.plays.map(p => '    ' + JSON.stringify(p));
    return `{\n  "note": ${JSON.stringify(day.note)},\n  "date": ${JSON.stringify(day.date)},\n  "plays": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

function readDay(dir, date) {
    try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, `${date}.json`), 'utf8'));
        return data && Array.isArray(data.plays) ? data : null;
    } catch (e) { return null; }
}

// Days from (today - days) through yesterday, Pacific, oldest first.
function windowDates(days, today) {
    const end = buildEnrich.addDays(today || buildEnrich.pacificToday(), -1);
    return buildEnrich.dateRange(buildEnrich.addDays(end, -(days - 1)), end).reverse();
}

// Which dates need a KMHD fetch: no file yet, or one of the newest two
// (KMHD can still be filling those in).
function datesToFetch(dates, haveFile) {
    const recent = new Set(dates.slice(-2));
    return dates.filter(d => recent.has(d) || !haveFile(d)).reverse();   // newest first
}

// ---------------- tallying one show ----------------

function weekdayOf(date) {
    return new Date(date + 'T12:00:00Z').getUTCDay();
}

function slotsByWeekday(show) {
    const by = new Map();
    show.slots.forEach(s => {
        if (!by.has(s.weekday)) by.set(s.weekday, []);
        by.get(s.weekday).push(s);
    });
    return by;
}

function bump(map, key, make) {
    const rec = map.get(key) || make();
    rec.count++;
    map.set(key, rec);
    return rec;
}

// Apple Music artist (r) / album (c) id for a leaderboard entry: the id
// most of its plays matched on iTunes, so one odd compilation match
// doesn't win. Appended to the entry's array only when known.
function vote(rec, id) {
    if (id) rec.ids.set(id, (rec.ids.get(id) || 0) + 1);
}
function withId(arr, rec) {
    let best = null, n = 0;
    rec.ids.forEach((count, id) => { if (count > n) { best = id; n = count; } });
    return best ? arr.concat(best) : arr;
}

// ---------------- decade browser ----------------
// Tapping a decade bar on a stats page lists that decade's tracks. The
// lists live in a separate <...>/decades/<name>.json, fetched only on the
// first tap. Each decade keeps its DECADE_CAP most-played tracks.
const DECADE_CAP = 150;
const DECADES_NOTE = 'Built by scripts/build-show-stats.js / build-station-stats.js: each decade of release -> [decade, distinct tracks, [[title, artist, plays, year, t?, c?], ...most played first]]. Do not edit by hand.';

function addDecadeTrack(byDecade, decade, key, title, artist, year, info) {
    if (!byDecade.has(decade)) byDecade.set(decade, new Map());
    const m = byDecade.get(decade);
    const rec = m.get(key) || { title, artist, year, count: 0, t: null, c: null };
    rec.count++;
    if (!rec.t && info && info.t && info.c) { rec.t = info.t; rec.c = info.c; }
    m.set(key, rec);
}

function decadeFile(byDecade, cap) {
    const decades = Array.from(byDecade.keys()).sort((a, b) => a - b).map(d => {
        const list = Array.from(byDecade.get(d).values())
            .sort((a, b) => b.count - a.count || a.year - b.year || a.title.localeCompare(b.title))
            .slice(0, cap || DECADE_CAP)
            .map(r => (r.t ? [r.title, r.artist, r.count, r.year, r.t, r.c] : [r.title, r.artist, r.count, r.year]));
        return [d, byDecade.get(d).size, list];
    });
    return { note: DECADES_NOTE, decades };
}

// days: [{date, plays}] (plays/ format). known: Map from enrichKey to a
// compact enrich entry (buildEnrich.loadKnown).
// extras (optional) gets .decadeTracks, the decade browser file.
function computeShowStats(show, days, known, extras) {
    const slots = slotsByWeekday(show);
    const byDecade = new Map();
    const artists = new Map(), tracks = new Map(), albums = new Map();
    const genres = new Map(), decades = new Map();
    let total = 0, genreKnown = 0, yearKnown = 0;
    const airDates = [];

    days.forEach(day => {
        // A slot's optional `since` (shows-schedule.js) drops days before
        // the show is known to have been in it.
        const daySlots = (slots.get(weekdayOf(day.date)) || []).filter(s => !s.since || day.date >= s.since);
        if (!daySlots.length) return;
        let any = false;
        day.plays.forEach(([time, artist, title, album, kmhdYear]) => {
            const fake = { start: { local: `${day.date}T${time}:00` } };
            if (!daySlots.some(s => PlaylistUtils.trackInSlot(fake, s))) return;
            if (PlaylistUtils.isStationLegalId(title)) return;
            any = true;
            total++;
            const info = known.get(PlaylistUtils.enrichKey({ artist, title })) || null;
            const normArtist = PlaylistUtils.normalizeArtistKey(artist);
            if (normArtist) {
                vote(bump(artists, normArtist, () => ({ label: artist, count: 0, ids: new Map() })), info && info.r);
                if (title) {
                    const rec = bump(tracks, normArtist + '|' + title.trim().toLowerCase(),
                        () => ({ title, artist, count: 0, t: null, c: null }));
                    if (!rec.t && info && info.t && info.c) { rec.t = info.t; rec.c = info.c; }
                }
                if (album) vote(bump(albums, normArtist + '|' + album.trim().toLowerCase(), () => ({ album, artist, count: 0, ids: new Map() })), info && info.c);
            }
            const genre = info && info.g;
            if (genre) { genres.set(genre, (genres.get(genre) || 0) + 1); genreKnown++; }
            const year = Number(kmhdYear || (info && info.y)) || null;
            if (year) {
                const decade = Math.floor(year / 10) * 10;
                decades.set(decade, (decades.get(decade) || 0) + 1);
                yearKnown++;
                if (normArtist && title) {
                    addDecadeTrack(byDecade, decade, normArtist + '|' + title.trim().toLowerCase(), title, artist, year, info);
                }
            }
        });
        if (any) airDates.push(day.date);
    });

    if (extras) extras.decadeTracks = decadeFile(byDecade);
    const top = (map, n) => Array.from(map.values())
        .sort((a, b) => b.count - a.count || String(a.label || a.title || a.album).localeCompare(String(b.label || b.title || b.album)))
        .slice(0, n);
    return {
        note: STATS_NOTE,
        show: show.name,
        host: show.host || null,
        firstDate: airDates[0] || null,
        lastDate: airDates[airDates.length - 1] || null,
        airDates: airDates.length,
        total, genreKnown, yearKnown,
        artists: top(artists, TOP_ARTISTS).map(a => withId([a.label, a.count], a)),
        tracks: top(tracks, TOP_TRACKS).map(t => (t.t ? [t.title, t.artist, t.count, t.t, t.c] : [t.title, t.artist, t.count])),
        albums: top(albums, TOP_ALBUMS).map(a => withId([a.album, a.artist, a.count], a)),
        genres: Array.from(genres, ([g, n]) => [g, n]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
        decades: Array.from(decades, ([d, n]) => [d, n]).sort((a, b) => a[0] - b[0])
    };
}

function listPlayDates(dir) {
    try {
        return fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map(f => f.slice(0, 10)).sort();
    } catch (e) { return []; }
}

// ---------------- command line ----------------

function parseArgs(argv) {
    const opts = { ...DEFAULTS };
    const args = argv.slice();
    const num = (name, v) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 1) throw new Error(`${name} needs a positive number`);
        return n;
    };
    while (args.length) {
        const a = args.shift();
        switch (a) {
            case '--from': opts.from = args.shift(); break;
            case '--to': opts.to = args.shift(); break;
            case '--days': opts.days = num(a, args.shift()); break;
            case '--concurrency': opts.concurrency = num(a, args.shift()); break;
            case '--delay-ms': opts.delayMs = Math.max(0, Number(args.shift()) || 0); break;
            case '--stop-on-error': opts.stopOnError = true; break;
            case '--max-fetches': opts.maxFetches = num(a, args.shift()); break;
            case '--dry-run': opts.dryRun = true; break;
            case '--help': case '-h': opts.help = true; break;
            default: throw new Error(`Unknown option: ${a}`);
        }
    }
    return opts;
}

async function mapWithConcurrency(items, concurrency, fn) {
    let next = 0;
    async function worker() {
        while (next < items.length) { const i = next++; await fn(items[i], i); }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

async function main(argv) {
    let opts;
    try { opts = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
    if (opts.help) {
        console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1)
            .filter(l => l.startsWith('//')).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        return 0;
    }

    const windowDays = windowDates(opts.days).filter(d => d >= STATS_START);
    // --from/--to: extra days (history older than the window) to fetch if missing.
    let rangeDays = [];
    if (opts.from || opts.to) {
        if (!buildEnrich.isIsoDate(opts.from) || !buildEnrich.isIsoDate(opts.to) || opts.from > opts.to) {
            console.error('--from and --to need YYYY-MM-DD dates, from <= to'); return 2;
        }
        rangeDays = buildEnrich.dateRange(opts.from, opts.to);
    }
    const have = d => fs.existsSync(path.join(PLAYS_DIR, `${d}.json`));
    const dates = windowDays;
    const fetchList = datesToFetch(dates, have).concat(rangeDays.filter(d => !have(d)).reverse())
        .filter((d, i, a) => a.indexOf(d) === i)
        .slice(0, opts.maxFetches);
    console.log(`${dates.length} day(s) in window, ${fetchList.length} to fetch from KMHD`);

    if (!opts.dryRun) fs.mkdirSync(PLAYS_DIR, { recursive: true });
    const fetched = new Map();
    let failed = 0;
    let sawError = false;
    await mapWithConcurrency(fetchList, opts.concurrency, async date => {
        if (opts.stopOnError && sawError) return;   // first error (403/429/timeout/...) ends the run
        const items = await buildEnrich.fetchPlaylist(date, { log: m => { console.log(m); sawError = true; } });
        if (opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs));   // pause after each request to go easy on KMHD
        if (!items) { failed++; return; }
        const day = compactDay(date, items);
        if (day.plays.length === 0 && readDay(PLAYS_DIR, date)) return;   // keep what we had
        fetched.set(date, day);
        if (!opts.dryRun) fs.writeFileSync(path.join(PLAYS_DIR, `${date}.json`), serializeDay(day));
    });
    if (opts.stopOnError && sawError) console.log('Stopped at the first KMHD error; the remaining days were not requested.');
    console.log(`fetched ${fetched.size}, failed ${failed}`);

    // Every day on disk (plus anything just fetched) from STATS_START on.
    const allDates = Array.from(new Set(listPlayDates(PLAYS_DIR).concat(Array.from(fetched.keys()), dates)))
        .filter(d => d >= STATS_START).sort();
    const days = allDates.map(d => fetched.get(d) || readDay(PLAYS_DIR, d)).filter(Boolean);
    const known = buildEnrich.loadKnown(ENRICH_DIR);
    if (!opts.dryRun) fs.mkdirSync(OUT_DIR, { recursive: true });
    // Year pages use every day in plays/, so a year stays put after it
    // slides out of the rolling window above.
    const allDays = listPlayDates(PLAYS_DIR).filter(d => d >= STATS_START).map(d => readDay(PLAYS_DIR, d)).filter(Boolean);
    const byYear = new Map();
    allDays.forEach(day => {
        const y = day.date.slice(0, 4);
        if (!byYear.has(y)) byYear.set(y, []);
        byYear.get(y).push(day);
    });
    KmhdShows.uniqueShows().forEach(show => {
        const slug = KmhdShows.showSlug(show.name);
        const extras = {};
        const stats = computeShowStats(show, days, known, extras);
        const yearOut = [];
        byYear.forEach((yearDays, year) => {
            const yExtras = {};
            const ys = computeShowStats(show, yearDays, known, yExtras);
            if (ys.total) yearOut.push({ year, ys, decades: yExtras.decadeTracks });
        });
        const years = yearOut.map(y => y.year).sort();
        yearOut.forEach(({ year, ys, decades }) => {
            ys.years = years;
            if (opts.dryRun) return;
            const dir = path.join(OUT_DIR, 'years', year);
            fs.mkdirSync(path.join(dir, 'decades'), { recursive: true });
            fs.writeFileSync(path.join(dir, `${slug}.json`), JSON.stringify(ys) + '\n');
            fs.writeFileSync(path.join(dir, 'decades', `${slug}.json`), JSON.stringify(decades) + '\n');
        });
        stats.years = years;
        console.log(`${show.name}: ${stats.total} plays over ${stats.airDates} day(s); years ${stats.years.join(', ') || 'none'}`);
        if (!opts.dryRun) {
            fs.writeFileSync(path.join(OUT_DIR, `${slug}.json`), JSON.stringify(stats) + '\n');
            fs.mkdirSync(path.join(OUT_DIR, 'decades'), { recursive: true });
            fs.writeFileSync(path.join(OUT_DIR, 'decades', `${slug}.json`), JSON.stringify(extras.decadeTracks) + '\n');
        }
    });
    return failed > 0 && fetched.size === 0 && fetchList.length > 0 ? 1 : 0;
}

module.exports = { STATS_START, vote, withId, addDecadeTrack, decadeFile, compactPlay, compactDay, serializeDay, windowDates, datesToFetch, computeShowStats, parseArgs, weekdayOf };

if (require.main === module) {
    main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
        console.error(e && e.stack || e);
        process.exitCode = 1;
    });
}
