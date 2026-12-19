#!/usr/bin/env node
'use strict';
// Samples, sampled-in and other versions for every song KMHD has played,
// from MusicBrainz's full PostgreSQL data export (CC0) instead of one API
// call per song.
//
// (The JSON "recording" dump only holds standalone recordings, ~160k of
// ~35M, so it is not used.)
//
// The workflow extracts these tables from fullexport/LATEST/mbdump.tar.bz2
// into one directory (tab-separated, PostgreSQL COPY format):
//   link_type, link, artist_credit, recording, l_recording_recording,
//   l_recording_work
// This script then:
//   1. finds the recordings whose exact lowercase "artist|title" is a KMHD key,
//   2. collects their "samples material" links (both directions) and, through
//      their "performance" works, other recordings of the same work,
//   3. names those related recordings in a second pass over recording,
//   4. writes an entry into relations.json for every KMHD key the API sweep
//      hasn't resolved (via: "dump"). Keys with no exact match get
//      mbid: null, so build-relations.js no longer looks them up one by one.
//
// Usage: node scripts/build-sample-dump.js --dir mbdump [--enrich-dir D] [--out relations.json]
const fs = require('fs');
const path = require('path');
const R = require('./build-relations.js');
const PlaylistUtils = require('../playlist-utils.js');

const ROOT = path.resolve(__dirname, '..');
const MAX_VERSIONS = 100;

const keyOf = (artist, title) => PlaylistUtils.enrichKey({ artist: String(artist || '').trim(), title: String(title || '').trim() });

// PostgreSQL COPY text field -> string (null for \N).
function unescape(f) {
    if (f === '\\N') return null;
    if (f.indexOf('\\') < 0) return f;
    return f.replace(/\\(.)/g, (_, c) => c === 't' ? '\t' : c === 'n' ? '\n' : c === 'r' ? '\r' : c);
}

