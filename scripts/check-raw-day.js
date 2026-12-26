#!/usr/bin/env node
// Compares KMHD's raw playlist response for given dates with the saved plays/ file.
// Usage: node scripts/check-raw-day.js 2020-06-10 2021-11-10
'use strict';
const fs = require('fs');
const path = require('path');
const buildEnrich = require('./build-enrich.js');
const show = require('./build-show-stats.js');
(async () => {
    for (const date of process.argv.slice(2)) {
        const items = await buildEnrich.fetchPlaylist(date, { log: m => console.log(m) });
        if (!items) { console.log(date, 'fetch failed'); continue; }
        const hours = {};
        let noTime = 0;
        items.forEach(it => { const p = show.compactPlay(it); if (!p) noTime++; else hours[p[0].slice(0, 2)] = (hours[p[0].slice(0, 2)] || 0) + 1; });
        let saved = null;
        try { saved = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plays', date + '.json'), 'utf8')).plays.length; } catch (e) {}
        console.log(`${date}: raw items ${items.length}, no air time ${noTime}, kept ${items.length - noTime}, saved file ${saved}`);
        console.log('  hours:', Object.keys(hours).sort().map(h => h + ':' + hours[h]).join(' '));
    }
})();
