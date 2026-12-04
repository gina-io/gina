'use strict';
/**
 * #B1183 — a popin load wrote ANY 2xx answer but JSON into the popin with `innerHTML`.
 *
 * A link in popin content, a legacy trigger, a declarative trigger or a scripted load whose URL answered with a file (an
 * attachment, a text, an SVG, a PDF, an archive) had the file's bytes parsed as HTML in the page: an event-handler
 * attribute inside them ran, and a `<script src>` inside them was re-created on the open. The preload cached such an answer
 * the same way. The popin now writes only a 2xx answer declared as HTML (`text/html`, `application/xhtml+xml`), JSON keeps
 * its protocol, a 204 / 205 is applied as before, and every other 2xx answer is a file: read as a blob from the headers on,
 * then saved from the same request through a temporary `<a download>` (the way `handleXhr` and the validator save an
 * attachment), never written. A warm stops at the headers on such an answer, so nothing is cached.
 *
 * This file EXECUTES the shipped helpers (extract-and-execute, no replica) and pins the wiring and the bundle. The browser
 * drive is test/e2e/popin-file-answer-b1183.spec.js.
 *
 * Red-first, 37 tests: on the pre-fix tree 3 pass (§01's two controls, which run on a fake request alone, and §03's
 * raw-text control) and 34 fail (the helpers do not exist). With the source fixed and the bundle not rebuilt, only §04's
 * two bundle pins fail.
 */

var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW    = require('../fw');
var strip = require('../strip-comments');

var POPIN_SRC  = process.env.GINA_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var EVENTS_SRC = path.join(FW, 'core/asset/plugin/src/vendor/gina/utils/events.js');
var DIST_JS    = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN   = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');

var _cache = {};
function read(p) { return _cache[p] || (_cache[p] = fs.readFileSync(p, 'utf8')); }

function countOf(haystack, needle) {
    var c = 0, i = haystack.indexOf(needle);
    while (i > -1) { c++; i = haystack.indexOf(needle, i + needle.length); }
    return c;
}

/**
 * The started-flag brace walker, from a declaration matched at the start of a line (so a mention in a comment is not
 * taken); the walked bodies hold no unbalanced brace inside a string, a regex or a comment.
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

/** A request at readyState 2 or later, as the helpers read it; counts the header reads by name. */
function fakeXhr(status, headers, extra) {
    var asked = {};
    var lower = {};
    Object.keys(headers || {}).forEach(function (k) { lower[k.toLowerCase()] = headers[k]; });
    var x = {
        status: status,
        asked: asked,
        getResponseHeader: function (n) { asked[n] = ( asked[n] || 0 ) + 1; var v = lower[n.toLowerCase()]; return ( typeof v == 'undefined' ) ? null : v; },
        getAllResponseHeaders: function () { return Object.keys(lower).map(function (k) { return k + ': ' + lower[k]; }).join('\r\n'); }
    };
    Object.keys(extra || {}).forEach(function (k) { x[k] = extra[k]; });
    return x;
}

var _helpers = null;
/** isPopinFileAnswer, popinDisposition and popinAnswerText from the popin source, with events.js' shared test. */
function helpers() {
    if (!_helpers) {
        var src = read(POPIN_SRC);
        var body = [
            extract(read(EVENTS_SRC), 'isAttachmentDisposition'),
            extract(src, 'popinDisposition'),
            extract(src, 'isPopinFileAnswer'),
            extract(src, 'popinAnswerText'),
            'return { isPopinFileAnswer: isPopinFileAnswer, popinDisposition: popinDisposition, popinAnswerText: popinAnswerText };'
        ].join('\n');
        _helpers = new Function(body)();
    }
    return _helpers;
}

