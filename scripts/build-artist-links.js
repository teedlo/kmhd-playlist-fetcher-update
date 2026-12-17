#!/usr/bin/env node
'use strict';
// Each artist's own Bandcamp page and official website, from MusicBrainz's
// free JSON data dump (CC0 core data) instead of ~38,000 API calls.
//
// Downloads artist.tar.xz from data.metabrainz.org (MusicBrainz's intended
// bulk route; one file, a few minutes), streams it, and keeps only artists
// whose name or alias matches someone KMHD has played. One pass covers every
// artist in the database, so it also fixes the old search's misses.
//
// Matching is deliberately strict: a name shared by two MusicBrainz artists
// is skipped (we'd rather show nothing than the wrong band's page).
//
// Writes artist-links/index.json: { "<lowercase artist>": [bandcamp, website,
// shop, support, [[label, url]...]] } ("" = none; https only). Usage:
//   node scripts/build-artist-links.js [--dump-url U | --file artist.jsonl]
//        [--enrich-dir D] [--out-dir D]

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const Relations = require('./build-relations.js');

const ROOT = path.resolve(__dirname, '..');
const DUMPS = 'https://data.metabrainz.org/pub/musicbrainz/data/json-dumps/';
const UA = 'kmhd-playlist-fetcher-update/1.0 (pge@teedlo.com)';

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function safeHttps(u) {
    try {
        const url = new URL(u);
        return url.protocol === 'https:' ? url.href : '';
    } catch (e) { return ''; }
}

const HOSTS = [
    [/(^|\.)instagram\.com$/, 'Instagram'], [/(^|\.)facebook\.com$/, 'Facebook'],
    [/(^|\.)(twitter|x)\.com$/, 'X'], [/(^|\.)youtube\.com$|^youtu\.be$/, 'YouTube'],
    [/(^|\.)soundcloud\.com$/, 'SoundCloud'], [/(^|\.)tiktok\.com$/, 'TikTok'],
    [/(^|\.)spotify\.com$/, 'Spotify'], [/(^|\.)patreon\.com$/, 'Patreon'],
    [/(^|\.)bsky\.app$/, 'Bluesky'], [/(^|\.)mixcloud\.com$/, 'Mixcloud']
];
function labelFor(u) {
    const host = new URL(u).hostname.replace(/^www\./, '');
    for (const [re, label] of HOSTS) if (re.test(host)) return label;
    return host;
}
// "More links" = socials and blogs only. The row already has Apple Music,
// YouTube, Spotify and Tidal chips, so streaming/video links are dropped here.
const OTHER_TYPES = new Set(['social network', 'soundcloud', 'blog', 'online community']);
const ROW_HOSTS = /(^|\.)(youtube\.com|youtu\.be|spotify\.com|bandcamp\.com|patreon\.com|wikipedia\.org|facebook\.com|fb\.com|fb\.me)$/;
// Shop = physical goods (mail-order). Download stores are left out, and so
// are big stores and streaming services whatever the relation type
// (Apple Music/iTunes, Amazon, Spotify...): the pages already have their own
// Apple/Spotify chips, and those aren't "merch".
const SHOP_TYPES = new Set(['purchase for mail-order']);
const BIG_STORES = /(^|\.)(apple\.com|itunes\.com|amazon\.[a-z.]+|spotify\.com|deezer\.com|tidal\.com|play\.google\.com|music\.youtube\.com|napster\.com|7digital\.com|qobuz\.com|beatport\.com|junodownload\.com|emusic\.com)$/;
const isBigStore = u => BIG_STORES.test(new URL(u).hostname);
const MAX_OTHER = 8;

// -> [bandcamp, website, shop, support, [[label, url], ...]]
// support = crowdfunding (Patreon etc.), shop = purchase links; everything
// else useful (socials, streaming) goes in the last list. Databases and
// lyrics sites are left out.
function extractLinks(artist) {
    let bandcamp = '', site = '', shop = '', support = '';
    const others = [];
    const seen = new Set();
    const rels = (artist && artist.relations) || [];
    for (const r of rels) {
        const raw = r && r.url && r.url.resource;
        const u = raw && !r.ended ? safeHttps(raw) : '';
        if (!u || isBigStore(u) || /(^|\.)(facebook\.com|fb\.com|fb\.me)$/.test(new URL(u).hostname)) continue;
        if (r.type === 'bandcamp' || /^https:\/\/[^/]*\.bandcamp\.com(\/|$)/.test(u)) { if (!bandcamp) bandcamp = u; continue; }
        if (r.type === 'official homepage') { if (!site) site = u; continue; }
        if (r.type === 'crowdfunding') { if (!support) support = u; continue; }
        if (SHOP_TYPES.has(r.type)) { if (!shop) shop = u; continue; }
        if (OTHER_TYPES.has(r.type) && others.length < MAX_OTHER && !ROW_HOSTS.test(new URL(u).hostname)) {
            const label = labelFor(u);
            if (!seen.has(label)) {   // one link per site (Instagram twice is noise)
                seen.add(label);
                others.push([label, u]);
            }
        }
    }
    // One URL, one slot: a shop/support link that is the homepage or Bandcamp
    // is dropped, and "More links" never repeats a chip.
    if (shop && (shop === site || shop === bandcamp)) shop = '';
    if (support && (support === site || support === bandcamp || support === shop)) support = '';
    const chips = new Set([bandcamp, site, shop, support]);
    return [bandcamp, site, shop, support, others.filter(o => !chips.has(o[1]))];
}
const hasAny = l => !!(l[0] || l[1] || l[2] || l[3] || l[4].length);

