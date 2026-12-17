// Unit tests for scripts/build-relations.js, run with Node's built-in test
// runner (`node --test` from the repo root). Network is stubbed: no test
// here talks to MusicBrainz.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('./build-relations.js');

function jsonResponse(status, body) {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// A fetch stub that answers every call in order (each entry a
// Response-like object or an Error to throw) and records the URLs it saw.
function scriptedFetch(script) {
    const calls = [];
    const fn = async url => {
        calls.push(url);
        const next = script.shift();
        if (next instanceof Error) throw next;
        if (!next) throw new Error('unexpected fetch: ' + url);
        return next;
    };
    fn.calls = calls;
    return fn;
}

function fastCallOptions(extra) {
    let clock = 0;
    return { intervalMs: 0, sleep: async ms => { clock += ms; }, now: () => clock, ...extra };
}

const NAUTILUS_SEARCH = {
    recordings: [
        { id: 'ad060fd5-recording', score: 100, title: 'Nautilus', 'artist-credit': [{ name: 'Bob James', joinphrase: '' }] }
    ]
};

const NAUTILUS_DETAIL = {
    id: 'ad060fd5-recording',
    relations: [
        {
            type: 'samples material', 'target-type': 'recording', direction: 'backward',
            recording: { id: 'c5d60ff2-clap', title: 'Clap Your Hands', 'artist-credit': [{ name: 'A Tribe Called Quest', joinphrase: '' }] }
        },
        {
            type: 'performance', 'target-type': 'work',
            work: { id: 'work-nautilus' }
        }
    ]
};

const NAUTILUS_WORK = {
    id: 'work-nautilus',
    relations: [
        { 'target-type': 'recording', recording: { id: 'ad060fd5-recording', title: 'Nautilus', 'artist-credit': [{ name: 'Bob James', joinphrase: '' }] } },
        { 'target-type': 'recording', recording: { id: 'other-version', title: 'Nautilus (Live)', 'artist-credit': [{ name: 'Bob James', joinphrase: '' }] } }
    ]
};

// ---------------- keys ----------------

test('relationKeys: dedupes by artist|title, skips blanks and station legal IDs', () => {
    const keys = R.relationKeys([
        { title: 'Nautilus', artist: 'Bob James' },
        { title: 'NAUTILUS', artist: 'bob james' },       // same key
        { title: '', artist: 'Nobody' },                  // no title
        { title: 'Untitled', artist: '' },                // no artist
        { title: 'Legal ID Hannah Music', artist: 'Hannah' }   // station ID
    ]);
    assert.deepEqual([...keys.keys()], ['bob james|nautilus']);
    assert.deepEqual(keys.get('bob james|nautilus'), { artist: 'Bob James', title: 'Nautilus', playCount: 2 });
    assert.deepEqual(R.relationKeys(null).size, 0);
});

test('relationKeys: playCount tallies every play of a unique track, not just its first', () => {
    const keys = R.relationKeys([
        { title: 'Fresh', artist: 'Quakers' },
        { title: 'Fresh', artist: 'Quakers' },
        { title: 'Fresh', artist: 'Quakers' },
        { title: 'Circles', artist: 'DJ Day' }
    ]);
    assert.equal(keys.get('quakers|fresh').playCount, 3);
    assert.equal(keys.get('dj day|circles').playCount, 1);
});

// ---------------- URL builders ----------------

test('mbSearchUrl: quotes and escapes artist/title into a Lucene query', () => {
    const url = R.mbSearchUrl({ artist: 'Art "Blakey"', title: 'A Night' });
    assert.ok(url.startsWith('https://musicbrainz.org/ws/2/recording?query='));
    const q = decodeURIComponent(url.split('query=')[1].split('&')[0]);
    assert.equal(q, 'artist:"Art \\"Blakey\\"" AND recording:"A Night"');
});

test('mbRecordingUrl/mbWorkUrl: include the relationship + artist-credit incs', () => {
    assert.equal(R.mbRecordingUrl('abc'), 'https://musicbrainz.org/ws/2/recording/abc?inc=recording-rels+work-rels+artist-credits&fmt=json');
    assert.equal(R.mbWorkUrl('xyz'), 'https://musicbrainz.org/ws/2/work/xyz?inc=recording-rels+artist-credits&fmt=json');
});

// ---------------- matching ----------------

test('creditName: joins artist-credit parts by their own joinphrase', () => {
    assert.equal(R.creditName([{ name: 'Bob James', joinphrase: '' }]), 'Bob James');
    assert.equal(R.creditName([{ name: 'A', joinphrase: ' feat. ' }, { name: 'B', joinphrase: '' }]), 'A feat. B');
    assert.equal(R.creditName(null), '');
});

test('pickBestMatch: requires both a high score and a matching artist name', () => {
    const meta = { artist: 'Bob James', title: 'Nautilus' };
    assert.equal(R.pickBestMatch(NAUTILUS_SEARCH, meta, 90).id, 'ad060fd5-recording');
    assert.equal(R.pickBestMatch({ recordings: [{ id: 'x', score: 50, title: 'Nautilus', 'artist-credit': [{ name: 'Bob James' }] }] }, meta, 90), null, 'low score rejected');
    assert.equal(R.pickBestMatch({ recordings: [{ id: 'x', score: 100, title: 'Nautilus', 'artist-credit': [{ name: 'Someone Else' }] }] }, meta, 90), null, 'wrong artist rejected');
    assert.equal(R.pickBestMatch(null, meta, 90), null);
});

// ---------------- relation parsing ----------------

test('parseRecordingRelations: direction "backward" is sampledBy, "forward" is samples, notes the work id', () => {
    const { samples, sampledBy, workId } = R.parseRecordingRelations(NAUTILUS_DETAIL);
    assert.deepEqual(samples, []);
    assert.deepEqual(sampledBy, [{ artist: 'A Tribe Called Quest', title: 'Clap Your Hands', mbid: 'c5d60ff2-clap' }]);
    assert.equal(workId, 'work-nautilus');
});

test('parseRecordingRelations: a forward "samples material" relation lands under samples', () => {
    const data = { relations: [{ type: 'samples material', 'target-type': 'recording', direction: 'forward', recording: { id: 'x', title: 'Y', 'artist-credit': [{ name: 'Z', joinphrase: '' }] } }] };
    const { samples, sampledBy } = R.parseRecordingRelations(data);
    assert.deepEqual(samples, [{ artist: 'Z', title: 'Y', mbid: 'x' }]);
    assert.deepEqual(sampledBy, []);
});

test('parseRecordingRelations: no relations at all is empty, not a crash', () => {
    assert.deepEqual(R.parseRecordingRelations({}), { samples: [], sampledBy: [], workId: null });
    assert.deepEqual(R.parseRecordingRelations(null), { samples: [], sampledBy: [], workId: null });
});

test('parseWorkRecordings: every sibling recording except the track itself', () => {
    const versions = R.parseWorkRecordings(NAUTILUS_WORK, 'ad060fd5-recording');
    assert.deepEqual(versions, [{ artist: 'Bob James', title: 'Nautilus (Live)', mbid: 'other-version' }]);
});

test('parseWorkRecordings: dedupes near-duplicate MusicBrainz recordings by artist+title, not mbid', () => {
    const data = {
        relations: [
            { 'target-type': 'recording', recording: { id: 'a', title: 'Nautilus', 'artist-credit': [{ name: 'Bob James', joinphrase: '' }] } },
            { 'target-type': 'recording', recording: { id: 'b', title: 'NAUTILUS', 'artist-credit': [{ name: 'bob james', joinphrase: '' }] } },
            { 'target-type': 'recording', recording: { id: 'c', title: 'Nautilus (Live)', 'artist-credit': [{ name: 'Bob James', joinphrase: '' }] } }
        ]
    };
    const versions = R.parseWorkRecordings(data, 'self');
    assert.deepEqual(versions, [
        { artist: 'Bob James', title: 'Nautilus', mbid: 'a' },
        { artist: 'Bob James', title: 'Nautilus (Live)', mbid: 'c' }
    ]);
});

// ---------------- throttled call ----------------

test('makeThrottledCall: spaces calls out by intervalMs', async () => {
    const sleeps = [];
    let clock = 0;
    const fetch = scriptedFetch([jsonResponse(200, {}), jsonResponse(200, {})]);
    const call = R.makeThrottledCall({ fetch, intervalMs: 300, now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms; } });
    await call('https://x/1');
    await call('https://x/2');
    assert.deepEqual(sleeps, [300]);
});

