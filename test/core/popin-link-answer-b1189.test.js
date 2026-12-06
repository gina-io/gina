'use strict';
/**
 * #B1189 + #B1190 — an answer is written into a popin only when it comes from the page's site; the link plugin
 * registers a region's anchors with its own options.
 *
 * #B1189: utils/events.js `handleXhr` wrote a link's HTML answer into the popin holding the anchor, and the validator a
 * form's answer into the popin holding the form, whatever site the answer came from (CORS allowing), where its markup ran
 * in the page. Now both read the URL the answer came from (`xhr.responseURL`, the URL after redirects, else the URL
 * requested) with the popin's own rule, published as `gina.popin.isUrlAllowed` (#B1184): an answer from another site is
 * not written, `error.<id>` fires with status 0, the declared error callback runs, and in dev mode a warning names the
 * popin and the URL. The behaviour on the real bundle with real CORS: test/e2e/popin-link-answer-b1189.spec.js.
 *
 * #B1190: link main.js `bindLinks($target, options)` passed `options` straight to `registerLink`, which throws on
 * anything but an object, after the first anchor had its id and its preventDefault listener: `bindRegion`'s
 * one-argument call registered no anchor and left the first one dead. Now `options` defaults to the instance's own and
 * is checked before any anchor is touched.
 *
 *  §01 the three helpers in utils/events.js, executed (popinAnswerUrl, isPopinAnswerAllowed, refusePopinAnswer)
 *  §02 handleXhr's popin branch: the check comes before the parse and the write, and the refusal returns
 *  §03 the validator's popin branch: the same, before the out-of-band swaps and the write
 *  §04 the popin publishes its rule: `instance.isUrlAllowed = isPopinUrlAllowed`
 *  §05 bindLinks, executed in a lifted scope: the default, the refusal before any anchor, the two-argument call unchanged
 *  §06 the browser bundle (run before the rebuild: red)
 *
 * Source pins read the source with its comments stripped (test/strip-comments.js), so a comment naming a token cannot
 * satisfy a pin. Red-first: GINA_EVENTS_SRC / GINA_VALIDATOR_SRC / GINA_POPIN_SRC / GINA_LINK_SRC=<a pre-fix copy> make
 * §01–§05 red.
 *
 * Usage: node --test test/core/popin-link-answer-b1189.test.js
 */

var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW    = require('../fw');
var strip = require('../strip-comments');

var EVENTS_SRC    = process.env.GINA_EVENTS_SRC    || path.join(FW, 'core/asset/plugin/src/vendor/gina/utils/events.js');
var VALIDATOR_SRC = process.env.GINA_VALIDATOR_SRC || path.join(FW, 'core/plugins/lib/validator/src/main.js');
var POPIN_SRC     = process.env.GINA_POPIN_SRC     || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var LINK_SRC      = process.env.GINA_LINK_SRC      || path.join(FW, 'core/asset/plugin/src/vendor/gina/link/main.js');
var DIST_JS       = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN      = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');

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

/** A slice of `src` from `from` (included) to `to` (excluded, searched after `from`); throws when either is missing. */
function slice(src, from, to) {
    var a = src.indexOf(from);
    if (a < 0) { throw new Error('anchor missing: ' + from); }
    var b = src.indexOf(to, a + from.length);
    if (b < 0) { throw new Error('end missing: ' + to); }
    return src.slice(a, b);
}

/** popinAnswerUrl, isPopinAnswerAllowed and refusePopinAnswer from utils/events.js, run with the given `gina`. */
function helpers(gina, warns) {
    var src = read(EVENTS_SRC);
    return new Function('gina', 'console',
        extract(src, 'popinAnswerUrl') + '\n' + extract(src, 'isPopinAnswerAllowed') + '\n' + extract(src, 'refusePopinAnswer')
        + '\nreturn { popinAnswerUrl: popinAnswerUrl, isPopinAnswerAllowed: isPopinAnswerAllowed, refusePopinAnswer: refusePopinAnswer };')(
        gina, { warn: function (m) { warns.push(m); } });
}