// Plain chunked reader: readline's async iterator buffers lines without
// backpressure and ran a 4.7 GB table out of memory.
// Pieces of split() keep their whole 1 MB source chunk alive in V8, so
// every row is copied into fresh strings before anyone can store it.
const own = x => Buffer.from(x, 'utf8').toString('utf8');
async function eachRow(file, fn) {
    let n = 0;
    let rest = '';
    for await (const chunk of fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 })) {
        const parts = (rest + chunk).split('\n');
        rest = parts.pop();
        for (const line of parts) { if (line) { n++; fn(own(line).split('\t')); } }
        if (rest.length > 1e7) throw new Error(`${file}: line over 10 MB, not a table?`);
    }
    if (rest) { n++; fn(rest.split('\t')); }
    console.log(`  ${path.basename(file)}: ${n} rows, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
    return n;
}

// Everything except file reading, so tests can feed rows directly.
// tables: { link_type, link, artist_credit, recording, l_recording_recording,
// l_recording_work } each an async (fn) => rowCount iterator.
async function buildFromTables(tables, wantedKeys) {
    // link_type: id, parent, child_order, gid, entity_type0, entity_type1, name, ...
    const typeIds = { samples: new Set(), performance: new Set() };
    await tables.link_type(c => {
        if (c[4] === 'recording' && c[5] === 'recording' && c[6] === 'samples material') typeIds.samples.add(c[0]);
        if (c[4] === 'recording' && c[5] === 'work' && c[6] === 'performance') typeIds.performance.add(c[0]);
    });
    // link: id, link_type, ...
    const linkKind = new Map();
    await tables.link(c => {
        if (typeIds.samples.has(c[1])) linkKind.set(c[0], 's');
        else if (typeIds.performance.has(c[1])) linkKind.set(c[0], 'p');
    });
    // artist_credit: id, name, ...
    // Only credits whose name is a KMHD artist (memory: there are millions).
    const wantedArtists = new Set([...wantedKeys].map(k => k.slice(0, k.lastIndexOf('|'))));
    const credit = new Map();
    await tables.artist_credit(c => {
        const name = unescape(c[1]);
        if (wantedArtists.has(keyOf(name, 'x').slice(0, -2))) credit.set(c[0], name);
    });

    // recording: id, gid, name, artist_credit, ...  (pass 1: KMHD matches)
    const kmhdRec = new Map(); // rec id -> key
    const firstGid = new Map(); // key -> gid of its first matching recording
    const nRec = await tables.recording(c => {
        const key = keyOf(credit.get(c[3]), unescape(c[2]));
        if (!wantedKeys.has(key)) return;
        kmhdRec.set(c[0], key);
        if (!firstGid.has(key)) firstGid.set(key, c[1]);
    });

    // l_recording_recording: id, link, entity0, entity1, ... (entity0 samples entity1)
    const samples = new Map(); // key -> Set(rec id)
    const sampledBy = new Map();
    const need = new Set();
    const add = (m, k, id) => { (m.get(k) || m.set(k, new Set()).get(k)).add(id); need.add(id); };
    await tables.l_recording_recording(c => {
        if (linkKind.get(c[1]) !== 's') return;
        const a = kmhdRec.get(c[2]);
        const b = kmhdRec.get(c[3]);
        if (a) add(samples, a, c[3]);
        if (b) add(sampledBy, b, c[2]);
    });
    // l_recording_work: id, link, entity0 (recording), entity1 (work), ...
    const keyWorks = new Map(); // key -> Set(work)
    const workKeys = new Set();
    await tables.l_recording_work(c => {
        if (linkKind.get(c[1]) !== 'p') return;
        const k = kmhdRec.get(c[2]);
        if (!k) return;
        (keyWorks.get(k) || keyWorks.set(k, new Set()).get(k)).add(c[3]);
        workKeys.add(c[3]);
    });
    const workRecs = new Map(); // work -> [rec ids] (capped)
    await tables.l_recording_work(c => {
        if (linkKind.get(c[1]) !== 'p' || !workKeys.has(c[3])) return;
        const list = workRecs.get(c[3]) || workRecs.set(c[3], []).get(c[3]);
        if (list.length < MAX_VERSIONS * 2) { list.push(c[2]); need.add(c[2]); }
    });

    // recording pass 2: names for every related recording.
    const named = new Map();
    const needCredit = new Set();
    await tables.recording(c => {
        if (!need.has(c[0])) return;
        named.set(c[0], { ac: c[3], title: unescape(c[2]) || '', mbid: c[1] });
        if (!credit.has(c[3])) needCredit.add(c[3]);
    });
    if (needCredit.size) await tables.artist_credit(c => { if (needCredit.has(c[0])) credit.set(c[0], unescape(c[1])); });
    for (const r of named.values()) { r.artist = credit.get(r.ac) || ''; delete r.ac; }

    const refs = (ids, ownKey) => {
        const out = [];
        const seen = new Set([ownKey]);
        for (const id of ids || []) {
            const r = named.get(id);
            if (!r) continue;
            const k = keyOf(r.artist, r.title);
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(r);
        }
        return out;
    };
    const index = new Map();
    for (const [key, gid] of firstGid) {
        const versionIds = [];
        for (const w of keyWorks.get(key) || []) versionIds.push(...(workRecs.get(w) || []));
        const works = [...(keyWorks.get(key) || [])];
        index.set(key, {
            mbid: gid,
            samples: refs(samples.get(key), key),
            sampledBy: refs(sampledBy.get(key), key),
            workId: works.length ? works[0] : null,
            otherVersions: refs(versionIds, key).slice(0, MAX_VERSIONS),
            via: 'dump'
        });
    }
    return { index, recordings: nRec };
}

async function main(argv) {
    const o = { enrichDir: path.join(ROOT, 'enrich'), out: R.DEFAULT_OUT };
    for (let i = 0; i < argv.length; i += 2) o[argv[i].replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[i + 1];
    if (!o.dir) throw new Error('--dir <extracted mbdump directory> is required');
    const tables = {};
    for (const t of ['link_type', 'link', 'artist_credit', 'recording', 'l_recording_recording', 'l_recording_work']) {
        const f = path.join(o.dir, t);
        if (!fs.existsSync(f)) throw new Error(`missing table ${f}`);
        tables[t] = fn => eachRow(f, fn);
    }
    const known = R.loadKnown(o.out);
    const wanted = new Set();
    for (const key of R.playsKeys(path.join(ROOT, 'plays'), R.enrichKeys(o.enrichDir)).keys()) {
        const k = known[key];
        if (!k || k.via === 'dump' || k.mbid === null) wanted.add(key);
    }
    const { index, recordings } = await buildFromTables(tables, wanted);
    if (recordings < 10000000) throw new Error(`only ${recordings} recordings read; refusing to write`);

    const tracks = { ...known };
    let matched = 0, withSamples = 0;
    for (const key of wanted) {
        const e = index.get(key);
        if (e) {
            tracks[key] = e;
            matched++;
            if (e.samples.length || e.sampledBy.length) withSamples++;
        } else if (!tracks[key]) {
            tracks[key] = { mbid: null, samples: [], sampledBy: [], workId: null, otherVersions: [], via: 'dump' };
        }
    }
    fs.writeFileSync(o.out, R.serializeRelationsFile(tracks));
    console.log(`dump recordings ${recordings}; KMHD songs checked ${wanted.size}; matched ${matched}; with samples ${withSamples}`);
    return 0;
}

module.exports = { buildFromTables, unescape };
if (require.main === module) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(e); process.exitCode = 1; });