// Folds one dump artist into `found` ({ key: {primary: n, links: [[b,s]...] } })
// for the wanted names it matches (primary name, or an alias).
function considerArtist(artist, wanted, found) {
    if (!artist) return;
    const names = new Set([norm(artist.name)]);
    const primary = norm(artist.name);
    for (const a of artist.aliases || []) if (a && a.name && !a.ended) names.add(norm(a.name));
    const links = extractLinks(artist);
    for (const n of names) {
        if (!wanted.has(n)) continue;
        const f = found.get(n) || { count: 0, withLinks: [] };
        f.count++;
        if (hasAny(links)) f.withLinks.push({ links, primary: n === primary });
        found.set(n, f);
    }
}

// A URL claimed by more than MAX_SHARED_URL different artists is a label or
// group page, not any one artist's own: remove it everywhere, drop entries
// left empty.
const MAX_SHARED_URL = 4;
function pruneShared(index) {
    const count = new Map();
    const urlsOf = v => [v[0], v[1], v[2], v[3], ...v[4].map(m => m[1])].filter(Boolean);
    for (const v of Object.values(index)) for (const u of new Set(urlsOf(v))) count.set(u, (count.get(u) || 0) + 1);
    const bad = u => count.get(u) > MAX_SHARED_URL;
    const out = {};
    for (const [k, v] of Object.entries(index)) {
        const n = [bad(v[0]) ? '' : v[0], bad(v[1]) ? '' : v[1], bad(v[2]) ? '' : v[2], bad(v[3]) ? '' : v[3], v[4].filter(m => !bad(m[1]))];
        if (n[0] || n[1] || n[2] || n[3] || n[4].length) out[k] = n;
    }
    return out;
}

// Exactly one artist carries that name and it has links -> use them.
function resolve(found) {
    const out = {};
    for (const [key, f] of found) {
        if (f.count === 1 && f.withLinks.length === 1) out[key] = f.withLinks[0].links;
    }
    return out;
}

function wantedArtists(enrichDir) {
    const set = new Set();
    for (const { artist } of Relations.enrichKeys(enrichDir).values()) set.add(norm(artist));
    return set;
}

function lines(o) {
    if (o.file) return readline.createInterface({ input: fs.createReadStream(o.file) });
    const cmd = `curl -fsSL -A '${UA}' '${o.dumpUrl}' | xz -dc | tar -xO mbdump/artist`;
    const child = spawn('sh', ['-c', `set -o pipefail 2>/dev/null; ${cmd}`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const rl = readline.createInterface({ input: child.stdout });
    rl.exitPromise = new Promise((res, rej) => child.on('close', c => c ? rej(new Error(`dump pipeline exited ${c}`)) : res()));
    return rl;
}

async function latestDumpUrl() {
    const res = await fetch(DUMPS + 'LATEST', { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`LATEST: ${res.status}`);
    return `${DUMPS}${(await res.text()).trim()}/artist.tar.xz`;
}

async function main(argv) {
    const o = { enrichDir: path.join(ROOT, 'enrich'), outDir: path.join(ROOT, 'artist-links') };
    for (let i = 0; i < argv.length; i += 2) {
        o[argv[i].replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[i + 1];
    }
    if (!o.file && !o.dumpUrl) o.dumpUrl = await latestDumpUrl();
    console.log(o.file ? `reading ${o.file}` : `streaming ${o.dumpUrl}`);
    const wanted = wantedArtists(o.enrichDir);
    const found = new Map();
    let n = 0;
    const rl = lines(o);
    for await (const line of rl) {
        if (!line) continue;
        let a;
        try { a = JSON.parse(line); } catch (e) { continue; }
        n++;
        considerArtist(a, wanted, found);
    }
    if (rl.exitPromise) await rl.exitPromise;
    if (n < 1000 && !o.file) throw new Error(`only ${n} artists read; refusing to overwrite`);
    const result = pruneShared(resolve(found));
    const sorted = Object.fromEntries(Object.keys(result).sort().map(k => [k, result[k]]));
    fs.mkdirSync(o.outDir, { recursive: true });
    fs.writeFileSync(path.join(o.outDir, 'index.json'), JSON.stringify(sorted) + '\n');
    const hasBc = Object.values(sorted).filter(v => v[0]).length;
    console.log(`dump artists ${n}; KMHD artists ${wanted.size}; matched ${found.size}; with links ${Object.keys(sorted).length} (bandcamp ${hasBc})`);
    return 0;
}

module.exports = { MAX_SHARED_URL, pruneShared, BIG_STORES, ROW_HOSTS, OTHER_TYPES, extractLinks, considerArtist, resolve, safeHttps };
if (require.main === module) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(e); process.exitCode = 1; });