describe('#B1189 §01 - the answer-URL helpers in utils/events.js, executed', function () {

    var OTHER = 'http://127.0.0.1:3302/b1189/frag/x';
    var rule = function (calls) { return function (u) { calls.push(u); return /^(\/|http:\/\/localhost)/.test(u); }; };

    it('§01 popinAnswerUrl: the URL after redirects wins; an empty, missing or unreadable responseURL gives the URL requested', function () {
        var h = helpers({}, []);
        assert.equal(h.popinAnswerUrl({ responseURL: OTHER }, '/go'), OTHER);
        assert.equal(h.popinAnswerUrl({ responseURL: '' }, '/go'), '/go');
        assert.equal(h.popinAnswerUrl({}, '/go'), '/go');
        var x = {}; Object.defineProperty(x, 'responseURL', { get: function () { throw new Error('no'); } });
        assert.equal(h.popinAnswerUrl(x, '/go'), '/go');
    });

    it('§01 isPopinAnswerAllowed reads the popin\'s published rule on the URL the answer came from', function () {
        var calls = [], h = helpers({ popin: { isUrlAllowed: rule(calls) } }, []);
        assert.equal(h.isPopinAnswerAllowed({ responseURL: OTHER }, '/same-site'), false, 'a same-site request redirected to another site');
        assert.equal(h.isPopinAnswerAllowed({ responseURL: 'http://localhost:3197/x' }, '/x'), true);
        assert.equal(h.isPopinAnswerAllowed({}, '/x'), true, 'no responseURL: the URL requested');
        assert.deepEqual(calls, [OTHER, 'http://localhost:3197/x', '/x']);
    });

    it('§01 isPopinAnswerAllowed is fail-closed: no rule, no popin, a throwing rule, a non-true answer, no URL', function () {
        assert.equal(helpers({}, []).isPopinAnswerAllowed({}, '/x'), false, 'no gina.popin');
        assert.equal(helpers({ popin: {} }, []).isPopinAnswerAllowed({}, '/x'), false, 'no published rule');
        assert.equal(helpers({ popin: { isUrlAllowed: function () { throw new Error('x'); } } }, []).isPopinAnswerAllowed({}, '/x'), false, 'a throwing rule');
        assert.equal(helpers({ popin: { isUrlAllowed: function () { return 'yes'; } } }, []).isPopinAnswerAllowed({}, '/x'), false, 'only true allows');
        assert.equal(helpers({ popin: { isUrlAllowed: function () { return true; } } }, []).isPopinAnswerAllowed({}, undefined), false, 'no URL at all');
    });

    it('§01 CONTROL — the allowing branch can fire: a rule answering true allows', function () {
        assert.equal(helpers({ popin: { isUrlAllowed: function () { return true; } } }, []).isPopinAnswerAllowed({}, '/x'), true);
    });

    it('§01 refusePopinAnswer: { status: 0, error } naming the URL; one dev warning naming the popin, the kind and the URL; none outside dev', function () {
        var warns = [];
        var r = helpers({ config: { envIsDev: true } }, warns).refusePopinAnswer({ responseURL: OTHER }, '/go', 'L', 'link');
        assert.equal(r.status, 0);
        assert.ok(r.error.indexOf(OTHER) > -1, 'the error names the URL after the redirect');
        assert.equal(warns.length, 1);
        assert.ok(warns[0].indexOf('popin `L`') > -1 && warns[0].indexOf('the link answer from `' + OTHER + '`') > -1, warns[0]);
        var quiet = [];
        helpers({ config: { envIsDev: false } }, quiet).refusePopinAnswer({}, '/go', 'L', 'form');
        assert.equal(quiet.length, 0);
    });
});

describe('#B1189 §02 - handleXhr: a link\'s answer is checked before it is parsed or written', function () {

    // sliced to the next top-level declaration, not brace-walked: handleXhr holds a regex with an unbalanced `\{`
    var h = strip.all(slice(read(EVENTS_SRC), 'function handleXhr(xhr, $el, options, require) {', '\nfunction removeListener('));

    it('§02 the check sits in the popin branch, after the popin is resolved, before the parse and the write', function () {
        var open  = h.indexOf('if ($popin) {');
        var check = h.indexOf('if ( !isPopinAnswerAllowed(xhr, options.url) ) {');
        var parse = h.indexOf('var _parsed = parseXhrHtmlAnswer(result.content);');
        var write = h.indexOf('$popin.loadContent(result.content);');
        assert.ok(open > -1 && check > open && parse > check && write > parse, [open, check, parse, write].join(' < '));
        assert.equal(countOf(h, 'isPopinAnswerAllowed('), 1, 'one check');
    });

    it('§02 the refusal fires error.<id> and the declared .hlink error, then returns', function () {
        var r = slice(h, 'if ( !isPopinAnswerAllowed(xhr, options.url) ) {', 'var _parsed = parseXhrHtmlAnswer(result.content);');
        assert.ok(r.indexOf("result = refusePopinAnswer(xhr, options.url, $popin.name, 'link');") > -1);
        assert.ok(r.indexOf("triggerEvent(gina, $target, 'error.' + id, result);") > -1);
        assert.ok(r.indexOf("triggerEvent(gina, $link.target, 'error.' + $link.id + '.hlink', result);") > -1);
        assert.ok(/\n\s*return;\s*\n\s*\}\s*$/.test(r), 'the refusal returns before the parse');
        assert.equal(r.indexOf('loadContent('), -1, 'nothing written in the refusal');
    });

    it('§02 CONTROL — the three helpers are top-level declarations of utils/events.js', function () {
        var src = strip.all(read(EVENTS_SRC));
        ['popinAnswerUrl', 'isPopinAnswerAllowed', 'refusePopinAnswer'].forEach(function (n) {
            assert.equal((src.match(new RegExp('^function ' + n + '\\(', 'mg')) || []).length, 1, n);
        });
    });
});

