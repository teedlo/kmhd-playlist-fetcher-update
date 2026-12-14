// One-off probe: how many recent KMHD albums have player credits on MusicBrainz?
// Samples N random distinct albums from the last 14 days of plays/, 1.1 s between calls.
const fs = require('fs');
const path = require('path');
const UA = 'kmhd-playlist-fetcher-update/1.0 (pge@teedlo.com)';
const N = Number(process.argv[2] || 40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let last = 0;
async function mb(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = last + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (res.status === 503) { await sleep(3000); continue; }
    if (!res.ok) throw new Error(res.status + ' ' + url);
    return res.json();
  }
  throw new Error('503 x3');
}
const q = (s) => '"' + String(s).replace(/ - (Single|EP)$/i, '').replace(/["\\]/g, ' ') + '"';
(async () => {
  const dir = path.join(__dirname, '..', 'plays');
  const days = fs.readdirSync(dir).sort().slice(-14);
  const seen = new Map();
  for (const d of days) for (const p of JSON.parse(fs.readFileSync(path.join(dir, d))).plays) {
    const k = (p[1] + '|' + p[3]).toLowerCase();
    if (p[3] && !seen.has(k)) seen.set(k, p);
  }
  const all = [...seen.values()];
  let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
  const out = [];
  for (const p of all.slice(0, N)) {
    const [, artist, title, album, year] = p;
    const row = { artist, title, album, year, release: false, albumPlayers: 0, trackPlayers: 0, names: [] };
    try {
      const sr = await mb('https://musicbrainz.org/ws/2/release?fmt=json&limit=5&query=' + encodeURIComponent('release:' + q(album) + ' AND artist:' + q(artist.split(/ & | and |,| feat/i)[0])));
      const rel = (sr.releases || []).find((r) => r.score >= 90);
      if (rel) {
        row.release = true;
        const r = await mb('https://musicbrainz.org/ws/2/release/' + rel.id + '?fmt=json&inc=artist-rels+recordings+recording-level-rels+artist-credits');
        const perf = (rels) => (rels || []).filter((x) => x['target-type'] === 'artist' && /instrument|vocal|performer/.test(x.type));
        const ap = perf(r.relations);
        row.albumPlayers = ap.length;
        let track = null;
        for (const m of r.media || []) for (const t of m.tracks || []) if (t.title.toLowerCase() === title.toLowerCase()) track = t;
        const tp = track ? perf(track.recording && track.recording.relations) : [];
        row.trackPlayers = tp.length;
        row.names = [...ap, ...tp].slice(0, 6).map((x) => x.artist.name + ' (' + ((x.attributes || []).join('/') || x.type) + ')');
      }
    } catch (e) { row.error = e.message; }
    out.push(row);
    console.log(JSON.stringify(row));
  }
  const c = (f) => out.filter(f).length;
  const has = (r) => r.albumPlayers + r.trackPlayers > 0;
  const lines = [
    'sampled ' + out.length,
    'release found on MusicBrainz ' + c((r) => r.release),
    'any players (album or track) ' + c(has),
    'track-level players ' + c((r) => r.trackPlayers > 0),
    'pre-1990: ' + c((r) => r.year && r.year < 1990) + ' sampled, ' + c((r) => r.year && r.year < 1990 && has(r)) + ' with players',
    '1990+: ' + c((r) => r.year && r.year >= 1990) + ' sampled, ' + c((r) => r.year && r.year >= 1990 && has(r)) + ' with players',
    'errors ' + c((r) => r.error),
  ];
  console.log('\nSUMMARY\n' + lines.join('\n'));
})();
