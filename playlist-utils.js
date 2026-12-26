// playlist-utils.js
//
// Pure, DOM-free helper functions used by index.html to interpret KMHD's
// playlist API response. Pulled into their own file (rather than left
// inline in <script>) specifically so they can be unit tested with Node,
// without needing a browser or DOM.
//
// Loaded two ways:
//   - In the browser, index.html includes this via <script src="playlist-utils.js">,
//     which defines window.PlaylistUtils.
//   - In Node (tests), `require('./playlist-utils.js')` returns the same
//     object via module.exports.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.PlaylistUtils = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // KMHD's API changed shape in 2026 (see index.html comments for the
    // full story). trackStartDate() understands both the new schema
    // (start.utc / start.local) and the old, iTunes-enriched schema
    // (_start_time), so the page keeps working if KMHD reverts or if we
    // ever need to replay archived old-format data.
    function trackStartDate(item) {
        if (!item) return null;
        const iso = (item.start && (item.start.utc || item.start.local)) || item._start_time;
        if (!iso) return null;
        const d = new Date(iso);
        return isNaN(d.getTime()) ? null : d;
    }

    // Normalizes a playlist item to {title, artist, album} regardless of
    // which API schema it came from. `artist` is always a plain string
    // (the new schema returns an array; the old schema returns a string).
    function mapItemFields(item) {
        if (!item) return { title: '', artist: '', album: '' };
        const title = item.title || item.trackName || '';
        const artist = Array.isArray(item.artist)
            ? item.artist.join(', ')
            : (item.artist || item.artistName || '');
        const album = item.album || item.collectionName || '';
        return { title, artist, album };
    }

    // The one key every iTunes-lookup store agrees on: "artist|title",
    // lowercased. Used verbatim by the per-day enrichment files under
    // enrich/ (built by scripts/build-enrich.js), by the in-page static
    // map that loads them, and (with a prefix) by the localStorage cache.
    // Deliberately case-insensitive so "The Beatles" and "the beatles"
    // share an entry.
    function enrichKey(meta) {
        const artist = (meta && meta.artist) || '';
        const title = (meta && meta.title) || '';
        return `${artist}|${title}`.toLowerCase();
    }

    // Builds the localStorage cache key used for iTunes Search lookups.
    function cacheKey(prefix, meta) {
        return prefix + enrichKey(meta);
    }

    // The one place "are these two artist strings the same artist" is
    // decided for grouping/counting purposes (headnod-tracklist.html's
    // artist sort, the Headnod stats page). NFC-normalizes first — the
    // same artist has shown up stored in two different Unicode
    // normalization forms across different enrich/ files (visually
    // identical, but `!==` as plain strings and NOT collapsed by a bare
    // .toLowerCase()) — then lowercases, for KMHD's own occasional casing
    // inconsistency (e.g. "Weather Report" vs. "weather report").
    function normalizeArtistKey(name) {
        return (name || '').normalize('NFC').toLowerCase();
    }

    // The KMHD playlist "day" a track belongs to, as YYYY-MM-DD. KMHD
    // buckets its per-day API by Portland-local date, and every item
    // carries that date at the front of start.local (old schema:
    // _start_time), so this is a string slice, not timezone math. Falls
    // back to the viewer-local calendar date only if neither is present.
    function trackDate(item) {
        if (!item) return null;
        const local = (item.start && item.start.local) || item._start_time;
        const match = local ? String(local).match(/^(\d{4}-\d{2}-\d{2})/) : null;
        if (match) return match[1];
        const d = trackStartDate(item);
        return d ? toIsoDate(d) : null;
    }

    // Pulls a 4-digit release year out of whatever date-ish field is
    // available: the new KMHD schema's `releaseDate`, or an iTunes
    // enrichment result's `releaseDate` (also ISO-ish). Returns null
    // rather than a garbage year if nothing usable is found.
    function trackYear(item) {
        if (!item) return null;
        const raw = item.releaseDate || item.release_date || null;
        if (!raw) return null;
        const match = String(raw).match(/(\d{4})/);
        if (!match) return null;
        const year = parseInt(match[1], 10);
        // KMHD's own feed occasionally sends an implausible placeholder
        // release date instead of the real one — confirmed live for one
        // Cortex track, whose KMHD-supplied `releaseDate` read
        // "1905-01-01" while its own KMHD-supplied iTunes collection ID
        // is the real 1977 "Cortex, Vol. 2". Nothing KMHD plays predates
        // the 1920s, so treat anything earlier as bad data rather than a
        // genuine year.
        if (year < 1920 || year > 2100) return null;
        return year;
    }

    // Station legal IDs ("Legal ID Hannah Music", "40th LEGAL Bri Benson",
    // "40th_LEGAL_MF", …) land in KMHD's playlist data matched to an
    // unrelated real track for its metadata, so they're not actual plays.
    // Bounded against adjacent LETTERS only (not \b's definition, which
    // treats "_" as a word character and would miss "40th_LEGAL_MF"), so
    // real titles like "Illegal" still don't match.
    const LEGAL_ID_RE = /(?<![a-z])legal(?![a-z])/i;
    function isStationLegalId(title) {
        return LEGAL_ID_RE.test(title || '');
    }

    // Builds plain search-link URLs for services that don't have (or
    // aren't worth the setup cost of) a per-track lookup API. Every link
    // is a search results page rather than a guaranteed exact match, so
    // it degrades gracefully instead of ever 404ing.
    //
    // appleMusic is the search page too: it renders instantly with the
    // rest, and when an exact iTunes match is known (from the per-day
    // enrich/ file or a live lookup) the page swaps that same link's
    // href for the track's own Apple Music URL in place.
    function searchLinks(meta) {
        const artist = (meta && meta.artist) || '';
        const title = (meta && meta.title) || '';
        const album = (meta && meta.album) || '';
        const artistTitle = `${artist} ${title}`.trim();
        // "Artist Album" with a missing piece dropped, rather than left as a
        // stray double space (an empty `album` used to leave one in the
        // encoded query — harmless to eBay's own search, but sloppy to look
        // at in a raw URL).
        const artistAlbum = [artist, album].filter(Boolean).join(' ');
        // eBay category IDs: 176985 = Vinyl Records, 176984 = CDs. _sacat
        // scopes the results server-side, so the query itself stays plain
        // "Artist Album" rather than needing a "vinyl"/"cd" keyword to bias it.
        const ebaySearch = category => artistAlbum
            ? `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(artistAlbum)}&_sacat=${category}`
            : null;
        return {
            appleMusic: artistTitle
                ? `https://music.apple.com/us/search?term=${encodeURIComponent(artistTitle)}`
                : null,
            youtube: artistTitle
                ? `https://www.youtube.com/results?search_query=${encodeURIComponent(artistTitle + ' live')}`
                : null,
            tidal: artistTitle
                ? `https://listen.tidal.com/search?q=${encodeURIComponent(artistTitle)}`
                : null,
            spotify: artistTitle
                ? `https://open.spotify.com/search/${encodeURIComponent(artistTitle)}`
                : null,
            ebayVinyl: ebaySearch(176985),
            ebayCd: ebaySearch(176984),
            wiki: artist
                ? `https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(artist)}`
                : null
        };
    }

    // ---------------- per-day enrichment entries ----------------
    // The enrich/ files store each track in a compact form, about a third
    // the size of the raw iTunes fields (two years of days is tens of
    // megabytes either way, so it matters in git and on the wire):
    //   t: track id, c: collection (album) id, r: artist id,
    //   a: artwork path, h: artwork host digit, g: genre, y: release year.
    // Apple Music resolves any slug (music.apple.com/us/album/_/<c>?i=<t>)
    // with a redirect to the slugged canonical page, so the slugs need not
    // be stored. Anything that doesn't fit a pattern is kept verbatim under
    // its original field name, so nothing is ever lost, and expandEntry()
    // accepts either form (older files, localStorage) unchanged.
    const TRACK_URL = /^https:\/\/music\.apple\.com\/us\/album\/[^/?]+\/(\d+)\?i=(\d+)(?:&uo=4)?$/;
    const ARTIST_URL = /^https:\/\/music\.apple\.com\/us\/artist\/[^/?]+\/(\d+)(?:\?uo=4)?$/;
    const ARTWORK_URL = /^https:\/\/is(\d)-ssl\.mzstatic\.com\/image\/thumb\/(.+)\/100x100bb\.jpg$/;

    function compactEntry(entry) {
        if (!entry) return null;
        const out = {};
        const t = TRACK_URL.exec(entry.trackViewUrl || '');
        if (t) { out.t = Number(t[2]); out.c = Number(t[1]); }
        else if (entry.trackViewUrl) out.trackViewUrl = entry.trackViewUrl;
        if (entry.t != null) { out.t = entry.t; out.c = entry.c; }   // already compact
        const r = ARTIST_URL.exec(entry.artistViewUrl || '');
        if (r) out.r = Number(r[1]);
        else if (entry.artistViewUrl) out.artistViewUrl = entry.artistViewUrl;
        if (entry.r != null) out.r = entry.r;
        const a = ARTWORK_URL.exec(entry.artworkUrl100 || '');
        if (a) { out.a = a[2]; out.h = Number(a[1]); }
        else if (entry.artworkUrl100) out.artworkUrl100 = entry.artworkUrl100;
        if (entry.a) { out.a = entry.a; out.h = entry.h || 1; }
        // The album link is the track link on every entry seen so far; keep
        // it only when it differs.
        const trackUrl = entry.trackViewUrl || (out.t ? trackUrlFor(out) : null);
        if (entry.collectionViewUrl && entry.collectionViewUrl !== trackUrl) out.collectionViewUrl = entry.collectionViewUrl;
        const genre = entry.primaryGenreName || entry.g;
        if (genre) out.g = genre;
        const year = entry.y || trackYear(entry);
        if (year) out.y = year;
        return out;
    }

    // Apple Music links are built in the canonical /<slug>/<id> shape.
    // The web site accepts any slug (it redirects to the real one), but
    // the ID-only form (/album/id<c>) can leave the Apple Music desktop
    // app on a blank screen, like search URLs do. The slug comes from a
    // name when we have one, else "_".
    function appleSlug(name) {
        const s = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
            .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
        return s || '_';
    }
    function trackUrlFor(e, name) {
        return `https://music.apple.com/us/album/${appleSlug(name || (e && (e.album || e.title)))}/${e.c}?i=${e.t}`;
    }
    function albumUrlFor(c, name) {
        return `https://music.apple.com/us/album/${appleSlug(name)}/${c}`;
    }
    function artistUrlFor(r, name) {
        return `https://music.apple.com/us/artist/${appleSlug(name)}/${r}`;
    }

    // Compact (or verbose) entry -> the verbose shape the pages render from.
    function expandEntry(entry) {
        if (!entry) return null;
        const trackViewUrl = entry.trackViewUrl || (entry.t != null && entry.c != null ? trackUrlFor(entry) : null);
        return {
            artworkUrl100: entry.artworkUrl100 || (entry.a ? `https://is${entry.h || 1}-ssl.mzstatic.com/image/thumb/${entry.a}/100x100bb.jpg` : null),
            trackViewUrl,
            artistViewUrl: entry.artistViewUrl || (entry.r != null ? artistUrlFor(entry.r) : null),
            collectionViewUrl: entry.collectionViewUrl || trackViewUrl,
            primaryGenreName: entry.primaryGenreName || entry.g || null,
            releaseDate: entry.releaseDate || (entry.y ? String(entry.y) : null)
        };
    }

    // ---------------- "By Show" helpers ----------------
    // These support browsing a show's history by cross-referencing its
    // recurring weekly time slot (from shows-schedule.js) against the
    // existing per-day playlist API — KMHD doesn't offer a per-show
    // archive endpoint, so this reconstructs one client-side.

    // "HH:MM" -> minutes since midnight.
    function minutesOfDay(hhmm) {
        const [h, m] = String(hhmm).split(':').map(Number);
        return (h || 0) * 60 + (m || 0);
    }

    // True if `item` aired within [slot.start, slot.end) of ITS OWN
    // Portland-local clock — a show's slot ("Headnod: Friday 18:00-20:00")
    // is a fixed broadcast-schedule concept tied to the station, not to
    // whoever happens to be looking at the page or running a script.
    //
    // This deliberately reads the hour/minute straight off the item's own
    // `start.local` string (the same field trackDate() already parses this
    // way) rather than building a Date and calling .getHours()/.getMinutes():
    // those convert to the CALLING environment's local timezone, which is
    // wrong here in two different ways — a browser outside the Pacific
    // timezone gets a slot window that doesn't correspond to the actual
    // broadcast hours at all, and a Node process on a UTC CI runner (see
    // scripts/build-headnod-tracklist.js) would shift every track by 7-8
    // hours and match almost nothing. slot.end === '24:00' is end-of-day
    // (inclusive of 23:59).
    function trackInSlot(item, slot) {
        if (!item || !slot) return false;
        const local = (item.start && item.start.local) || item._start_time;
        const match = local ? String(local).match(/T(\d{2}):(\d{2})/) : null;
        if (!match) return false;
        const mins = parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
        const startMin = minutesOfDay(slot.start);
        const endMin = slot.end === '24:00' ? 1440 : minutesOfDay(slot.end);
        if (endMin > startMin) return mins >= startMin && mins < endMin;
        // Overnight slot (wraps past midnight) — not currently used by any
        // KMHD show, but handled for completeness.
        return mins >= startMin || mins < endMin;
    }

    // Formats a Date as YYYY-MM-DD in *local* time.
    //
    // Deliberately not toISOString(), which converts to UTC first: these
    // Dates are built from local components (midnight local), so anywhere
    // east of UTC that midnight is still the previous day in UTC and every
    // date came back shifted a day earlier. That turned "the last 3
    // Fridays" into three Thursdays for every visitor in Europe or Asia,
    // which fetched the wrong show's playlist entirely.
    function toIsoDate(d) {
        const pad = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    // Returns `count` ISO dates (YYYY-MM-DD), most recent first, for the
    // given weekday (0=Sun..6=Sat) on or before `fromDateIso`. Used to
    // generate the list of past dates to fetch for a show's recurring slot.
    function pastWeekdayDates(weekday, count, fromDateIso) {
        const from = new Date(fromDateIso + 'T00:00:00');
        if (isNaN(from.getTime())) return [];
        const diff = (from.getDay() - weekday + 7) % 7;
        const mostRecent = new Date(from);
        mostRecent.setDate(from.getDate() - diff);
        const dates = [];
        for (let i = 0; i < count; i++) {
            const d = new Date(mostRecent);
            d.setDate(mostRecent.getDate() - i * 7);
            dates.push(toIsoDate(d));
        }
        return dates;
    }

    // The earliest Friday this site has built Apple Music link data for
    // (see .github/workflows/backfill.yml's first run) and the practical
    // edge of "every Headnod track we know about": KMHD's own archive goes
    // back to 2014, but that slot was a different program before this
    // date, so going further back would mix in someone else's show. Shared
    // by headnod-tracklist.html, headnod.html (its ?date= link validity
    // check), and scripts/build-headnod-tracklist.js, so all three agree
    // on where the archive starts.
    const HEADNOD_KNOWN_START = '2022-06-03';

    // Image safety: album art is only ever hotlinked from a short list of
    // known catalog/station hosts (Apple's CDN, Mixcloud, KMHD/OPB). Any
    // other URL -- from a changed upstream feed, an old localStorage entry,
    // anything -- is dropped and the row shows the placeholder instead.
    // Nothing is downloaded or rehosted by this site. The same list is
    // enforced by the browser via the Content-Security-Policy img-src in
    // .htaccess; keep the two in sync.
    const IMAGE_HOSTS = ['mzstatic.com', 'mixcloud.com', 'kmhd.org', 'opb.org'];
    // Plain look shows covers at 120px, so ask Apple's image CDN for a sharper
    // size (same path, 300x300 instead of 100x100). Other looks keep 100.
    function artSrc(url, doc) {
        const d = doc || (typeof document !== 'undefined' ? document : null);
        const look = d && d.documentElement && d.documentElement.getAttribute('data-look');
        if (look === 'plain' && typeof url === 'string') return url.replace(/\/100x100bb\.jpg$/, '/300x300bb.jpg');
        return url;
    }

    function safeImageUrl(url) {
        if (typeof url !== 'string' || url.length > 2048) return null;
        let u;
        try { u = new URL(url); } catch (e) { return null; }
        if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
        const host = u.hostname.toLowerCase();
        return IMAGE_HOSTS.some(h => host === h || host.endsWith('.' + h)) ? u.href : null;
    }

    // Links from the shared Worker cache are written by browsers with a key
    // that is visible in the page source, so treat them as untrusted: only
    // https links on Apple's own hosts survive (no javascript:, no other sites).
    const APPLE_LINK_HOSTS = ['music.apple.com', 'itunes.apple.com', 'audio-ssl.itunes.apple.com'];
    function safeAppleLink(url) {
        if (typeof url !== 'string' || url.length > 2048) return null;
        let u;
        try { u = new URL(url); } catch (e) { return null; }
        if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
        const host = u.hostname.toLowerCase();
        return APPLE_LINK_HOSTS.includes(host) || host.endsWith('.itunes.apple.com') ? u.href : null;
    }

    // An enrichment entry from the shared cache, cut down to known fields
    // with every URL checked. null if nothing usable is left.
    function safeEnrichEntry(data) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
        const text = v => (typeof v === 'string' && v.length <= 300 ? v : null);
        const out = {
            artworkUrl100: safeImageUrl(data.artworkUrl100),
            previewUrl: safeAppleLink(data.previewUrl),
            trackViewUrl: safeAppleLink(data.trackViewUrl),
            artistViewUrl: safeAppleLink(data.artistViewUrl),
            collectionViewUrl: safeAppleLink(data.collectionViewUrl),
            collectionName: text(data.collectionName),
            primaryGenreName: text(data.primaryGenreName),
            releaseDate: text(data.releaseDate)
        };
        return out.trackViewUrl ? out : null;
    }

    // The row of link "chips" under each track (Apple Music, YouTube, ...),
    // in display order. Pure data: label, an optional muted sub-label (the
    // store behind Vinyl/CD), a 24x24 stroke-icon path, and the className /
    // tooltip the pages rely on (applyEnrichment finds the Apple Music chip
    // by .apple-music-link to swap in the exact track URL). Links that
    // searchLinks() couldn't build (null) are left out.
    const LINK_ICONS = {
        apple: 'M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
        video: 'M3 5h18v14H3zM10 9l5 3-5 3z',
        tidal: 'M3 9l3 3 3-3 3 3 3-3 3 3 3-3M9 15l3 3 3-3',
        disc: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
        spotify: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM7 9.5c3.5-1 7-.6 10 1M7.5 12.5c3-.8 6-.4 8.5 1M8 15.5c2.5-.6 4.8-.3 6.8.8',
        book: 'M4 4h6a2 2 0 0 1 2 2v14a2 2 0 0 0-2-2H4zM20 4h-6a2 2 0 0 0-2 2v14a2 2 0 0 1 2-2h6z'
    };
    function trackLinkChips(links) {
        const l = links || {};
        return [
            { id: 'apple', url: l.appleMusic, label: 'Apple Music', short: 'Apple', icon: LINK_ICONS.apple, className: 'apple-music-link', title: 'Search Apple Music for this track' },
            { id: 'youtube', url: l.youtube, label: 'YouTube', sub: 'live', icon: LINK_ICONS.video, title: 'Live videos on YouTube' },
            { id: 'spotify', url: l.spotify, label: 'Spotify', icon: LINK_ICONS.spotify, title: 'Search Spotify' },
            { id: 'tidal', url: l.tidal, label: 'Tidal', icon: LINK_ICONS.tidal },
            { id: 'vinyl', url: l.ebayVinyl, label: 'Vinyl', sub: 'eBay', icon: LINK_ICONS.disc, title: 'Vinyl on eBay' },
            { id: 'cd', url: l.ebayCd, label: 'CD', sub: 'eBay', icon: LINK_ICONS.disc, title: 'CDs on eBay' },
            { id: 'wiki', url: l.wiki, label: 'Wikipedia', short: 'Wiki', icon: LINK_ICONS.book, title: 'The artist on Wikipedia' }
        ].filter(c => c.url);
    }

    // Builds the chip row for trackLinkChips(links) as a <div class="track-links">.
    // The one helper here that makes elements: it takes the document as an
    // argument (never the global), so it still loads fine in Node.
    function renderChip(doc, c) {
        const SVG = 'http://www.w3.org/2000/svg';
        const a = doc.createElement('a');
        a.href = c.url;
        a.target = '_blank';
        a.rel = 'noopener';
        if (c.className) a.className = c.className;
        if (c.id) a.setAttribute('data-chip', c.id);
        if (c.title) a.title = c.title;
        const svg = doc.createElementNS(SVG, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const path = doc.createElementNS(SVG, 'path');
        path.setAttribute('d', c.icon);
        svg.appendChild(path);
        a.appendChild(svg);
        const label = doc.createElement('span');
        label.className = 'chip-label';
        label.textContent = c.label;
        a.appendChild(label);
        // Shorter label the phone layout swaps in (track-rows.css).
        if (c.short) {
            const short = doc.createElement('span');
            short.className = 'chip-short';
            short.textContent = c.short;
            a.appendChild(short);
        }
        if (c.sub) {
            const sub = doc.createElement('span');
            sub.className = 'chip-sub';
            sub.textContent = c.sub;
            a.appendChild(sub);
        }
        return a;
    }

    function renderTrackLinks(doc, links) {
        const row = doc.createElement('div');
        row.className = 'track-links';
        for (const c of trackLinkChips(links)) row.appendChild(renderChip(doc, c));
        organizeChips(row);
        return row;
    }

    // ---------------- link groups + preferences ----------------
    // Chips are grouped Listen / Buy / About, each under a small label, and
    // a person can hide the ones they never use (saved in localStorage, so
    // no account is needed). Chips get their data-chip id when they are
    // made; organizeChips() is run whenever one is added or the prefs change.
    const CHIP_GROUPS = [
        ['From the artist', ['bandcamp', 'soundcloud', 'site', 'shop', 'support']],
        ['Listen', ['apple', 'youtube', 'spotify', 'tidal']],
        ['Buy', ['vinyl', 'cd']],
        ['About', ['wiki', 'samples', 'more']]
    ];
    const CHIP_NAMES = {
        apple: 'Apple Music', youtube: 'YouTube', spotify: 'Spotify', tidal: 'Tidal',
        bandcamp: 'Bandcamp', soundcloud: 'SoundCloud', vinyl: 'Vinyl (eBay)', cd: 'CD (eBay)', shop: 'Artist shop',
        wiki: 'Wikipedia', samples: 'Samples and versions', site: 'Artist site', support: 'Support the artist', more: 'More links'
    };
    const PLAYERS = ['apple', 'youtube', 'spotify', 'tidal'];
    const PREFS_KEY = 'kmhd-link-prefs';
    function normalizePrefs(p) {
        const out = { hide: {}, player: 'apple', follow: true };
        if (p && typeof p === 'object') {
            if (p.hide && typeof p.hide === 'object') {
                for (const id of Object.keys(CHIP_NAMES)) if (p.hide[id] === true) out.hide[id] = true;
            }
            if (PLAYERS.includes(p.player)) out.player = p.player;
            if (p.follow === false) out.follow = false;
        }
        return out;
    }
    function getLinkPrefs(storage) {
        try {
            const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
            return normalizePrefs(st && JSON.parse(st.getItem(PREFS_KEY)));
        } catch (e) { return normalizePrefs(null); }
    }
    function setLinkPrefs(p, storage) {
        try {
            const st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
            if (st) st.setItem(PREFS_KEY, JSON.stringify(normalizePrefs(p)));
        } catch (e) { /* private mode: the choice just lasts until reload */ }
    }
    // Which group/rank a chip id sits in, or null for an unknown chip.
    function chipSlot(id) {
        for (let g = 0; g < CHIP_GROUPS.length; g++) {
            const i = CHIP_GROUPS[g][1].indexOf(id);
            if (i >= 0) return { g, i };
        }
        return null;
    }
    // Re-sorts a .track-links row into groups, drops hidden chips and puts a
    // label row above each group that still has chips. Safe to call again.
    function organizeChips(row, prefs) {
        if (!row || typeof row.querySelectorAll !== 'function' || !row.ownerDocument) return;
        const doc = row.ownerDocument;
        const hide = (prefs || getLinkPrefs()).hide;
        row.querySelectorAll(':scope > .chip-group').forEach(el => el.remove());
        const chips = Array.from(row.children).map((el, n) => {
            let id = el.getAttribute('data-chip');
            if (!id) {
                if (el.classList.contains('relations-chip')) id = 'samples';
                else if (el.classList.contains('artist-more-btn')) id = 'more';
            }
            return { el, id, slot: id && chipSlot(id), n };
        });
        const known = chips.filter(c => c.slot).sort((a, b) => a.slot.g - b.slot.g || a.slot.i - b.slot.i || a.n - b.n);
        let lastGroup = -1;
        for (const c of known) {
            c.el.hidden = !!hide[c.id];
            if (c.el.hidden) { row.appendChild(c.el); continue; }
            if (c.slot.g !== lastGroup) {
                lastGroup = c.slot.g;
                const label = doc.createElement('div');
                label.className = 'chip-group';
                label.textContent = CHIP_GROUPS[c.slot.g][0];
                row.appendChild(label);
            }
            row.appendChild(c.el);
        }
        // Anything we don't know about stays at the very end.
        for (const c of chips) if (!c.slot) row.appendChild(c.el);
    }
    // Exact Spotify / Tidal / YouTube links from xlinks/DATE.json
    // ([spotifyId, tidalId, youtubeId], built by scripts/build-odesli.js).
    // Ids are checked here, so a tampered file can only ever point at those
    // three sites' track pages.
    function expandXlinks(ids) {
        if (!Array.isArray(ids)) return null;
        const [sp, ti, yt] = ids;
        const out = {};
        if (typeof sp === 'string' && /^[A-Za-z0-9]{22}$/.test(sp)) out.spotify = `https://open.spotify.com/track/${sp}`;
        if ((typeof ti === 'string' || typeof ti === 'number') && /^\d{1,12}$/.test(String(ti))) out.tidal = `https://tidal.com/browse/track/${ti}`;
        if (typeof yt === 'string' && /^[A-Za-z0-9_-]{11}$/.test(yt)) out.youtube = `https://www.youtube.com/watch?v=${yt}`;
        return Object.keys(out).length ? out : null;
    }
    // Points a row's Spotify / Tidal / YouTube chips at the exact track.
    function applyExactLinks(linksRow, xl) {
        if (!linksRow || !xl) return;
        const names = { spotify: 'Spotify', tidal: 'Tidal', youtube: 'YouTube' };
        for (const id of Object.keys(names)) {
            if (!xl[id]) continue;
            const a = linksRow.querySelector(`a[data-chip="${id}"]`);
            if (!a) continue;
            a.href = xl[id];
            a.title = `Open this track in ${names[id]}`;
        }
    }
    // The URL a track/artist/album name should open: the exact Apple link, or
    // (for someone whose player is Spotify etc. and who left "follow" on) a
    // search in that service. kind: 'track' | 'artist' | 'album'.
    function playerUrl(kind, appleUrl, meta, prefs, xl) {
        const p = prefs || getLinkPrefs();
        if (!p.follow || p.player === 'apple') return appleUrl;
        if (kind === 'track' && xl && xl[p.player]) return xl[p.player];
        const m = meta || {};
        const q = kind === 'track' ? [m.artist, m.title] : kind === 'album' ? [m.artist, m.album] : [m.artist];
        const term = q.filter(Boolean).join(' ').trim();
        if (!term) return appleUrl;
        const e = encodeURIComponent(term);
        if (p.player === 'spotify') return `https://open.spotify.com/search/${e}`;
        if (p.player === 'tidal') return `https://listen.tidal.com/search?q=${e}`;
        if (p.player === 'youtube') return `https://www.youtube.com/results?search_query=${e}`;
        return appleUrl;
    }

    // ---------------- samples / other versions ----------------
    //
    // Data comes from scripts/build-relations.js (MusicBrainz): relations/
    // index.json says which tracks have anything and how much, and the
    // details live in relations/NN.json, NN = relationsShard(key). The index
    // is fetched once per page, the first time a row asks for it; a shard
    // only when someone opens a panel that needs it.

    // Which relations/NN.json shard holds a track key: FNV-1a over the key's
    // UTF-16 code units, mod 64, as two hex digits. Shared by the build
    // script and the pages, so it must stay byte-for-byte the same in both.
    function relationsShard(key) {
        let h = 0x811c9dc5;
        const s = String(key);
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return (h % 64).toString(16).padStart(2, '0');
    }

    // Chip label and count for an index entry [samples, sampledBy, versions]:
    // "Samples" whenever there's sampling either way (what people come for),
    // otherwise "Versions". Null when there's nothing.
    function relationsChip(counts) {
        if (!Array.isArray(counts)) return null;
        const [s, b, v] = counts.map(n => n || 0);
        if (s + b) return { label: 'Samples', sub: String(s + b + v) };
        if (v) return { label: 'Versions', sub: String(v) };
        return null;
    }

    const RELATIONS_DIR = 'relations/';
    const relState = { index: null, indexPromise: null, shards: {} };

    function fetchJson(url) {
        return fetch(url).then(r => {
            if (!r.ok) throw new Error(`${url} responded ${r.status}`);
            return r.json();
        });
    }

    function loadRelationsIndex() {
        if (!relState.indexPromise) {
            relState.indexPromise = fetchJson(`${RELATIONS_DIR}index.json`)
                .catch(() => ({}))
                .then(index => { relState.index = index || {}; return relState.index; });
        }
        return relState.indexPromise;
    }

    function loadRelationsShard(shard) {
        if (!relState.shards[shard]) {
            relState.shards[shard] = fetchJson(`${RELATIONS_DIR}${shard}.json`).catch(e => {
                delete relState.shards[shard];   // let a later click retry
                throw e;
            });
        }
        return relState.shards[shard];
    }

    // ---------------- artist's own pages (Bandcamp, website) ----------------
    // artist-links/index.json (scripts/build-artist-links.js, MusicBrainz):
    // { "<lowercase artist>": [bandcamp, website] }, "" for none. Fetched once.
    const artistState = { index: null, promise: null };
    function loadArtistLinks() {
        if (!artistState.promise) {
            artistState.promise = fetchJson('artist-links/index.json')
                .catch(() => ({}))
                .then(i => { artistState.index = i || {}; return artistState.index; });
        }
        return artistState.promise;
    }
    const httpsOnly = u => typeof u === 'string' && /^https:\/\//.test(u) ? u : '';
    function artistLinkChips(entry) {
        if (!Array.isArray(entry)) return [];
        const [bc, site, shop, support] = [1, 2, 3, 4].map((_, i) => httpsOnly(entry[i]));
        return [
            bc && { url: bc, label: 'Bandcamp', short: 'Bandcamp', icon: LINK_ICONS.disc, title: 'Buy music and merch from the artist on Bandcamp' },
            site && { url: site, label: 'Artist site', short: 'Site', icon: LINK_ICONS.book, title: "The artist's own website (merch, tour dates)" },
            shop && { url: shop, label: 'Shop', short: 'Shop', icon: LINK_ICONS.disc, title: 'Buy from the artist or label' },
            support && { url: support, label: 'Support', short: 'Support', icon: LINK_ICONS.book, title: 'Support the artist directly (Patreon and similar)' }
        ].filter(Boolean);
    }
    // Remaining links (socials, streaming): [[label, url], ...]
    function artistMoreLinks(entry) {
        const list = Array.isArray(entry) && Array.isArray(entry[4]) ? entry[4] : [];
        return list.filter(x => Array.isArray(x) && typeof x[0] === 'string' && httpsOnly(x[1])).map(x => ({ label: x[0], url: x[1] }));
    }
    function attachArtistLinks(doc, linksRow, artist) {
        const add = () => {
            const entry = artistState.index && artistState.index[String(artist).toLowerCase().replace(/\s+/g, ' ').trim()];
            const chips = artistLinkChips(entry);
            let more = artistMoreLinks(entry);
            // SoundCloud is the artist's own page too, so it gets a chip up
            // top beside Bandcamp instead of hiding under "More links".
            const sc = more.find(m => m.label === 'SoundCloud');
            if (sc) {
                more = more.filter(m => m !== sc);
                chips.push({ url: sc.url, label: 'SoundCloud', short: 'SoundCloud', icon: LINK_ICONS.video, title: "The artist on SoundCloud" });
            }
            if ((!chips.length && !more.length) || linksRow.querySelector('.artist-chip')) return;
            for (const c of chips) {
                const a = renderChip(doc, c);
                a.classList.add('artist-chip');
                a.setAttribute('data-chip', c.label === 'Bandcamp' ? 'bandcamp' : c.label === 'SoundCloud' ? 'soundcloud' : c.label === 'Shop' ? 'shop' : c.label === 'Support' ? 'support' : 'site');
                linksRow.appendChild(a);
            }
            if (!more.length) { organizeChips(linksRow); return; }
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'artist-chip artist-more-btn';
            btn.setAttribute('aria-expanded', 'false');
            btn.textContent = 'More links';
            const box = doc.createElement('div');
            box.className = 'artist-more';
            box.hidden = true;
            for (const m of more) {
                const a = doc.createElement('a');
                a.href = m.url;
                a.target = '_blank';
                a.rel = 'noopener';
                a.textContent = m.label;
                box.appendChild(a);
            }
            btn.addEventListener('click', () => {
                box.hidden = !box.hidden;
                btn.setAttribute('aria-expanded', String(!box.hidden));
            });
            linksRow.appendChild(btn);
            organizeChips(linksRow);
            linksRow.insertAdjacentElement('afterend', box);
        };
        if (artistState.index) add(); else loadArtistLinks().then(add);
    }

    const RELATIONS_ICON = 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9';

    // Adds a "Samples" (or "Versions") chip to a chip row made by
    // renderTrackLinks, for the track {artist, title}, once relations/
    // index.json says it has anything. Rows can be built before the index
    // has loaded; they get their chip when it arrives. Clicking the chip
    // opens a panel right under the chip row.
    function attachRelations(doc, linksRow, meta) {
        if (!linksRow || !meta || !meta.artist || !meta.title) return;
        if (typeof fetch !== 'function') return;
        attachArtistLinks(doc, linksRow, meta.artist);
        const key = enrichKey(meta);
        if (relState.index) { addRelationsChip(doc, linksRow, key); return; }
        loadRelationsIndex().then(() => addRelationsChip(doc, linksRow, key));
    }

    function addRelationsChip(doc, linksRow, key) {
        const counts = relState.index && relState.index[key];
        const chipInfo = relationsChip(counts);
        if (!chipInfo || linksRow.querySelector('.relations-chip')) return;
        const SVG = 'http://www.w3.org/2000/svg';
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'relations-chip';
        btn.setAttribute('aria-expanded', 'false');
        btn.title = 'Samples, songs that sampled it, and other versions';
        const svg = doc.createElementNS(SVG, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const path = doc.createElementNS(SVG, 'path');
        path.setAttribute('d', RELATIONS_ICON);
        svg.appendChild(path);
        btn.appendChild(svg);
        const label = doc.createElement('span');
        label.textContent = chipInfo.label;
        btn.appendChild(label);
        const sub = doc.createElement('span');
        sub.className = 'chip-sub';
        sub.textContent = chipInfo.sub;
        btn.appendChild(sub);

        let panel = null;
        btn.addEventListener('click', () => {
            if (panel) {
                panel.hidden = !panel.hidden;
                btn.setAttribute('aria-expanded', String(!panel.hidden));
                return;
            }
            panel = doc.createElement('div');
            panel.className = 'relations-panel';
            panel.textContent = 'Loading…';
            linksRow.after(panel);
            btn.setAttribute('aria-expanded', 'true');
            loadRelationsShard(relationsShard(key)).then(shard => {
                panel.textContent = '';
                fillRelationsPanel(doc, panel, shard[key]);
            }, () => {
                panel.textContent = 'Couldn’t load this. Tap again to retry.';
                const failed = panel;
                panel = null;
                btn.addEventListener('click', () => failed.remove(), { once: true });
            });
        });
        linksRow.appendChild(btn);
        organizeChips(linksRow);
    }

    // Live iTunes lookup for a song the build hasn't covered yet: JSONP
    // (works regardless of CORS), one at a time, 3 s apart (Apple asks for at
    // most ~20 calls a minute). Resolves {t, c} or null.
    const itunesQueue = [];
    let itunesBusy = false;
    let itunesSeq = 0;
    function itunesIds(doc, meta) {
        return new Promise(resolve => {
            itunesQueue.push({ meta, resolve });
            pumpItunes(doc);
        });
    }
    function pumpItunes(doc) {
        if (itunesBusy || !itunesQueue.length) return;
        itunesBusy = true;
        const { meta, resolve } = itunesQueue.shift();
        const win = doc.defaultView;
        const cb = `kmhdRelItunes${++itunesSeq}`;
        const script = doc.createElement('script');
        let finished = false;
        const finish = ids => {
            if (finished) return;
            finished = true;
            delete win[cb];
            script.remove();
            resolve(ids);
            setTimeout(() => { itunesBusy = false; pumpItunes(doc); }, 3000);
        };
        win[cb] = data => {
            const r = data && data.results && data.results[0];
            const c = r ? compactEntry({ trackViewUrl: r.trackViewUrl }) : null;
            finish(c && c.t && c.c ? { t: c.t, c: c.c } : null);
        };
        script.onerror = () => finish(null);
        setTimeout(() => finish(null), 10000);
        const term = `${meta.artist} ${meta.title}`;
        script.src = `https://itunes.apple.com/search?media=music&entity=song&limit=1&country=US&term=${encodeURIComponent(term)}&callback=${cb}`;
        doc.head.appendChild(script);
    }

    // An Apple Music chip with no exact link yet: shows "…" while iTunes is
    // asked, then becomes the exact track link, or a plain (unlinked)
    // "Not on Apple Music" label. Clicking before it resolves does nothing.
    function resolveAppleChip(doc, chip, ref) {
        if (!chip) return;
        chip.removeAttribute('href');
        chip.setAttribute('aria-disabled', 'true');
        const sub = doc.createElement('span');
        sub.className = 'chip-sub';
        sub.textContent = '…';
        chip.appendChild(sub);
        itunesIds(doc, ref).then(ids => {
            chip.removeAttribute('aria-disabled');
            if (ids) {
                chip.href = trackUrlFor(ids, ref.album || ref.title);
                chip.title = 'Open in Apple Music';
                sub.remove();
            } else {
                chip.classList.add('chip-unavailable');
                chip.title = 'No match on Apple Music';
                sub.textContent = 'not found';
            }
        });
    }

    // The panel body for one relations/NN.json entry: up to three short
    // lists, each song with the same link chips as a track row (Apple Music,
    // YouTube, Tidal, Vinyl, CD, Wikipedia), plus a MusicBrainz credit.
    function fillRelationsPanel(doc, panel, entry) {
        if (!entry) { panel.textContent = 'Nothing found.'; return; }
        const groups = [
            ['Samples', entry.samples],
            ['Sampled in', entry.sampledBy],
            ['Other versions', entry.otherVersions]
        ];
        groups.forEach(([heading, list]) => {
            if (!list || !list.length) return;
            const section = doc.createElement('section');
            const h = doc.createElement('h4');
            h.textContent = heading;
            if (heading === 'Other versions' && entry.versionsTotal) {
                const more = doc.createElement('span');
                more.className = 'chip-sub';
                more.textContent = ` ${list.length} of ${entry.versionsTotal}`;
                h.appendChild(more);
            }
            section.appendChild(h);
            const ul = doc.createElement('ul');
            list.forEach(ref => {
                const li = doc.createElement('li');
                const name = doc.createElement('div');
                name.className = 'rel-name';
                const t = doc.createElement('span');
                t.className = 'rel-title';
                t.textContent = ref.title;
                const by = doc.createElement('span');
                by.className = 'rel-artist';
                by.textContent = ref.artist;
                name.appendChild(t);
                name.appendChild(by);
                li.appendChild(name);
                // Same chips as a main track row (listen, buy, read), so a
                // sampled song is as easy to find or buy as the one on air.
                const links = searchLinks(ref);
                // Never a music.apple.com search URL here: those can hang
                // the Apple Music desktop app (black window, needs a
                // restart). Exact track link when the build found one
                // (ref.t/ref.c); otherwise the chip asks iTunes itself.
                const exact = ref.t && ref.c;
                links.appleMusic = exact ? trackUrlFor(ref) : '#';
                const chips = renderTrackLinks(doc, links);
                if (!exact) resolveAppleChip(doc, chips.querySelector('.apple-music-link'), ref);
                chips.classList.add('rel-links');
                li.appendChild(chips);
                ul.appendChild(li);
            });
            section.appendChild(ul);
            panel.appendChild(section);
        });
        const src = doc.createElement('a');
        src.className = 'rel-source';
        src.href = entry.versionsTotal && entry.workId
            ? `https://musicbrainz.org/work/${encodeURIComponent(entry.workId)}`
            : `https://musicbrainz.org/recording/${encodeURIComponent(entry.mbid)}`;
        src.target = '_blank';
        src.rel = 'noopener';
        src.textContent = entry.versionsTotal ? 'All versions on MusicBrainz' : 'Source: MusicBrainz';
        panel.appendChild(src);
    }

    // ---------------- stats leaderboards ----------------
    // The stats pages (station-stats, show-stats, headnod-stats) let each
    // top artist / track / album be tapped to show the same chip row as a
    // playlist track. kind is 'artist' ({artist, r?}), 'track' ({title,
    // artist, t?, c?}) or 'album' ({album, artist, c?}); r/c/t are Apple
    // Music ids from the build. Apple Music is only ever an exact link
    // (never a search URL, which can hang the desktop app): a track
    // without ids asks iTunes when its row opens, an artist or album
    // without one just has no Apple Music chip.
    function statsEntryLinks(kind, e) {
        const artist = (e && e.artist) || '';
        if (kind === 'track') {
            const l = searchLinks({ artist, title: e.title, album: e.album || '' });
            l.appleMusic = e.t && e.c ? trackUrlFor(e) : '#';
            return l;
        }
        const album = kind === 'album' ? (e.album || '') : '';
        const base = searchLinks({ artist, album });
        const q = [artist, album].filter(Boolean).join(' ');
        return {
            appleMusic: kind === 'album'
                ? (e.c ? albumUrlFor(e.c, e.album) : null)
                : (e.r ? artistUrlFor(e.r, artist) : null),
            youtube: q ? `https://www.youtube.com/results?search_query=${encodeURIComponent(kind === 'album' ? q : q + ' live')}` : null,
            tidal: q ? `https://listen.tidal.com/search?q=${encodeURIComponent(q)}` : null,
            spotify: q ? `https://open.spotify.com/search/${encodeURIComponent(q)}` : null,
            ebayVinyl: base.ebayVinyl,
            ebayCd: base.ebayCd,
            wiki: base.wiki
        };
    }

    function renderStatsActions(doc, kind, e) {
        const row = renderTrackLinks(doc, statsEntryLinks(kind, e));
        const apple = row.querySelector('.apple-music-link');
        if (kind === 'track') {
            if (!(e.t && e.c)) resolveAppleChip(doc, apple, e);
            else if (apple) apple.title = 'Open in Apple Music';
            attachRelations(doc, row, e);
        } else if (apple) {
            apple.title = kind === 'album' ? 'The album on Apple Music' : 'The artist on Apple Music';
        }
        if (kind === 'artist') {
            const yt = row.querySelector('a[title="Live videos on YouTube"]');
            if (yt) yt.title = 'Live videos of the artist on YouTube';
        }
        return row;
    }

    // Turns a leaderboard entry's name into a button that shows/hides its
    // chip row (built the first time it opens) inside `container`.
    function makeStatsEntryToggle(doc, nameEl, container, kind, e) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'entry-toggle primary';
        btn.setAttribute('aria-expanded', 'false');
        btn.textContent = nameEl.textContent;
        nameEl.replaceWith(btn);
        let row = null;
        btn.addEventListener('click', () => {
            const open = btn.getAttribute('aria-expanded') !== 'true';
            btn.setAttribute('aria-expanded', String(open));
            if (open && !row) {
                row = renderStatsActions(doc, kind, e);
                row.classList.add('entry-actions');
                // Under the whole list row (full width, below the play
                // count), not squeezed into the name column.
                const li = container.closest ? container.closest('li') : null;
                (li || container).appendChild(row);
            }
            if (row) row.hidden = !open;
        });
        return btn;
    }

    // ---------------- "< Back" buttons ----------------
    // The top-left "< Back" link (a.top-back) goes to the page the visitor
    // actually came from when that was this site, like the browser's own
    // back button; opened directly (or from elsewhere) it follows its href.
    function cameFromThisSite(doc) {
        try {
            return !!doc.referrer && new URL(doc.referrer).origin === doc.location.origin
                && doc.referrer !== doc.location.href;
        } catch (e) { return false; }
    }
    function wireBackButtons(doc) {
        doc.querySelectorAll('a.top-back[href]').forEach(a => {
            a.addEventListener('click', e => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                if (!cameFromThisSite(doc) || doc.defaultView.history.length < 2) return;
                e.preventDefault();
                doc.defaultView.history.back();
            });
        });
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => wireBackButtons(document));
        else wireBackButtons(document);
    }

    // ---------------- link settings sheet ----------------
    // A small gear button next to the theme toggle opens a sheet with a
    // switch per link, grouped like the chips, plus the preferred player.
    const SHEET_CSS = `
.link-sheet-back{position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.6);display:flex;align-items:flex-end;justify-content:center}
.link-sheet{box-sizing:border-box;width:100%;max-width:30em;max-height:88vh;overflow-y:auto;background:var(--bg,#16181c);color:var(--fg,#fff);border:1px solid var(--border,#444);border-radius:12px 12px 0 0;padding:16px 18px 24px;font-size:1rem}
.link-sheet h2{margin:0 0 4px;font-size:1.15em}
.link-sheet p.hint{margin:0 0 8px;color:var(--muted,#aaa);font-size:.9em}
.link-sheet h3{margin:16px 0 2px;font-size:.8em;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted,#aaa)}
.link-sheet label.opt{display:flex;justify-content:space-between;align-items:center;min-height:44px;border-bottom:1px solid var(--border,#444);cursor:pointer}
.link-sheet input[type=checkbox]{appearance:none;-webkit-appearance:none;flex:none;width:44px;height:26px;border-radius:13px;background:var(--border,#555);position:relative;cursor:pointer;margin:0}
.link-sheet input[type=checkbox]::after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;transition:left .12s}
.link-sheet input[type=checkbox]:checked{background:var(--link,#4da3ff)}
.link-sheet input[type=checkbox]:checked::after{left:21px}
.link-sheet select{font:inherit;min-height:40px;background:var(--header-bg,#222);color:var(--fg,#fff);border:1px solid var(--border,#444);border-radius:6px;padding:0 8px}
.link-sheet .done{display:block;width:100%;margin-top:18px;min-height:44px;font:inherit;font-weight:600;border:1px solid var(--link,#4da3ff);border-radius:22px;background:none;color:var(--fg,#fff);cursor:pointer}`;
    function openLinkSettings(doc) {
        if (doc.querySelector('.link-sheet-back')) return;
        if (!doc.getElementById('linkSheetCss')) {
            const st = doc.createElement('style');
            st.id = 'linkSheetCss';
            st.textContent = SHEET_CSS;
            doc.head.appendChild(st);
        }
        const prefs = getLinkPrefs();
        const startPlayer = prefs.player + String(prefs.follow);
        const back = doc.createElement('div');
        back.className = 'link-sheet-back';
        const sheet = doc.createElement('div');
        sheet.className = 'link-sheet';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-label', 'Link settings');
        const h = doc.createElement('h2'); h.textContent = 'Link settings'; sheet.appendChild(h);
        const hint = doc.createElement('p'); hint.className = 'hint';
        hint.textContent = 'Saved on this device. Turn off links you never use.';
        sheet.appendChild(hint);
        const save = () => { setLinkPrefs(prefs); doc.querySelectorAll('.track-links').forEach(r => organizeChips(r, prefs)); };
        const addSwitch = (parent, text, checked, onChange) => {
            const lab = doc.createElement('label'); lab.className = 'opt';
            const span = doc.createElement('span'); span.textContent = text;
            const cb = doc.createElement('input'); cb.type = 'checkbox'; cb.checked = checked;
            cb.addEventListener('change', () => onChange(cb.checked));
            lab.appendChild(span); lab.appendChild(cb); parent.appendChild(lab);
        };
        for (const [name, ids] of CHIP_GROUPS) {
            const gh = doc.createElement('h3'); gh.textContent = name; sheet.appendChild(gh);
            for (const id of ids) {
                addSwitch(sheet, CHIP_NAMES[id], !prefs.hide[id], on => {
                    if (on) delete prefs.hide[id]; else prefs.hide[id] = true;
                    save();
                });
            }
        }
        const ph = doc.createElement('h3'); ph.textContent = 'Preferred player'; sheet.appendChild(ph);
        const lab = doc.createElement('label'); lab.className = 'opt';
        const span = doc.createElement('span'); span.textContent = 'Song, artist and album names open in';
        const sel = doc.createElement('select');
        for (const id of PLAYERS) {
            const o = doc.createElement('option'); o.value = id; o.textContent = CHIP_NAMES[id]; sel.appendChild(o);
        }
        sel.value = prefs.player;
        sel.addEventListener('change', () => { prefs.player = sel.value; save(); });
        lab.appendChild(span); lab.appendChild(sel); sheet.appendChild(lab);
        addSwitch(sheet, 'Names follow my player', prefs.follow, on => { prefs.follow = on; save(); });
        const addPicker = (heading, label, options, current, onPick) => {
            const h3 = doc.createElement('h3'); h3.textContent = heading; sheet.appendChild(h3);
            const lb = doc.createElement('label'); lb.className = 'opt';
            const sp = doc.createElement('span'); sp.textContent = label;
            const sl = doc.createElement('select');
            for (const [v, t] of options) {
                const o = doc.createElement('option'); o.value = v; o.textContent = t; sl.appendChild(o);
            }
            sl.value = current;
            sl.addEventListener('change', () => onPick(sl.value));
            lb.appendChild(sp); lb.appendChild(sl); sheet.appendChild(lb);
        };
        const root = doc.documentElement;
        const savedTheme = (() => { try { const t = localStorage.getItem('theme'); return t === 'dark' || t === 'light' ? t : 'auto'; } catch (e) { return 'auto'; } })();
        addPicker('Colors', 'Light or dark', [['auto', 'Auto (follow my phone)'], ['light', 'Light'], ['dark', 'Dark']], savedTheme, v => {
            try { if (v === 'auto') localStorage.removeItem('theme'); else localStorage.setItem('theme', v); } catch (e) {}
            if (v === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', v);
        });
        const curLook = root.getAttribute('data-look');
        addPicker('Look', 'Site design', [['plain', 'Plain'], ['aqua', 'Aqua'], ['classic', 'Classic']], curLook === 'aqua' || curLook === 'classic' ? curLook : 'plain', v => {
            root.setAttribute('data-look', v);
            try { localStorage.setItem('look', v); } catch (e) {}
        });
        const done = doc.createElement('button'); done.type = 'button'; done.className = 'done'; done.textContent = 'Done';
        const close = () => {
            back.remove();
            if (startPlayer !== prefs.player + String(prefs.follow)) doc.defaultView.location.reload();
        };
        done.addEventListener('click', close);
        back.addEventListener('click', e => { if (e.target === back) close(); });
        doc.addEventListener('keydown', function onKey(e) {
            if (e.key === 'Escape' && back.isConnected) { doc.removeEventListener('keydown', onKey); close(); }
        });
        sheet.appendChild(done);
        back.appendChild(sheet);
        doc.body.appendChild(back);
        done.focus();
    }
    // Adds the gear button beside the theme toggle, copying its look so the
    // top bar stays the same size on every page.
    function addLinkSettingsButton(doc) {
        const theme = doc.getElementById('themeToggle');
        if (!theme || doc.getElementById('linkSettingsBtn')) return;
        const SVG = 'http://www.w3.org/2000/svg';
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.id = 'linkSettingsBtn';
        btn.className = theme.className;
        btn.title = 'Link settings';
        btn.setAttribute('aria-label', 'Link settings');
        const svg = doc.createElementNS(SVG, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '1em');
        svg.setAttribute('height', '1em');
        svg.setAttribute('aria-hidden', 'true');
        svg.style.cssText = 'fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;vertical-align:-0.12em';
        const path = doc.createElementNS(SVG, 'path');
        path.setAttribute('d', 'M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M8 14v6');
        svg.appendChild(path);
        btn.appendChild(svg);
        const cs = doc.defaultView.getComputedStyle(theme);
        for (const k of ['fontSize', 'padding', 'margin', 'background', 'color', 'border', 'borderRadius', 'cursor', 'lineHeight', 'minWidth', 'minHeight', 'boxSizing', 'verticalAlign'])
            btn.style[k] = cs[k];
        btn.addEventListener('click', () => openLinkSettings(doc));
        theme.before(btn);
        // Same size as the theme toggle, whatever its emoji measures.
        const w = theme.getBoundingClientRect();
        if (w.width) { btn.style.width = w.width + 'px'; btn.style.height = w.height + 'px'; }
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
        const go = () => { addLinkSettingsButton(document); };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go);
        else go();
    }

    return {
        cameFromThisSite,
        trackStartDate, trackDate, mapItemFields, enrichKey, cacheKey, normalizeArtistKey, trackYear, searchLinks,
        isStationLegalId, compactEntry, expandEntry, minutesOfDay, trackInSlot, pastWeekdayDates, toIsoDate,
        HEADNOD_KNOWN_START, safeImageUrl, artSrc, IMAGE_HOSTS, safeAppleLink, safeEnrichEntry, trackLinkChips, renderTrackLinks, organizeChips, getLinkPrefs, setLinkPrefs, normalizePrefs, playerUrl, expandXlinks, applyExactLinks, openLinkSettings, addLinkSettingsButton, CHIP_GROUPS, CHIP_NAMES, PLAYERS,
        relationsShard, relationsChip, attachRelations, loadRelationsIndex,
        statsEntryLinks, renderStatsActions, makeStatsEntryToggle, appleSlug, trackUrlFor
    };
}));
