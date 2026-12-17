const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('./build-sample-dump.js');

const rec = (id, title, artist, rels) => JSON.stringify({
    id, title, 'artist-credit': [{ name: artist, joinphrase: '' }],
    relations: rels.map(([dir, tid, ttitle]) => ({ type: 'samples material', 'target-type': 'recording', direction: dir, recording: { id: tid, title: ttitle } }))
});

test('parseRecording keeps only recordings with sample relations', () => {
    assert.equal(D.parseRecording(JSON.stringify({ id: 'x', title: 't', relations: [] })), null);
    const r = D.parseRecording(rec('n', 'Nautilus', 'Bob James', [['backward', 'c', 'Clap Your Hands']]));
    assert.deepEqual(r.rels, [{ dir: 'b', id: 'c', title: 'Clap Your Hands' }]);
    assert.equal(r.artist, 'Bob James');
});

test('buildIndex names both ends and merges same-name recordings', () => {
    const recs = [
        rec('n1', 'Nautilus', 'Bob James', [['backward', 'c', 'Clap Your Hands']]),
        rec('n2', 'Nautilus', 'Bob James', [['backward', 'c', 'Clap Your Hands'], ['backward', 'g', 'Daytona 500']]),
        rec('c', 'Clap Your Hands', 'A Tribe Called Quest', [['forward', 'n1', 'Nautilus']]),
        rec('g', 'Daytona 500', 'Ghostface Killah', [['forward', 'n2', 'Nautilus']])
    ].map(D.parseRecording);
    const idx = D.buildIndex(recs);
    const e = idx.get('bob james|nautilus');
    assert.deepEqual(e.sampledBy.map(x => x.artist), ['A Tribe Called Quest', 'Ghostface Killah']);
    assert.equal(e.via, 'dump');
    assert.equal(idx.get('a tribe called quest|clap your hands').samples[0].artist, 'Bob James');
});
