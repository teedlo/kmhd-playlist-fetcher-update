#!/usr/bin/env node
// scripts/build-relations.js
//
// Precomputes "samples", "sampled by" and "other versions" (cover/alternate
// recording) links for every unique track in headnod-tracks.json AND every
// track KMHD has played on any day in enrich/ (the daily playlist), using
// MusicBrainz — the only free, no-auth, publish-friendly (CC0 core data)
// source found for this. WhoSampled has no public API and forbids scraping
// (and Spotify acquired it in Nov 2025); SecondHandSongs' free tier is
// "private use" only and would need written authorization to publish.
// Coverage is real but uneven — MusicBrainz's community documents different
// music than WhoSampled's, so expect gaps especially on deep-cut samples.
//
// Reruns are cheap: a track already present in relations.json (even with
// every list empty, meaning "checked, nothing found") is never looked up
// again — the same "known" precedent build-enrich.js uses for iTunes.
//
// Order of work: Headnod tracks first (most-played first), then daily
// playlist tracks from enrich/, newest day first, so whatever aired
// recently gets its samples chip before the deep backlog does.
//
// Album names: every related song the pages show (samples, sampled in, and
// the first LITE_MAX_VERSIONS other versions) gets one more MusicBrainz call
// for the album it first came out on (pickAlbum: earliest official album,
// EP or single, skipping compilations, live, remix and DJ-mix releases), so
// its Vinyl/CD links can search "artist album". Cached by recording mbid in
// albums.json (null = looked up, nothing usable), never looked up twice.
// Order: new Headnod tracks, then albums for every related song already
// known, then daily-playlist tracks (each followed by its own albums).
//
// Exact Apple Music links: a music.apple.com *search* URL can hang the
// Apple Music desktop app (it opens the app, shows a black window, and
// needs a restart), so every related song gets its own track link instead.
// First from enrich/ (any song KMHD itself has played), otherwise one
// iTunes Search call (same query as build-enrich.js, one per 3.5 s, run
// alongside the MusicBrainz work since it's a different host). Cached in
// itunes-refs.json by track key: {t, c} ids, or null = no match. The panel
// shows no Apple Music chip for a song with no exact link.
//
// Every run also writes the relations/ directory, which is what the pages
// load (relations.json is the full build cache and is not served):
//   relations/index.json  every track with at least one relation, mapped to
//                         its counts [samples, sampledBy, otherVersions].
//                         Small, loaded once per page, decides which rows
//                         get a Samples chip.
//   relations/NN.json     the details (liteEntry) for the tracks whose
//                         PlaylistUtils.relationsShard(key) is NN, fetched
//                         only when someone opens a panel.
//
// Usage:
//   node scripts/build-relations.js                       # every unresolved track (Headnod + enrich/)
//   node scripts/build-relations.js --max-lookups 200      # spend at most 200 MusicBrainz calls this run
//   node scripts/build-relations.js --source headnod-tracks.json --out relations.json
//   node scripts/build-relations.js --dry-run
//
// Options:
//   --max-lookups N     stop after N MusicBrainz calls this run (a call is
//                        spent per API request, not per track — a track with
//                        a cover-work relation costs 3 calls, one with no
//                        confident match costs 1). Whatever's left unresolved
//                        is simply absent from the file for a later run.
//   --interval-ms N     minimum gap between MusicBrainz calls (default 1100:
//                        their documented per-IP limit is ~1/s)
//   --time-budget-ms N  stop after N ms of wall-clock time this run, same as
//                        running out of --max-lookups. Set this comfortably
//                        below any CI job timeout: relations.json is only
//                        written per-track WHILE the process is running —
//                        if the job itself gets killed by an external
//                        timeout instead of this script returning on its
//                        own, the workflow's commit step never runs at all
//                        and every checkpoint since the last commit is lost
//                        with it. This is what actually happened on this
//                        script's first scheduled run.
//   --source PATH       track source file (default headnod-tracks.json)
//   --enrich-dir PATH   per-day enrich/ directory to also cover (default
//                        enrich/); pass --no-enrich to skip it
//   --out PATH          output file (default relations.json)
//   --lite-dir PATH     page-facing output directory (default relations/)
//   --albums PATH       album-name cache (default albums.json)
//   --itunes-refs PATH  exact Apple Music link cache (default itunes-refs.json)
//   --itunes-max N      at most N iTunes calls this run (default: until the
//                        time budget runs out)
//   --itunes-interval-ms N  gap between iTunes calls (default 3500; iTunes
//                        answers 403 for minutes after a burst)
//   --no-itunes         skip iTunes lookups this run
//   --dry-run           build and report, but write nothing
//
// No dependencies; Node 18+ (global fetch). Run from anywhere: paths are
// resolved relative to this file.
//
// Failure policy: same as build-enrich.js — a MusicBrainz 503/429/5xx is
// retried with exponential backoff; if it keeps failing, the run stops
// looking things up, writes what it has, and exits 0 with a warning. Only a
// confirmed "no confident match" or "confirmed no relations" is recorded;
// anything unresolved this run is left out of the file rather than guessed.

'use strict';

