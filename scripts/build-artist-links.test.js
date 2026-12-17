'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { extractLinks, considerArtist, resolve } = require('./build-artist-links.js');

const rel = (type, resource, extra) => ({ type, url: { resource }, ...extra });

test('extractLinks takes bandcamp and homepage, https only, skips ended', () => {
    const a = { relations: [
        rel('official homepage', 'http://insecure.example/'),
        rel('official homepage', 'https://band.example/'),
        rel('bandcamp', 'https://old.bandcamp.com/', { ended: true }),
        rel('social network', 'https://band.bandcamp.com/')
    ] };
    assert.deepStrictEqual(extractLinks(a), ['https://band.bandcamp.com/', 'https://band.example/', '', '', []]);
});

test('resolve uses a unique name, matches aliases, skips shared names', () => {
    const wanted = new Set(['kamasi washington', 'the band', 'prince']);
    const found = new Map();
    considerArtist({ name: 'Kamasi Washington', relations: [rel('bandcamp', 'https://k.bandcamp.com/')] }, wanted, found);
    considerArtist({ name: 'Band, The', aliases: [{ name: 'The Band' }], relations: [rel('official homepage', 'https://band.example/')] }, wanted, found);
    considerArtist({ name: 'Prince', relations: [rel('official homepage', 'https://prince.example/')] }, wanted, found);
    considerArtist({ name: 'Prince', relations: [] }, wanted, found);
    considerArtist({ name: 'Someone Else', relations: [rel('bandcamp', 'https://x.bandcamp.com/')] }, wanted, found);
    assert.deepStrictEqual(resolve(found), {
        'kamasi washington': ['https://k.bandcamp.com/', '', '', '', []],
        'the band': ['', 'https://band.example/', '', '', []]
    });
});

test('extractLinks keeps shop, support and labelled socials, drops databases', () => {
    const a = { relations: [
        rel('purchase for mail-order', 'https://shop.example/'),
        rel('crowdfunding', 'https://www.patreon.com/band'),
        rel('social network', 'https://www.instagram.com/band/'),
        rel('social network', 'https://www.instagram.com/band/'),
        rel('discogs', 'https://www.discogs.com/artist/1')
    ] };
    assert.deepStrictEqual(extractLinks(a), ['', '', 'https://shop.example/', 'https://www.patreon.com/band',
        [['Instagram', 'https://www.instagram.com/band/']]]);
});

test('Shop is mail-order only; Apple, Amazon and download stores are dropped', () => {
    const a = { relations: [
        rel('purchase for download', 'https://music.apple.com/us/artist/999447'),
        rel('purchase for mail-order', 'https://www.amazon.com/dp/x'),
        rel('purchase for download', 'https://store.example/dl'),
        rel('purchase for mail-order', 'https://merch.example/')
    ] };
    assert.deepStrictEqual(extractLinks(a), ['', '', 'https://merch.example/', '', []]);
});