test('makeThrottledCall: retries 503/429/5xx with doubling backoff, then succeeds', async () => {
    const fetch = scriptedFetch([jsonResponse(503, {}), jsonResponse(429, {}), jsonResponse(200, { ok: true })]);
    const logs = [];
    const call = R.makeThrottledCall(fastCallOptions({ fetch, backoffMs: 2000, log: m => logs.push(m) }));
    const r = await call('https://x');
    assert.deepEqual(r.data, { ok: true });
    assert.equal(call.stats.retries, 2);
    assert.match(logs[0], /503/);
});

test('makeThrottledCall: an ordinary 4xx is skipped, not retried', async () => {
    const fetch = scriptedFetch([jsonResponse(404, {})]);
    const call = R.makeThrottledCall(fastCallOptions({ fetch }));
    const r = await call('https://x');
    assert.match(r.skipped, /404/);
    assert.equal(call.stats.retries, 0);
});

test('makeThrottledCall: skips one stuck call, stops after maxExhausted in a row', async () => {
    const fetch = scriptedFetch([
        jsonResponse(503, {}), jsonResponse(503, {}),            // x: gives up -> skipped
        jsonResponse(200, { ok: 1 }),                             // y: fine, resets the streak
        jsonResponse(503, {}), jsonResponse(503, {}),            // z1: give-up 1
        jsonResponse(503, {}), jsonResponse(503, {})             // z2: give-up 2 -> unavailable
    ]);
    const call = R.makeThrottledCall(fastCallOptions({ fetch, maxAttempts: 2, maxExhausted: 2, cooldownMs: 1000 }));
    assert.ok((await call('https://x')).skipped);
    assert.deepEqual((await call('https://y')).data, { ok: 1 });
    assert.ok((await call('https://z1')).skipped);
    await assert.rejects(() => call('https://z2'), R.LookupUnavailable);
    await assert.rejects(() => call('https://w'), R.LookupUnavailable);
    assert.equal(fetch.calls.length, 7, 'no further network calls once unavailable');
});

