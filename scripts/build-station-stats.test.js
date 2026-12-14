'use strict';
const test = require('node:test');
const assert = require('node:assert');
const S = require('./build-station-stats.js');

test('cleanName drops wrapping quotes only', () => {
    assert.strictEqual(S.cleanName('"Earth, Wind & Fire"'), 'Earth, Wind & Fire');
    assert.strictEqual(S.cleanName('Say "Hi"'), 'Say "Hi"');
});

test('buildAll makes year and month periods with series, skipping legal IDs', () => {
    const days = [
        { date: '2025-12-31', plays: [['10:00', 'A', 'One', 'LP', 1965], ['11:00', 'KMHD', 'Legal ID', '', null]] },
        { date: '2026-01-01', plays: [['10:00', '"A"', 'One', 'LP', null], ['10:05', 'B', 'Two', '', null]] },
        { date: '2026-01-02', plays: [['10:00', 'B', 'Two', '', null]] }
    ];
    const known = new Map([['b|two', { t: 1, c: 2, g: 'Jazz', y: 2001 }]]);
    const { stats, index } = S.buildAll(days, known);
    assert.deepStrictEqual(index.periods.map(p => p[0]), ['2026', '2025', '2026-01', '2025-12']);
    const y26 = stats.find(s => s.period === '2026');
    assert.strictEqual(y26.total, 3);
    assert.strictEqual(y26.uniqueArtists, 2);
    assert.strictEqual(y26.oneOffArtists, 1);
    assert.deepStrictEqual(y26.series, [['2026-01', 3]]);
    assert.deepStrictEqual(y26.tracks[0], ['Two', 'B', 2, 1, 2]);
    assert.deepStrictEqual(y26.artists[1], ['A', 1]);
    const m = stats.find(s => s.period === '2026-01');
    assert.deepStrictEqual(m.series, [['2026-01-01', 2], ['2026-01-02', 1]]);
    assert.deepStrictEqual(stats.find(s => s.period === '2025').total, 1);
    assert.deepStrictEqual(y26.decades, [[2000, 2]]);
});
