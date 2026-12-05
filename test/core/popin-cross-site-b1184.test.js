'use strict';
/**
 * #B1184 — a popin loaded any URL, and wrote into the page the markup of a site that answered with CORS headers.
 *
 * A link in popin content, a legacy or declarative trigger, a declarative trigger's warm and a scripted load each requested
 * their URL by XHR whatever its origin, so another site that answered with `Access-Control-Allow-Origin` had its markup
 * written into the popin, where it ran in the page. The old cross-origin test read an `http:` / `https:` prefix, so a
 * protocol-relative URL (`//host/x`) also skipped it: the warm went cross-origin, and a scripted load kept its credentials.
 * Now every popin URL is resolved first, as the browser resolves it (resolvePopinUrl), then a popin requests only the
 * page's own origin or another http(s) origin of the same site, by the root domain `lib/domain` gives (isPopinUrlAllowed);
 * any other URL is refused before any request (refusePopinLoad: `error.<id>` with `{ status: 0, error }`, a loading shell
 * closed, a dev-mode warning). An enabled http(s) link to another site is left unbound in popin content, so the browser
 * follows it; a warm goes to the page's own origin only.
 *
 * This file EXECUTES the shipped helpers (extract-and-execute, no replica; the real lib/domain decides the root domain) and
 * pins the wiring and the bundle. The browser drive is test/e2e/popin-cross-site-b1184.spec.js.
 *
 * Red-first: on the pre-fix tree only the CONTROLs pass (the helpers do not exist). With the source fixed and the bundle not
 * rebuilt, only §04's two bundle pins fail.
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
var Domain    = require(path.join(FW, 'lib/domain'));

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

/**
 * resolvePopinUrl and isPopinUrlAllowed from the popin source, run as on a page at `pageHref`: the stub location carries
 * what the helpers read, the stub document its base URL, and `domainInstance` is the real lib/domain (null: not ready yet).
 */
function onPage(pageHref, noDomain) {
    var u = new URL(pageHref);
    var win = { location: { href: u.href, origin: u.origin, protocol: u.protocol, host: u.host, hostname: u.hostname } };
    var doc = { baseURI: u.href };
    var src = read(POPIN_SRC);
    var body = [
        extract(src, 'resolvePopinUrl'),
        extract(src, 'isPopinUrlAllowed'),
        'return { resolvePopinUrl: resolvePopinUrl, isPopinUrlAllowed: isPopinUrlAllowed };'
    ].join('\n');
    return new Function('window', 'document', 'domainInstance', body)(win, doc, noDomain ? null : new Domain());
}

var PAGE = 'http://localhost:3197/p/q';

describe('#B1184 §01 - which URL a popin may request (the shipped helpers, the real lib/domain)', function () {

    var ALLOWED = [
        ['/b1184/a', 'a path on the page\'s origin'],
        ['b1184/a', 'a relative path'],
        ['?x=1', 'a query alone'],
        ['', 'an empty URL (the page itself)'],
        ['http://localhost:3197/a', 'the page\'s origin, absolute'],
        ['HTTP://LOCALHOST:3197/a', 'the page\'s origin, other case'],
        ['http://localhost:9999/a', 'another port of the page\'s host (the same site)'],
        ['//localhost:9999/a', 'the same, protocol-relative'],
        ['https://localhost/a', 'another scheme of the page\'s host (the same site)']
    ];
    var REFUSED = [
        ['http://127.0.0.1:3302/x', 'an IPv4 literal (a site of its own)'],
        ['//127.0.0.1:3302/x', 'the same, protocol-relative'],
        ['http://other.example/x', 'another site'],
        ['//other.example/x', 'another site, protocol-relative'],
        ['  //other.example/x', 'another site, protocol-relative after spaces'],
        ['/\\other.example/x', 'another site, behind a backslash'],
        ['https:////other.example/x', 'another site, behind extra slashes'],
        ['javascript:void(0)', 'a javascript: URL'],
        ['JAVASCRIPT:void(0)', 'a javascript: URL, other case'],
        ['java\tscript:void(0)', 'a javascript: URL with a tab inside its scheme'],
        ['data:text/html,<b>x</b>', 'a data: URL'],
        ['http://', 'a URL that cannot be parsed']
    ];

    ALLOWED.forEach(function (c) {
        it('§01 allowed on ' + PAGE + ': ' + c[1], function () {
            assert.equal(onPage(PAGE).isPopinUrlAllowed(c[0]), true, JSON.stringify(c[0]));
        });
    });

    REFUSED.forEach(function (c) {
        it('§01 refused on ' + PAGE + ': ' + c[1], function () {
            assert.equal(onPage(PAGE).isPopinUrlAllowed(c[0]), false, JSON.stringify(c[0]));
        });
    });

    it('§01 on https://app.example.com/: the subdomains and the apex of example.com are one site', function () {
        var h = onPage('https://app.example.com/');
        ['https://api.example.com/x', '//cdn.example.com/x', 'http://example.com/x', 'https://app.example.com:8443/x'].forEach(function (u) {
            assert.equal(h.isPopinUrlAllowed(u), true, u);
        });
    });

    it('§01 on https://app.example.com/: another root domain is refused, a look-alike host included', function () {
        var h = onPage('https://app.example.com/');
        ['https://cdn.other-example.org/x', 'https://example.com.evil-site.org/x', '//app.example.com.evil-site.org/x'].forEach(function (u) {
            assert.equal(h.isPopinUrlAllowed(u), false, u);
        });
    });

    it('§01 on https://a.b.co.uk/: the site is read with the public suffix list, not the last two labels', function () {
        var h = onPage('https://a.b.co.uk/');
        assert.equal(h.isPopinUrlAllowed('https://c.b.co.uk/x'), true, 'b.co.uk is one site');
        assert.equal(h.isPopinUrlAllowed('https://other.co.uk/x'), false, 'co.uk is a public suffix, not a site');
    });

    it('§01 while the root-domain reader is not ready, only the page\'s own origin is allowed', function () {
        var h = onPage(PAGE, true);
        assert.equal(h.isPopinUrlAllowed('/b1184/a'), true);
        assert.equal(h.isPopinUrlAllowed('http://localhost:9999/a'), false);
    });

    it('§01 resolvePopinUrl reads a protocol-relative URL as the absolute URL the browser requests; null when it cannot parse', function () {
        var h = onPage(PAGE);
        assert.equal(h.resolvePopinUrl('//127.0.0.1:3302/x').href, 'http://127.0.0.1:3302/x');
        assert.equal(h.resolvePopinUrl('b1184/a').href, 'http://localhost:3197/p/b1184/a');
        assert.equal(h.resolvePopinUrl('http://'), null);
    });

    it('§01 CONTROL — the retired test read an http(s) prefix, so a protocol-relative URL to another site never met it', function () {
        var retiredCrossOrigin = function (url) { return /^(http|https):/.test(url) && !/^http:\/\/localhost:3197/.test(url); };
        assert.equal(retiredCrossOrigin('//127.0.0.1:3302/x'), false);
        assert.equal(retiredCrossOrigin('http://127.0.0.1:3302/x'), true);
    });
});

