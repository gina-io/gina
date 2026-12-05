'use strict';
/**
 * #B1185 — a popin load's JSON answer was followed to any location, a `javascript:` one included; #B1187 — its `target`
 * gained a `_` whatever it was.
 *
 * The popin's JSON protocol hands `location` to `document.location`, `window.open(location, target)` and, for a reload into
 * the popin, `popin.location` / `popin.url` to a new popin load, with no scheme check: a JSON answer whose location was a
 * `javascript:` URL ran that script in the page, and a `data:` one was opened or loaded. Each of the three values is now
 * followed only when it resolves (resolvePopinUrl) to `http:` or `https:`, a relative one included (refusedJsonLocation);
 * any other is refused before anything is followed (refuseJsonLocation: `error.<id>` with a 422, a loading shell closed, a
 * dev-mode warning). Separately, the target test `if ( /^(blank|self|parent|top)$/ )` tested a RegExp object, always
 * truthy, so `_self` became `__self` and opened a window named so instead of loading into the popin; it now tests
 * `result.target`.
 *
 * This file EXECUTES the shipped helpers (extract-and-execute, no replica) and pins the wiring and the bundle. The browser
 * drive is test/e2e/popin-json-location-b1185.spec.js.
 *
 * Red-first: on the tree before this change only the CONTROLs pass (the helpers do not exist). With the source fixed and
 * the bundle not rebuilt, only §04's two bundle pins fail.
 */

var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW    = require('../fw');
var strip = require('../strip-comments');

var POPIN_SRC = process.env.GINA_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST_JS   = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN  = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');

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

var PAGE = 'http://localhost:3197/p/q';

/** refusedJsonLocation (with the resolvePopinUrl it calls) from the popin source, run as on a page at PAGE. */
function refused(result) {
    var u = new URL(PAGE);
    var src = read(POPIN_SRC);
    var body = [extract(src, 'resolvePopinUrl'), extract(src, 'refusedJsonLocation'), 'return refusedJsonLocation;'].join('\n');
    var fn = new Function('window', 'document', body)({ location: { href: u.href, origin: u.origin } }, { baseURI: u.href });
    return fn(result);
}

describe('#B1185 §01 - which JSON location may be followed (the shipped helpers)', function () {

    var FOLLOWED = [
        [{ location: '/b1185/next' }, 'a path'],
        [{ location: 'next' }, 'a relative path'],
        [{ location: '?a=1' }, 'a query alone'],
        [{ location: 'https://other.example/x' }, 'an https URL of another site (a redirect the page follows)'],
        [{ location: '//other.example/x' }, 'a protocol-relative URL'],
        [{ reload: true }, 'a reload with no location'],
        [{ location: '/b1185/next', isXhrRedirect: true, popin: { url: '/b1185/frag' } }, 'a popin URL on a path'],
        [{ location: '/b1185/next', isXhrRedirect: true, popin: { location: 'b1185/frag' } }, 'a popin location, relative']
    ];
    var REFUSED = [
        [{ location: 'javascript:void(0)' }, 'javascript:void(0)', 'a javascript: location'],
        [{ location: 'JavaScript:void(0)' }, 'JavaScript:void(0)', 'a javascript: location, other case'],
        [{ location: ' javascript:void(0)' }, ' javascript:void(0)', 'a javascript: location after a space'],
        [{ location: 'java\tscript:void(0)' }, 'java\tscript:void(0)', 'a javascript: location with a tab inside its scheme'],
        [{ location: 'data:text/html,<b>x</b>' }, 'data:text/html,<b>x</b>', 'a data: location'],
        [{ location: 'vbscript:x' }, 'vbscript:x', 'another scheme'],
        [{ location: 'http://' }, 'http://', 'a location that cannot be parsed'],
        [{ location: '/b1185/next', isXhrRedirect: true, popin: { location: 'javascript:void(0)' } }, 'javascript:void(0)', 'a javascript: popin location'],
        [{ location: '/b1185/next', isXhrRedirect: true, popin: { url: 'data:text/html,<b>x</b>' } }, 'data:text/html,<b>x</b>', 'a data: popin URL']
    ];

    FOLLOWED.forEach(function (c) {
        it('§01 followed: ' + c[1], function () {
            assert.equal(refused(c[0]), null, JSON.stringify(c[0]));
        });
    });

    REFUSED.forEach(function (c) {
        it('§01 refused: ' + c[2], function () {
            assert.equal(refused(c[0]), c[1], JSON.stringify(c[0]));
        });
    });

    it('§01 the first value that may not be followed is the one named: location, then popin.location, then popin.url', function () {
        assert.equal(refused({ location: 'javascript:a()', popin: { location: 'javascript:b()', url: 'javascript:c()' } }), 'javascript:a()');
        assert.equal(refused({ location: '/n', popin: { location: 'javascript:b()', url: 'javascript:c()' } }), 'javascript:b()');
        assert.equal(refused({ location: '/n', popin: { location: '/f', url: 'javascript:c()' } }), 'javascript:c()');
    });

    it('§01 CONTROL — the retired code followed any location: document.location took the value as it came', function () {
        var followedBefore = function (result) { return ( typeof(result.location) != 'undefined' ) ? result.location : null; };
        assert.equal(followedBefore({ location: 'javascript:void(0)' }), 'javascript:void(0)');
    });
});

