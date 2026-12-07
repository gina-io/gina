/**
 * #B1179 (b) — the declarative trigger's `loaded.<id>` listener: one per popin, gated on its own load
 *
 * A declarative trigger (`data-gina-dialog`) loads its popin through `popinLoad`, which fires `loaded.<id>`
 * on the popin's element with the body; the listener `openFromTrigger` attaches applies that body through
 * `handleLoadedBody` and opens the popin. It was registered with `addListener` only while the shared
 * `gina.events['loaded.<id>']` name was free, and never detached:
 *   - a consumer's own `$popin.on('loaded', …)` writes that name, so registered before the first
 *     declarative open it left the engine with no listener: the open showed nothing;
 *   - each close deletes the name without detaching anything, so each later declarative open added one
 *     more listener, and the body was applied once per open so far;
 *   - a later load of the same popin by another path (a legacy trigger) reached the leftover listener too.
 * The fix attaches one native listener per popin on its element, keeps it on the popin, applies only the
 * load `openFromTrigger` started (the load sequence recorded right after its `popinLoad`), and removes it
 * at destroy. The live behaviour is exercised by test/e2e/popin-declarative-loaded-b1179.spec.js; this file
 * pins the source shape (comments stripped: the `// was:` lines quoting the old registration cannot satisfy
 * a pin) and the built bundles.
 *
 * Red-first levers: GINA_B1179_POPIN_SRC=<a pre-fix copy of popin/main.js> (01, 02 red; 03 stays green),
 * GINA_B1179_DIST_JS / GINA_B1179_DIST_MIN=<pre-fix gina.js / gina.min.js> (04 red).
 *
 * Usage: node --test test/core/popin-declarative-loaded-b1179.test.js
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');

var FW = require('../fw');
var strip = require('../strip-comments');
var POPIN_SRC = process.env.GINA_B1179_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST_JS   = process.env.GINA_B1179_DIST_JS   || path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN  = process.env.GINA_B1179_DIST_MIN  || path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');

var _src = null;
function getSrc() { return _src || (_src = fs.readFileSync(POPIN_SRC, 'utf8')); }

/** openFromTrigger's code, comments stripped (it ends where bindDelegatedOpen begins). */
function openFromTriggerCode() {
    var src = getSrc();
    var a = src.indexOf('function openFromTrigger(');
    var b = src.indexOf('function bindDelegatedOpen(');
    assert.ok(a > -1 && b > a, 'openFromTrigger is locatable');
    return strip.all(src.substring(a, b));
}

/** popinDestroy's code, comments stripped (it ends at the next inner function). */
function popinDestroyCode() {
    var src = getSrc();
    var a = src.indexOf('function popinDestroy(');
    var b = src.indexOf('\n        function', a + 1);
    assert.ok(a > -1 && b > a, 'popinDestroy is locatable');
    return strip.all(src.substring(a, b));
}

/** Number of non-overlapping occurrences of `needle` in `hay`. */
function count(hay, needle) {
    var n = 0, i = hay.indexOf(needle);
    while (i > -1) { n++; i = hay.indexOf(needle, i + needle.length); }
    return n;
}


