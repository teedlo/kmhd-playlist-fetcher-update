'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { validate, liveSample } = require('./check-artist-links.js');
const { extractLinks } = require('./build-artist-links.js');

// Pad with valid entries so the "enough artists" floor doesn't hide the case under test.
function withFiller(extra) {
    const idx = {};
    for (let i = 0; i < 1200; i++) idx[`artist ${i}`] = [`https://a${i}.bandcamp.com/`, '', '', '', []];
    return { ...idx, ...extra };
}
const errs = extra => validate(withFiller(extra)).errors;

test('the committed artist-links/index.json passes every check', () => {
    const file = path.join(__dirname, '..', 'artist-links', 'index.json');
    const index = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Object.keys(index).length === 0) return;   // the empty seed file before the first build
    const { errors } = validate(index);
    assert.deepStrictEqual(errors.slice(0, 10), []);
});

test('a clean entry passes', () => {
    assert.deepStrictEqual(errs({ 'good band': ['https://good.bandcamp.com/', 'https://good.example/', '', '', [['Instagram', 'https://www.instagram.com/good/']]] }), []);
});

test('catches wrong categories', () => {
    assert.ok(errs({ x: ['', '', 'https://music.apple.com/us/artist/999447', '', []] }).some(e => /shop is a/.test(e)));
    assert.ok(errs({ x: ['https://notbandcamp.example/', '', '', '', []] }).some(e => /bandcamp is on/.test(e)));
    assert.ok(errs({ x: ['', 'https://www.facebook.com/x', '', '', []] }).some(e => /homepage is a/.test(e)));
    assert.ok(errs({ x: ['', '', '', 'https://x.bandcamp.com/', []] }).some(e => /support is a Bandcamp/.test(e)));
});

test('catches "More links" repeating the row or a chip', () => {
    assert.ok(errs({ x: ['', '', '', '', [['YouTube', 'https://www.youtube.com/x']]] }).some(e => /repeats the row/.test(e)));
    assert.ok(errs({ x: ['', 'https://x.example/', '', '', [['Site', 'https://x.example/']]] }).some(e => /repeats a chip/.test(e)));
    assert.ok(errs({ x: ['', '', '', '', [['Instagram', 'https://instagram.com/a'], ['Instagram', 'https://instagram.com/b']]] }).some(e => /two "Instagram"/.test(e)));
});

test('catches malformed data', () => {
    assert.ok(errs({ x: ['http://insecure.example/', '', '', '', []] }).some(e => /not https/.test(e)));
    assert.ok(errs({ x: ['', 'https://user:pw@x.example/', '', '', []] }).some(e => /credentials/.test(e)));
    assert.ok(errs({ x: ['', 'https://x.example/a b', '', '', []] }).some(e => /unsafe/.test(e)));
    assert.ok(errs({ x: ['', '', '', '', []] }).some(e => /no links/.test(e)));
    assert.ok(errs({ X: ['https://x.bandcamp.com/', '', '', '', []] }).some(e => /not normalised/.test(e)));
    assert.ok(errs({ x: 'oops' }).some(e => /wrong shape/.test(e)));
    assert.ok(validate({}).errors.some(e => /only 0 artists/.test(e)));
});

test('catches one URL claimed by many artists, and a big drop', () => {
    const many = {};
    for (let i = 0; i < 6; i++) many[`hub ${i}`] = ['', 'https://label.example/', '', '', []];
    assert.ok(errs(many).some(e => /used by 6 artists/.test(e)));
    assert.ok(validate(withFiller({}), withFiller({})).errors.length === 0);
    const big = {}; for (let i = 0; i < 2000; i++) big[`artist ${i}`] = ['https://a.bandcamp.com/x' + i, '', '', '', []];
    assert.ok(validate(withFiller({}), big).errors.some(e => /fell from/.test(e)));
});

test('extractLinks no longer puts streaming or repeats in More links', () => {
    const rel = (type, resource) => ({ type, url: { resource } });
    const out = extractLinks({ relations: [
        rel('youtube', 'https://www.youtube.com/@x'),
        rel('streaming', 'https://open.spotify.com/artist/1'),
        rel('purchase for download', 'https://music.apple.com/us/artist/999447'),
        rel('social network', 'https://www.instagram.com/x/'),
        rel('social network', 'https://www.instagram.com/x2/'),
        rel('social network', 'https://x.bandcamp.com/'),
        rel('official homepage', 'https://x.example/'),
        rel('blog', 'https://x.example/')
    ] });
    assert.deepStrictEqual(out, ['https://x.bandcamp.com/', 'https://x.example/', '', '', [['Instagram', 'https://www.instagram.com/x/']]]);
});

test('liveSample counts 404s and network errors as dead, 403 as alive', async () => {
    const idx = { a: ['https://ok.example/', 'https://gone.example/', 'https://blocked.example/', 'https://down.example/', []] };
    const fake = async u => {
        if (u.includes('down')) throw new Error('dns');
        return { status: u.includes('gone') ? 404 : u.includes('blocked') ? 403 : 200 };
    };
    const r = await liveSample(idx, 10, fake);
    assert.strictEqual(r.checked, 4);
    assert.strictEqual(r.dead.length, 2);
});

test('pruneShared removes hub URLs and empty entries; extractLinks keeps one URL per slot', () => {
    const { pruneShared } = require('./build-artist-links.js');
    const idx = {};
    for (let i = 0; i < 6; i++) idx[`hub ${i}`] = ['', 'https://label.example/', '', '', []];
    idx.solo = ['https://solo.bandcamp.com/', 'https://label.example/', '', '', []];
    const out = pruneShared(idx);
    assert.deepStrictEqual(Object.keys(out), ['solo']);
    assert.strictEqual(out.solo[1], '');
    const rel = (type, resource) => ({ type, url: { resource } });
    assert.deepStrictEqual(extractLinks({ relations: [rel('official homepage', 'https://x.example/'), rel('purchase for mail-order', 'https://x.example/')] }),
        ['', 'https://x.example/', '', '', []]);
});

test('Facebook links never appear anywhere', () => {
    assert.ok(errs({ x: ['', '', '', '', [['Facebook', 'https://www.facebook.com/x']]] }).some(e => /repeats the row/.test(e)));
    const rel = (type, resource) => ({ type, url: { resource } });
    assert.deepStrictEqual(extractLinks({ relations: [rel('social network', 'https://www.facebook.com/x'), rel('official homepage', 'https://x.example/')] }),
        ['', 'https://x.example/', '', '', []]);
});
