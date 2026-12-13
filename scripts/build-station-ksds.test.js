'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseTitle, parseFeed } = require('./build-station-ksds.js');

test('parses time, track, artist and album', () => {
    const p = parseTitle('12/12/2026 4:36:00 PM-The Stolen Moment (Stolen Moments)-Oliver Nelson - Blues And The Abstract Truth');
    assert.strictEqual(p.local, '2026-12-12T16:36');
    assert.strictEqual(p.title, 'The Stolen Moment (Stolen Moments)');
    assert.strictEqual(p.artist, 'Oliver Nelson');
    assert.strictEqual(p.album, 'Blues And The Abstract Truth');
});

test('decodes entities and turns ~ into &', () => {
    const p = parseTitle('12/12/2026 4:27:00 PM-JoySpring-Clifford Brown~Max Roach Quintet - Brown &amp; Roach');
    assert.strictEqual(p.artist, 'Clifford Brown & Max Roach Quintet');
    assert.strictEqual(p.album, 'Brown & Roach');
});

test('offers every split when a hyphen is ambiguous, last first', () => {
    const p = parseTitle('1/5/2026 9:02:00 AM-Bye-Ya-Thelonious Monk - Monk');
    assert.strictEqual(p.local, '2026-01-05T09:02');
    assert.deepStrictEqual(p.splits.map(s => s.title), ['Bye-Ya', 'Bye']);
});

test('12 AM is midnight, and bad titles are skipped', () => {
    assert.strictEqual(parseTitle('3/1/2026 12:15:00 AM-A-B - C').local, '2026-03-01T00:15');
    const items = parseFeed('<rss><item><title>garbage</title></item><item><title>3/1/2026 1:00:00 PM-A-B - C</title><img src="http://img.liveradiolog.com/s/.jpg" /></item></rss>');
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].stationArt, null);
});
