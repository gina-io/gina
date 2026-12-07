'use strict';
/**
 * #B1191 — a popin wrote an answer that a redirect brought from another site.
 *
 * popinLoad refuses a URL that is not on the page's site before any request (#B1184, isPopinUrlAllowed), but it read only
 * the URL it REQUESTED: a URL on the site that answered with a redirect to another site, which allowed the page by CORS,
 * had that site's markup written into the popin, where it ran in the page; the warm (preloadFetch) cached such an answer
 * for the click. Now both read the URL the answer came from (xhr.responseURL), with the rule a link's and a form's answer
 * are read with (isPopinAnswerAllowed, #B1189): popinLoad writes nothing and settles through refusePopinLoadAnswer
 * (`error.<id>` with `{ status: 0, error }`, a loading shell closed, a dev-mode warning); the warm caches nothing, so its
 * click loads the URL itself, and popinLoad refuses that answer. A JSON answer keeps its protocol (#B1185), a file answer
 * its save (#B1183).
 *
 * This file EXECUTES refusePopinLoadAnswer with the shipped refusePopinAnswer (extract-and-execute, no replica) and pins
 * the wiring (comments stripped) and the bundle. The browser drive is test/e2e/popin-redirect-answer-b1191.spec.js.
 */

var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW    = require('../fw');
var strip = require('../strip-comments');

var EVENTS_SRC = process.env.GINA_EVENTS_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/utils/events.js');
var POPIN_SRC  = process.env.GINA_POPIN_SRC  || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST_JS    = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');

var _cache = {};
function read(p) { return _cache[p] || (_cache[p] = fs.readFileSync(p, 'utf8')); }

function countOf(haystack, needle) {
    var c = 0, i = haystack.indexOf(needle);
    while (i > -1) { c++; i = haystack.indexOf(needle, i + needle.length); }
    return c;
}

/** The brace walker of test/core/popin-cross-site-b1184.test.js, from a declaration at the start of a line. */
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
 * refusePopinLoadAnswer from popin/main.js with the shipped popinAnswerUrl and refusePopinAnswer from utils/events.js,
 * run with recording stubs for what the popin module's closure gives it.
 */
function scene(o) {
    var ev = read(EVENTS_SRC), po = read(POPIN_SRC);
    var rec = { triggered: [], toolbar: [], closed: 0, warns: [] };
    var instance = { eventData: {} };
    var f = new Function('gina', 'console', 'instance', 'GINA_ENV_IS_DEV', 'updateToolbar', 'triggerEvent', 'closeLoadingShell',
        extract(ev, 'popinAnswerUrl') + '\n' + extract(ev, 'refusePopinAnswer') + '\n' + extract(po, 'refusePopinLoadAnswer')
        + '\nreturn refusePopinLoadAnswer;')(
        { config: { envIsDev: !!o.dev } },
        { warn: function (m) { rec.warns.push(m); } },
        instance,
        !!o.dev,
        function (r, isObj) { rec.toolbar.push([r, isObj]); },
        function (g, $el, name, detail) { rec.triggered.push({ el: $el, name: name, detail: detail }); },
        function ($p) { rec.closed++; });
    rec.instance = instance;
    rec.run = f;
    return rec;
}

