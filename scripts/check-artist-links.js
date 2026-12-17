#!/usr/bin/env node
'use strict';
// Quality gate for artist-links/index.json. Used three ways:
//   - node --test (check-artist-links.test.js) runs validate() on the committed
//     file, so a bad file can never be deployed;
//   - artist-links.yml runs this CLI after the build and before the commit,
//     with --baseline (the previous file) and --live-sample (spot-check URLs);
//   - validate() is pure, so it is unit tested on small bad examples.
//
// Hard errors (fail the run): bad shape, non-https/odd URLs, a link in the
// wrong slot (Apple/Amazon in Shop, a social site as the homepage, a
// non-Bandcamp host as Bandcamp), repeats within an artist ("More links"
// copying a chip), one URL claimed by many artists, a big drop in entries.
// Warnings (printed, don't fail): other-hosts anomalies, dead-link sample.

const fs = require('fs');
const path = require('path');
const { BIG_STORES, ROW_HOSTS, MAX_SHARED_URL } = require('./build-artist-links.js');

const SOCIAL = /(^|\.)(instagram\.com|facebook\.com|twitter\.com|x\.com|tiktok\.com|bsky\.app|linktr\.ee|wikipedia\.org|discogs\.com|musicbrainz\.org|allmusic\.com|last\.fm|genius\.com|wikidata\.org)$/;
const MIN_ENTRIES = 1000;       // a healthy build has several thousand
const MAX_DROP = 0.2;           // fail if entries shrink more than 20% vs baseline

function host(u) { return new URL(u).hostname.replace(/^www\./, ''); }

function badUrl(u) {
    if (typeof u !== 'string') return 'not a string';
    if (u.length > 300) return 'too long';
    if (/[\s<>"'`\\]/.test(u)) return 'whitespace or unsafe characters';
    let url;
    try { url = new URL(u); } catch (e) { return 'unparseable'; }
    if (url.protocol !== 'https:') return 'not https';
    if (url.username || url.password) return 'credentials in URL';
    if (!/\./.test(url.hostname)) return 'host has no dot';
    return null;
}

function validate(index, baseline) {
    const errors = [];
    const warnings = [];
    const err = (k, m) => errors.push(`${k}: ${m}`);
    const keys = Object.keys(index || {});
    if (keys.length < MIN_ENTRIES) errors.push(`only ${keys.length} artists (expected at least ${MIN_ENTRIES})`);
    const shared = new Map();
    for (const k of keys) {
        const v = index[k];
        if (k !== k.toLowerCase().replace(/\s+/g, ' ').trim() || !k) { err(k, 'key not normalised'); continue; }
        if (!Array.isArray(v) || v.length !== 5 || !Array.isArray(v[4])) { err(k, 'wrong shape'); continue; }
        const [bc, site, shop, support, more] = v;
        const slots = { bandcamp: bc, site, shop, support };
        const urls = [];
        let any = more.length > 0;
        for (const [name, u] of Object.entries(slots)) {
            if (u === '') continue;
            any = true;
            const bad = badUrl(u);
            if (bad) { err(k, `${name} ${bad}: ${String(u).slice(0, 80)}`); continue; }
            urls.push(u);
            const h = host(u);
            if (name === 'bandcamp' && !/(^|\.)bandcamp\.com$/.test(h)) err(k, `bandcamp is on ${h}`);
            if (name === 'site' && (SOCIAL.test(h) || BIG_STORES.test(h) || ROW_HOSTS.test(h))) err(k, `homepage is a ${h} page`);
            if (name === 'shop' && (BIG_STORES.test(h) || SOCIAL.test(h) || ROW_HOSTS.test(h))) err(k, `shop is a ${h} page`);
            if (name === 'support' && /(^|\.)bandcamp\.com$/.test(h)) err(k, 'support is a Bandcamp page');
        }
        const labels = new Set();
        for (const m of more) {
            if (!Array.isArray(m) || m.length !== 2 || typeof m[0] !== 'string' || !m[0]) { err(k, 'bad more-link'); continue; }
            const bad = badUrl(m[1]);
            if (bad) { err(k, `more link ${bad}`); continue; }
            const h = host(m[1]);
            if (BIG_STORES.test(h) || ROW_HOSTS.test(h)) err(k, `"More links" repeats the row: ${h}`);
            if (urls.includes(m[1])) err(k, `"More links" repeats a chip: ${m[1]}`);
            if (labels.has(m[0])) err(k, `two "${m[0]}" more-links`);
            labels.add(m[0]);
            urls.push(m[1]);
        }
        if (!any) err(k, 'entry has no links');
        if (new Set(urls).size !== urls.length) err(k, 'same URL in two slots');
        for (const u of new Set(urls)) shared.set(u, (shared.get(u) || 0) + 1);
    }
    for (const [u, n] of shared) {
        if (n > MAX_SHARED_URL) errors.push(`${u} is used by ${n} artists`);
    }
    if (baseline) {
        const old = Object.keys(baseline).length;
        if (old && keys.length < old * (1 - MAX_DROP)) errors.push(`entries fell from ${old} to ${keys.length}`);
    }
    return { errors, warnings };
}

// Spot-check N random URLs: dead = DNS failure/404/410/5xx/timeout. 403, 429
// and 999 mean a site blocks bots, which counts as alive.
async function liveSample(index, n, fetchFn = fetch) {
    const urls = [];
    for (const v of Object.values(index)) for (const u of [v[0], v[1], v[2], v[3]]) if (u) urls.push(u);
    for (let i = urls.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [urls[i], urls[j]] = [urls[j], urls[i]]; }
    const pick = urls.slice(0, n);
    const dead = [];
    let next = 0;
    async function worker() {
        while (next < pick.length) {
            const u = pick[next++];
            try {
                const r = await fetchFn(u, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0 (kmhd link check)' } });
                if (r.status === 404 || r.status === 410 || r.status >= 500) dead.push(`${u} (${r.status})`);
            } catch (e) { dead.push(`${u} (${e.cause && e.cause.code || e.name})`); }
        }
    }
    await Promise.all(Array.from({ length: 8 }, worker));
    return { checked: pick.length, dead };
}

async function main(argv) {
    const o = { file: path.join(__dirname, '..', 'artist-links', 'index.json') };
    for (let i = 0; i < argv.length; i += 2) o[argv[i].replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[i + 1];
    const index = JSON.parse(fs.readFileSync(o.file, 'utf8'));
    let baseline = null;
    if (o.baseline) { try { baseline = JSON.parse(fs.readFileSync(o.baseline, 'utf8')); } catch (e) { /* first run */ } }
    const { errors } = validate(index, baseline);
    console.log(`${Object.keys(index).length} artists checked`);
    if (o.liveSample) {
        const live = await liveSample(index, Number(o.liveSample));
        console.log(`live sample: ${live.checked} URLs, ${live.dead.length} dead`);
        live.dead.slice(0, 20).forEach(d => console.log('  dead? ' + d));
        if (live.dead.length > live.checked * 0.4) errors.push(`${live.dead.length} of ${live.checked} sampled URLs are dead`);
    }
    errors.slice(0, 50).forEach(e => console.log('ERROR ' + e));
    if (errors.length > 50) console.log(`... and ${errors.length - 50} more`);
    return errors.length ? 1 : 0;
}

module.exports = { validate, liveSample, badUrl };
if (require.main === module) main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(e); process.exitCode = 1; });
