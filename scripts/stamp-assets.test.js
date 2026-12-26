'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stampHtml } = require('./stamp-assets.js');

test('stamp follows file content and skips third-party scripts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
    fs.writeFileSync(path.join(dir, 'a.js'), 'one');
    const html = '<script src="a.js?v=old"></script><script src="https://x.com/s.js?v=1"></script><link href="missing.css?v=z">';
    const one = stampHtml(html, dir);
    assert.match(one, /a\.js\?v=[0-9a-f]{10}"/);
    assert.ok(one.includes('https://x.com/s.js?v=1'));
    assert.ok(one.includes('missing.css?v=z'));
    fs.writeFileSync(path.join(dir, 'a.js'), 'two');
    assert.notStrictEqual(stampHtml(html, dir), one);
});