describe('#B1184 §02 - refusePopinLoad, executed', function () {

    function refuse(opts) {
        var log = { events: [], toolbar: [], closed: 0, warns: [], dialogs: 0 };
        var instance = { eventData: {} };
        var el = { id: 'gina-popin-gp-1-L' };
        var fn = new Function('instance', 'GINA_ENV_IS_DEV', 'updateToolbar', 'triggerEvent', 'gina', 'ensurePopinDialog',
            'closeLoadingShell', 'console', extract(read(POPIN_SRC), 'refusePopinLoad') + '\nreturn refusePopinLoad;')(
            instance, !!opts.dev,
            function (r, isObj) { log.toolbar.push([r, isObj]); },
            function (g, target, name, detail) { log.events.push({ target: target, name: name, detail: detail }); },
            { config: { envIsDev: !!opts.dev } },
            function () { log.dialogs++; return el; },
            function () { log.closed++; },
            { warn: function (m) { log.warns.push(m); } });
        var $popin = { id: 'gina-popin-gp-1-L', name: 'L', isLoading: !!opts.loading, isOpen: !!opts.open, _loadSeq: 4,
            _contentUrl: '/before', options: { name: 'L' } };
        fn($popin, opts.url || 'http://127.0.0.1:3302/x');
        return { log: log, instance: instance, $popin: $popin, el: el };
    }

    it('§02 error.<id> fires once on the popin\'s element, with status 0 and an error naming the URL', function () {
        var r = refuse({});
        assert.equal(r.log.events.length, 1);
        assert.equal(r.log.events[0].target, r.el);
        assert.equal(r.log.events[0].name, 'error.gina-popin-gp-1-L');
        assert.equal(r.log.events[0].detail.status, 0);
        assert.ok(r.log.events[0].detail.error.indexOf('http://127.0.0.1:3302/x') > -1, 'the URL');
        assert.ok(r.log.events[0].detail.error.indexOf('is not on this site') > -1, 'the reason');
        assert.equal(r.instance.eventData.error, r.log.events[0].detail);
    });

    it('§02 a loading shell closes; an open popin, or one not loading, is left as it was', function () {
        assert.equal(refuse({ loading: true }).log.closed, 1);
        assert.equal(refuse({ loading: true, open: true }).log.closed, 0);
        assert.equal(refuse({}).log.closed, 0);
    });

    it('§02 dev mode: the toolbar gets the error and one warning names the popin and the URL; outside dev mode, neither', function () {
        var dev = refuse({ dev: true, url: '//127.0.0.1:3302/w' });
        assert.equal(dev.log.toolbar.length, 1);
        assert.equal(dev.log.toolbar[0][1], true);
        assert.equal(dev.log.warns.length, 1);
        assert.ok(dev.log.warns[0].indexOf('`L`') > -1 && dev.log.warns[0].indexOf('//127.0.0.1:3302/w') > -1);
        assert.ok(dev.log.warns[0].indexOf('no request was sent') > -1);
        var prod = refuse({});
        assert.equal(prod.log.toolbar.length, 0);
        assert.equal(prod.log.warns.length, 0);
    });

    it('§02 nothing else changes: the load sequence, the content URL and the options are left as they were', function () {
        var r = refuse({ loading: true });
        assert.equal(r.$popin._loadSeq, 4);
        assert.equal(r.$popin._contentUrl, '/before');
        assert.deepEqual(r.$popin.options, { name: 'L' });
    });
});

