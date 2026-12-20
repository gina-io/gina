/**
 * #B1188 — a link carrying a `target` in popin content was opened by the popin plugin with
 * `window.open(href, target)` after its click was cancelled, so the link's `rel` (`noopener`, `noreferrer`), its
 * `referrerpolicy` and the `noopener` that `target="_blank"` implies were never applied: the opened page kept
 * `window.opener` and received the Referer.
 *
 * Now register()'s click listener lets a link carrying a non-empty `target` through to the browser (no cancel, no
 * `window.open`), by its own return right after the one for a `download` or another scheme (#B1016, #B1018), and
 * the link's own click listener (in the bind loop) returns for it before `preventDefault()`, so nothing loads into
 * the popin, no redirect starts and the browser opens that window as it would outside a popin. A link carrying
 * `disabled` still does nothing (#B994).
 *
 *   01 the source: register()'s listener returns for a target link right after its #B1016 / #B1018 return; the
 *      link's own listener returns for it right after its download / scheme return, before preventDefault()
 *   02 the built bundles carry the change: gina.js (the same lines) and gina.min.js (their minified form)
 *
 * The browser flows (the opened window's `window.opener` and Referer, a link enabled after the content was bound,
 * the native controls) are driven in test/e2e/popin-target-link-b1188.spec.js.
 *
 * Seams, so the whole file runs against pre-fix bytes without touching the tree:
 *   GINA_B1188_POPIN_SRC=<a copy of popin/main.js>   (01)
 *   GINA_B1188_DIST_DIR=<a directory holding gina.js and gina.min.js>   (02)
 *
 * Usage: node --test test/core/popin-target-link-b1188.test.js
 */
'use strict';

var describe = require('node:test').describe;
var it = require('node:test').it;
var assert = require('node:assert');
var fs = require('fs');
var path = require('path');

var FW = require('../fw');
var POPIN_SRC_PATH = process.env.GINA_B1188_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST_DIR       = process.env.GINA_B1188_DIST_DIR || path.join(FW, 'core/asset/plugin/dist/vendor/gina/js');

var popinSrc = fs.readFileSync(POPIN_SRC_PATH, 'utf8');

/**
 * Drops the full-line `//` comments, so a comment naming the change cannot satisfy a pin.
 * @inner
 * @param {string} text
 * @returns {string}
 */
