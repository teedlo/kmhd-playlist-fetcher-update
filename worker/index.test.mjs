// Unit tests for the Cloudflare Worker (run by `node --test`, which gates deploys).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { isValidDay, cleanEnrich } from './index.mjs';

const store = new Map();
globalThis.caches = { default: { match: async k => store.get(k.url)?.clone(), put: async (k, r) => { store.set(k.url, r); } } };
const ctx = { waitUntil: p => p };
const fetched = [];
globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response('[{"title":"x"}]', { headers: { 'Content-Type': 'application/json' } }); };

function kv() { const m = new Map(); return { get: async (k, t) => m.has(k) ? JSON.parse(m.get(k)) : null, put: async (k, v) => { m.set(k, v); }, m }; }
const req = (path, init = {}, origin = 'https://teedlo.com') =>
  new Request('https://kmhd-playlist-cache.teedlo.workers.dev' + path, { ...init, headers: { ...(origin ? { Origin: origin } : {}), ...(init.headers || {}) } });

test('day: fetches only KMHD, with allowed-origin CORS', async () => {
  const r = await worker.fetch(req('/?day=2026-12-01'), {}, ctx);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), [{ title: 'x' }]);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://teedlo.com');
  assert.ok(fetched.at(-1).startsWith('https://www.kmhd.org/pf/api/v3/content/fetch/playlist?query='));
});

test('day: playlist.teedlo.com allowed, other origins get no CORS header', async () => {
  const ok = await worker.fetch(req('/?day=2026-12-02', {}, 'https://playlist.teedlo.com'), {}, ctx);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'https://playlist.teedlo.com');
  const bad = await worker.fetch(req('/?day=2026-12-02', {}, 'https://evil.example'), {}, ctx);
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
});

test('not an open proxy: url/host params, extra params, other paths and methods refused', async () => {
  const before = fetched.length;
  for (const [path, init] of [
    ['/?url=https://example.com'], ['/?day=2026-12-01&url=https://example.com'], ['/https://example.com'],
    ['/?day=../../etc'], ['/?day=2026-02-30'], ['/?day=2026-12-01', { method: 'PUT' }]
  ]) {
    const r = await worker.fetch(req(path, init), {}, ctx);
    assert.ok(r.status >= 400, path + ' -> ' + r.status);
  }
  assert.equal(fetched.length, before, 'no upstream fetch for rejected requests');
});

test('isValidDay', () => {
  assert.ok(isValidDay('2014-01-01'));
  assert.ok(!isValidDay('2026-13-01'));
  assert.ok(!isValidDay('20261201'));
});

test('cleanEnrich keeps Apple links only', () => {
  const c = cleanEnrich({
    trackViewUrl: 'https://music.apple.com/us/album/x/1?i=2', artworkUrl100: 'https://is1-ssl.mzstatic.com/a.jpg',
    artistViewUrl: 'https://evil.example/x', previewUrl: 'javascript:alert(1)', primaryGenreName: 'Jazz', extra: 'drop me'
  });
  assert.equal(c.trackViewUrl, 'https://music.apple.com/us/album/x/1?i=2');
  assert.equal(c.artistViewUrl, null);
  assert.equal(c.previewUrl, null);
  assert.equal(c.extra, undefined);
  assert.equal(cleanEnrich({ trackViewUrl: 'https://evil.example/' }), null);
});

test('enrich: write needs key, read returns cleaned entry', async () => {
  const env = { ENRICH: kv(), PURGE_KEY: 'k' };
  const body = d => JSON.stringify({ title: 'So What', artist: 'Miles Davis', key: d.key, data: { trackViewUrl: 'https://music.apple.com/us/album/x/1?i=2' } });
  const post = key => worker.fetch(req('/?type=enrich', { method: 'POST', body: body({ key }), headers: { 'Content-Type': 'application/json' } }), env, ctx);
  assert.equal((await post('wrong')).status, 403);
  assert.equal((await post('k')).status, 204);
  const r = await worker.fetch(req('/?type=enrich&title=So%20What&artist=Miles%20Davis'), env, ctx);
  assert.equal((await r.json()).trackViewUrl, 'https://music.apple.com/us/album/x/1?i=2');
  const evil = await worker.fetch(req('/?type=enrich', { method: 'POST', body: body({ key: 'k' }) }, 'https://evil.example'), env, ctx);
  assert.equal(evil.status, 403);
});