describe('#B1189 §03 - the validator: a form\'s answer is checked before its out-of-band swaps and its write', function () {

    var v = strip.all(read(VALIDATOR_SRC));
    var branch = slice(v, "else if ( typeof(gina.popin) != 'undefined' && gina.hasPopinHandler ) {", '$popin.loadContent(popinContent);');

    it('§03 the check follows the containment test and precedes the parse, the out-of-band swaps and the write', function () {
        var open  = branch.indexOf('if ($popin) {');
        var check = branch.indexOf('if ( !isPopinAnswerAllowed(xhr, options.url) ) {');
        var parse = branch.indexOf('var parsedAnswer = parseXhrHtmlAnswer(result.content);');
        var oob   = branch.indexOf('applyOobSwaps(');
        assert.ok(open > -1 && check > open && parse > check && oob > parse, [open, check, parse, oob].join(' < '));
        assert.equal(countOf(v, 'isPopinAnswerAllowed('), 1, 'one check in the validator');
    });

    it('§03 the refusal records the error, fires error.<id> and its .hform twin, then returns', function () {
        var r = slice(branch, 'if ( !isPopinAnswerAllowed(xhr, options.url) ) {', 'var parsedAnswer = parseXhrHtmlAnswer(result.content);');
        assert.ok(r.indexOf("result = refusePopinAnswer(xhr, options.url, $popin.name, 'form');") > -1);
        assert.ok(r.indexOf('$form.eventData.error = result;') > -1);
        assert.ok(r.indexOf("triggerEvent(gina, $target, 'error.' + id, result);") > -1);
        assert.ok(r.indexOf("triggerEvent(gina, $target, 'error.' + id + '.hform', result);") > -1);
        assert.ok(/\n\s*return;\s*\n\s*\}\s*$/.test(r), 'the refusal returns before the parse');
    });
});

