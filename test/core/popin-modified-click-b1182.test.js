'use strict';
/**
 * #B1182 — a Cmd/Ctrl, Shift or Alt click on a popin link is left to the browser: unit arms on the REAL source.
 *
 * No click listener of the popin plugin read a modifier key, so such a click opened the dialog, or loaded
 * the link into the popin, and the browser opened no tab, window or download. 01 executes
 * isBrowserLinkClick extracted from the source, on jsdom nodes; 02 pins that each of the five click sites
 * asks it before it cancels the click; 03 the built bundle. The browser behaviour is
 * test/e2e/popin-modified-click-b1182.spec.js's.
 *
 * Red-first: GINA_POPIN_SRC=<the pre-change popin/main.js> node --test test/core/popin-modified-click-b1182.test.js
 * turns 01 and 02 red; 03 reads the dist, red until it is rebuilt.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');
var { JSDOM } = require('jsdom');

var FW        = require('../fw');
var POPIN_SRC = process.env.GINA_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST      = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js');

/** The balanced `{ … }` block that follows `anchor`, anchor included; the anchor must be unique. */
function blockAt(src, anchor) {
    var start = src.indexOf(anchor);
    assert.ok(start > -1, 'not found in popin/main.js: ' + anchor);
    assert.equal(src.indexOf(anchor, start + 1), -1, 'not unique in popin/main.js: ' + anchor);
    var i = src.indexOf('{', start + anchor.length - 1), depth = 0;
    for (; i < src.length; ++i) {
        if (src[i] === '{') { ++depth; } else if (src[i] === '}' && --depth === 0) { break; }
    }
    return src.slice(start, i + 1);
}

var _src;
/** The source without its whole-line comments, so no pin reads prose. */
function code() {
    return _src || (_src = fs.readFileSync(POPIN_SRC, 'utf8').split('\n').filter(function(l) {
        return !/^\s*(\/\/|\*|\/\*)/.test(l);
    }).join('\n'));
}

/** Whether a click on `#t` of `html`, with `keys` held, is the browser's. */
function ask(html, keys) {
    var isBrowserLinkClick = new Function(blockAt(code(), 'function isBrowserLinkClick(event) {') + '\nreturn isBrowserLinkClick;')();
    var doc = new JSDOM('<body>' + html + '</body>').window.document;
    return isBrowserLinkClick(Object.assign({ target: doc.getElementById('t') }, keys));
}

describe('01 - #B1182 isBrowserLinkClick, from the source', function() {

    ['ctrlKey', 'metaKey', 'shiftKey', 'altKey'].forEach(function(k) {
        it(k + ' on a link: the browser\'s', function() {
            assert.equal(ask('<a id="t" href="/x">x</a>', { [k]: true }), true);
        });
    });

    [
        ['no key held',                                  '<a id="t" href="/x">x</a>', {}, false],
        ['a child of the link',                          '<a href="/x"><span id="t">x</span></a>', { metaKey: true }, true],
        ['a trigger inside a link',                      '<a href="/x"><span id="t" data-gina-dialog="d">x</span></a>', { metaKey: true }, true],
        ['an in-page fragment',                          '<a id="t" href="#terms">x</a>', { metaKey: true }, true],
        ['a button: nothing to open in a tab',           '<button id="t" data-gina-dialog="d">x</button>', { shiftKey: true }, false],
        ['an <a> with no href',                          '<a id="t">x</a>', { metaKey: true }, false],
        ['an empty href',                                '<a id="t" href="">x</a>', { metaKey: true }, false],
        ['the `#` placeholder',                          '<a id="t" href="#">x</a>', { metaKey: true }, false],
        ['a javascript: URL',                            '<a id="t" href="JavaScript:void(0)">x</a>', { metaKey: true }, false],
        ['a link carrying disabled',                     '<a id="t" href="/x" disabled>x</a>', { metaKey: true }, false],
        ['a link carrying disabled="false"',             '<a id="t" href="/x" disabled="false">x</a>', { metaKey: true }, true],
        ['a link marked aria-disabled (a busy trigger)', '<a id="t" href="/x" aria-disabled="true">x</a>', { metaKey: true }, false]
    ].forEach(function(c) {
        it(c[0] + ' → ' + c[3], function() { assert.equal(ask(c[1], c[2]), c[3]); });
    });

    it('a target that is not an element is not the browser\'s, and nothing throws', function() {
        var fn = new Function(blockAt(code(), 'function isBrowserLinkClick(event) {') + '\nreturn isBrowserLinkClick;')();
        assert.equal(fn(null), false);
        assert.equal(fn({ metaKey: true, target: null }), false);
        assert.equal(fn({ metaKey: true, target: {} }), false);
    });
});

describe('02 - #B1182 every click site asks before it cancels', function() {

    /** Asserts that `block` asks isBrowserLinkClick(`arg`) before its first `cancel`. */
    function asksFirst(block, arg, cancel) {
        var ask = block.indexOf('isBrowserLinkClick(' + arg + ')');
        assert.ok(ask > -1, 'the site must ask isBrowserLinkClick');
        assert.ok(block.indexOf(cancel) > -1, 'the site still cancels other clicks');
        assert.ok(ask < block.indexOf(cancel), 'and it asks BEFORE it cancels');
    }

    it('the child of an older trigger (proxyClick)', function() {
        asksFirst(blockAt(code(), 'var proxyClick = function($childNode, $el, evt) {'), 'e', 'cancelEvent(e)');
    });

    it('the new triggers (bindDelegatedOpen)', function() {
        asksFirst(blockAt(code(), 'function bindDelegatedOpen() {'), 'event', 'cancelEvent(event)');
    });

    it('the older triggers (the document proxy)', function() {
        assert.match(code(), /if \( \/\^popin\\\.click\\\.\/\.test\(event\.target\.id\) && !isBrowserLinkClick\(event\) \) \{\s*cancelEvent\(event\);/);
    });

    it('a link in popin content (register), never a close element', function() {
        var site = blockAt(code(), "addListener(gina, $element, 'click', function(event) {");
        asksFirst(site, 'event', 'cancelEvent(event)');
        assert.match(site, /if \( type != 'close' && isBrowserLinkClick\(event\) \) \{\s*event\.stopPropagation\(\);\s*return;/);
    });

    it('the redirect flag of such a link (the bind loop)', function() {
        var site = blockAt(code(), "addListener(gina, $link[i], 'click', function(linkEvent) {");
        asksFirst(site, 'linkEvent', 'linkEvent.preventDefault()');
        assert.ok(site.indexOf('isBrowserLinkClick(linkEvent)') < site.indexOf('$popin.isRedirecting = true'));
    });

    it('there is no sixth native click listener that nobody guarded', function() {
        assert.equal((code().match(/addListener\(gina, [^,]+, 'click'/g) || []).length, 4);
        assert.equal((code().match(/isBrowserLinkClick\(/g) || []).length, 6, 'the declaration and the five sites');
    });
});

describe('03 - #B1182 the built bundle', function() {

    it('gina.js carries the six mentions', function() {
        var dist = fs.readFileSync(path.join(DIST, 'gina.js'), 'utf8').split('\n').filter(function(l) { return !/^\s*(\/\/|\*|\/\*)/.test(l); }).join('\n');
        assert.equal((dist.match(/isBrowserLinkClick\(/g) || []).length, 6, 'gina.js is stale: rebuild the bundle');
    });
});