const fs = require('fs');
const path = require('path');
const PlaylistUtils = require('../playlist-utils.js');
const Enrich = require('./build-enrich.js');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SOURCE = path.join(ROOT, 'headnod-tracks.json');
const DEFAULT_OUT = path.join(ROOT, 'relations.json');
const DEFAULT_ENRICH_DIR = path.join(ROOT, 'enrich');
const DEFAULT_PLAYS_DIR = path.join(ROOT, 'plays');
const DEFAULT_ALBUMS = path.join(ROOT, 'albums.json');
const DEFAULT_ITUNES_REFS = path.join(ROOT, 'itunes-refs.json');
const DEFAULT_LITE_DIR = path.join(ROOT, 'relations');
// "Other versions" kept per track in the relations/ shards. A standard can
// have hundreds (985 for one), and the page only lists a handful anyway.
const LITE_MAX_VERSIONS = 12;

const MB_RECORDING = 'https://musicbrainz.org/ws/2/recording';
const MB_WORK = 'https://musicbrainz.org/ws/2/work';
const USER_AGENT = 'kmhd-playlist-fetcher-update/1.0 (pge@teedlo.com)';

const NOTE = 'Built by scripts/build-relations.js from MusicBrainz (https://musicbrainz.org, CC0 core data): for every unique Headnod track, what it samples, what samples it, and other recordings of the same underlying work (a heuristic "cover versions" cluster, not authoritative). Keyed "artist|title" (lowercased), same as enrich/. mbid: null means no confident MusicBrainz match was found. Coverage is uneven — MusicBrainz is community-curated and does not specialize in samples the way WhoSampled does. Do not edit by hand; rerun the script instead.';

const DEFAULTS = {
    intervalMs: 1100,
    maxLookups: Infinity,
    timeBudgetMs: Infinity,
    maxAttempts: 6,
    backoffMs: 3000,
    maxExhausted: 5,          // give-ups in a row before the run stops looking things up
    cooldownMs: 180000,       // pause after one give-up (MusicBrainz 503s come in waves)
    fetchTimeoutMs: 20000,
    matchScoreThreshold: 90,
    dryRun: false
};

// ---------------- command line ----------------

function parseArgs(argv) {
    const opts = { ...DEFAULTS };
    const args = argv.slice();
    const num = (flag) => {
        const v = Number(args.shift());
        if (!Number.isFinite(v)) throw new Error(`${flag} needs a number`);
        return v;
    };
    while (args.length) {
        const a = args.shift();
        switch (a) {
            case '--max-lookups': opts.maxLookups = num(a); break;
            case '--interval-ms': opts.intervalMs = num(a); break;
            case '--time-budget-ms': opts.timeBudgetMs = num(a); break;
            case '--source': opts.source = args.shift(); break;
            case '--out': opts.out = args.shift(); break;
            case '--lite-dir': opts.liteDir = args.shift(); break;
            case '--enrich-dir': opts.enrichDir = args.shift(); break;
            case '--no-enrich': opts.noEnrich = true; break;
            case '--albums': opts.albums = args.shift(); break;
            case '--itunes-refs': opts.itunesRefs = args.shift(); break;
            case '--itunes-max': opts.itunesMax = num(a); break;
            case '--itunes-interval-ms': opts.itunesIntervalMs = num(a); break;
            case '--no-itunes': opts.noItunes = true; break;
            case '--dry-run': opts.dryRun = true; break;
            case '--help': case '-h': opts.help = true; break;
            default: throw new Error(`Unknown option: ${a}`);
        }
    }
    return opts;
}

function usage() {
    return fs.readFileSync(__filename, 'utf8').split('\n')
        .slice(1).filter(l => l.startsWith('//')).map(l => l.replace(/^\/\/ ?/, ''))
        .join('\n');
}

// ---------------- track keys ----------------

// The unique "artist|title" keys in headnod-tracks.json's track list, each
// with the {artist, title} the lookup should use (first occurrence wins)
// and playCount (how many times it's been played — headnod-tracks.json's
// track list has one entry per play, not per unique track). Station legal
// IDs and blank title/artist entries can't be usefully looked up and are
// skipped, same as build-enrich.js's playlistKeys.
function relationKeys(tracks) {
    const keys = new Map();
    (Array.isArray(tracks) ? tracks : []).forEach(item => {
        const meta = PlaylistUtils.mapItemFields(item);
        if (!meta.title || !meta.artist) return;
        if (PlaylistUtils.isStationLegalId(meta.title)) return;
        const key = PlaylistUtils.enrichKey(meta);
        if (keys.has(key)) { keys.get(key).playCount++; return; }
        keys.set(key, { artist: meta.artist, title: meta.title, playCount: 1 });
    });
    return keys;
}

// The unique keys of every enrich/YYYY-MM-DD.json in dir, newest day first,
// each as {artist, title} split back out of its "artist|title" key. Keys
// are lowercased, which is fine: MusicBrainz search is case-insensitive and
// pickBestMatch compares lowercased artists anyway. A key with more than one
// "|" is ambiguous (which pipe splits artist from title?), so it's skipped.
function enrichKeys(dir) {
    const keys = new Map();
    let files;
    try {
        files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
    } catch (e) {
        return keys;
    }
    for (const f of files) {
        let data;
        try {
            data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        } catch (e) {
            continue;
        }
        Object.keys((data && data.tracks) || {}).forEach(key => {
            if (keys.has(key)) return;
            const parts = key.split('|');
            if (parts.length !== 2 || !parts[0] || !parts[1]) return;
            if (PlaylistUtils.isStationLegalId(parts[1])) return;
            keys.set(key, { artist: parts[0], title: parts[1] });
        });
    }
    return keys;
}