describe('#B1189 §04 - the popin publishes its rule', function () {

    var p = strip.all(read(POPIN_SRC));

    it('§04 setupInstanceProto publishes isPopinUrlAllowed as isUrlAllowed, and the instance declares the key', function () {
        var proto = slice(p, 'var setupInstanceProto = function() {', '}');
        assert.ok(/instance\.isUrlAllowed\s*=\s*isPopinUrlAllowed;/.test(proto), proto);
        assert.ok(/\n\s*isUrlAllowed\s*:\s*null,/.test(p), 'the instance literal declares isUrlAllowed');
    });

    it('§04 CONTROL — the rule itself is still the inner declaration #B1184 pins', function () {
        assert.equal((p.match(/^\s*function isPopinUrlAllowed\(/mg) || []).length, 1);
    });
});

describe('#B1190 §05 - bindLinks, executed in a lifted scope', function () {

    /** bindLinks lifted from link main.js with every free name it reads supplied; returns the call and its record. */
    function lifted() {
        var src  = read(LINK_SRC);
        var body = slice(src, 'var bindLinks = function($target, options) {', 'var init = function(options) {');
        var rec  = { registered: [], listeners: 0 };
        var instance = { id: 'L0', target: null, options: { own: true }, $links: {} };
        var fn = new Function('instance', '$link', 'uuid', 'addListener', 'gina', 'isModifiedClick', 'registerLink', 'merge',
            'var evt = null;\n' + body + '\nreturn bindLinks;')(
            instance, {}, (function () { var n = 0; return function () { return 'u' + (++n); }; })(),
            function () { rec.listeners++; }, {}, function () { return false; },
            function ($l, o) {
                if ( typeof(o) != 'object' ) { throw new Error('`options` must be an object'); }
                rec.registered.push({ id: $l.id, options: o });
            },
            function (a, b) { for (var k in b) { if ( !(k in a) ) { a[k] = b[k]; } } return a; });
        return { bindLinks: fn, rec: rec, instance: instance };
    }

    function anchors(n) {
        var list = [];
        for (var i = 1; i <= n; i++) {
            list.push((function (a) {
                return {
                    id: '', sets: 0,
                    getAttribute: function (k) { return ( k in a ) ? a[k] : null; },
                    setAttribute: function (k, v) { a[k] = v; this.sets++; }
                };
            })({ 'data-gina-link': '', 'data-gina-link-url': '/r/' + i }));
        }
        return { list: list, getElementsByTagName: function () { return list; } };
    }

    it('§05 one argument: every anchor is registered, with the instance\'s own options (RED pre-fix: registerLink throws on the first)', function () {
        var l = lifted(), t = anchors(2);
        l.bindLinks(t);
        assert.equal(l.rec.registered.length, 2);
        assert.equal(l.rec.registered[0].options, l.instance.options, 'the instance\'s own options object');
        assert.equal(l.rec.registered[1].options, l.instance.options);
    });

    it('§05 null reads as not given: the instance\'s own options', function () {
        var l = lifted(), t = anchors(1);
        l.bindLinks(t, null);
        assert.equal(l.rec.registered.length, 1);
        assert.equal(l.rec.registered[0].options, l.instance.options);
    });

    it('§05 a non-object is refused before any anchor is touched (RED pre-fix: the first anchor gets an id and a listener)', function () {
        var l = lifted(), t = anchors(2);
        assert.throws(function () { l.bindLinks(t, 'x'); }, /`options` must be an object/);
        assert.equal(t.list[0].sets + t.list[1].sets, 0, 'no id written');
        assert.equal(l.rec.listeners, 0, 'no listener attached');
        assert.equal(l.rec.registered.length, 0);
    });

    it('§05 CONTROL — two arguments: the given options reach registerLink unchanged', function () {
        var l = lifted(), t = anchors(1), given = { mine: 1 };
        l.bindLinks(t, given);
        assert.equal(l.rec.registered.length, 1);
        assert.equal(l.rec.registered[0].options, given);
    });

    it('§05 the default and the check come before the anchor loop (source, comments stripped)', function () {
        var b = strip.all(slice(read(LINK_SRC), 'var bindLinks = function($target, options) {', 'var init = function(options) {'));
        var def   = b.indexOf('options = instance.options || {};');
        var check = b.indexOf("if ( typeof(options) != 'object' ) {");
        var loop  = b.indexOf("$target.getElementsByTagName('a')");
        assert.ok(def > -1 && check > def && loop > check, [def, check, loop].join(' < '));
    });
});

describe('#B1189 / #B1190 §06 - the browser bundle (run before the rebuild: red)', function () {

    it('§06 gina.js carries the helpers, both checks, the published rule and the bindLinks default', function () {
        var code = strip.all(read(DIST_JS));
        ['function popinAnswerUrl(', 'function isPopinAnswerAllowed(', 'function refusePopinAnswer('].forEach(function (d) {
            assert.equal(countOf(code, d), 1, d);
        });
        assert.equal(countOf(code, 'if ( !isPopinAnswerAllowed(xhr, options.url) ) {'), 2, 'the link and the form checks');
        assert.ok(/instance\.isUrlAllowed\s*=\s*isPopinUrlAllowed;/.test(code), 'the published rule');
        assert.equal(countOf(code, 'options = instance.options || {};'), 1, 'the bindLinks default');
    });

    it('§06 gina.min.js carries the refusal\'s two texts once each, and the published name', function () {
        var min = read(DIST_MIN);
        // string literals cannot be split by a line wrap
        assert.equal(countOf(min, 'is not from this site, so it was not written into the popin. A popin shows its own site only.'), 1, 'the error');
        assert.equal(countOf(min, 'is not from this site and was not written into it.'), 1, 'the dev warning');
        assert.ok(min.replace(/\n/g, '').indexOf('isUrlAllowed') > -1, 'the published name survives minification');
    });
});
