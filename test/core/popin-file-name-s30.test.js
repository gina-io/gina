'use strict';
/**
 * #S30 (CodeQL alert 6502) — the popin names a saved file from its URL in linear time.
 *
 * savePopinFile names a file answer from `Content-Disposition`, else from the URL's last path
 * segment. The trailing '/' were trimmed with `/\/+$/`, which is quadratic on a path of many '/'
 * followed by another character (V8: 40,000 slashes took 0.5 s, 200,000 about 12 s). A loop
 * trims them now; the name is the same.
 *
 * §01 — a path of 200,000 '/' before its last segment is named in under a second.
 * §02 — the names are the ones the regex gave (a differential over short URLs).
 * §03 — source pin: no live trailing-slash regex in savePopinFile.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW    = require('../fw');
var strip = require('../strip-comments');

var POPIN_SRC  = process.env.GINA_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var EVENTS_SRC = path.join(FW, 'core/asset/plugin/src/vendor/gina/utils/events.js');

var _cache = {};
function read(p) { return _cache[p] || (_cache[p] = fs.readFileSync(p, 'utf8')); }

/**
 * A function body from its declaration at the start of a line, by brace count (the bodies walked
 * here hold no unbalanced brace inside a string, a regex or a comment).
 *
 * @inner
 * @param {string} src
 * @param {string} name
 * @returns {string}
 */
function extract(src, name) {
    var re = new RegExp('^[ \\t]*function ' + name + '\\(', 'mg');
    var m = re.exec(src);
    if (!m) { throw new Error('declaration missing: ' + name); }
    if (re.exec(src)) { throw new Error('declaration not unique: ' + name); }
    var i = m.index, depth = 0, started = false;
    for (; i < src.length; i++) {
        if (src[i] === '{') { depth++; started = true; }
        else if (src[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
    }
    if (!started || depth !== 0) { throw new Error('unbalanced braces: ' + name); }
    return src.slice(m.index, i).replace(/^[ \t]+/, '');
}

/** A settled request as savePopinFile reads it. */
function fakeXhr(headers, response) {
    var lower = {};
    Object.keys(headers || {}).forEach(function (k) { lower[k.toLowerCase()] = headers[k]; });
    return {
        status: 200,
        response: response,
        getResponseHeader: function (n) { var v = lower[n.toLowerCase()]; return ( typeof v == 'undefined' ) ? null : v; },
        getAllResponseHeaders: function () { return Object.keys(lower).map(function (k) { return k + ': ' + lower[k]; }).join('\r\n'); }
    };
}

/**
 * Runs the shipped savePopinFile on a text answer with no name, for `url`.
 *
 * @inner
 * @param {string} url
 * @returns {{name: string, ms: number}}
 */
function nameFor(url) {
    var anchors = [];
    var doc = {
        body: { appendChild: function (a) { a.parentNode = doc.body; anchors.push(a); }, removeChild: function (a) { a.parentNode = null; } },
        createElement: function (tag) { return { tag: tag, style: {}, parentNode: null, click: function () {} }; }
    };
    var win = { URL: { createObjectURL: function () { return 'blob:x'; }, revokeObjectURL: function () {} } };
    var body = [
        extract(read(EVENTS_SRC), 'getFilenameFromContentDisposition'),
        extract(read(POPIN_SRC), 'popinDisposition'),
        extract(read(POPIN_SRC), 'savePopinFile'),
        'return savePopinFile;'
    ].join('\n');
    var save = new Function('document', 'window', 'setTimeout', 'gina', 'console', 'Blob', 'closeLoadingShell', body)(
        doc, win, function () {}, { config: { envIsDev: false } }, { warn: function () {} },
        function Blob(parts, o) { this.parts = parts; this.type = o && o.type; }, function () {});
    var t0 = process.hrtime.bigint();
    save({ name: 'p', isLoading: false, isOpen: false }, fakeXhr({ 'Content-Type': 'text/plain' }, 'x'), url);
    var ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { name: anchors[0].download, ms: ms };
}

/** The name the retired expression gave, decoded as savePopinFile decodes it. */
function retiredName(url) {
    var n = String(url || '').split('#')[0].split('?')[0].replace(/\/+$/, '').split('/').pop() || '';
    try { n = decodeURIComponent(n); } catch (e) { /* kept as written */ }
    return n;
}

describe('#S30 §01 — the name of a file answer, in linear time', function () {

    it('a path of 200,000 \'/\' before its last segment is named in under a second', function () {
        var r = nameFor('/f' + '/'.repeat(200000) + 'x');
        assert.equal(r.name, 'x');
        assert.ok(r.ms < 1000, 'named in ' + r.ms.toFixed(1) + ' ms');
    });

    it('CONTROL: 200,000 \'/\' at the end were always quick (the regex matched at once)', function () {
        var r = nameFor('/f/x' + '/'.repeat(200000));
        assert.equal(r.name, 'x');
        assert.ok(r.ms < 1000, 'named in ' + r.ms.toFixed(1) + ' ms');
    });
});

describe('#S30 §02 — the same names as the regex gave', function () {

    ['/files/My%20notes.txt?v=2#top', '/files/report/', '/a/b/', '/a//b//', '/x', 'x', '', '///',
        'http://host.example/p/q.txt?y#z', '/a/b%20c.txt?x=1#y', '/bad%E0%A4%A.txt'].forEach(function (u) {
        it(JSON.stringify(u), function () {
            assert.equal(nameFor(u).name, retiredName(u));
        });
    });
});

describe('#S30 §03 — source pin', function () {

    var NEEDLE = '.replace(/\\/+$/';

    it('savePopinFile holds no live trailing-slash regex', function () {
        assert.equal(strip.all(extract(read(POPIN_SRC), 'savePopinFile')).indexOf(NEEDLE), -1);
    });

    it('CONTROL: the raw savePopinFile still names it (its was-line), so the strip removed something', function () {
        assert.ok(extract(read(POPIN_SRC), 'savePopinFile').indexOf(NEEDLE) > -1);
    });
});