describe('#B1184 §03 - the wiring (comments stripped)', function () {

    var load = function () { return strip.all(extract(read(POPIN_SRC), 'popinLoad')); };
    var warm = function () { return strip.all(extract(read(POPIN_SRC), 'preloadFetch')); };
    // popinBind holds a brace inside a string or a regex, so the brace walker cannot cut it: it is sliced from its
    // declaration to its unique end marker instead
    var bind = function () {
        var src = read(POPIN_SRC);
        var re = /^[ \t]*function popinBind\(/mg, m = re.exec(src);
        assert.ok(m && !re.exec(src), 'one popinBind declaration');
        var end = src.indexOf('} // EO function popinBind(');
        assert.ok(end > m.index && src.indexOf('} // EO function popinBind(', end + 1) === -1, 'one end marker, after it');
        return strip.all(src.slice(m.index, end));
    };

    it('§03 popinLoad refuses a URL not on the page\'s site first, before its sequence, its content URL, the active popin and its XHR', function () {
        var s = load();
        var at = s.search(/if \( !isPopinUrlAllowed\(url\) \) \{\s*refusePopinLoad\(\$popin, url\);\s*return \{ 'open': function \(\) \{\} \};\s*\}/);
        assert.ok(at > -1, 'the refusal');
        ['$popin._loadSeq = ', '$popin._contentUrl = url;', 'setActivePopinId(id);', 'new XMLHttpRequest()'].forEach(function (later) {
            var i = s.indexOf(later);
            assert.ok(i > -1, 'present: ' + later);
            assert.ok(at < i, 'the refusal comes before ' + later);
        });
        assert.equal(countOf(s, 'isPopinUrlAllowed('), 1);
    });

    it('§03 preloadFetch warms the page\'s own origin only, read on the resolved URL; the prefix test is gone', function () {
        var s = warm();
        assert.match(s, /var _warmUrl = resolvePopinUrl\(url\);\s*if \( !_warmUrl \|\| _warmUrl\.origin === 'null' \|\| _warmUrl\.origin !== window\.location\.origin \) \{\s*delete preloadCache\[url\];/);
        assert.equal(countOf(s, '/^(http|https):/'), 0);
    });

    it('§03 popinBind leaves an enabled http(s) link to another site unbound, first in the loop: before the disabled href-less skip and the id', function () {
        var s = bind();
        var skip = s.search(/if \(\s*\$link\[i\]\.getAttribute\('href'\) && \/\^https\?:\$\/\.test\(String\(\$link\[i\]\.protocol\)\)\s*&& \( \$link\[i\]\.getAttribute\('disabled'\) == null \|\| \$link\[i\]\.getAttribute\('disabled'\) == 'false' \)\s*&& !isPopinUrlAllowed\(\$link\[i\]\.href\)\s*\) \{\s*continue;\s*\}/);
        assert.ok(skip > -1, 'the skip');
        var before = s.indexOf("if ( !$link[i].getAttribute('href') && $link[i].getAttribute('disabled') != null ) {");
        var after = s.indexOf("$link[i]['id'] =  ( /^null$/i.test($link[i].getAttribute('id')) )");
        assert.ok(before > -1 && after > -1, 'the anchors');
        assert.ok(skip < before && before < after, 'in place');
    });

    it('§03 CONTROL — the raw preloadFetch still names the retired prefix test (code before, a `was:` line after), so the strip above removed something', function () {
        assert.ok(countOf(extract(read(POPIN_SRC), 'preloadFetch'), '/^(http|https):/') >= 1);
    });
});

describe('#B1184 §04 - the browser bundle (run before the rebuild: red)', function () {

    it('§04 gina.js carries the helpers, the refusal, the warm test and the bind skip', function () {
        var code = strip.all(read(DIST_JS));
        ['function resolvePopinUrl(', 'function isPopinUrlAllowed(', 'function refusePopinLoad('].forEach(function (d) {
            assert.equal(countOf(code, d), 1, d);
        });
        assert.equal(countOf(code, 'if ( !isPopinUrlAllowed(url) ) {'), 1);
        assert.equal(countOf(code, 'var _warmUrl = resolvePopinUrl(url);'), 1);
        assert.equal(countOf(code, '&& !isPopinUrlAllowed($link[i].href)'), 1);
    });

    it('§04 gina.min.js carries the refusal\'s two texts', function () {
        var min = read(DIST_MIN);
        // string literals cannot be split by a line wrap
        assert.equal(countOf(min, 'is not on this site. A popin loads its own site only; a link to another site is left to the browser.'), 1, 'the error');
        assert.equal(countOf(min, 'is not on this site: the load was refused, no request was sent. A link to another site is left to the browser.'), 1, 'the dev warning');
    });
});
