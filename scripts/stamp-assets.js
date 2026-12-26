#!/usr/bin/env node
// Deploy-time cache busting. Rewrites every `name.js?v=...` / `name.css?v=...`
// in the page HTML files to `?v=<first 10 hex of the file's SHA-1>`, so the
// stamp changes exactly when the file's content does. A hand-bumped stamp was
// forgotten once (PR 98 changed playlist-utils.js without bumping it), which
// left returning Safari visitors with the old script under a new page and
// broke the playlist. Run on the checkout right before rsync; nothing is
// committed. Usage: node scripts/stamp-assets.js [dir]
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RE = /([A-Za-z0-9_.\/-]+\.(?:js|css))\?v=[A-Za-z0-9_.-]*/g;

function stampHtml(html, dir) {
    return html.replace(RE, (m, file) => {
        if (/^(https?:)?\/\//.test(file)) return m;            // third-party script
        const p = path.join(dir, file);
        if (!fs.existsSync(p)) return m;
        const h = crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex').slice(0, 10);
        return `${file}?v=${h}`;
    });
}

function main(dir) {
    let changed = 0;
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.html'))) {
        const p = path.join(dir, f);
        const before = fs.readFileSync(p, 'utf8');
        const after = stampHtml(before, dir);
        if (after !== before) { fs.writeFileSync(p, after); changed++; }
    }
    console.log(`stamped ${changed} html file(s)`);
}

if (require.main === module) main(process.argv[2] || '.');
module.exports = { stampHtml };
