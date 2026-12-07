'use strict';
/**
 * #B289 — the XHR loaders' attachment test needed a literal `attachment;`.
 *
 * `handleXhr` (utils/events.js, the link plugin's answers) and the validator's form submit switch an answer to a blob at
 * readyState 2 when its `Content-Disposition` names an attachment, and save it. Their test was `/^attachment\;/`: a bare
 * `attachment`, `attachment ;` (white space before the `;`, which RFC 6266 allows) and any other letter case (the
 * disposition type is compared without case) fell through to the HTML branch, so such an answer was handed over or
 * written as the page's content instead of saved. One shared top-level function now holds the test,
 * `isAttachmentDisposition` (utils/events.js); both loaders call it, and the popin load uses it too (#B1183).
 *
 * This file EXECUTES the shipped function (extract-and-execute, no replica) and pins the two call sites and the bundle.
 *
 * Red-first, 23 tests: on the pre-fix tree 2 pass and 21 fail (§00, the 16 arms of §01 that read the extracted function,
 * §02's two call-site pins, §03's two bundle pins); the two controls pass on both sides (§01's retired-test subtract,
 * §02's raw-text control). With the sources fixed and the bundle not rebuilt, only §03's two pins fail.
 */

var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW    = require('../fw');
var strip = require('../strip-comments');

var EVENTS_SRC    = path.join(FW, 'core/asset/plugin/src/vendor/gina/utils/events.js');
var VALIDATOR_SRC = path.join(FW, 'core/plugins/lib/validator/src/main.js');
var DIST_JS       = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN      = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');

var _cache = {};
function read(p) { return _cache[p] || (_cache[p] = fs.readFileSync(p, 'utf8')); }

function countOf(haystack, needle) {
    var c = 0, i = haystack.indexOf(needle);
    while (i > -1) { c++; i = haystack.indexOf(needle, i + needle.length); }
    return c;
}

/** The started-flag brace walker; the function's body holds no brace inside a string or a regex literal. */
function extractFunction(src, decl) {
    var at = src.indexOf(decl);
    if (at === -1) { throw new Error('declaration `' + decl + '` not found'); }
    if (src.indexOf(decl, at + 1) !== -1) { throw new Error('declaration `' + decl + '` is not unique'); }
    var i = at, depth = 0, started = false;
    for (; i < src.length; i++) {
        if (src[i] === '{') { depth++; started = true; }
        else if (src[i] === '}') { depth--; if (started && depth === 0) { i++; break; } }
    }
    if (!started || depth !== 0) { throw new Error('brace walk did not end balanced'); }
    return src.slice(at, i);
}

var DECL       = 'function isAttachmentDisposition(';
var EVENTS_USE = "isAttachment    = isAttachmentDisposition( xhr.getResponseHeader('Content-Disposition') );";
var VALID_USE  = 'isAttachment    = isAttachmentDisposition( xhr.getResponseHeader("Content-Disposition") );';
// the retired test, as written in both sources: /^attachment\;/
var RETIRED    = '/^attachment\\;/';

var _isAttachment = null;
/** The shipped function, extracted on first use: a pre-fix tree fails each arm that reads it, not the whole file. */
function isAttachmentDisposition(v) {
    if (!_isAttachment) {
        _isAttachment = new Function('return (' + extractFunction(read(EVENTS_SRC), DECL) + ');')();
    }
    return _isAttachment(v);
}


describe('#B289 §00 - the shared function exists', function () {

    it('§00 one declaration, at column 0 of utils/events.js (a bundle-wide function, as getFilenameFromContentDisposition)', function () {
        assert.equal(countOf(read(EVENTS_SRC), DECL), 1);
        assert.match(read(EVENTS_SRC), /^function isAttachmentDisposition\(/m);
        assert.equal(typeof isAttachmentDisposition('attachment'), 'boolean', 'the extraction produced a callable');
    });
});


describe('#B289 §01 - what it calls an attachment (the shipped bytes)', function () {

    var YES = ['attachment', 'attachment;', 'attachment; filename="a.pdf"', 'Attachment; filename=a.csv', 'ATTACHMENT',
        'attachment ; filename=a.csv', ' attachment', 'attachment\t; size=3'];
    var NO = ['inline', 'inline; filename="attachment.pdf"', 'attachments', 'attachmentx; a=b', 'form-data; name="attachment"',
        '', null, undefined];

    YES.forEach(function (v) {
        it('§01 ' + JSON.stringify(v) + ' is an attachment', function () {
            assert.equal(isAttachmentDisposition(v), true);
        });
    });

    NO.forEach(function (v) {
        it('§01 ' + String(JSON.stringify(v)) + ' is not', function () {
            assert.equal(isAttachmentDisposition(v), false);
        });
    });

    it('§01 CONTROL — the retired test misses the bare, the spaced and the capitalised forms the new one accepts', function () {
        var retired = function (v) { return /^attachment\;/.test(v); };
        assert.equal(retired('attachment'), false);
        assert.equal(retired('attachment ; filename=a.csv'), false);
        assert.equal(retired('Attachment; filename=a.csv'), false);
        assert.equal(retired('attachment; filename="a.pdf"'), true);
    });
});


describe('#B289 §02 - both loaders call it (comments stripped)', function () {

    it('§02 handleXhr: once at readyState 2, and the retired test is gone from its code', function () {
        var code = strip.all(read(EVENTS_SRC));
        assert.equal(countOf(code, EVENTS_USE), 1);
        assert.equal(countOf(code, RETIRED), 0);
    });

    it('§02 the validator\'s submit: once at readyState 2, and the retired test is gone from its code', function () {
        var code = strip.all(read(VALIDATOR_SRC));
        assert.equal(countOf(code, VALID_USE), 1);
        assert.equal(countOf(code, RETIRED), 0);
        assert.equal(countOf(read(VALIDATOR_SRC), DECL), 0, 'no second definition in the validator');
    });

    it('§02 CONTROL — the raw sources still name the retired test (a `was:` line), so the strip above removed something', function () {
        assert.ok(countOf(read(EVENTS_SRC), RETIRED) >= 1, 'events.js');
        assert.ok(countOf(read(VALIDATOR_SRC), RETIRED) >= 1, 'validator');
    });
});


describe('#B289 §03 - the browser bundle (run before the rebuild: red)', function () {

    it('§03 gina.js carries the function and both call sites, and no retired test in its code', function () {
        var code = strip.all(read(DIST_JS));
        assert.equal(countOf(code, DECL), 1);
        assert.equal(countOf(code, EVENTS_USE), 1);
        assert.equal(countOf(code, VALID_USE), 1);
        assert.equal(countOf(code, RETIRED), 0);
    });

    it('§03 gina.min.js: the function name survives (a bundle-wide name), the new test ships, the retired one does not', function () {
        var min = read(DIST_MIN);
        // a name and a regex literal cannot be split by a line wrap
        assert.ok(countOf(min, 'isAttachmentDisposition') >= 3, 'the declaration and the two call sites');
        assert.equal(countOf(min, '/^\\s*attachment\\s*(;|$)/i'), 1, 'the shared test');
        // Closure drops the needless escape: the pre-fix gina.min.js holds the retired test as /^attachment;/ (2 sites) and
        // never as the sources write it, so both spellings are counted
        assert.equal(countOf(min, RETIRED) + countOf(min, '/^attachment;/'), 0, 'the retired test');
    });
});