describe('#B1191 §01 - refusePopinLoadAnswer, executed with the shipped refusePopinAnswer', function () {

    var OTHER = 'http://127.0.0.1:3302/b1191/frag/r1?cors=echo';
    var popin = function (o) { return { name: 'R', id: 'gina-popin-r', isLoading: !!o.loading, isOpen: !!o.open }; };

    it('§01 fires error.<id> once on the popin\'s element with { status: 0, error } naming the URL after the redirect', function () {
        var s = scene({ dev: false });
        var $el = { tag: 'dialog' };
        s.run(popin({}), $el, { responseURL: OTHER }, '/b1191/redir/r1');
        assert.equal(s.triggered.length, 1);
        assert.equal(s.triggered[0].el, $el);
        assert.equal(s.triggered[0].name, 'error.gina-popin-r');
        assert.equal(s.triggered[0].detail.status, 0);
        assert.ok(s.triggered[0].detail.error.indexOf(OTHER) > -1, s.triggered[0].detail.error);
        assert.equal(s.instance.eventData.error, s.triggered[0].detail, 'the toolbar\'s error is the event\'s');
    });

    it('§01 closes a loading shell only while the popin is loading and not open', function () {
        var a = scene({}); a.run(popin({ loading: true, open: false }), {}, { responseURL: OTHER }, '/x');
        var b = scene({}); b.run(popin({ loading: true, open: true }), {}, { responseURL: OTHER }, '/x');
        var c = scene({}); c.run(popin({ loading: false, open: false }), {}, { responseURL: OTHER }, '/x');
        assert.deepEqual([a.closed, b.closed, c.closed], [1, 0, 0]);
    });

    it('§01 dev mode: one warning naming the popin and the URL the answer came from; the toolbar shows the error', function () {
        var s = scene({ dev: true });
        s.run(popin({}), {}, { responseURL: OTHER }, '/b1191/redir/r1');
        assert.equal(s.warns.length, 1);
        assert.ok(s.warns[0].indexOf('popin `R`') > -1 && s.warns[0].indexOf('the load answer from `' + OTHER + '`') > -1, s.warns[0]);
        assert.equal(s.toolbar.length, 1);
        assert.equal(s.toolbar[0][1], true);
        var q = scene({ dev: false });
        q.run(popin({}), {}, { responseURL: OTHER }, '/x');
        assert.deepEqual([q.warns.length, q.toolbar.length], [0, 0], 'no warning and no toolbar outside dev mode');
    });

    it('§01 with no responseURL the error names the URL requested', function () {
        var s = scene({});
        s.run(popin({}), {}, {}, '/b1191/redir/r1');
        assert.ok(s.triggered[0].detail.error.indexOf('`/b1191/redir/r1`') > -1, s.triggered[0].detail.error);
    });
});

describe('#B1191 §02 - the wiring (comments stripped)', function () {

    var load = strip.all(extract(read(POPIN_SRC), 'popinLoad'));
    var warm = strip.all(extract(read(POPIN_SRC), 'preloadFetch'));

    it('§02 popinLoad checks the answer after the file save, before reading it as text or writing it', function () {
        var save  = load.indexOf('savePopinFile($popin, xhr, url);');
        var check = load.indexOf('if ( !/application\\/json/.test( xhr.getResponseHeader("Content-Type") ) && !isPopinAnswerAllowed(xhr, url) ) {');
        var text  = load.indexOf('result = popinAnswerText(xhr);');
        var write = load.indexOf('popinLoadContent.call($popin, result, isRedirecting);');
        assert.ok(save > -1 && check > save && text > check && write > text, [save, check, text, write].join(' < '));
        assert.equal(countOf(load, 'isPopinAnswerAllowed('), 1, 'one check in popinLoad');
        assert.match(load.slice(check), /^[^\n]*\{\s*refusePopinLoadAnswer\(\$popin, \$el, xhr, url\);\s*return;\s*\}/, 'the refusal, then return');
    });

    it('§02 the warm caches a 2xx non-JSON answer only when it came from the page\'s site', function () {
        assert.equal(countOf(warm, "if ( /^2/.test(xhrPreload.status) && !/application\\/json/.test(_ct || '') && isPopinAnswerAllowed(xhrPreload, url) ) {"), 1);
        assert.equal(countOf(warm, 'isPopinAnswerAllowed('), 1, 'one check in the warm');
        var cond  = warm.indexOf('isPopinAnswerAllowed(xhrPreload, url)');
        var cache = warm.indexOf('preloadCache[url] = xhrPreload.responseText;');
        var miss  = warm.indexOf('_waiters[_wf](null);');
        assert.ok(cond > -1 && cache > cond && miss > cache, 'the check guards the cache; a refused answer takes the miss branch');
    });

    it('§02 CONTROL — the raw preloadFetch still holds its `was:` line, so the strip above removed something', function () {
        assert.ok(countOf(extract(read(POPIN_SRC), 'preloadFetch'), "// was: if ( /^2/.test(xhrPreload.status) && !/application\\/json/.test(_ct || '') )") === 1);
    });
});

describe('#B1191 §03 - the browser bundle (run before the rebuild: red)', function () {

    it('§03 gina.js carries the refusal helper, the popinLoad check and the warm check once each', function () {
        var code = strip.all(read(DIST_JS));
        assert.equal(countOf(code, 'function refusePopinLoadAnswer('), 1);
        assert.equal(countOf(code, '&& !isPopinAnswerAllowed(xhr, url) ) {'), 1, 'the popinLoad check');
        assert.equal(countOf(code, '&& isPopinAnswerAllowed(xhrPreload, url) ) {'), 1, 'the warm check');
        assert.equal(countOf(code, "refusePopinAnswer(xhr, url, $popin.name, 'load')"), 1, 'the refusal names a load');
    });
});