test('makeThrottledCall: sends a descriptive User-Agent', async () => {
    let headers;
    const fetch = async (url, init) => { headers = init.headers; return jsonResponse(200, {}); };
    const call = R.makeThrottledCall(fastCallOptions({ fetch }));
    await call('https://x');
    assert.match(headers['User-Agent'], /pge@teedlo\.com/);
});

// ---------------- resolveTrack ----------------

test('resolveTrack: a full match returns samples, sampledBy and otherVersions in one flow', async () => {
    const fetch = scriptedFetch([jsonResponse(200, NAUTILUS_SEARCH), jsonResponse(200, NAUTILUS_DETAIL), jsonResponse(200, NAUTILUS_WORK)]);
    const call = R.makeThrottledCall(fastCallOptions({ fetch }));
    const { entry } = await R.resolveTrack({ artist: 'Bob James', title: 'Nautilus' }, call);
    assert.equal(entry.mbid, 'ad060fd5-recording');
    assert.equal(entry.sampledBy.length, 1);
    assert.equal(entry.otherVersions.length, 1);
    assert.equal(fetch.calls.length, 3);
});

test('resolveTrack: no confident match is a confirmed empty entry, not a skip', async () => {
    const fetch = scriptedFetch([jsonResponse(200, { recordings: [] })]);
    const call = R.makeThrottledCall(fastCallOptions({ fetch }));
    const { entry } = await R.resolveTrack({ artist: 'Nobody', title: 'Nothing' }, call);
    assert.deepEqual(entry, { mbid: null, samples: [], sampledBy: [], workId: null, otherVersions: [] });
    assert.equal(fetch.calls.length, 1, 'only the search call is spent');
});

test('resolveTrack: no work relation skips the work call entirely', async () => {
    const detailNoWork = { relations: [] };
    const fetch = scriptedFetch([jsonResponse(200, NAUTILUS_SEARCH), jsonResponse(200, detailNoWork)]);
    const call = R.makeThrottledCall(fastCallOptions({ fetch }));
    const { entry } = await R.resolveTrack({ artist: 'Bob James', title: 'Nautilus' }, call);
    assert.equal(entry.workId, null);
    assert.equal(fetch.calls.length, 2);
});

