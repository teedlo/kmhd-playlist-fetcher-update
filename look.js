// look.js: picks the site's look before first paint. "aqua" (default) or
// "classic" (the original design), saved on this device under the 'look' key.
// theme-aqua.css only does anything while <html data-look="aqua">.
(function () {
    var look = 'aqua';
    try { if (localStorage.getItem('look') === 'classic') look = 'classic'; } catch (e) {}
    document.documentElement.setAttribute('data-look', look);
})();
