// look.js: picks the site's look before first paint: "plain" (default),
// "aqua" or "classic" (the original design). Saved on this device under the
// 'look' key. theme-plain.css and theme-aqua.css only do anything while
// <html data-look> names them.
(function () {
    var look = 'plain';
    try {
        var saved = localStorage.getItem('look');
        if (saved === 'aqua' || saved === 'classic') look = saved;
    } catch (e) {}
    document.documentElement.setAttribute('data-look', look);
})();
