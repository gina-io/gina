'use strict';
/**
 * #B1300 — a field name holds at most 64 `[`.
 *
 * A bracket name (`a[b][c]=1`) is nested one level per `[`, and an expression looks for a bracket pair before that. Neither
 * had a limit. A name with more than 64 `[` (65 segments) is now ignored, as a reserved name is: the other fields are kept.
 * The count stands before the expression at every place that reads a name, and first in both copies of the walk.
 *
 *   §01 the walk, server and browser copies
 *   §02 a urlencoded text, a JSON document, a list of documents
 *   §03 source and bundle pins
 *
 * Arms named CONTROL are green before the fix as well. No arm reads a clock.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var path   = require('path');
var fs     = require('fs');

var FW    = require('../fw');
var strip = require('../strip-comments');

process.env.NODE_ENV_IS_DEV = process.env.NODE_ENV_IS_DEV || 'false';
require(path.join(FW, '../../utils/prototypes'));
require(path.join(FW, 'helpers'));
/* global getContext, setContext, formatDataFromString */
if (typeof getContext('gina') === 'undefined') { setContext('gina', { forms: null }); }
setContext('bundle', 'b1300bundle');

var DATA = path.join(FW, 'helpers/data/src/main.js');
var MAIN = path.join(FW, 'core/plugins/lib/validator/src/main.js');
var SRV  = path.join(FW, 'core/server.js');
var DIST = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js');

/** Both copies of the walk, from the shipped text. */
function lift(file, name, endMark) {
    var src = fs.readFileSync(file, 'utf8'), a = src.lastIndexOf('var ' + name + ' = function'), b = src.indexOf(endMark, a);
    assert.ok(a > -1 && b > a, name + ' is found in the source');
    return new Function(src.slice(a, b) + '\nreturn ' + name + ';')();
}
var WALK = {
    server : lift(DATA, 'parseLocalObj', '} //EO DataHelper'),
    browser: lift(MAIN, 'nestBracketNotationKey', '/**\n     * armSubmitLoading')
};
/** A name of `n` levels below its root: `k[b][b]…`. */
function name(n, root) { return (root || 'k') + '[b]'.repeat(n); }
/** The path that a caller hands to the walk for that name. */
function segments(n) { return name(n).replace(/\]/g, '').split(/\[/g); }
/** How many levels `o.k` holds, and the value at the end. */
function depth(o) { var n = 0, v = o.k; while (v && typeof(v) == 'object') { ++n; v = v.b; } return { levels: n, value: v }; }

describe('01 - the walk', function () {
    Object.keys(WALK).forEach(function (copy, c) {
        it('01.' + c + '.1 - CONTROL: 4 and 64 levels are nested, ' + copy + ' copy', function () {
            [4, 64].forEach(function (n) { assert.deepEqual(depth(WALK[copy]({}, segments(n), 0, 'x')), { levels: n, value: 'x' }); });
        });
        it('01.' + c + '.2 - #B1300: 65 levels are dropped whole, and what the data holds is kept, ' + copy + ' copy', function () {
            var o = { k: { a: '1' } };
            assert.strictEqual(WALK[copy](o, segments(65), 0, 'x'), o);
            assert.deepEqual(o, { k: { a: '1' } });
            assert.deepEqual(WALK[copy]({}, segments(65), 0, 'x'), {});
        });
        it('01.' + c + '.3 - #B1300: 20,000 levels throw nothing, ' + copy + ' copy', function () {
            assert.deepEqual(WALK[copy]({}, segments(20000), 0, 'x'), {});
        });
    });
});

describe('02 - the data of a request', function () {
    /** The same pairs as a urlencoded text, as a JSON document, and as the element of a list. */
    var CARRIERS = {
        'urlencoded text' : function (k) { return formatDataFromString('a=1&' + k + '=x&z=2'); },
        'JSON document'   : function (k) { var o = { a: '1' }; o[k] = 'x'; o.z = '2'; return formatDataFromString(JSON.stringify(o)); },
        'list of documents': function (k) { var o = { a: '1' }; o[k] = 'x'; o.z = '2'; return formatDataFromString(JSON.stringify([o]))[0]; }
    };
    Object.keys(CARRIERS).forEach(function (carrier, c) {
        var read = CARRIERS[carrier];
        it('02.' + c + '.1 - CONTROL: 4 and 64 `[` are nested, ' + carrier, function () {
            [4, 64].forEach(function (n) { var r = read(name(n)); assert.deepEqual(depth(r), { levels: n, value: 'x' }); assert.equal(r.a + r.z, '12'); });
        });
        it('02.' + c + '.2 - CONTROL: a few `[` and no `]` stay a flat name, ' + carrier, function () {
            var r = read('n[[['); assert.equal(r['n[[['], 'x'); assert.equal(r.a + r.z, '12');
        });
        it('02.' + c + '.3 - #B1300: 65 `[`: the field is ignored and the others are kept, closed or not, ' + carrier, function () {
            [name(65), 'k' + '['.repeat(65), 'k' + '['.repeat(65) + ']', 'k]' + '['.repeat(65)].forEach(function (k) {
                assert.deepEqual(Object.keys(read(k)), ['a', 'z'], k.slice(0, 12));
            });
        });
        it('02.' + c + '.4 - #B1300: 20,000 levels: the other fields arrive, ' + carrier, function () {
            var r = read(name(20000)); assert.ok(r, 'the document is parsed'); assert.deepEqual(Object.keys(r), ['a', 'z']);
        });
    });
    it('02.9 - #B1300: a value under an ignored name is not read as JSON either, and a `[` in a VALUE counts for nothing', function () {
        assert.deepEqual(formatDataFromString(name(65) + '={"a":1}'), {});
        assert.equal(formatDataFromString('v=' + '['.repeat(100)).v, '['.repeat(100));
    });
});

describe('03 - pins', function () {
    function code(file) { return strip.lines(fs.readFileSync(file, 'utf8')); }
    function times(src, needle) { return src.split(needle).length - 1; }
    var LIMIT = 'if ( key.length > 65 ) {', PAIR = '/^(.*)\\[(.*)\\]/.test(';
    it('03.1 - both copies of the walk start with the same limit', function () {
        [[DATA, 'var parseLocalObj = function(obj, key, k, value, budget) {'], [MAIN, 'var nestBracketNotationKey = function(obj, key, k, value, budget) {']].forEach(function (x) {
            var src = code(x[0]), a = src.lastIndexOf(x[1]);
            assert.ok(a > -1, x[0]);
            assert.equal(src.slice(a + x[1].length).trim().indexOf(LIMIT), 0, x[0]); assert.equal(times(src, LIMIT), 1, x[0]);
        });
    });
    it('03.2 - every expression that looks for a bracket pair in a name comes after the count of `[`', function () {
        [[DATA, 2], [MAIN, 1], [SRV, 1]].forEach(function (x) {
            var parts = code(x[0]).split(PAIR);
            assert.equal(parts.length - 1, x[1], x[0]);
            parts.slice(0, -1).forEach(function (before) { assert.ok(/\.split\('\[', 66\)\.length > 65 \)/.test(before.slice(-420)), x[0]); });
        });
    });
    it('03.3 - gina.js carries the limit in both copies of the walk, and the counts', function () {
        var src = code(path.join(DIST, 'gina.js'));
        assert.equal(times(src, LIMIT), 2); assert.equal(times(src, ".split('[', 66).length > 65"), 3);
    });
});