describe('#B1183 §01 - which answer is a file (the shipped bytes)', function () {

    var FILE = [
        [200, { 'Content-Type': 'text/plain; charset=utf-8' }, 'a text'],
        [200, { 'Content-Type': 'image/svg+xml' }, 'an SVG document'],
        [200, { 'Content-Type': 'application/xml' }, 'an XML document'],
        [200, { 'Content-Type': 'application/pdf' }, 'a PDF'],
        [200, { 'Content-Type': 'application/zip' }, 'an archive'],
        [200, {}, 'an answer with no type'],
        [200, { 'Content-Type': 'text/json' }, 'JSON typed otherwise than application/json'],
        [200, { 'Content-Type': 'text/html', 'Content-Disposition': 'attachment; filename="page.html"' }, 'an HTML attachment'],
        [200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment' }, 'a JSON attachment (bare)'],
        [201, { 'Content-Type': 'text/csv', 'Content-Disposition': 'Attachment ; filename=a.csv' }, 'a 201 attachment, other case and spacing']
    ];
    var WRITTEN = [
        [200, { 'Content-Type': 'text/html; charset=utf-8' }, 'an HTML answer'],
        [200, { 'Content-Type': 'Text/HTML' }, 'an HTML answer, other case'],
        [200, { 'Content-Type': 'application/xhtml+xml' }, 'an XHTML answer'],
        [200, { 'Content-Type': 'application/json; charset=utf-8' }, 'a JSON answer (its protocol)'],
        [200, { 'Content-Type': 'text/html', 'Content-Disposition': 'inline; filename="attachment.html"' }, 'an inline HTML answer'],
        [204, { 'Content-Type': 'text/plain' }, 'a 204'],
        [205, {}, 'a 205'],
        [404, { 'Content-Type': 'text/plain' }, 'a 404 (the failure path)'],
        [500, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment' }, 'a 500 attachment (the failure path)'],
        [0, {}, 'a failed transfer (status 0)']
    ];

    FILE.forEach(function (c) {
        it('§01 ' + c[2] + ' is a file', function () {
            assert.equal(helpers().isPopinFileAnswer(fakeXhr(c[0], c[1])), true);
        });
    });

    WRITTEN.forEach(function (c) {
        it('§01 ' + c[2] + ' is not a file', function () {
            assert.equal(helpers().isPopinFileAnswer(fakeXhr(c[0], c[1])), false);
        });
    });

    it('§01 a disposition the answer does not expose (cross-origin) is never asked for: the type decides', function () {
        var x = fakeXhr(200, { 'Content-Type': 'text/html' });
        assert.equal(helpers().isPopinFileAnswer(x), false);
        assert.equal(x.asked['Content-Disposition'] || 0, 0, 'no refused header read');
        assert.equal(helpers().popinDisposition(fakeXhr(200, { 'content-disposition': 'attachment' })), 'attachment');
    });

    it('§01 CONTROL — the fake request reads headers without case, as XMLHttpRequest does', function () {
        assert.equal(fakeXhr(200, { 'Content-Type': 'text/html' }).getResponseHeader('content-type'), 'text/html');
    });

    it('§01 CONTROL — the retired rule wrote every 2xx answer but JSON: a PDF and an HTML attachment were written', function () {
        var retiredWrites = function (x) { return /^2/.test(x.status) && !/application\/json/.test(x.getResponseHeader('Content-Type') || ''); };
        assert.equal(retiredWrites(fakeXhr(200, { 'Content-Type': 'application/pdf' })), true);
        assert.equal(retiredWrites(fakeXhr(200, { 'Content-Type': 'text/html', 'Content-Disposition': 'attachment' })), true);
    });
});

describe('#B1183 §02 - a blob request is never read as text', function () {

    it('§02 popinAnswerText reads the text of a text request', function () {
        assert.equal(helpers().popinAnswerText({ responseType: '', responseText: '<p>a</p>' }), '<p>a</p>');
        assert.equal(helpers().popinAnswerText({ responseType: 'text', responseText: 'b' }), 'b');
    });

    it('§02 popinAnswerText never touches responseText on a blob request (it throws there)', function () {
        var x = { responseType: 'blob' };
        Object.defineProperty(x, 'responseText', { get: function () { throw new Error('InvalidStateError'); } });
        assert.equal(helpers().popinAnswerText(x), '');
    });
});

describe('#B1183 §03 - the wiring (comments stripped)', function () {

    var load = function () { return strip.all(extract(read(POPIN_SRC), 'popinLoad')); };
    var warm = function () { return strip.all(extract(read(POPIN_SRC), 'preloadFetch')); };
    var save = function () { return strip.all(extract(read(POPIN_SRC), 'savePopinFile')); };

    it('§03 popinLoad switches a file answer to a blob at readyState 2, before its loading block', function () {
        var s = load();
        var at = s.search(/if \( xhr\.readyState == 2 && isPopinFileAnswer\(xhr\) \) \{\s*fileAnswer = true;\s*try \{\s*xhr\.responseType = 'blob';/);
        assert.ok(at > -1, 'the switch');
        assert.ok(at < s.indexOf('if ( /^(1|3)$/.test(xhr.readyState) ) {', s.indexOf('xhr.onreadystatechange')), 'first in the handler');
        assert.match(s, /var fileAnswer = false;/);
    });

    it('§03 popinLoad saves a file answer with a body first in its 2xx branch, and returns', function () {
        var s = load();
        var two = s.indexOf('if ( /^2/.test(xhr.status) ) {');
        assert.ok(two > -1);
        var branch = s.slice(two, s.indexOf('try {', two));
        assert.match(branch, /if \( fileAnswer && xhr\.response && \( xhr\.response\.size \|\| xhr\.response\.length \) \) \{\s*savePopinFile\(\$popin, xhr, url\);\s*return;\s*\}/);
    });

    it('§03 popinLoad reads no responseText itself: every read goes through popinAnswerText (5 sites)', function () {
        var s = load();
        assert.equal(countOf(s, 'xhr.responseText'), 0);
        assert.equal(countOf(s, 'popinAnswerText(xhr)'), 5);
    });

    it('§03 preloadFetch stops a file answer at the headers, before its settle', function () {
        var s = warm();
        var at = s.search(/if \( xhrPreload\.readyState == 2 && isPopinFileAnswer\(xhrPreload\) \) \{\s*xhrPreload\.abort\(\);\s*return;\s*\}/);
        assert.ok(at > -1, 'the abort');
        assert.ok(at < s.indexOf('if ( xhrPreload.readyState == 4 ) {'), 'before the settle');
    });

    it('§03 savePopinFile closes a loading shell, then saves through a temporary download link on the body', function () {
        var s = save();
        var close = s.search(/if \( \$popin\.isLoading && !\$popin\.isOpen \) \{\s*closeLoadingShell\(\$popin\);/);
        var click = s.indexOf('$a.click();');
        assert.ok(close > -1 && click > close, 'the shell closes before the save');
        assert.ok(s.indexOf('$a.download = fileName;') > -1 && s.indexOf('document.body.appendChild($a);') > -1);
        assert.equal(countOf(s, 'triggerEvent('), 0, 'no event: the popin is left as it was');
    });

    it('§03 CONTROL — the raw popinLoad still names responseText (its `was:` lines), so the strip above removed something', function () {
        assert.ok(countOf(extract(read(POPIN_SRC), 'popinLoad'), 'xhr.responseText') >= 1);
    });
});

describe('#B1183 §03b - savePopinFile, executed', function () {

    function run(opts) {
        var log = { closed: 0, anchors: [], timers: [], warns: [], revoked: [] };
        var doc = {
            body: { appendChild: function (a) { a.parentNode = doc.body; log.anchors.push(a); }, removeChild: function (a) { a.parentNode = null; } },
            createElement: function (tag) { return { tag: tag, style: {}, parentNode: null, clicks: 0, click: function () { this.clicks++; } }; }
        };
        var win = { URL: { createObjectURL: function (b) { log.blob = b; return 'blob:x'; }, revokeObjectURL: function (u) { log.revoked.push(u); } } };
        var src = read(POPIN_SRC);
        var body = [
            extract(read(EVENTS_SRC), 'getFilenameFromContentDisposition'),
            extract(src, 'popinDisposition'),
            extract(src, 'savePopinFile'),
            'return savePopinFile;'
        ].join('\n');
        var save = new Function('document', 'window', 'setTimeout', 'gina', 'console', 'Blob', 'closeLoadingShell', body)(
            doc, win, function (fn, ms) { log.timers.push(ms); log.later = fn; },
            { config: { envIsDev: !!opts.dev } }, { warn: function (m) { log.warns.push(m); } },
            function Blob(parts, o) { this.parts = parts; this.type = o && o.type; },
            function () { log.closed++; });
        var $popin = { name: 'p', isLoading: !!opts.loading, isOpen: !!opts.open };
        save($popin, fakeXhr(200, opts.headers, { response: opts.response }), opts.url);
        return log;
    }

    it('§03b the name comes from Content-Disposition; the link is clicked once; the object URL is released later', function () {
        var log = run({ headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="report 1.pdf"' }, response: 'x', url: '/r/1' });
        assert.equal(log.anchors.length, 1);
        assert.equal(log.anchors[0].download, 'report 1.pdf');
        assert.equal(log.anchors[0].href, 'blob:x');
        assert.equal(log.anchors[0].clicks, 1);
        assert.deepEqual(log.revoked, [], 'not released in the click task');
        assert.equal(log.timers.length, 1);
        log.later();
        assert.deepEqual(log.revoked, ['blob:x']);
        assert.equal(log.anchors[0].parentNode, null, 'the link is removed');
    });

    it('§03b without a name, the URL\'s last path segment, decoded, without its query', function () {
        var log = run({ headers: { 'Content-Type': 'text/plain' }, response: 'x', url: '/files/My%20notes.txt?v=2#top' });
        assert.equal(log.anchors[0].download, 'My notes.txt');
    });

    it('§03b a loading shell closes first; an open popin is left as it was', function () {
        assert.equal(run({ headers: {}, response: 'x', url: '/a', loading: true }).closed, 1);
        assert.equal(run({ headers: {}, response: 'x', url: '/a', loading: true, open: true }).closed, 0);
    });

    it('§03b dev mode warns once, naming the URL; outside dev mode it is silent', function () {
        var dev = run({ headers: {}, response: 'x', url: '/n/file.txt', dev: true });
        assert.equal(dev.warns.length, 1);
        assert.ok(dev.warns[0].indexOf('/n/file.txt') > -1 && dev.warns[0].indexOf('`download`') > -1);
        assert.equal(run({ headers: {}, response: 'x', url: '/n/file.txt' }).warns.length, 0);
    });
});

describe('#B1183 §04 - the browser bundle (run before the rebuild: red)', function () {

    it('§04 gina.js carries the helpers, the switch and the warm stop', function () {
        var code = strip.all(read(DIST_JS));
        ['function popinDisposition(', 'function isPopinFileAnswer(', 'function popinAnswerText(', 'function savePopinFile('].forEach(function (d) {
            assert.equal(countOf(code, d), 1, d);
        });
        assert.equal(countOf(code, 'if ( xhr.readyState == 2 && isPopinFileAnswer(xhr) ) {'), 1);
        assert.equal(countOf(code, 'if ( xhrPreload.readyState == 2 && isPopinFileAnswer(xhrPreload) ) {'), 1);
    });

    it('§04 gina.min.js carries the shared names and the popin\'s literals', function () {
        var min = read(DIST_MIN);
        // names and string or regex literals cannot be split by a line wrap
        assert.ok(countOf(min, 'isAttachmentDisposition') >= 4, 'the declaration and three call sites');
        assert.equal(countOf(min, 'getFilenameFromContentDisposition'), 4, 'the declaration and three call sites');
        assert.equal(countOf(min, 'answered with a file: it was saved, not written into the popin'), 1, 'the dev warning');
        assert.equal(countOf(min, '/(^|[\\r\\n])\\s*content-disposition\\s*:/i'), 1, 'the exposed-header test');
    });
});
