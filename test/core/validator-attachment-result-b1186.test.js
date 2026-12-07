'use strict';
/**
 * #B1186 — the validator read the body of an attachment it had just saved.
 *
 * At readyState 2 the validator's form submit switches an attachment answer to a blob; at readyState 4 its 2xx branch saves
 * the blob as a file, then tested the answer's type: `if ( /\/json/.test( contentType ) )` and
 * `if ( /\/html/.test( contentType ) )` both read `xhr.responseText`, which throws on a blob request. So an attachment typed
 * JSON or HTML was saved, and the throw then reached the catch as a 422 `error.<id>` instead of `success.<id>`. #B289's
 * test (any letter case, with or without parameters) widens what counts as an attachment, and with it this reach. Both
 * branches now read the body only when no file was saved (`!blob &&`), as `handleXhr` (utils/events.js) already does with
 * `!result &&`; the attachment reaches `success.<id>` with the saved file's summary.
 *
 * This file pins the two gates in the validator's code (comments stripped) and in the bundle. The behaviour (a saved
 * file, then `success`) is driven in a browser by test/e2e/validator-attachment-result-b1186.spec.js.
 *
 * Red-first, 7 tests: on the pre-fix tree 2 pass and 5 fail (§00's two gates and their order, §01's two bundle pins); the
 * two controls pass on both sides (§00's raw-text control, §00's handleXhr reference). With the source fixed and the bundle
 * not rebuilt, only §01's two pins fail.
 */

var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');

var FW    = require('../fw');
var strip = require('../strip-comments');

var VALIDATOR_SRC = path.join(FW, 'core/plugins/lib/validator/src/main.js');
var EVENTS_SRC    = path.join(FW, 'core/asset/plugin/src/vendor/gina/utils/events.js');
var DIST_JS       = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN      = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');

var _cache = {};
function read(p) { return _cache[p] || (_cache[p] = fs.readFileSync(p, 'utf8')); }

function countOf(haystack, needle) {
    var c = 0, i = haystack.indexOf(needle);
    while (i > -1) { c++; i = haystack.indexOf(needle, i + needle.length); }
    return c;
}

var JSON_GATE  = 'if ( !blob && /\\/json/.test( contentType ) ) {';
var HTML_GATE  = 'if ( !blob && /\\/html/.test( contentType ) ) {';
// the gates as they were: the body was read whether or not the answer had been saved as a file
var JSON_OLD   = 'if ( /\\/json/.test( contentType ) ) {';
var HTML_OLD   = 'if ( /\\/html/.test( contentType ) ) {';
// where the file is saved: the only 2xx blob of the settle (the error branch makes a text/plain one)
var BLOB_SAVE  = 'blob = new Blob([this.response], { type: contentType });';
// handleXhr's two gates, the shape the validator now follows
var XHR_JSON   = 'if ( !result && /\\/json/.test( contentType ) ) {';
var XHR_HTML   = 'if ( !result && /\\/html/.test( contentType ) ) {';


describe('#B1186 §00 - the validator\'s settle reads the body only when no file was saved (comments stripped)', function () {

    it('§00 the JSON gate: once, guarded on the saved file, and the unguarded gate is gone from the code', function () {
        var code = strip.all(read(VALIDATOR_SRC));
        assert.equal(countOf(code, JSON_GATE), 1);
        assert.equal(countOf(code, JSON_OLD), 0);
    });

    it('§00 the HTML gate: once, guarded on the saved file, and the unguarded gate is gone from the code', function () {
        var code = strip.all(read(VALIDATOR_SRC));
        assert.equal(countOf(code, HTML_GATE), 1);
        assert.equal(countOf(code, HTML_OLD), 0);
    });

    it('§00 order: the file is saved first, then the JSON gate, then the HTML gate', function () {
        var code = strip.all(read(VALIDATOR_SRC));
        assert.equal(countOf(code, BLOB_SAVE), 1, 'one 2xx save');
        var saveAt = code.indexOf(BLOB_SAVE), jsonAt = code.indexOf(JSON_GATE), htmlAt = code.indexOf(HTML_GATE);
        assert.ok(saveAt > -1 && jsonAt > saveAt && htmlAt > jsonAt, 'save < JSON gate < HTML gate');
    });

    it('§00 CONTROL — the raw source still names the unguarded gates (a `was:` line each), so the strip above removed something', function () {
        assert.ok(countOf(read(VALIDATOR_SRC), JSON_OLD) >= 1, 'JSON');
        assert.ok(countOf(read(VALIDATOR_SRC), HTML_OLD) >= 1, 'HTML');
    });

    it('§00 CONTROL — handleXhr (utils/events.js) guards the same two gates with `!result`: the pins above can find a guard', function () {
        var code = strip.all(read(EVENTS_SRC));
        assert.equal(countOf(code, XHR_JSON), 1);
        assert.equal(countOf(code, XHR_HTML), 1);
    });
});


describe('#B1186 §01 - the browser bundle (run before the rebuild: red)', function () {

    it('§01 gina.js carries both guarded gates, and no unguarded HTML gate in its code', function () {
        var code = strip.all(read(DIST_JS));
        assert.equal(countOf(code, JSON_GATE), 1);
        assert.equal(countOf(code, HTML_GATE), 1);
        assert.equal(countOf(code, HTML_OLD), 0);
    });

    it('§01 gina.min.js: after the validator\'s saved-file summary, the JSON and the HTML test each read the file variable first', function () {
        var min = read(DIST_MIN);
        // The validator's summary of the saved file, then its `else` (handleXhr's summary has none): local names are
        // minified, so the file variable is captured; white space is allowed between tokens, where a line wrap may fall.
        var re = /responseType:\s*([\w$]+)\.type\s*,\s*type:\s*\1\.type\s*,\s*size:\s*\1\.size\s*\}\s*\}\s*else\s+[\w$]+\s*=\s*[\w$]+\.responseText\s*;/g;
        var m, all = [];
        while ((m = re.exec(min)) !== null) { all.push(m); }
        assert.equal(all.length, 1, 'the validator\'s summary located once (slice control)');
        var file = all[0][1];
        var rest = min.slice(all[0].index + all[0][0].length);
        // a regex literal cannot be split by a line wrap
        var j = rest.indexOf('/\\/json/'), h = rest.indexOf('/\\/html/');
        assert.ok(j > -1 && h > j, 'the JSON test, then the HTML test, follow the summary');
        var reads = new RegExp('(^|[^\\w$])' + file.replace(/\$/g, '\\$') + '(?![\\w$])');
        assert.ok(reads.test(rest.slice(0, j)), 'the JSON test reads `' + file + '` (the saved file) first');
        assert.ok(reads.test(rest.slice(j, h)), 'the HTML test reads `' + file + '` (the saved file) first');
    });
});
