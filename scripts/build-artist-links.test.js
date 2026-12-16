'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { pickArtist, extractLinks } = require('./build-artist-links.js');

test('pickArtist needs one exact, high-score name match', () => {
    const d = { artists: [{ id: 'a', name: 'Kamasi Washington', score: 100 }, { id: 'b', name: 'Kamasi Washington Jr', score: 90 }] };
    assert.strictEqual(pickArtist(d, 'kamasi washington').id, 'a');
    assert.strictEqual(pickArtist({ artists: [{ id: 'a', name: 'X', score: 100 }, { id: 'b', name: 'x', score: 100 }] }, 'x'), null);
    assert.strictEqual(pickArtist({ artists: [{ id: 'a', name: 'X', score: 60 }] }, 'x'), null);
});

test('extractLinks takes bandcamp and homepage, https only, skips ended', () => {
    const rels = [
        { type: 'official homepage', url: { resource: 'http://insecure.example/' } },
        { type: 'official homepage', url: { resource: 'https://band.example/' } },
        { type: 'bandcamp', ended: true, url: { resource: 'https://old.bandcamp.com/' } },
        { type: 'social network', url: { resource: 'https://band.bandcamp.com/' } }
    ];
    assert.deepStrictEqual(extractLinks({ relations: rels }), ['https://band.bandcamp.com/', 'https://band.example/']);
});
