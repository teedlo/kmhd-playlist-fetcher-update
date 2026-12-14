'use strict';
const test = require('node:test');
const assert = require('node:assert');
const S = require('./build-show-stats.js');
const KmhdShows = require('../shows-schedule.js');

test('compactPlay keeps Pacific air time, names and KMHD year', () => {
    const p = S.compactPlay({
        title: 'Song', artist: ['A', 'B'], album: 'LP', releaseDate: '1972-01-01',
        start: { utc: '2026-12-13T02:05:00Z', local: '2026-12-12T18:05:00-08:00' }
    });
    assert.deepStrictEqual(p, ['18:05', 'A, B', 'Song', 'LP', 1972]);
    assert.strictEqual(S.compactPlay({ title: 'x' }), null);
});

test('serializeDay round-trips', () => {
    const day = S.compactDay('2026-12-12', [
        { title: 'B', artist: 'X', start: { local: '2026-12-12T19:00:00-08:00' } },
        { title: 'A', artist: 'X', start: { local: '2026-12-12T18:00:00-08:00' } }
    ]);
    const back = JSON.parse(S.serializeDay(day));
    assert.deepStrictEqual(back.plays.map(p => p[2]), ['A', 'B']);
});

test('windowDates ends yesterday, oldest first', () => {
    assert.deepStrictEqual(S.windowDates(3, '2026-12-14'), ['2026-12-11', '2026-12-12', '2026-12-13']);
});

test('datesToFetch refetches the newest two and anything missing', () => {
    const dates = ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'];
    const have = new Set(['2026-12-11', '2026-12-12', '2026-12-13']);
    assert.deepStrictEqual(S.datesToFetch(dates, d => have.has(d)), ['2026-12-13', '2026-12-12', '2026-12-10']);
});

test('weekdayOf is timezone-proof', () => {
    assert.strictEqual(S.weekdayOf('2026-12-12'), 6);   // Saturday
});

test('computeShowStats counts only the show slot and skips legal IDs', () => {
    const show = KmhdShows.uniqueShows().find(s => s.name === 'The Drop Shop');   // Sat 22-24
    const days = [
        { date: '2026-12-12', plays: [
            ['21:59', 'Early', 'Before', '', null],
            ['22:00', 'Artist', 'Song', 'LP', 1971],
            ['22:30', 'artist', 'song', 'LP', null],
            ['23:00', 'Other', 'Tune', '', null],
            ['23:10', 'KMHD', 'Legal ID', '', null]
        ] },
        { date: '2026-12-13', plays: [['22:00', 'Sunday', 'Not it', '', null]] }   // Sunday: other show
    ];
    const known = new Map([['other|tune', { t: 5, c: 6, g: 'Jazz', y: 1985 }]]);
    const s = S.computeShowStats(show, days, known);
    assert.strictEqual(s.total, 3);
    assert.strictEqual(s.airDates, 1);
    assert.deepStrictEqual(s.artists[0], ['Artist', 2]);
    assert.deepStrictEqual(s.tracks[0], ['Song', 'Artist', 2]);
    assert.deepStrictEqual(s.tracks[1], ['Tune', 'Other', 1, 5, 6]);
    assert.deepStrictEqual(s.albums, [['LP', 'Artist', 2]]);
    assert.deepStrictEqual(s.genres, [['Jazz', 1]]);
    assert.deepStrictEqual(s.decades, [[1970, 1], [1980, 1]]);
});

test('showSlug', () => {
    assert.strictEqual(KmhdShows.showSlug("Steppin' Out"), 'steppin-out');
    assert.strictEqual(KmhdShows.showSlug('Allen "The Ambassador"'), 'allen-the-ambassador');
});

test('a slot ignores days before its since date', () => {
    const show = { name: 'X', host: null, slots: [{ weekday: 6, start: '22:00', end: '24:00', since: '2026-12-12' }] };
    const days = [
        { date: '2026-12-05', plays: [['22:00', 'Old', 'Before', '', null]] },
        { date: '2026-12-12', plays: [['22:00', 'New', 'After', '', null]] }
    ];
    const s = S.computeShowStats(show, days, new Map());
    assert.strictEqual(s.total, 1);
    assert.strictEqual(s.firstDate, '2026-12-12');
});

test('uniqueShows carries since through to slots', () => {
    const drop = KmhdShows.uniqueShows().find(s => s.name === 'The Drop Shop');
    assert.ok(drop.slots.every(sl => /^\d{4}-\d{2}-\d{2}$/.test(sl.since)));
});

test('withId picks the Apple id most plays matched', () => {
    const rec = { ids: new Map() };
    [5, 9, 9, null].forEach(id => S.vote(rec, id));
    assert.deepStrictEqual(S.withId(['LP', 'A', 4], rec), ['LP', 'A', 4, 9]);
    assert.deepStrictEqual(S.withId(['LP'], { ids: new Map() }), ['LP']);
});

test('decadeFile lists each decade most-played first, capped', () => {
    const by = new Map();
    S.addDecadeTrack(by, 1970, 'a|x', 'X', 'A', 1972, null);
    S.addDecadeTrack(by, 1970, 'b|y', 'Y', 'B', 1975, { t: 1, c: 2 });
    S.addDecadeTrack(by, 1970, 'b|y', 'Y', 'B', 1975, null);
    S.addDecadeTrack(by, 1960, 'c|z', 'Z', 'C', 1961, null);
    const f = S.decadeFile(by, 1);
    assert.deepStrictEqual(f.decades, [
        [1960, 1, [['Z', 'C', 1, 1961]]],
        [1970, 2, [['Y', 'B', 2, 1975, 1, 2]]]
    ]);
});