// Same, from plays/YYYY-MM-DD.json (KMHD's raw daily playlists, which exist
// for days with no enrich/ file yet, e.g. backfilled history). Each play is
// [HH:MM, artist, title, album, year]. Keys already in `keys` are kept.
function playsKeys(dir, keys) {
    const out = keys || new Map();
    let files;
    try {
        files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
    } catch (e) {
        return out;
    }
    for (const f of files) {
        let data;
        try { data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
        ((data && data.plays) || []).forEach(p => {
            const artist = p[1], title = p[2];
            if (!artist || !title || PlaylistUtils.isStationLegalId(title)) return;
            const key = PlaylistUtils.enrichKey({ artist, title });
            if (out.has(key)) return;
            const parts = key.split('|');
            if (parts.length !== 2 || !parts[0] || !parts[1]) return;
            out.set(key, { artist: parts[0], title: parts[1] });
        });
    }
    return out;
}

// ---------------- MusicBrainz ----------------

// Lucene special characters that would otherwise break a quoted phrase in
// an MB search query.
function luceneEscape(s) {
    return String(s).replace(/["\\]/g, '\\$&');
}

function mbSearchUrl(meta) {
    const query = `artist:"${luceneEscape(meta.artist)}" AND recording:"${luceneEscape(meta.title)}"`;
    return `${MB_RECORDING}?query=${encodeURIComponent(query)}&fmt=json&limit=5`;
}

function mbRecordingUrl(mbid) {
    return `${MB_RECORDING}/${encodeURIComponent(mbid)}?inc=recording-rels+work-rels+artist-credits&fmt=json`;
}

function mbRecordingReleasesUrl(mbid) {
    return `${MB_RECORDING}/${encodeURIComponent(mbid)}?inc=releases+release-groups&fmt=json`;
}

// The album a recording first came out on, from a recording lookup with
// inc=releases+release-groups, or null. Official releases only; release
// groups that are compilations, live, remixes, DJ mixes or soundtracks are
// skipped (a "Greatest Hits" title finds the wrong record on eBay). Albums
// and EPs beat singles; then earliest date wins (undated releases last).
const SKIP_SECONDARY = new Set(['Compilation', 'Live', 'Remix', 'DJ-mix', 'Mixtape/Street', 'Soundtrack']);
const PRIMARY_RANK = { Album: 0, EP: 1, Single: 2 };
function pickAlbum(data) {
    const releases = (data && Array.isArray(data.releases)) ? data.releases : [];
    const candidates = releases.filter(r => {
        if (!r || !r.title) return false;
        if (r.status && r.status !== 'Official') return false;
        const rg = r['release-group'] || {};
        if (!(rg['primary-type'] in PRIMARY_RANK)) return false;
        return !(rg['secondary-types'] || []).some(t => SKIP_SECONDARY.has(t));
    });
    if (!candidates.length) return null;
    const dateKey = r => r.date || '9999';
    candidates.sort((a, b) =>
        PRIMARY_RANK[a['release-group']['primary-type']] - PRIMARY_RANK[b['release-group']['primary-type']]
        || dateKey(a).localeCompare(dateKey(b)));
    return candidates[0].title;
}

// The related songs a page will show for one relations.json entry (same
// lists and cap as liteEntry), for album lookups.
function visibleRefs(entry) {
    if (!entry) return [];
    return [
        ...(entry.samples || []),
        ...(entry.sampledBy || []),
        ...(entry.otherVersions || []).slice(0, LITE_MAX_VERSIONS)
    ].filter(r => r && r.mbid);
}

function loadAlbums(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (data && data.albums && typeof data.albums === 'object') ? data.albums : {};
    } catch (e) {
        return {};
    }
}

// ---------------- Sample discovery page (samples.html) ----------------

// Per track key, from every enrich/ day file: the newest day it was played,
// how many days it was played on, and its newest non-null enrich entry
// (art, Apple ids, genre, year).
function enrichPlays(dir) {
    const plays = new Map();
    let files;
    try {
        files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
    } catch (e) {
        return plays;
    }
    for (const f of files) {
        let data;
        try { data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
        const date = f.slice(0, 10);
        for (const [key, entry] of Object.entries((data && data.tracks) || {})) {
            const p = plays.get(key);
            if (!p) { plays.set(key, { last: date, days: 1, entry: entry || null }); continue; }
            p.days++;
            if (!p.entry && entry) p.entry = entry;
        }
    }
    return plays;
}

// enrich/ keys are lowercase; a track we only know from there gets simple
// title case for display ("bob james" -> "Bob James"). Headnod tracks keep
// KMHD's own casing (names map).
function displayCase(s) {
    return String(s || '').replace(/(^|[\s(\[\/"-])([a-z])/g, (m, pre, c) => pre + c.toUpperCase());
}

// Every track that samples something or was sampled, newest-played first:
// what samples.html lists. Each: key, artist, title, album (Headnod only),
// e (compact enrich entry or null), last (YYYY-MM-DD), days (days played),
// s / b (sample / sampled-in counts), and up to 3 of each as
// "Title — Artist" previews for the card.
function buildDiscovery(tracks, names, plays) {
    const out = [];
    for (const [key, entry] of Object.entries(tracks)) {
        const s = (entry && entry.samples) || [];
        const b = (entry && entry.sampledBy) || [];
        if (!s.length && !b.length) continue;
        const name = names.get(key);
        const [kArtist, ...rest] = key.split('|');
        const p = plays.get(key) || {};
        const item = {
            key,
            artist: name ? name.artist : displayCase(kArtist),
            title: name ? name.title : displayCase(rest.join('|')),
            e: p.entry ? PlaylistUtils.compactEntry(p.entry) : null,
            last: p.last || null,
            days: p.days || 0,
            s: s.length,
            b: b.length,
            sp: s.slice(0, 3).map(r => `${r.title} — ${r.artist}`),
            bp: b.slice(0, 3).map(r => `${r.title} — ${r.artist}`)
        };
        if (name && name.album) item.album = name.album;
        out.push(item);
    }
    out.sort((x, y) => (y.last || '').localeCompare(x.last || '') || x.key.localeCompare(y.key));
    return out;
}

// Headline numbers and leaderboards for the top of samples.html. Uses the
// full relations.json lists (discovery.json only carries 3 previews each).
//   totals: tracks checked, matched on MusicBrainz, songs that sample,
//           songs that were sampled, sample links in all
//   samplers: artists who sampled songs KMHD played the most, each with
//             the discovery keys they sampled (so the page can filter)
function buildSampleStats(tracks, discovery) {
    const inDiscovery = new Set(discovery.map(i => i.key));
    const totals = { checked: 0, matched: 0, sample: 0, sampled: 0, links: 0 };
    const samplers = new Map();
    for (const [key, e] of Object.entries(tracks)) {
        totals.checked++;
        if (e && e.mbid) totals.matched++;
        const s = (e && e.samples) || [];
        const b = (e && e.sampledBy) || [];
        if (s.length) totals.sample++;
        if (b.length) totals.sampled++;
        totals.links += s.length + b.length;
        if (!inDiscovery.has(key)) continue;
        const seen = new Set();
        b.forEach(r => {
            const name = (r.artist || '').trim();
            const k = PlaylistUtils.normalizeArtistKey(name);
            if (!k || seen.has(k)) return;
            seen.add(k);
            if (!samplers.has(k)) samplers.set(k, { artist: name, keys: [] });
            samplers.get(k).keys.push(key);
        });
    }
    const top = [...samplers.values()]
        .sort((a, b) => b.keys.length - a.keys.length || a.artist.localeCompare(b.artist))
        .slice(0, 20);
    return { totals, samplers: top };
}

function writeSampleStatsFile(dir, stats) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'sample-stats.json');
    const body = JSON.stringify(stats) + '\n';
    let old = null;
    try { old = fs.readFileSync(file, 'utf8'); } catch (e) { /* new */ }
    if (old !== body) fs.writeFileSync(file, body);
}

function writeDiscoveryFile(dir, list) {
    fs.mkdirSync(dir, { recursive: true });
    const body = `[\n${list.map(i => JSON.stringify(i)).join(',\n')}\n]\n`;
    const file = path.join(dir, 'discovery.json');
    let old = null;
    try { old = fs.readFileSync(file, 'utf8'); } catch (e) { /* new */ }
    if (old !== body) fs.writeFileSync(file, body);
}

// ---------------- exact Apple Music links for related songs ----------------

function loadItunesRefs(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (data && data.tracks && typeof data.tracks === 'object') ? data.tracks : {};
    } catch (e) {
        return {};
    }
}

// {t, c} (Apple Music track and album ids) from any enrich/ or iTunes
// entry, verbose or compact, or null when it has no track link.
function appleIds(entry) {
    const c = PlaylistUtils.compactEntry(entry);
    return c && c.t && c.c ? { t: c.t, c: c.c } : null;
}

// Fills cache[key] from enrich/ for every wanted key KMHD has played with a
// known Apple Music match. Returns how many it filled.
function seedItunesRefsFromEnrich(dir, wanted, cache) {
    let filled = 0;
    let files;
    try {
        files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
    } catch (e) {
        return 0;
    }
    for (const f of files) {
        let data;
        try { data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
        for (const [key, entry] of Object.entries((data && data.tracks) || {})) {
            if (!wanted.has(key) || cache[key]) continue;
            const ids = entry ? appleIds(entry) : null;
            if (ids) { cache[key] = ids; filled++; }
        }
    }
    return filled;
}

const ITUNES_REFS_NOTE = 'Built by scripts/build-relations.js: exact Apple Music ids for songs shown in the Samples panel (t: track id, c: album id; link is music.apple.com/us/album/<slug>/<c>?i=<t>), from enrich/ or iTunes Search. null = no match. Keyed "artist|title" (lowercased). Do not edit by hand.';

function writeItunesRefsFile(file, cache) {
    const lines = Object.keys(cache).sort().map(k => `    ${JSON.stringify(k)}: ${JSON.stringify(cache[k])}`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `{\n  "note": ${JSON.stringify(ITUNES_REFS_NOTE)},\n  "tracks": {\n${lines.join(',\n')}\n  }\n}\n`);
    fs.renameSync(tmp, file);
}

const ALBUMS_NOTE = 'Built by scripts/build-relations.js from MusicBrainz (CC0): recording mbid -> the album it first came out on (pickAlbum), for songs shown in the Samples panel. null = looked up, nothing usable. Do not edit by hand.';

function writeAlbumsFile(file, albums) {
    const lines = Object.keys(albums).sort().map(k => `    ${JSON.stringify(k)}: ${JSON.stringify(albums[k])}`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `{\n  "note": ${JSON.stringify(ALBUMS_NOTE)},\n  "albums": {\n${lines.join(',\n')}\n  }\n}\n`);
    fs.renameSync(tmp, file);
}

function mbWorkUrl(workId) {
    return `${MB_WORK}/${encodeURIComponent(workId)}?inc=recording-rels+artist-credits&fmt=json`;
}

// MusicBrainz "artist-credit" arrays reconstruct into a display name via
// each credit's own name plus its trailing joinphrase (e.g. a solo artist's
// joinphrase is '', a collab's might be ' feat. ').
function creditName(credit) {
    if (!Array.isArray(credit) || !credit.length) return '';
    return credit.map(c => (c && c.name || '') + (c && c.joinphrase || '')).join('').trim();
}

// The best MusicBrainz recording match for {artist, title}, or null if
// nothing is confident enough to trust. Requires both a high search score
// and a genuinely matching artist name (MB search can rank a same-titled
// track by an unrelated artist highly when the title is distinctive).
function pickBestMatch(searchData, meta, threshold) {
    const recordings = (searchData && Array.isArray(searchData.recordings)) ? searchData.recordings : [];
    const wantArtist = PlaylistUtils.normalizeArtistKey(meta.artist);
    for (const r of recordings) {
        if ((r.score || 0) < threshold) continue;
        const gotArtist = PlaylistUtils.normalizeArtistKey(creditName(r['artist-credit']));
        if (!gotArtist) continue;
        if (gotArtist === wantArtist || gotArtist.includes(wantArtist) || wantArtist.includes(gotArtist)) return r;
    }
    return null;
}

// Splits a recording's relations into {samples, sampledBy, workId}.
// "samples material" + direction "forward": this recording samples the
// target -> Samples. Direction "backward": the target samples this
// recording -> Sampled in. The first work ("performance") relation found
// is kept as the work id for the "other versions" lookup; a recording with
// more than one (e.g. a medley) only ever surfaces the first here.
function parseRecordingRelations(data) {
    const relations = (data && Array.isArray(data.relations)) ? data.relations : [];
    const samples = [];
    const sampledBy = [];
    let workId = null;
    relations.forEach(rel => {
        if (rel.type === 'samples material' && rel['target-type'] === 'recording' && rel.recording) {
            const entry = { artist: creditName(rel.recording['artist-credit']), title: rel.recording.title, mbid: rel.recording.id };
            if (rel.direction === 'backward') sampledBy.push(entry);
            else samples.push(entry);
        } else if (!workId && rel['target-type'] === 'work' && rel.work) {
            workId = rel.work.id;
        }
    });
    return { samples, sampledBy, workId };
}

// Every other recording that performs the same work, excluding the track
// itself. This is the "other versions" cluster (covers, alternate takes,
// live versions, …) — a heuristic grouping by MusicBrainz's own Work
// entity, not an authoritative "is a cover of" judgment. MusicBrainz often
// holds several near-duplicate recording entries for what is, to a
// listener, the same version (different masters/releases of one take), so
// entries are deduped by artist+title, not by MBID, before returning.
function parseWorkRecordings(data, selfMbid) {
    const relations = (data && Array.isArray(data.relations)) ? data.relations : [];
    const out = [];
    const seen = new Set();
    relations.forEach(rel => {
        if (rel['target-type'] === 'recording' && rel.recording && rel.recording.id !== selfMbid) {
            const artist = creditName(rel.recording['artist-credit']);
            const title = rel.recording.title;
            const dedupeKey = PlaylistUtils.enrichKey({ artist, title });
            if (seen.has(dedupeKey)) return;
            seen.add(dedupeKey);
            out.push({ artist, title, mbid: rel.recording.id });
        }
    });
    return out;
}

class LookupUnavailable extends Error {}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Returns an async call(url) -> {data} | {skipped} that spaces calls out
// by intervalMs and retries transient failures (503/429/5xx) with
// exponential backoff, mirroring build-enrich.js's makeThrottledLookup.
// After maxAttempts failures on one call, every later call throws
// LookupUnavailable immediately: MusicBrainz is refusing us and the run
// should wind down rather than hammer it.
function makeThrottledCall(options) {
    const opts = { ...DEFAULTS, fetch: globalThis.fetch, log: () => {}, sleep, now: Date.now, userAgent: USER_AGENT, ...options };
    let nextAllowed = 0;
    let unavailable = false;
    const stats = { calls: 0, retries: 0 };

    async function attempt(url) {
        const res = await opts.fetch(url, {
            headers: { 'User-Agent': opts.userAgent, Accept: 'application/json' },
            signal: AbortSignal.timeout(opts.fetchTimeoutMs)
        });
        if (res.status === 503 || res.status === 429 || res.status >= 500) {
            throw new Error(`MusicBrainz responded ${res.status}`);
        }
        if (!res.ok) {
            return { skipped: `MusicBrainz responded ${res.status}` };
        }
        return { data: await res.json() };
    }

    async function call(url) {
        if (unavailable) throw new LookupUnavailable('MusicBrainz lookups are unavailable for the rest of this run');
        for (let n = 1; ; n++) {
            const wait = nextAllowed - opts.now();
            if (wait > 0) await opts.sleep(wait);
            nextAllowed = opts.now() + opts.intervalMs;
            stats.calls++;
            try {
                const result = await attempt(url);
                stats.exhausted = 0;
                if (result.skipped) {
                    opts.log(`  skip  ${url}: ${result.skipped}`);
                    return { skipped: result.skipped };
                }
                return { data: result.data };
            } catch (e) {
                if (n >= opts.maxAttempts) {
                    // MusicBrainz answers 503 a lot to shared CI IPs. One
                    // stuck call shouldn't end the run: cool down for a few
                    // minutes, skip this item (a later run retries it), and
                    // only give up after several in a row.
                    stats.exhausted = (stats.exhausted || 0) + 1;
                    if (stats.exhausted >= opts.maxExhausted) {
                        unavailable = true;
                        throw new LookupUnavailable(`MusicBrainz call failed ${n} times (${e.message}), ${stats.exhausted} calls in a row; stopping lookups for this run`);
                    }
                    opts.log(`  giving up on ${url} for this run; cooling down ${opts.cooldownMs / 1000}s`);
                    nextAllowed = opts.now() + opts.cooldownMs;
                    return { skipped: e.message };
                }
                const backoff = opts.backoffMs * Math.pow(2, n - 1);
                stats.retries++;
                opts.log(`  retry ${url}: ${e.message}; waiting ${backoff / 1000}s`);
                nextAllowed = opts.now() + backoff;
            }
        }
    }

    call.stats = stats;
    call.isUnavailable = () => unavailable;
    return call;
}

// Resolves one {artist, title} against MusicBrainz: a search call, a
// detail call for samples/sampledBy/work, and (only if a work was found) a
// work call for other versions. Returns either the resolved entry (which
// may have every list empty — a confirmed "nothing found") or {skipped}
// when an ordinary (non-rate-limit) failure means this track should be
// left for a later run rather than recorded as a false non-match. Throws
// LookupUnavailable straight through when MusicBrainz has gone down.
async function resolveTrack(meta, call, options) {
    const opts = { matchScoreThreshold: DEFAULTS.matchScoreThreshold, ...options };
    const searchRes = await call(mbSearchUrl(meta));
    if (searchRes.skipped) return { skipped: searchRes.skipped };

    const best = pickBestMatch(searchRes.data, meta, opts.matchScoreThreshold);
    if (!best) return { entry: { mbid: null, samples: [], sampledBy: [], workId: null, otherVersions: [] } };

    const detailRes = await call(mbRecordingUrl(best.id));
    if (detailRes.skipped) return { skipped: detailRes.skipped };
    const { samples, sampledBy, workId } = parseRecordingRelations(detailRes.data);

    let otherVersions = [];
    if (workId) {
        const workRes = await call(mbWorkUrl(workId));
        // A failed work lookup shouldn't discard the samples data already
        // found; just leave otherVersions empty for this run.
        if (!workRes.skipped) otherVersions = parseWorkRecordings(workRes.data, best.id);
    }

    return { entry: { mbid: best.id, samples, sampledBy, workId, otherVersions } };
}

// ---------------- known relations file ----------------

// A track key present in relations.json (regardless of how many relations
// it holds) is resolved and never looked up again — the same precedent
// build-enrich.js's loadKnown sets for iTunes non-matches.
function loadKnown(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (data && data.tracks && typeof data.tracks === 'object') ? data.tracks : {};
    } catch (e) {
        return {};
    }
}

// The page-facing slice of one relations.json entry, or null when it has no
// relations at all. Related tracks drop their mbid (the pages only show
// artist/title); otherVersions is capped at LITE_MAX_VERSIONS, with the real
// count in versionsTotal so the page can say "12 of 985".
function liteEntry(entry, albums, itunesRefs) {
    if (!entry) return null;
    const ref = r => {
        const out = { artist: r.artist, title: r.title };
        const album = albums && r.mbid ? albums[r.mbid] : null;
        if (album) out.album = album;
        const ids = itunesRefs ? itunesRefs[PlaylistUtils.enrichKey(r)] : null;
        if (ids) { out.t = ids.t; out.c = ids.c; }
        return out;
    };
    const samples = entry.samples || [];
    const sampledBy = entry.sampledBy || [];
    const versions = entry.otherVersions || [];
    if (!samples.length && !sampledBy.length && !versions.length) return null;
    const out = { mbid: entry.mbid };
    if (samples.length) out.samples = samples.map(ref);
    if (sampledBy.length) out.sampledBy = sampledBy.map(ref);
    if (versions.length) {
        out.otherVersions = versions.slice(0, LITE_MAX_VERSIONS).map(ref);
        if (versions.length > LITE_MAX_VERSIONS) {
            out.versionsTotal = versions.length;
            out.workId = entry.workId;
        }
    }
    return out;
}

// The page-facing files as {filename: contents}: index.json plus one shard
// per non-empty PlaylistUtils.relationsShard bucket. Keys sorted, one track
// per line, so an unchanged corpus rewrites byte-identical files.
function buildLiteFiles(tracks, albums, itunesRefs) {
    const index = [];
    const shards = new Map();
    Object.keys(tracks).sort().forEach(k => {
        const e = liteEntry(tracks[k], albums, itunesRefs);
        if (!e) return;
        const counts = [(e.samples || []).length, (e.sampledBy || []).length, e.versionsTotal || (e.otherVersions || []).length];
        index.push(`${JSON.stringify(k)}:${JSON.stringify(counts)}`);
        const shard = PlaylistUtils.relationsShard(k);
        if (!shards.has(shard)) shards.set(shard, []);
        shards.get(shard).push(`${JSON.stringify(k)}:${JSON.stringify(e)}`);
    });
    const files = { 'index.json': `{\n${index.join(',\n')}\n}\n` };
    for (const [shard, lines] of shards) files[`${shard}.json`] = `{\n${lines.join(',\n')}\n}\n`;
    return files;
}

// Writes buildLiteFiles(tracks) into dir, and removes any stale NN.json
// shard that no longer has entries.
function writeLiteFiles(dir, tracks, albums, itunesRefs) {
    const files = buildLiteFiles(tracks, albums, itunesRefs);
    fs.mkdirSync(dir, { recursive: true });
    fs.readdirSync(dir).forEach(f => {
        if (/^[0-9a-f]{2}\.json$/.test(f) && !(f in files)) fs.unlinkSync(path.join(dir, f));
    });
    for (const [name, body] of Object.entries(files)) {
        const file = path.join(dir, name);
        let old = null;
        try { old = fs.readFileSync(file, 'utf8'); } catch (e) { /* new file */ }
        if (old !== body) fs.writeFileSync(file, body);
    }
}

// One track per line, keys sorted: small diffs on a rerun, byte-identical
// output when nothing changed.
function serializeRelationsFile(tracks) {
    const keys = Object.keys(tracks).sort();
    const lines = keys.map(k => `    ${JSON.stringify(k)}: ${JSON.stringify(tracks[k])}`);
    return '{\n'
        + `  "note": ${JSON.stringify(NOTE)},\n`
        + '  "tracks": {\n'
        + lines.join(',\n') + '\n'
        + '  }\n'
        + '}\n';
}

function writeRelationsFile(file, tracks) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, serializeRelationsFile(tracks));
    fs.renameSync(tmp, file);
}

// ---------------- main ----------------

async function main(argv) {
    let opts;
    try {
        opts = parseArgs(argv);
    } catch (e) {
        console.error(e.message);
        console.error('Run with --help for usage.');
        return 2;
    }
    if (opts.help) { console.log(usage()); return 0; }

    const log = msg => console.log(msg);
    const sourceFile = opts.source || DEFAULT_SOURCE;
    const outFile = opts.out || DEFAULT_OUT;

    let source;
    try {
        source = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
    } catch (e) {
        console.error(`Could not read ${sourceFile}: ${e.message}`);
        return 1;
    }

    const keys = relationKeys(source.tracks);
    const known = loadKnown(outFile);
    const liteDir = opts.liteDir || DEFAULT_LITE_DIR;
    const dailyKeys = opts.noEnrich ? new Map() : playsKeys(opts.playsDir || DEFAULT_PLAYS_DIR, enrichKeys(opts.enrichDir || DEFAULT_ENRICH_DIR));
    // Most-played first: headnod-tracks.json lists tracks chronologically
    // (earliest Friday first), and a budget-limited run — every run, given
    // MusicBrainz's rate limit — would otherwise spend years of real-world
    // cron cycles working through 2022's one-play deep cuts before ever
    // reaching the tracks that actually surface on headnod-stats.html's
    // leaderboard. This ordering is a live rebuild each run, not persisted,
    // so a track's priority stays current as its play count grows.
    const albumsFile = opts.albums || DEFAULT_ALBUMS;
    const albums = loadAlbums(albumsFile);
    const unresolved = [...keys.entries()]
        .filter(([key]) => !(key in known))
        .sort((a, b) => b[1].playCount - a[1].playCount);
    const headnodCount = unresolved.length;
    // Then the daily playlist's tracks, newest day first (enrichKeys order).
    for (const [key, meta] of dailyKeys) {
        if (!(key in known) && !keys.has(key)) unresolved.push([key, meta]);
    }
    log(`${keys.size} unique track(s) in ${sourceFile}, ${keys.size - headnodCount} already known, ${headnodCount} to look up (most-played first); `
        + `${unresolved.length - headnodCount} more from ${dailyKeys.size} unique daily-playlist track(s) (newest first)`);

    const call = makeThrottledCall({ intervalMs: opts.intervalMs, maxAttempts: opts.maxAttempts, backoffMs: opts.backoffMs, maxExhausted: opts.maxExhausted, cooldownMs: opts.cooldownMs, log });
    const tracks = { ...known };
    let budget = opts.maxLookups;
    let stopped = false;
    let outOfTime = false;
    let matched = 0, unmatched = 0, skipped = 0, withRelations = 0, albumLookups = 0;
    const deadline = Date.now() + opts.timeBudgetMs;

    // Looks up the album for every ref not already in albums.json, one call
    // each, within the same budget/deadline. Returns false once the run
    // should stop.
    async function lookupAlbums(refs) {
        for (const ref of refs) {
            if (ref.mbid in albums) continue;
            if (stopped || budget <= 0) return false;
            if (Date.now() >= deadline) { outOfTime = true; return false; }
            budget--;
            let res;
            try {
                res = await call(mbRecordingReleasesUrl(ref.mbid));
            } catch (e) {
                if (!(e instanceof LookupUnavailable)) throw e;
                log(`  ${e.message}`);
                stopped = true;
                return false;
            }
            if (res.skipped) continue;
            albums[ref.mbid] = pickAlbum(res.data);
            albumLookups++;
            if (!opts.dryRun) writeAlbumsFile(albumsFile, albums);
        }
        return true;
    }

    // Checkpointed after every resolved track (not just once at the end):
    // a run can be killed mid-lookup by CI's job timeout (a real GitHub
    // Actions run of this script was cancelled at 180 minutes, deep into a
    // MusicBrainz retry backoff, having spent the entire run without ever
    // reaching a final write — a timeout is not a rare edge case here given
    // MusicBrainz's rate limiting, so every track resolved must survive one.
    // --time-budget-ms is what makes that checkpointing actually pay off:
    // the loop below must return well before any external CI timeout, or
    // the workflow's commit step (which runs only after this whole process
    // exits) never gets a chance to run at all, and every checkpoint since
    // the last commit is lost along with the killed job.
    // iTunes runs alongside the MusicBrainz loop below (different host, own
    // pace). It covers the related songs known when the run started; songs
    // found during this run get theirs next run.
    const itunesFile = opts.itunesRefs || DEFAULT_ITUNES_REFS;
    const itunesRefs = loadItunesRefs(itunesFile);
    const wantedRefs = new Map();
    Object.values(tracks).flatMap(visibleRefs).forEach(r => wantedRefs.set(PlaylistUtils.enrichKey(r), r));
    const seeded = seedItunesRefsFromEnrich(opts.enrichDir || DEFAULT_ENRICH_DIR, wantedRefs, itunesRefs);
    if (seeded && !opts.dryRun) writeItunesRefsFile(itunesFile, itunesRefs);
    let itunesCalls = 0, itunesStopped = false;
    const itunesTodo = [...wantedRefs].filter(([key]) => !(key in itunesRefs));
    log(`Apple Music links for related songs: ${wantedRefs.size} wanted, ${seeded} filled from enrich/, ${itunesTodo.length} to look up on iTunes`);
    const itunesWork = (async () => {
        if (opts.noItunes) return;
        const lookup = Enrich.makeThrottledLookup({ intervalMs: opts.itunesIntervalMs || 3500, log });
        let left = opts.itunesMax == null ? Infinity : opts.itunesMax;
        for (const [key, ref] of itunesTodo) {
            if (left-- <= 0 || Date.now() >= deadline || itunesStopped) break;
            let res;
            try {
                res = await lookup({ artist: ref.artist, title: ref.title });
            } catch (e) {
                if (!(e instanceof Enrich.LookupUnavailable)) throw e;
                log(`  ${e.message}`);
                itunesStopped = true;
                break;
            }
            itunesCalls++;
            if (res.skipped) continue;
            itunesRefs[key] = res.entry ? appleIds(res.entry) : null;
            if (!opts.dryRun) writeItunesRefsFile(itunesFile, itunesRefs);
        }
    })();

    let albumsCaughtUp = false;
    for (const [i, [key, meta]] of unresolved.entries()) {
        // Once the Headnod tracks are done, catch up albums for every
        // related song already known before starting the daily backlog.
        if (i === headnodCount && !albumsCaughtUp) {
            albumsCaughtUp = true;
            if (!await lookupAlbums(Object.values(tracks).flatMap(visibleRefs))) break;
        }
        if (stopped || budget <= 0) break;
        if (Date.now() >= deadline) { outOfTime = true; break; }
        budget--;
        let result;
        try {
            result = await resolveTrack(meta, call, { matchScoreThreshold: opts.matchScoreThreshold });
        } catch (e) {
            if (!(e instanceof LookupUnavailable)) throw e;
            log(`  ${e.message}`);
            stopped = true;
            break;
        }
        if (result.skipped) { skipped++; continue; }
        tracks[key] = result.entry;
        if (result.entry.mbid) matched++; else unmatched++;
        if (result.entry.samples.length || result.entry.sampledBy.length || result.entry.otherVersions.length) withRelations++;
        if (!opts.dryRun) writeRelationsFile(outFile, tracks);
        if (i >= headnodCount && !await lookupAlbums(visibleRefs(result.entry))) break;
    }
    if (!albumsCaughtUp && !stopped && !outOfTime && budget > 0) {
        await lookupAlbums(Object.values(tracks).flatMap(visibleRefs));
    }

    await itunesWork;
    if (!opts.dryRun) {
        writeLiteFiles(liteDir, tracks, albums, itunesRefs);
        const names = new Map();
        (Array.isArray(source.tracks) ? source.tracks : []).forEach(item => {
            const m = PlaylistUtils.mapItemFields(item);
            if (!m.title || !m.artist) return;
            const k = PlaylistUtils.enrichKey(m);
            if (!names.has(k)) names.set(k, { artist: m.artist, title: m.title, album: m.album || '' });
        });
        const discovery = buildDiscovery(tracks, names, enrichPlays(opts.enrichDir || DEFAULT_ENRICH_DIR));
        writeDiscoveryFile(liteDir, discovery);
        writeSampleStatsFile(liteDir, buildSampleStats(tracks, discovery));
    }

    const leftForNextRun = unresolved.length - (matched + unmatched + skipped);
    log(`Done: ${matched} matched (${withRelations} with at least one relation), ${unmatched} no confident match, `
        + `${skipped} skipped, ${leftForNextRun} left for next run; ${albumLookups} album(s) looked up; ${itunesCalls} iTunes call(s); ${call.stats.calls} MusicBrainz call(s), ${call.stats.retries} retried`);

    if (stopped) console.log((process.env.GITHUB_ACTIONS ? '::warning::' : 'WARNING: ') + 'stopped early because MusicBrainz kept failing; remaining tracks left for a later run');
    if (outOfTime) log(`Stopped at the --time-budget-ms deadline with ${leftForNextRun} track(s) left for a later run.`);
    return 0;
}

module.exports = {
    relationKeys, luceneEscape, mbSearchUrl, mbRecordingUrl, mbWorkUrl, creditName, pickBestMatch,
    parseRecordingRelations, parseWorkRecordings, makeThrottledCall, LookupUnavailable, resolveTrack,
    loadKnown, serializeRelationsFile, parseArgs, DEFAULT_SOURCE, DEFAULT_OUT,
    enrichKeys, playsKeys, liteEntry, buildLiteFiles, writeLiteFiles, LITE_MAX_VERSIONS,
    pickAlbum, visibleRefs, mbRecordingReleasesUrl, loadAlbums,
    appleIds, seedItunesRefsFromEnrich, loadItunesRefs,
    enrichPlays, displayCase, buildDiscovery, writeDiscoveryFile, buildSampleStats
};

if (require.main === module) {
    main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
        console.error(e && e.stack || e);
        process.exitCode = 1;
    });
}