describe('01 - #B1179 (b): openFromTrigger attaches one gated listener per popin', function () {

    it('the once-per-popin guard reads the popin itself, not the shared gina.events name', function () {
        var code = openFromTriggerCode();
        assert.match(code, /if\s*\(\s*!existing\._declarativeLoaded\s*\)\s*\{/, 'guarded on the popin');
        assert.equal(count(code, 'gina.events['), 0, 'openFromTrigger reads no gina.events name');
        assert.equal(/addListener\(\s*gina\s*,\s*existing\.target/.test(code), false, 'the registry-keyed registration is gone');
    });

    it('the listener is attached natively on the popin element and kept on the popin', function () {
        var code = openFromTriggerCode();
        assert.match(code, /var\s+\$loadedEl\s*=\s*ensurePopinDialog\(\s*existing\s*\)\s*;/, 'on the popin element');
        assert.match(code, /\$loadedEl\.addEventListener\(\s*'loaded\.'\s*\+\s*existing\.id\s*,\s*onDeclarativeLoaded\s*,\s*false\s*\)/,
            'attached with the native addEventListener');
        assert.match(code, /existing\._declarativeLoaded\s*=\s*\{\s*el\s*:\s*\$loadedEl\s*,\s*fn\s*:\s*onDeclarativeLoaded\s*\}/,
            'kept on the popin for its removal');
    });

    it('it applies only the load openFromTrigger started: the sequence gate sits after the string guard, before the apply', function () {
        var code = openFromTriggerCode();
        var guard = code.indexOf("typeof(loadedEvent.detail) != 'string'");
        var gate = code.search(/if\s*\(\s*existing\._loadSeq\s*!==\s*existing\._declarativeLoadSeq\s*\)\s*\{\s*return;\s*\}/);
        var apply = code.indexOf('handleLoadedBody(loadedEvent.detail, existing, ensurePopinDialog(existing));');
        assert.ok(guard > -1, 'the #B579 string guard stays');
        assert.ok(gate > -1, 'the load-sequence gate is present');
        assert.ok(apply > -1, 'the listener applies through handleLoadedBody');
        assert.ok(guard < gate && gate < apply, 'order: string guard, sequence gate, apply');
    });

    it('the click-time load records its sequence right after popinLoad numbers it', function () {
        assert.match(openFromTriggerCode(),
            /var\s+onMiss\s*=\s*function\s*\(\)\s*\{\s*popinLoad\(\s*name\s*,\s*descriptor\.src\s*,\s*loadOptions\s*\)\s*;\s*existing\._declarativeLoadSeq\s*=\s*existing\._loadSeq\s*;\s*\}/,
            'onMiss: popinLoad, then the recorded sequence');
    });
});


describe('02 - #B1179 (b): popinDestroy removes the listener by reference', function () {

    it('the native listener is removed with the same element and function, then forgotten', function () {
        assert.match(popinDestroyCode(),
            /if\s*\(\s*\$popin\._declarativeLoaded\s*\)\s*\{\s*\$popin\._declarativeLoaded\.el\.removeEventListener\(\s*'loaded\.'\s*\+\s*id\s*,\s*\$popin\._declarativeLoaded\.fn\s*,\s*false\s*\)\s*;\s*\$popin\._declarativeLoaded\s*=\s*null\s*;\s*\}/,
            'removed by reference and nulled');
    });
});


describe('03 - CONTROL (true on both revisions)', function () {

    it('openFromTrigger still applies a string body through handleLoadedBody', function () {
        var code = openFromTriggerCode();
        assert.ok(code.indexOf("typeof(loadedEvent.detail) != 'string'") > -1);
        assert.ok(code.indexOf('handleLoadedBody(loadedEvent.detail, existing, ensurePopinDialog(existing));') > -1);
    });

    it('popinDestroy still detaches its registry listeners', function () {
        assert.match(popinDestroyCode(), /removeListener\(\s*gina\s*,\s*\$popin\.target\s*,\s*'loaded\.'\s*\+\s*id\s*\)/);
    });
});


describe('04 - #B1179 (b): the built bundles carry the fix', function () {

    it('dist gina.js carries the recorded sequence and the native attach', function () {
        var dist = fs.readFileSync(DIST_JS, 'utf8');
        assert.ok(dist.indexOf('existing._declarativeLoadSeq = existing._loadSeq;') > -1,
            'the sequence record is missing from dist gina.js: rebuild the bundle from source');
        assert.ok(dist.indexOf("$loadedEl.addEventListener('loaded.' + existing.id, onDeclarativeLoaded, false);") > -1,
            'the native attach is missing from dist gina.js');
    });

    it('dist gina.min.js carries the popin properties of the fix (Closure keeps property names)', function () {
        var min = fs.readFileSync(DIST_MIN, 'utf8');
        assert.ok(count(min, '_declarativeLoadSeq') >= 2, 'the sequence record and its gate reached gina.min.js');
        assert.ok(count(min, '_declarativeLoaded') >= 3, 'the guard, the record and the destroy removal reached gina.min.js');
    });
});
