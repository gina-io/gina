'use strict';
/**
 * #B283 — the opt-in time limit of a `data-gina-link` request: unit arms on the REAL source.
 *
 * The link plugin never set `xhr.timeout`, so a request that never ended kept its link busy for
 * good and the `ontimeout` handler of `handleXhr` could not run. The limit is the link's own
 * `data-gina-link-timeout`, else the handler's `timeout` option, else none. The browser behaviour
 * is test/e2e/link-timeout-b283.spec.js's; 01 executes resolveLinkTimeout extracted from the source
 * (it reads only its parameters, `gina` and `console`), 02 pins the wiring, 03 the built bundle.
 *
 * Red-first: GINA_LINK_SRC=<the pre-change link/main.js> node --test test/core/link-timeout-b283.test.js
 * turns 01 and 02 red; 03 reads the dist, red until it is rebuilt.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW       = require('../fw');
var LINK_SRC = process.env.GINA_LINK_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/link/main.js');
var DIST     = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js');

var ANCHOR = 'var resolveLinkTimeout = function($el, handlerLimit) {';

/** The resolver from the source, with the `gina` and `console` it is handed. */
function load(isDev, warnings) {
    var src   = fs.readFileSync(LINK_SRC, 'utf8');
    var start = src.indexOf(ANCHOR);
    assert.ok(start > -1 && src.indexOf(ANCHOR, start + 1) == -1, 'resolveLinkTimeout must be declared once in link/main.js');
    var i = src.indexOf('{', start), depth = 0;
    for (; i < src.length; ++i) {
        if (src[i] === '{') { ++depth; } else if (src[i] === '}' && --depth === 0) { break; }
    }
    return new Function('gina', 'console', src.slice(start, i + 1) + '\nreturn resolveLinkTimeout;')(
        { config: { envIsDev: !!isDev } }, { warn: function(m) { (warnings || []).push(m); } });
}

/** An anchor carrying `value` as its own limit (`null`: no attribute). */
function anchor(value) {
    return { getAttribute: function(n) { return n === 'data-gina-link-timeout' ? value : null; } };
}

describe('01 - #B283 resolveLinkTimeout, from the source', function() {

    [
        ['nothing set: no limit',                         null,         undefined,  0],
        ['the handler\'s limit',                          null,         15000,      15000],
        ['the link\'s own limit',                         '60000',      undefined,  60000],
        ['the link\'s own limit wins',                    '60000',      15000,      60000],
        ['a link\'s 0 means no limit for that link',      '0',          15000,      0],
        ['a handler\'s 0 means no limit',                 null,         0,          0],
        ['spaces around the number are accepted',         ' 500 ',      undefined,  500],
        ['a link value with a unit falls through',        '15s',        15000,      15000],
        ['an empty link value falls through',             '',           15000,      15000],
        ['a negative link value falls through',           '-1',         15000,      15000],
        ['a string handler value is ignored',             null,         '15000',    0],
        ['a negative handler value is ignored',           null,         -1,         0],
        ['NaN is ignored',                                null,         NaN,        0],
        ['Infinity is ignored',                           null,         Infinity,   0],
        ['the largest timer value is kept',               '2147483647', undefined,  2147483647],
        ['a value above it means no limit',               '2147483648', 15000,      0]
    ].forEach(function(c) {
        it(c[0], function() {
            assert.equal(load(false)(anchor(c[1]), c[2]), c[3]);
        });
    });

    it('dev mode names each ignored value once, and no valid one', function() {
        var w = [], resolve = load(true, w);
        resolve(anchor('60000'), 15000); resolve(anchor(null), undefined); resolve(anchor('0'), 0);
        assert.deepEqual(w, []);
        resolve(anchor('15s'), 15000);
        resolve(anchor(null), '15000');
        assert.equal(w.length, 2);
        assert.match(w[0], /data-gina-link-timeout="15s"/);
        assert.match(w[1], /timeout: 15000/);
    });

    it('outside dev mode nothing is written to the console', function() {
        var w = [];
        load(false, w)(anchor('15s'), 'x');
        assert.deepEqual(w, []);
    });
});

describe('02 - #B283 the request takes the limit', function() {

    it('linkRequest sets xhr.timeout between open() and send(), only for a limit above 0', function() {
        var src = fs.readFileSync(LINK_SRC, 'utf8');
        var req = src.slice(src.indexOf('function linkRequest(url, options)'), src.indexOf('function registerLink('));
        var set = req.search(/var limit = resolveLinkTimeout\(\$el, options\.timeout\);\s*if \( limit > 0 \) \{\s*xhr\.timeout = limit;\s*\}/);
        assert.ok(set > -1, 'the limit must be resolved from the anchor and the merged options, and set on the transport');
        assert.ok(req.lastIndexOf('xhr.open(') < set, 'after open(): some browsers refuse a timeout set before it');
        assert.ok(req.indexOf('xhr.send()') > set, 'before send()');
    });
});

describe('03 - #B283 the built bundle', function() {

    it('gina.js carries the resolver and gina.min.js the attribute', function() {
        assert.ok(fs.readFileSync(path.join(DIST, 'gina.js'), 'utf8').indexOf(ANCHOR) > -1, 'gina.js is stale: rebuild the bundle');
        assert.ok(fs.readFileSync(path.join(DIST, 'gina.min.js'), 'utf8').indexOf('data-gina-link-timeout') > -1, 'gina.min.js is stale: rebuild the bundle');
    });
});
