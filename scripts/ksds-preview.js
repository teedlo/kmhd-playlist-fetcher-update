#!/usr/bin/env node
// scripts/ksds-preview.js — PRIVATE TEST. Turns stations/ksds/latest.json into
// one self-contained HTML page (album art inlined as data: URIs) so the
// prototype can be viewed without publishing anything on teedlo.com.
// Usage: node scripts/ksds-preview.js [in.json] [out.html]
'use strict';
const fs = require('fs');

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function art(url) {
    if (!url) return '';
    try {
        const res = await fetch(url.replace('100x100bb', '120x120bb'), { signal: AbortSignal.timeout(15000) });
        if (!res.ok) return '';
        return `data:image/jpeg;base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
    } catch (e) { return ''; }
}

function fmtTime(local) {
    const [d, t] = local.split('T');
    let [h, m] = t.split(':').map(Number);
    const ap = h >= 12 ? 'p.m.' : 'a.m.';
    h = h % 12 || 12;
    return { day: d, time: `${h}:${String(m).padStart(2, '0')} ${ap}` };
}

async function main(inFile = 'stations/ksds/latest.json', outFile = 'ksds-preview.html') {
    const data = JSON.parse(fs.readFileSync(inFile, 'utf8'));
    const rows = [];
    let matched = 0;
    for (const t of data.tracks) {
        const a = t.apple;
        if (a) matched++;
        const img = a ? await art(a.artworkUrl100) : '';
        const q = encodeURIComponent(`${t.artist} ${t.title}`);
        const { day, time } = fmtTime(t.local);
        const links = [
            a && a.trackViewUrl ? `<a href="${esc(a.trackViewUrl)}">Apple Music</a>` : `<a href="https://music.apple.com/us/search?term=${q}">Apple Music search</a>`,
            a && a.artistViewUrl ? `<a href="${esc(a.artistViewUrl)}">Artist</a>` : '',
            `<a href="https://www.youtube.com/results?search_query=${q}">YouTube</a>`,
            `<a href="https://listen.tidal.com/search?q=${q}">Tidal</a>`,
        ].filter(Boolean).join('');
        rows.push(`<li><div class="art">${img ? `<img src="${img}" alt="">` : ''}</div><div class="meta"><div class="when">${esc(time)} <span>${esc(day)}</span></div><div class="tt">${esc(t.title)}</div><div class="ar">${esc(t.artist)}</div>${t.album ? `<div class="al">${esc(t.album)}${a && a.releaseDate ? ` · ${esc(a.releaseDate.slice(0, 4))}` : ''}</div>` : ''}<div class="lk">${links}</div></div></li>`);
    }
    const pct = data.tracks.length ? Math.round(matched / data.tracks.length * 100) : 0;
    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>KSDS playlist test</title>
<meta name="claude:search" content="A private prototype of a jazz radio playlist page for a second station, built from the station's public RSS feed. Each track shows air time, title, artist, album, album art and streaming links. Dark, high-contrast list layout.">
<style>
:root{color-scheme:dark}*{box-sizing:border-box;min-width:0}
body{margin:0;background:#111;color:#f2f2f2;font:18px/1.45 system-ui,-apple-system,sans-serif;overflow-x:clip}
header,main{max-width:860px;margin:0 auto;padding:20px max(16px,4vw)}
h1{font-size:34px;line-height:1.1;margin:0 0 6px}
.sub{color:#d0d0d0;margin:0}.sub b{color:#7fd6ff}
ul{list-style:none;margin:0;padding:0}
li{display:grid;grid-template-columns:88px minmax(0,1fr);gap:14px;padding:14px 0;border-bottom:1px solid #2a2a2a}
.art{width:88px;height:88px;background:#222;border-radius:4px;overflow:hidden}.art img{width:100%;height:100%;display:block}
.when{color:#bdbdbd;font-size:15px}.when span{margin-left:6px}
.tt{font-weight:700;font-size:20px}.ar{color:#eaeaea}.al{color:#bdbdbd;font-size:16px}
.lk{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.lk a{color:#fff;background:#262626;border:1px solid #3a3a3a;border-radius:999px;padding:6px 12px;font-size:15px;text-decoration:none;white-space:nowrap}
.lk a:focus-visible{outline:2px solid #7fd6ff}
.note{color:#bdbdbd;font-size:14px}
</style></head><body><header><h1>KSDS Jazz 88.3 — playlist test</h1>
<p class="sub"><b>${matched} of ${data.tracks.length}</b> tracks (${pct}%) matched to an exact Apple Music page. Last ${data.tracks.length} tracks from KSDS's public RSS feed.</p>
<p class="note">Private prototype. Not published on teedlo.com, and KSDS hasn't been contacted.</p></header>
<main><ul>${rows.join('')}</ul></main></body></html>`;
    fs.writeFileSync(outFile, html);
    console.log(`wrote ${outFile}: ${matched}/${data.tracks.length} matched`);
}

main(process.argv[2], process.argv[3]).catch(e => { console.error(e); process.exitCode = 1; });