test('resolveTrack: an ordinary skip on the search call is left unresolved, not recorded', async () => {
    const fetch = scriptedFetch([jsonResponse(400, {})]);
    const call = R.makeThrottledCall(fastCallOptions({ fetch }));
    const r = await R.resolveTrack({ artist: 'A', title: 'B' }, call);
    assert.match(r.skipped, /400/);
});

// ---------------- files ----------------

test('serializeRelationsFile: sorted, one track per line, deterministic', () => {
    const tracks = {
        'z|z': { mbid: null, samples: [], sampledBy: [], workId: null, otherVersions: [] },
        'a|a': { mbid: 'x', samples: [], sampledBy: [{ artist: 'B', title: 'C', mbid: 'y' }], workId: null, otherVersions: [] }
    };
    const text = R.serializeRelationsFile(tracks);
    const parsed = JSON.parse(text);
    assert.deepEqual(Object.keys(parsed.tracks), ['a|a', 'z|z']);
    assert.deepEqual(parsed.tracks['a|a'], tracks['a|a']);
    const lines = text.split('\n');
    assert.ok(lines.some(l => l.startsWith('    "a|a": {')), 'each track on its own line');
    assert.equal(R.serializeRelationsFile(tracks), text, 'deterministic');
});

test('loadKnown: reads an existing relations.json, empty object when missing or malformed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relations-'));
    const file = path.join(dir, 'relations.json');
    fs.writeFileSync(file, JSON.stringify({ tracks: { 'a|a': { mbid: 'x', samples: [], sampledBy: [], workId: null, otherVersions: [] } } }));
    assert.deepEqual(R.loadKnown(file), { 'a|a': { mbid: 'x', samples: [], sampledBy: [], workId: null, otherVersions: [] } });
    assert.deepEqual(R.loadKnown(path.join(dir, 'missing.json')), {});
    fs.writeFileSync(path.join(dir, 'bad.json'), 'not json');
    assert.deepEqual(R.loadKnown(path.join(dir, 'bad.json')), {});
});

test('parseArgs: rejects unknown flags and bad values', () => {
    assert.throws(() => R.parseArgs(['--nope']), /Unknown option/);
    assert.throws(() => R.parseArgs(['--max-lookups', 'many']), /needs a number/);
    assert.equal(R.parseArgs(['--interval-ms', '50', '--dry-run']).intervalMs, 50);
    assert.equal(R.parseArgs(['--dry-run']).dryRun, true);
    assert.equal(R.parseArgs(['--source', 'x.json', '--out', 'y.json']).source, 'x.json');
    assert.equal(R.parseArgs(['--time-budget-ms', '90000']).timeBudgetMs, 90000);
});

// ---------------- daily playlist coverage + page-facing files ----------------

test('enrichKeys reads every day file newest first and skips ambiguous keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-enrich-'));
    fs.writeFileSync(path.join(dir, '2026-01-01.json'), JSON.stringify({ tracks: { 'old artist|old song': null, 'shared|song': null } }));
    fs.writeFileSync(path.join(dir, '2026-02-01.json'), JSON.stringify({ tracks: { 'new artist|new song': null, 'shared|song': null, 'a|b|c': null } }));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
    const keys = R.enrichKeys(dir);
    assert.deepEqual([...keys.keys()], ['new artist|new song', 'shared|song', 'old artist|old song']);
    assert.deepEqual(keys.get('new artist|new song'), { artist: 'new artist', title: 'new song' });
});

test('enrichKeys returns an empty map for a missing directory', () => {
    assert.equal(R.enrichKeys(path.join(os.tmpdir(), 'does-not-exist-' + Date.now())).size, 0);
});

test('liteEntry drops empty entries, mbids of refs, and caps other versions', () => {
    assert.equal(R.liteEntry({ mbid: null, samples: [], sampledBy: [], workId: null, otherVersions: [] }), null);
    const versions = Array.from({ length: R.LITE_MAX_VERSIONS + 3 }, (_, i) => ({ artist: 'A' + i, title: 'T', mbid: 'm' + i }));
    const e = R.liteEntry({ mbid: 'self', samples: [{ artist: 'X', title: 'Y', mbid: 'z' }], sampledBy: [], workId: 'w', otherVersions: versions });
    assert.deepEqual(e.samples, [{ artist: 'X', title: 'Y' }]);
    assert.equal(e.sampledBy, undefined);
    assert.equal(e.otherVersions.length, R.LITE_MAX_VERSIONS);
    assert.equal(e.versionsTotal, R.LITE_MAX_VERSIONS + 3);
    assert.equal(e.workId, 'w');
    assert.equal(e.mbid, 'self');
});

