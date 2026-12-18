const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('./build-sample-dump.js');

const tbl = rows => async fn => { rows.forEach(r => fn(r)); return rows.length; };

test('unescape handles COPY escapes and nulls', () => {
    assert.equal(D.unescape('\\N'), null);
    assert.equal(D.unescape('a\\tb\\\\c'), 'a\tb\\c');
});

test('buildFromTables links samples both ways and other versions', async () => {
    const tables = {
        link_type: tbl([['1', '', '0', 'g', 'recording', 'recording', 'samples material'], ['2', '', '0', 'g', 'recording', 'work', 'performance']]),
        link: tbl([['10', '1'], ['20', '2']]),
        artist_credit: tbl([['a', 'Bob James'], ['b', 'A Tribe Called Quest'], ['c', 'Someone']]),
        recording: tbl([['1', 'gid-n', 'Nautilus', 'a'], ['2', 'gid-c', 'Clap Your Hands', 'b'], ['3', 'gid-v', 'Nautilus (live)', 'c']]),
        l_recording_recording: tbl([['x', '10', '2', '1']]),
        l_recording_work: tbl([['y', '20', '1', 'w'], ['z', '20', '3', 'w']])
    };
    const { index, recordings } = await D.buildFromTables(tables, new Set(['bob james|nautilus']));
    assert.equal(recordings, 3);
    const e = index.get('bob james|nautilus');
    assert.equal(e.mbid, 'gid-n');
    assert.deepEqual(e.sampledBy.map(x => x.artist), ['A Tribe Called Quest']);
    assert.deepEqual(e.otherVersions.map(x => x.title), ['Nautilus (live)']);
    assert.equal(e.via, 'dump');
});