describe('#B1185 §02 - refuseJsonLocation, executed', function () {

    function refuse(opts) {
        var log = { events: [], toolbar: [], closed: 0, warns: [] };
        var instance = { eventData: {} };
        var el = { id: 'gina-popin-gp-1-J' };
        var fn = new Function('instance', 'GINA_ENV_IS_DEV', 'updateToolbar', 'triggerEvent', 'gina', 'closeLoadingShell', 'console',
            extract(read(POPIN_SRC), 'refuseJsonLocation') + '\nreturn refuseJsonLocation;')(
            instance, !!opts.dev,
            function (r, isObj) { log.toolbar.push([r, isObj]); },
            function (g, target, name, detail) { log.events.push({ target: target, name: name, detail: detail }); },
            { config: { envIsDev: !!opts.dev } },
            function () { log.closed++; },
            { warn: function (m) { log.warns.push(m); } });
        var $popin = { id: 'gina-popin-gp-1-J', name: 'J', isLoading: !!opts.loading, isOpen: !!opts.open };
        fn($popin, el, '/b1185/answer', opts.location || 'javascript:void(0)');
        return { log: log, instance: instance, el: el };
    }

    it('§02 error.<id> fires once on the popin\'s element, with a 422 and an error naming the location', function () {
        var r = refuse({});
        assert.equal(r.log.events.length, 1);
        assert.equal(r.log.events[0].target, r.el);
        assert.equal(r.log.events[0].name, 'error.gina-popin-gp-1-J');
        assert.equal(r.log.events[0].detail.status, 422);
        assert.ok(r.log.events[0].detail.error.indexOf('javascript:void(0)') > -1, 'the location');
        assert.ok(r.log.events[0].detail.error.indexOf('is not an http(s) URL') > -1, 'the reason');
        assert.equal(r.instance.eventData.error, r.log.events[0].detail);
    });

    it('§02 a loading shell closes; an open popin, or one not loading, is left as it was', function () {
        assert.equal(refuse({ loading: true }).log.closed, 1);
        assert.equal(refuse({ loading: true, open: true }).log.closed, 0);
        assert.equal(refuse({}).log.closed, 0);
    });

    it('§02 dev mode: the toolbar gets the error and one warning names the popin, the URL and the location; outside dev mode, neither', function () {
        var dev = refuse({ dev: true, location: 'data:text/html,x' });
        assert.equal(dev.log.toolbar.length, 1);
        assert.equal(dev.log.toolbar[0][1], true);
        assert.equal(dev.log.warns.length, 1);
        assert.ok(dev.log.warns[0].indexOf('`J`') > -1 && dev.log.warns[0].indexOf('/b1185/answer') > -1 && dev.log.warns[0].indexOf('data:text/html,x') > -1);
        var prod = refuse({});
        assert.equal(prod.log.toolbar.length, 0);
        assert.equal(prod.log.warns.length, 0);
    });
});

describe('#B1185 §03 - the wiring (comments stripped)', function () {

    var load = function () { return strip.all(extract(read(POPIN_SRC), 'popinLoad')); };

    it('§03 popinLoad checks the JSON locations first in its location branch, before the redirect, the window and the document location', function () {
        var s = load();
        var branch = s.indexOf("isJsonContent && typeof(result.location) != 'undefined'");
        var at = s.search(/var refusedLocation = refusedJsonLocation\(result\);\s*if \( refusedLocation !== null \) \{\s*refuseJsonLocation\(\$popin, \$el, url, refusedLocation\);\s*return;\s*\}\s*var isXhrRedirect = false;/);
        assert.ok(branch > -1 && at > branch, 'the check, inside the location branch');
        ['window.open(result.location, _target);', 'document.location = result.location;', '.load( $popin.name, popinUrl, $popin.options );'].forEach(function (later) {
            var i = s.indexOf(later);
            assert.ok(i > -1, 'present: ' + later);
            assert.ok(at < i, 'the check comes before ' + later);
        });
        assert.equal(countOf(s, 'refusedJsonLocation('), 1);
    });

    it('§03 #B1187: the target test reads result.target, and the bare RegExp test is gone', function () {
        var s = load();
        assert.equal(countOf(s, 'if ( /^(blank|self|parent|top)$/.test(result.target) ) {'), 1);
        assert.equal(countOf(s, 'if ( /^(blank|self|parent|top)$/ ) {'), 0);
    });

    it('§03 CONTROL — the raw popinLoad keeps the retired test in a `was:` line (the code before), so the strip above removed something', function () {
        assert.ok(countOf(extract(read(POPIN_SRC), 'popinLoad'), '/^(blank|self|parent|top)$/ )') >= 1);
    });

    it('§03 CONTROL — a RegExp object is truthy and never equals a target: why every target gained a `_` before #B1187', function () {
        var rx = /^(blank|self|parent|top)$/;
        assert.ok(rx, 'an object is truthy');
        assert.equal(rx.test('_self'), false);
        assert.equal(rx.test('self'), true);
    });
});

describe('#B1185 §04 - the browser bundle (run before the rebuild: red)', function () {

    it('§04 gina.js carries the helpers, the check and the #B1187 test', function () {
        var code = strip.all(read(DIST_JS));
        ['function refusedJsonLocation(', 'function refuseJsonLocation('].forEach(function (d) {
            assert.equal(countOf(code, d), 1, d);
        });
        assert.equal(countOf(code, 'var refusedLocation = refusedJsonLocation(result);'), 1);
        assert.equal(countOf(code, 'if ( /^(blank|self|parent|top)$/.test(result.target) ) {'), 1);
    });

    it('§04 gina.min.js carries the refusal\'s two texts and the #B1187 regex (Closure dropped the always-true test)', function () {
        var min = read(DIST_MIN);
        // string and regex literals cannot be split by a line wrap
        assert.equal(countOf(min, '` is not an http(s) URL.'), 1, 'the error');
        assert.equal(countOf(min, '`, which is not an http(s) URL: it was refused, nothing was followed.'), 1, 'the dev warning');
        assert.equal(countOf(min, '/^(blank|self|parent|top)$/'), 1, 'the target test');
    });
});
