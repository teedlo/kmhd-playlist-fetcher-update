'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseOdesli, tracksNewestFirst, pendingIds, buildDayFiles, lookup } = require('./build-odesli.js');

test('parseOdesli: pulls ids out of platform urls, ignores odd urls', () => {
    const ids = parseOdesli({ linksByPlatform: {
        spotify: { url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC' },
        tidal: { url: 'https://tidal.com/track/12345678' },
        youtube: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }
    } });
    assert.deepEqual(ids, ['4uLU6hMCjMI75M1A2tKUQC', '12345678', 'dQw4w9WgXcQ']);
    assert.deepEqual(parseOdesli({ linksByPlatform: { spotify: { url: 'https://evil.example/track/4uLU6hMCjMI75M1A2tKUQC' }, youtube: { url: 'javascript:alert(1)' } } }), [null, null, null]);
    assert.deepEqual(parseOdesli(null), [null, null, null]);
    assert.deepEqual(parseOdesli({ linksByPlatform: { youtube: { url: 'https://youtu.be/dQw4w9WgXcQ' } } })[2], 'dQw4w9WgXcQ');
});

const days = [
    { date: '2026-12-16', tracks: { 'a|old': { t: 1, c: 9 }, 'b|nomatch': null, 'c|noid': { g: 'Jazz' } } },
    { date: '2026-12-17', tracks: { 'a|new': { t: 2, c: 9 }, 'a|old': { t: 1, c: 9 } } }
];

test('tracksNewestFirst + pendingIds: newest day first, unique, skips cached and id-less', () => {
    const list = tracksNewestFirst(days);
    assert.deepEqual(list.map(x => x.date + ' ' + x.key), ['2026-12-17 a|new', '2026-12-17 a|old', '2026-12-16 a|old']);
    assert.deepEqual(pendingIds(list, {}), ['2', '1']);
    assert.deepEqual(pendingIds(list, { 2: [] }), ['1']);
});

test('buildDayFiles: only tracks with at least one id', () => {
    const out = buildDayFiles(days, { 1: ['S', null, 'Y'], 2: [] });
    assert.deepEqual(out, { '2026-12-17': { 'a|old': ['S', null, 'Y'] }, '2026-12-16': { 'a|old': ['S', null, 'Y'] } });
});

const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test('lookup: ids on 200, empty on 404, stop on 429', async () => {
    const ok = await lookup('1', async () => reply(200, { linksByPlatform: { tidal: { url: 'https://tidal.com/browse/track/55' } } }));
    assert.deepEqual(ok, { ids: [null, '55', null] });
    assert.deepEqual(await lookup('1', async () => reply(404, {})), { ids: [] });
    assert.deepEqual(await lookup('1', async () => reply(200, { linksByPlatform: {} })), { ids: [] });
    assert.match((await lookup('1', async () => reply(429, {}))).stop, /429/);
});
