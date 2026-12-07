/**
 * #B1179 (c) — popinBind's link loop leaves a declarative `<a>` trigger to the document listener
 *
 * popinBind binds the `<a>` elements of a popin's content as links: a click is cancelled and the href is
 * loaded into that popin. An `<a>` carrying `data-gina-dialog` or `data-gina-dialog-src` is a popin
 * trigger, owned by the delegated document listener (bindDelegatedOpen), which opens its dialog as it opens a
 * `<button>` trigger; bound as a link, its click never reached that listener and its URL loaded into the
 * current popin. The loop now skips such an `<a>`, with exactly the two attributes the document listener owns:
 * a legacy `data-gina-popin-*` anchor, or one carrying only `data-gina-dialog-preload`, keeps the link rules.
 * The live behaviour is exercised by test/e2e/popin-declarative-link-b1179.spec.js; this file pins the
 * source shape (comments stripped) and the built bundle.
 *
 * Red-first levers: GINA_B1179_POPIN_SRC=<a pre-fix copy of popin/main.js> (01 red; 02 stays green),
 * GINA_B1179_DIST_JS=<a pre-fix gina.js> (03 red).
 *
 * Usage: node --test test/core/popin-declarative-link-b1179.test.js
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');

var FW = require('../fw');
var strip = require('../strip-comments');
var POPIN_SRC = process.env.GINA_B1179_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST_JS   = process.env.GINA_B1179_DIST_JS   || path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');

var _src = null;
function getSrc() { return _src || (_src = fs.readFileSync(POPIN_SRC, 'utf8')); }

/** The link-collection loop of popinBind, comments stripped: from the `<a>` collection to the close bindings. */
function linkLoopCode() {
    var src = getSrc();
    var a = src.search(/^[ \t]*function popinBind\(/m);
    var b = src.indexOf('// EO function popinBind');
    assert.ok(a > -1 && b > a, 'popinBind is locatable');
    var code = strip.all(src.slice(a, b));
    var s = code.indexOf("var $aTags = $el.getElementsByTagName('a');");
    var e = code.indexOf('var evt = null;', s);
    assert.ok(s > -1 && e > s, 'the link-collection loop is locatable');
    return code.slice(s, e);
}

/** bindDelegatedOpen's code, comments stripped (it ends where bindOpen begins). */
function delegatedCode() {
    var src = getSrc();
    var a = src.indexOf('function bindDelegatedOpen(');
    var b = src.indexOf('var bindOpen', a);
    assert.ok(a > -1 && b > a, 'bindDelegatedOpen is locatable');
    return strip.all(src.substring(a, b));
}

var SKIP = /if\s*\(\s*\$aTags\[b\]\.getAttribute\('data-gina-dialog'\)\s*!=\s*null\s*\|\|\s*\$aTags\[b\]\.getAttribute\('data-gina-dialog-src'\)\s*!=\s*null\s*\)\s*\{\s*continue;?\s*\}/;


describe('01 - #B1179 (c): the link loop skips a declarative <a> trigger', function () {

    it('an <a> carrying data-gina-dialog or data-gina-dialog-src is skipped', function () {
        assert.match(linkLoopCode(), SKIP);
    });

    it('the skip sits after the close-button skip and before an <a> is collected as a link', function () {
        var code = linkLoopCode();
        var closeSkip = code.indexOf("$aTags[b].classList.contains('gina-popin-close')");
        var skip = code.search(SKIP);
        var push = code.indexOf('$link.push($aTags[b]);');
        assert.ok(closeSkip > -1 && skip > -1 && push > -1, 'all three are present');
        assert.ok(closeSkip < skip && skip < push, 'order: close skip, declarative skip, link collection');
    });

    it('the skip reads exactly the two attributes the document listener owns', function () {
        var code = linkLoopCode();
        ['data-gina-dialog-preload', 'data-gina-dialog-target', 'data-gina-dialog-modal', 'data-gina-popin-name'].forEach(function (attr) {
            assert.equal(code.indexOf(attr), -1, attr + ' is not read by the link loop');
        });
        assert.equal(/startsWith\(|\[data-gina-dialog/.test(code), false, 'no prefix or selector match');
    });
});


describe('02 - CONTROL (true on both revisions)', function () {

    it('the document listener owns a trigger carrying data-gina-dialog or data-gina-dialog-src', function () {
        assert.match(delegatedCode(),
            /if\s*\(\s*\$trigger\.getAttribute\('data-gina-dialog'\)\s*==\s*null\s*&&\s*\$trigger\.getAttribute\('data-gina-dialog-src'\)\s*==\s*null\s*\)\s*\{\s*return;\s*\}/);
    });

    it('the link loop still skips a close button and collects a plain link', function () {
        var code = linkLoopCode();
        assert.ok(code.indexOf("$aTags[b].classList.contains('gina-popin-close')") > -1);
        assert.ok(code.indexOf('$link.push($aTags[b]);') > -1);
    });
});


describe('03 - #B1179 (c): the built bundle carries the fix', function () {

    it('dist gina.js skips a declarative <a> in the link loop', function () {
        var dist = fs.readFileSync(DIST_JS, 'utf8');
        assert.ok(dist.indexOf("if ( $aTags[b].getAttribute('data-gina-dialog') != null || $aTags[b].getAttribute('data-gina-dialog-src') != null ) {") > -1,
            'the skip is missing from dist gina.js: rebuild the bundle from source');
    });
});
