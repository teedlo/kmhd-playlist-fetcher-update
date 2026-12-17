#!/usr/bin/env node
'use strict';
// Sample links for every song KMHD has played, from MusicBrainz's free JSON
// data dump (CC0) instead of ~150,000 API calls at 1 per second.
//
// Streams recording.tar.xz from data.metabrainz.org and keeps only the
// recordings that have a "samples material" relation (both ends of such a
// relation carry it, so the sampled songs' own names are in the same pass).
// Then every daily-playlist / Headnod key that relations.json hasn't
// resolved yet is matched on exact lowercase "artist|title" against those
// recordings; a match is written into relations.json with its samples and
// sampled-in lists (otherVersions stays empty, via: "dump").
//
// Keys with no match are left alone, so the regular API sweep
// (build-relations.js) still looks them up later for other versions.
//
// Usage: node scripts/build-sample-dump.js [--dump-url U | --file recording.jsonl]
//        [--enrich-dir D] [--out relations.json]
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const R = require('./build-relations.js');
const PlaylistUtils = require('../playlist-utils.js');

const ROOT = path.resolve(__dirname, '..');
const DUMPS = 'https://data.metabrainz.org/pub/musicbrainz/data/json-dumps/';
const UA = 'kmhd-playlist-fetcher-update/1.0 (pge@teedlo.com)';

const keyOf = (artist, title) => PlaylistUtils.enrichKey({ artist: String(artist || '').trim(), title: String(title || '').trim() });

// One dump line (a recording) -> {id, title, artist, rels:[{dir, id, title}]}
// or null when it has no sample relation.
function parseRecording(line) {
    if (!line || line.indexOf('"samples material"') < 0) return null;
    let r;
    try { r = JSON.parse(line); } catch (e) { return null; }
    const rels = (r.relations || [])
        .filter(x => x && x.type === 'samples material' && x['target-type'] === 'recording' && x.recording)
        .map(x => ({ dir: x.direction === 'backward' ? 'b' : 's', id: x.recording.id, title: x.recording.title }));
    if (!rels.length) return null;
    return { id: r.id, title: r.title, artist: R.creditName(r['artist-credit']), rels };
}

// Recordings (from parseRecording) -> Map key -> relations.json entry.
// Several recordings of the same artist|title are merged, deduped by name.
function buildIndex(recordings) {
    const byId = new Map(recordings.map(r => [r.id, r]));
    const index = new Map();
    for (const r of recordings) {
        const key = keyOf(r.artist, r.title);
        if (!key || key === '|') continue;
        const e = index.get(key) || { mbid: r.id, samples: [], sampledBy: [], workId: null, otherVersions: [], via: 'dump' };
        for (const rel of r.rels) {
            const t = byId.get(rel.id);
            const ref = { artist: t ? t.artist : '', title: t ? t.title : rel.title, mbid: rel.id };
            const list = rel.dir === 's' ? e.samples : e.sampledBy;
            const k = keyOf(ref.artist, ref.title);
            if (!list.some(x => keyOf(x.artist, x.title) === k)) list.push(ref);
        }
        index.set(key, e);
    }
    return index;
}

function lines(o) {
    if (o.file) return readline.createInterface({ input: fs.createReadStream(o.file) });
    const cmd = `curl -fsSL -A '${UA}' '${o.dumpUrl}' | xz -dc | tar -xO mbdump/recording`;
    const child = spawn('bash', ['-c', `set -o pipefail; ${cmd}`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.exitPromise = new Promise((res, rej) => child.on('close', c => c ? rej(new Error(`dump pipeline exited ${c}`)) : res()));
    return rl;
}

async function main(argv) {
    const o = { enrichDir: path.join(ROOT, 'enrich'), out: R.DEFAULT_OUT };
    for (let i = 0; i < argv.length; i += 2) o[argv[i].replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[i + 1];
    if (!o.file && !o.dumpUrl) {
        const res = await fetch(DUMPS + 'LATEST', { headers: { 'User-Agent': UA } });
        if (!res.ok) throw new Error(`LATEST: ${res.status}`);
        o.dumpUrl = `${DUMPS}${(await res.text()).trim()}/recording.tar.xz`;
    }
    console.log(o.file ? `reading ${o.file}` : `streaming ${o.dumpUrl}`);
    const recs = [];
    let n = 0;
    const rl = lines(o);
    for await (const line of rl) {
        n++;
        const r = parseRecording(line);
        if (r) recs.push(r);
        if (n % 2000000 === 0) console.log(`  ${n} recordings read, ${recs.length} with samples`);
    }
    if (rl.exitPromise) await rl.exitPromise;
    if (!o.file && n < 100000) throw new Error(`only ${n} recordings read; refusing to write`);
    const index = buildIndex(recs);

    const known = R.loadKnown(o.out);
    const tracks = { ...known };
    let added = 0;
    for (const key of R.enrichKeys(o.enrichDir).keys()) {
        if (key in tracks) continue;
        const e = index.get(key);
        if (e) { tracks[key] = e; added++; }
    }
    fs.writeFileSync(o.out, R.serializeRelationsFile(tracks));
    console.log(`dump recordings ${n}; with sample links ${recs.length}; distinct artist|title ${index.size}; new KMHD songs with samples ${added}`);
    return 0;
}

module.exports = { parseRecording, buildIndex };
if (require.main === module) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(e); process.exitCode = 1; });