test('buildLiteFiles writes an index of counts and puts each entry in its shard', () => {
    const PlaylistUtils = require('../playlist-utils.js');
    const tracks = {
        'bob james|nautilus': { mbid: 'n', samples: [], sampledBy: [{ artist: 'ATCQ', title: 'Clap', mbid: 'c' }], workId: 'w', otherVersions: [{ artist: 'B', title: 'N', mbid: 'v' }] },
        'nobody|nothing': { mbid: null, samples: [], sampledBy: [], workId: null, otherVersions: [] }
    };
    const files = R.buildLiteFiles(tracks);
    assert.deepEqual(JSON.parse(files['index.json']), { 'bob james|nautilus': [0, 1, 1] });
    const shard = PlaylistUtils.relationsShard('bob james|nautilus');
    assert.deepEqual(Object.keys(files).sort(), [`${shard}.json`, 'index.json'].sort());
    assert.equal(JSON.parse(files[`${shard}.json`])['bob james|nautilus'].sampledBy[0].title, 'Clap');
});

test('writeLiteFiles removes shards that no longer have entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-lite-'));
    fs.writeFileSync(path.join(dir, 'zz.json'), 'keep: not a shard name');
    fs.writeFileSync(path.join(dir, 'ff.json'), '{}');
    R.writeLiteFiles(dir, {});
    assert.deepEqual(fs.readdirSync(dir).sort(), ['index.json', 'zz.json']);
});

// ---------------- album names for related songs ----------------

const rel = (title, date, primary, secondary, status) => ({
    title, date, status: status || 'Official',
    'release-group': { 'primary-type': primary, 'secondary-types': secondary || [] }
});

test('pickAlbum prefers the earliest original album over compilations, live and later reissues', () => {
    const data = { releases: [
        rel('Greatest Hits', '1970-01-01', 'Album', ['Compilation']),
        rel('Live at the Hall', '1968-05-01', 'Album', ['Live']),
        rel('Nautilus (single)', '1973-01-01', 'Single'),
        rel('One (Remastered)', '1999-02-02', 'Album'),
        rel('One', '1974-03-01', 'Album'),
        rel('Bootleg', '1972-01-01', 'Album', [], 'Bootleg')
    ] };
    assert.equal(R.pickAlbum(data), 'One');
});

test('pickAlbum falls back to a single, puts undated releases last, and gives null when nothing fits', () => {
    assert.equal(R.pickAlbum({ releases: [rel('Undated', undefined, 'Single'), rel('Dated', '1980', 'Single')] }), 'Dated');
    assert.equal(R.pickAlbum({ releases: [rel('Best Of', '1990', 'Album', ['Compilation'])] }), null);
    assert.equal(R.pickAlbum({}), null);
});

test('visibleRefs covers samples, sampled-in and capped versions with mbids', () => {
    const versions = Array.from({ length: R.LITE_MAX_VERSIONS + 2 }, (_, i) => ({ artist: 'a', title: 't', mbid: 'v' + i }));
    const refs = R.visibleRefs({ samples: [{ artist: 'x', title: 'y', mbid: 's' }], sampledBy: [{ artist: 'x', title: 'z' }], otherVersions: versions });
    assert.equal(refs.length, 1 + R.LITE_MAX_VERSIONS);
    assert.equal(refs[0].mbid, 's');
});

test('liteEntry adds a known album to each related song', () => {
    const e = R.liteEntry(
        { mbid: 'self', samples: [{ artist: 'X', title: 'Y', mbid: 'm1' }], sampledBy: [{ artist: 'P', title: 'Q', mbid: 'm2' }], otherVersions: [] },
        { m1: 'The Album', m2: null }
    );
    assert.deepEqual(e.samples, [{ artist: 'X', title: 'Y', album: 'The Album' }]);
    assert.deepEqual(e.sampledBy, [{ artist: 'P', title: 'Q' }]);
});

// ---------------- exact Apple Music links for related songs ----------------