function stripLineComments(text) {
    return text.split('\n').filter(function (l) { return !/^\s*\/\//.test(l); }).join('\n');
}

/**
 * Collapses every run of whitespace to one space, so the pins do not depend on line breaks or indentation.
 * @inner
 * @param {string} text
 * @returns {string}
 */
function flat(text) {
    return text.replace(/\s+/g, ' ');
}

/**
 * Non-overlapping occurrences of `needle` in `hay`.
 * @inner
 * @param {string} hay
 * @param {string} needle
 * @returns {number}
 */
function count(hay, needle) {
    var n = 0, i = hay.indexOf(needle);
    while (i > -1) { n++; i = hay.indexOf(needle, i + needle.length); }
    return n;
}

// the lines around the change, whitespace collapsed
var SCHEME = function (e) {
    return '/^[a-z][a-z0-9+.\\-]*:/i.test(' + e + '.currentTarget.getAttribute(\'href\')) && !/^https?:/i.test(' + e + '.currentTarget.getAttribute(\'href\'))';
};
var ENABLED = function (e) {
    return '( ' + e + '.currentTarget.getAttribute(\'disabled\') == null || ' + e + '.currentTarget.getAttribute(\'disabled\') == \'false\' )';
};
var HAS_TARGET = function (e) {
    return e + '.currentTarget.getAttribute(\'target\') != null && ' + e + '.currentTarget.getAttribute(\'target\') != \'\'';
};
var REG_OPEN       = 'addListener(gina, $element, \'click\', function(event) {';
// register(): the #B1016 / #B1018 return, then the target return
// #B1182: register()'s return for a Cmd/Ctrl, Shift or Alt click on a link, ahead of the others
var REG_KEYS    = 'if ( type != \'close\' && isBrowserLinkClick(event) ) { event.stopPropagation(); return; }';
var REG_TO_BROWSER = REG_OPEN + ' ' + REG_KEYS + ' if ( type == \'link\' && ( event.currentTarget.getAttribute(\'download\') != null || ' + SCHEME('event') + ' ) && ' + ENABLED('event') + ' ) { event.stopPropagation(); return; }';
var REG_TARGET     = 'if ( type == \'link\' && ' + HAS_TARGET('event') + ' && ' + ENABLED('event') + ' ) { event.stopPropagation(); return; }';
// the link's own listener in the bind loop: the download / scheme return, then the target return, then preventDefault()
var OWN_OPEN       = 'addListener(gina, $link[i], \'click\', function(linkEvent) {';
var OWN_TO_BROWSER = 'if ( ( linkEvent.currentTarget.getAttribute(\'download\') != null || ' + SCHEME('linkEvent') + ' ) && ' + ENABLED('linkEvent') + ' ) { return; }';
var OWN_TARGET     = 'if ( ' + HAS_TARGET('linkEvent') + ' && ' + ENABLED('linkEvent') + ' ) { return; }';
var OWN_PREVENT    = 'linkEvent.preventDefault();';

/**
 * The pins shared by the source and gina.js.
 * @inner
 * @param {string} code - comment-stripped, whitespace-collapsed text
 */
function assertChange(code) {
    assert.equal(count(code, REG_TO_BROWSER + ' ' + REG_TARGET), 1, 'register()\'s click listener returns for a target link right after its #B1016 / #B1018 return');
    assert.equal(count(code, OWN_TO_BROWSER + ' ' + OWN_TARGET + ' ' + OWN_PREVENT), 1, 'the link\'s own listener returns for a target link right after its download / scheme return, before preventDefault()');
}

/**
 * The controls shared by the source and gina.js: true on the pre-fix bytes too.
 * @inner
 * @param {string} code - comment-stripped, whitespace-collapsed text
 */
function assertControls(code) {
    assert.equal(count(code, REG_TO_BROWSER), 1, 'register()\'s #B1016 / #B1018 return is found once');
    assert.equal(count(code, OWN_OPEN), 1, 'the link\'s own click listener is found once');
    assert.equal(count(code, OWN_TO_BROWSER), 1, 'its download / scheme return is found once');
}

describe('#B1188 01 - the source: a link carrying a target is left to the browser by both listeners', function () {

    var srcCode = flat(stripLineComments(popinSrc));

    it('control: register()\'s #B1016 / #B1018 return and the link\'s own listener are found once', function () {
        assertControls(srcCode);
    });

    it('control: the comment strip drops full-line comments (a known #B1016 / #B1018 comment is in the raw source, not in the stripped code)', function () {
        var marker = '#B1016, #B1018: a link carrying `download`';
        assert.ok(count(popinSrc, marker) >= 1, 'the raw source carries the comment');
        assert.equal(count(srcCode, marker), 0, 'the stripped code does not');
    });

    it('register()\'s listener and the link\'s own listener return for a target link (comments dropped first)', function () {
        assertChange(srcCode);
    });
});

describe('#B1188 02 - the built bundles carry the change', function () {

    var distJs  = fs.readFileSync(path.join(DIST_DIR, 'gina.js'), 'utf8');
    // Closure wraps gina.min.js at about 500 characters, through tokens
    var distMin = fs.readFileSync(path.join(DIST_DIR, 'gina.min.js'), 'utf8').replace(/\n/g, '');
    var distCode = flat(stripLineComments(distJs));

    // the built file: «e» the event, «t» register()'s `type`. A name's first use captures it, later uses must match.
    /**
     * Builds a RegExp from minified text with «name» placeholders.
     * @inner
     * @param {string} template
     * @returns {RegExp}
     */
    function shape(template) {
        var seen = {};
        var src = template.split(/(«\w+»)/).map(function (part) {
            var m = /^«(\w+)»$/.exec(part);
            if (!m) return part.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
            if (seen[m[1]]) return '\\k<' + m[1] + '>';
            seen[m[1]] = true;
            return '(?<' + m[1] + '>[\\w$]+)';
        }).join('');
        return new RegExp(src, 'g');
    }
    var M_DISABLED   = '«e».currentTarget.getAttribute(\'disabled\')!=null&&«e».currentTarget.getAttribute(\'disabled\')!=\'false\'';
    var M_NO_TARGET  = '«e».currentTarget.getAttribute(\'target\')==null||«e».currentTarget.getAttribute(\'target\')==\'\'';
    // register()'s listener: Closure nests the target return as its own `if`, between the #B1016 / #B1018 test and the
    // #B1015 one: …||…disabled…)if(ub!='link'||mb.currentTarget.getAttribute('target')==null||…==''||…disabled…)if(ub!='action'||…
    var MIN_REG_TARGET = shape('||' + M_DISABLED + ')if(«t»!=\'link\'||' + M_NO_TARGET + '||' + M_DISABLED + ')if(«t»!=\'action\'||');
    // the link's own listener: Closure merges the target return into the test before preventDefault():
    // …||…disabled…)&&(ub.currentTarget.getAttribute('target')==null||…==''||…disabled…)){ub.preventDefault();…
    var MIN_OWN_TARGET = shape('||' + M_DISABLED + ')&&(' + M_NO_TARGET + '||' + M_DISABLED + ')){«e».preventDefault();');
    // a control in the pre-fix and the fixed bytes: the link's own listener tests `data-gina-popin-is-link` first
    var MIN_OWN_CTL    = shape('\'click\',function(«e»){if(!/^false$/i.test(«e».currentTarget.getAttribute(\'data-gina-popin-is-link\'))&&!«b»(«e»)&&(');

    it('control: gina.js carries register()\'s #B1016 / #B1018 return and the link\'s own listener once; gina.min.js the link\'s own listener once', function () {
        assertControls(distCode);
        assert.equal((distMin.match(MIN_OWN_CTL) || []).length, 1);
    });

    it('gina.js: the same lines as the source', function () {
        assertChange(distCode);
    });

    it('gina.min.js: register()\'s listener tests the target between its #B1016 / #B1018 test and its #B1015 one', function () {
        assert.equal((distMin.match(MIN_REG_TARGET) || []).length, 1);
    });

    it('gina.min.js: the link\'s own listener tests the target before preventDefault()', function () {
        assert.equal((distMin.match(MIN_OWN_TARGET) || []).length, 1);
    });
});
