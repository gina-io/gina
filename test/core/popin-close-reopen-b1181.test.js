/**
 * #B1181 — a popin opened again in the same task as its close: the native `close` event of that close
 *
 * `close()` on a <dialog> queues the dialog's `close` event as a task. The popin plugin's native listener
 * (bindNativeCloseSync) keeps the popin in step when the user agent closes the dialog (Escape, a
 * method="dialog" form), guarded on `isOpen || isLoading`. When page code closes a popin and opens the same
 * popin again in the same task, the event queued by the close runs after the new open: the guard passes on
 * the new open's `isLoading` (a `preOpen` loading shell) or `isOpen` (content that already landed), and
 * popinClose cancels or closes it. The listener now returns when the dialog is open again at dispatch. The
 * live behaviour is exercised by test/e2e/popin-close-reopen-b1181.spec.js; this file pins the source shape
 * (comments stripped) and the built bundles.
 *
 * Red-first levers: GINA_B1181_POPIN_SRC=<a pre-fix copy of popin/main.js> (01 red; 02 stays green),
 * GINA_B1181_DIST_JS / GINA_B1181_DIST_MIN=<pre-fix gina.js / gina.min.js> (03 red).
 *
 * Usage: node --test test/core/popin-close-reopen-b1181.test.js
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');

var FW = require('../fw');
var strip = require('../strip-comments');
var POPIN_SRC = process.env.GINA_B1181_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST_JS   = process.env.GINA_B1181_DIST_JS   || path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN  = process.env.GINA_B1181_DIST_MIN  || path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');

/**
 * bindNativeCloseSync's code with comments stripped: from its definition to closeLoadingShell's.
 * @param {string} src - the popin source, or the unminified bundle
 * @returns {string}
 */
function closeSyncCode(src) {
    var a = src.indexOf('function bindNativeCloseSync(');
    var b = src.indexOf('function closeLoadingShell(', a);
    assert.ok(a > -1 && b > a, 'bindNativeCloseSync, then closeLoadingShell');
    return strip.all(src.substring(a, b));
}

// the listener's first statement returns on an open dialog, before the isOpen || isLoading branch
var GUARD_FIRST = /addEventListener\(\s*['"]close['"]\s*,\s*function\s*\(\s*\)\s*\{\s*if\s*\(\s*\$el\.hasAttribute\(\s*['"]open['"]\s*\)\s*\)\s*\{\s*return;\s*\}\s*if\s*\(\s*\$popin\.isOpen\s*\|\|\s*\$popin\.isLoading\s*\)/;

describe('01 - #B1181: the native close listener returns when its dialog is open again (source, comments stripped)', function () {
    it('its first statement is `if ( $el.hasAttribute(\'open\') ) { return; }`, before the isOpen || isLoading check', function () {
        assert.match(closeSyncCode(fs.readFileSync(POPIN_SRC, 'utf8')), GUARD_FIRST);
    });
});

describe('02 - CONTROL: the rest of the listener is unchanged (source, comments stripped)', function () {
    it('the isOpen || isLoading branch still clears isRedirecting, then runs popinClose', function () {
        assert.match(closeSyncCode(fs.readFileSync(POPIN_SRC, 'utf8')),
            /if\s*\(\s*\$popin\.isOpen\s*\|\|\s*\$popin\.isLoading\s*\)\s*\{\s*\$popin\.isRedirecting\s*=\s*false;\s*popinClose\(\s*\$popin\.name\s*\);/);
    });
    it('the listener is still bound once, and only in dialog mode', function () {
        var code = closeSyncCode(fs.readFileSync(POPIN_SRC, 'utf8'));
        assert.match(code, /if\s*\(\s*self\.options\.useDialogMode\s*&&\s*\$el\s*&&\s*!\$el\._ginaCloseSyncBound\s*\)/);
        assert.match(code, /\$el\._ginaCloseSyncBound\s*=\s*true;/);
    });
});

describe('03 - #B1181: the built bundles carry the guard', function () {
    it('gina.js: the listener returns on an open dialog first (comments stripped)', function () {
        assert.match(closeSyncCode(fs.readFileSync(DIST_JS, 'utf8')), GUARD_FIRST);
    });
    it('gina.min.js: the listener reads the dialog\'s `open` attribute before it clears isRedirecting', function () {
        var min = fs.readFileSync(DIST_MIN, 'utf8');
        var a = min.indexOf('_ginaCloseSyncBound=!0');
        assert.ok(a > -1, 'the once-bind flag is in gina.min.js');
        var b = min.indexOf('isRedirecting', a);
        assert.ok(b > a, 'the listener clears isRedirecting');
        assert.match(min.substring(a, b), /hasAttribute\(\s*['"]open['"]\s*\)/);
    });
});