test('appleIds pulls track and album ids from compact or verbose entries', () => {
    assert.deepEqual(R.appleIds({ t: 5, c: 7, g: 'Jazz' }), { t: 5, c: 7 });
    assert.deepEqual(R.appleIds({ trackViewUrl: 'https://music.apple.com/us/album/some-album/7?i=5&uo=4' }), { t: 5, c: 7 });
    assert.equal(R.appleIds({ g: 'Jazz' }), null);
});

test('seedItunesRefsFromEnrich fills wanted keys that KMHD played with a match', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-seed-'));
    fs.writeFileSync(path.join(dir, '2026-03-01.json'), JSON.stringify({ tracks: {
        'bob james|nautilus': { t: 11, c: 22 },
        'nobody|nothing': null,
        'not|wanted': { t: 1, c: 2 }
    } }));
    const cache = {};
    const wanted = new Map([['bob james|nautilus', {}], ['nobody|nothing', {}]]);
    assert.equal(R.seedItunesRefsFromEnrich(dir, wanted, cache), 1);
    assert.deepEqual(cache, { 'bob james|nautilus': { t: 11, c: 22 } });
});

test('liteEntry carries exact Apple Music ids onto related songs', () => {
    const e = R.liteEntry(
        { mbid: 's', samples: [{ artist: 'Bob James', title: 'Nautilus', mbid: 'm' }], sampledBy: [], otherVersions: [] },
        {}, { 'bob james|nautilus': { t: 11, c: 22 } }
    );
    assert.deepEqual(e.samples, [{ artist: 'Bob James', title: 'Nautilus', t: 11, c: 22 }]);
});

// ---------------- Sample discovery ----------------

test('buildDiscovery lists only sampling tracks, newest played first, with names and previews', () => {
    const tracks = {
        'bob james|nautilus': { samples: [], sampledBy: [{ artist: 'ATCQ', title: 'Clap Your Hands' }], otherVersions: [] },
        'common|nag champa': { samples: [{ artist: 'Hugh Hopper', title: 'Morning Order' }], sampledBy: [], otherVersions: [] },
        'only|versions': { samples: [], sampledBy: [], otherVersions: [{ artist: 'x', title: 'y' }] }
    };
    const names = new Map([['bob james|nautilus', { artist: 'Bob James', title: 'Nautilus', album: 'One' }]]);
    const plays = new Map([
        ['bob james|nautilus', { last: '2026-01-02', days: 3, entry: { t: 1, c: 2 } }],
        ['common|nag champa', { last: '2026-05-01', days: 1, entry: null }]
    ]);
    const list = R.buildDiscovery(tracks, names, plays);
    assert.deepEqual(list.map(i => i.key), ['common|nag champa', 'bob james|nautilus']);
    assert.equal(list[0].artist, 'Common');
    assert.equal(list[0].title, 'Nag Champa');
    assert.deepEqual(list[0].sp, ['Morning Order — Hugh Hopper']);
    assert.equal(list[1].album, 'One');
    assert.equal(list[1].days, 3);
    assert.deepEqual(list[1].e, { t: 1, c: 2 });
});

test('displayCase capitalizes word starts only', () => {
    assert.equal(R.displayCase("don't stop (live) a-ha"), "Don't Stop (Live) A-Ha");
});

test('buildSampleStats counts totals and ranks samplers by songs sampled', () => {
    const tracks = {
        'a|one': { mbid: 'm', samples: [], sampledBy: [{ artist: 'J Dilla', title: 'x' }, { artist: 'j dilla', title: 'y' }], otherVersions: [] },
        'b|two': { mbid: 'n', samples: [{ artist: 'Z', title: 'z' }], sampledBy: [{ artist: 'J Dilla', title: 'q' }, { artist: 'Madlib', title: 'r' }], otherVersions: [] },
        'c|three': { mbid: null, samples: [], sampledBy: [], otherVersions: [] }
    };
    const st = R.buildSampleStats(tracks, [{ key: 'a|one' }, { key: 'b|two' }]);
    assert.deepEqual(st.totals, { checked: 3, matched: 2, sample: 1, sampled: 2, links: 5 });
    assert.equal(st.samplers[0].artist, 'J Dilla');
    assert.deepEqual(st.samplers[0].keys, ['a|one', 'b|two']);
    assert.equal(st.samplers[1].artist, 'Madlib');
});
