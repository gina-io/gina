'use strict';
/**
 * #B1281 — `lib/merge` reads a list once when it merges it.
 *
 * Two plain lists of more than 32 elements together go to `mergeLongArrays`, which keeps counts instead of reading the lists
 * again for each element. Shorter ones keep the loops of `mergeArray`. Both must give the same result: §01 runs the two on
 * the same lists, by setting the limit in a copy of the source. In a pair of collections (objects compared on a key), an
 * element whose key the result holds is not read again either (#B1284).
 *
 *   §01 the two paths, on the same lists
 *   §02 how many elements are read, and under which keys values are looked up
 *   §03 what a long list gives
 *   §04 the browser bundle
 *
 * Arms named CONTROL are green before the change as well. No arm reads a clock.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var path   = require('path');
var fs     = require('fs');

var FW = require('../fw');
require(path.join(FW, '../../utils/prototypes'));
var FILE  = path.join(FW, 'lib/merge/src/main.js');
var SRC   = fs.readFileSync(FILE, 'utf8');
var merge = require(path.join(FW, 'lib/merge'));
var DIST  = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var LIMIT = 'var LONG_LIST = 32;';

/** The library, from a copy of its source where the limit is `limit` (and `from` reads `to`, for the controls). */
function build(limit, from, to) {
    assert.equal(SRC.split(LIMIT).length, 2, 'extraction control: the limit is declared once');
    var s = SRC.replace(LIMIT, 'var LONG_LIST = ' + limit + ';'), m = { exports: {} };
    if ( from ) {
        assert.equal(s.split(from).length, 2, 'extraction control: `' + from + '` is there once');
        s = s.replace(from, function () { return to; });
    }
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__dirname', s)(m, m.exports, require, path.dirname(FILE));
    return m.exports;
}
/** A small generator with a fixed seed: the same lists on every run. */
function dice(seed) {
    return function (n) {
        seed = ( seed + 0x6D2B79F5 ) | 0;
        var t = Math.imul(seed ^ ( seed >>> 15 ), 1 | seed);
        t = ( t + Math.imul(t ^ ( t >>> 7 ), 61 | t) ) ^ t;
        return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) % n;
    };
}
/** A copy that keeps holes and shared references. */
function copy(x, seen) {
    if ( x === null || typeof(x) != 'object' ) { return x; }
    if ( seen.has(x) ) { return seen.get(x); }
    var y = Array.isArray(x) ? [] : {};
    seen.set(x, y);
    if ( Array.isArray(x) ) { y.length = x.length; }
    Object.keys(x).forEach(function (k) { Object.defineProperty(y, k, { value: copy(x[k], seen), enumerable: true, configurable: true, writable: true }); });
    return y;
}
/** The whole of a value as a text: types, `-0`, `NaN`, holes, and which objects are the same one. */
function show(x, ids, open) {
    if ( x === null || typeof(x) == 'undefined' ) { return String(x); }
    if ( typeof(x) == 'number' ) { return Object.is(x, -0) ? '-0' : String(x); }
    if ( typeof(x) != 'object' ) { return typeof(x) + ':' + x; }
    if ( !ids.has(x) ) { ids.set(x, ids.size); }
    if ( open.has(x) ) { return '#' + ids.get(x); }
    open.add(x);
    var proto = Object.getPrototypeOf(x);
    return '#' + ids.get(x) + ( proto === Object.prototype || proto === Array.prototype ? '' : 'of ' + show(proto, ids, open) ) + ( Array.isArray(x)
        ? '[' + Array.from({ length: x.length }, function (_, i) { return i in x ? show(x[i], ids, open) : 'hole'; }).join() + ']'
        : '{' + Object.keys(x).map(function (k) { return k + '=' + show(x[k], ids, open); }).join() + '}' );
}
function named() {}
var POOL = [0, 1, 2, 3, -0, NaN, Infinity, 'a', 'b', 'abc', '', 'null', 'a null b', '1', true, false, null, undefined];
/** Texts that JSON.parse turns into own keys of these names. */
var OWN = ['{"__proto__":{"isAdmin":true},"b":1}', '{"b":2,"hasOwnProperty":1}', '{"constructor":1,"b":0}', '{"count":3}'];
/** A random list: plain values, objects, lists, holes, and one object that both lists may share. */
function list(roll, max, shared) {
    var l = [], n = roll(max), r;
    while ( n-- ) {
        r = roll(25);
        if ( r < 18 ) { l.push(POOL[r]); } else if ( r === 24 ) { l.length++; }
        else { l.push([{ id: roll(3) }, { b: roll(3) }, { length: 3 }, [roll(3)], {}, shared][r - 18]); }
    }
    return l;
}
/** The same, with functions and with objects that own a name that every object inherits. */
function wide(roll, max, shared) {
    var l = list(roll, max, shared), n = roll(6);
    while ( n-- ) { l.splice(roll(l.length + 1), 0, [named, JSON.parse(OWN[roll(OWN.length)]), { b: '1' }, { b: 1 }][roll(4)]); }
    return l;
}
/** A random collection compared on `id`. */
function collection(roll, max) {
    var l = [{ id: roll(5) }], n = roll(max);
    while ( n-- ) { l.push([{ id: roll(9), v: roll(3) }, { id: roll(9) }, { id: {} }, { id: NaN }, { id: null }, { id: 'x' + roll(3) }, null, { b: 1 }, 7][roll(9)]); }
    return l;
}
/** How many of `count` random pairs the two libraries merge otherwise: result, both inputs after it, and any error. `keys`: the comparison keys to draw from; `first`: stop at the first one. */
function compare(A, B, count, seed, make, keys, first) {
    var roll = dice(seed), differ = 0, warn = console.warn;
    // JSON.clone writes a line for each hole or undefined element of a collection
    console.warn = function () {};
    try { for (var i = 0; i < count; ++i) {
        var shared = { b: roll(3), c: roll(2) }, a = make(roll, shared), b = roll(12) === 0 ? a : make(roll, shared), shape = roll(3), force = roll(6) === 0, by = keys ? keys[roll(keys.length)] : null;
        var run = function (M) {
            var seen = new Map(), x = copy(a, seen), y = copy(b, seen), p = [[x, y], [{ k: x }, { k: y }], [{}, { k: y, o: { z: x } }]][shape], out;
            if ( by !== null ) { M.setKeyComparison(by); }
            try { out = force ? M(p[0], p[1], true) : M(p[0], p[1]); } catch (e) { out = 'THREW ' + e.message; }
            return show([out, p[0], p[1]], new Map(), new Set());
        };
        if ( run(A) !== run(B) ) { ++differ; if ( first ) { break; } }
    } } finally { console.warn = warn; }
    return differ;
}
/** What `fn` reads through `indexOf`, `some` and `Set#has`: elements of the lists, and lookups. */
function reads(fn) {
    var n = 0, I = Array.prototype.indexOf, S = Array.prototype.some, H = Set.prototype.has;
    Array.prototype.indexOf = function () { n += this.length; return I.apply(this, arguments); };
    Array.prototype.some = function () { n += this.length; return S.apply(this, arguments); };
    Set.prototype.has = function () { ++n; return H.apply(this, arguments); };
    try { fn(); } finally { Array.prototype.indexOf = I; Array.prototype.some = S; Set.prototype.has = H; }
    return n;
}
/** Every key that `fn` gives to a Map or a Set. */
function keysGiven(fn) {
    var given = [], undo = [];
    [[Map.prototype, 'get'], [Map.prototype, 'set'], [Map.prototype, 'has'], [Set.prototype, 'add'], [Set.prototype, 'has']].forEach(function (m) {
        var was = m[0][m[1]];
        undo.push(function () { m[0][m[1]] = was; });
        m[0][m[1]] = function (key) { given.push(key); return was.apply(this, arguments); };
    });
    try { fn(); } finally { undo.forEach(function (f) { f(); }); }
    return given;
}
/** How many elements of the lists `fn` reads: it gets a function that wraps a list. */
function elementsRead(fn) {
    var n = 0;
    fn(function (l) { return new Proxy(l, { get: function (o, k) { if ( typeof(k) == 'string' && /^\d+$/.test(k) ) { ++n; } return o[k]; } }); });
    return n;
}
function upTo(n, f) { return Array.from({ length: n }, function (_, i) { return f(i); }); }

describe('01 - the two paths give the same result', function () {
    var small = function (roll, shared) { return list(roll, 9, shared); }, long = function (roll, shared) { return list(roll, 60, shared); };
    var some = function (roll, shared) { return wide(roll, 9, shared); }, KEYS = ['id', 'b', 'length', 'v'];
    it('01.1 - 8,000 pairs of short lists', function () {
        assert.equal(compare(build('Infinity'), build('-1'), 8000, 1303, small), 0);
    });
    it('01.2 - 1,000 pairs of longer ones, twice, the library as shipped included', function () {
        assert.equal(compare(build('Infinity'), build('-1'), 1000, 13031, long), 0);
        assert.equal(compare(build('Infinity'), merge, 1000, 13032, long), 0);
    });
    it('01.3 - CONTROL of the comparison: a change of either path is seen', function () {
        [['read.get(key) > held.get(key)', 'read.get(key) > held.get(key) + 1'], ['if ( index in result ) { count(result[index], -1) }', '']].forEach(function (c) {
            assert.ok(compare(build('Infinity'), build('-1', c[0], c[1]), 20000, 1303, small, null, true) > 0, 'not seen: ' + c[0]);
        });
    });
    it('01.4 - functions, objects that own `__proto__` or `hasOwnProperty`, and other comparison keys', function () {
        assert.equal(compare(build('Infinity'), build('-1'), 8000, 13034, some, KEYS), 0);
        assert.equal(compare(build('Infinity'), merge, 500, 13035, function (roll, shared) { return wide(roll, 60, shared); }, KEYS), 0);
    });
    it('01.5 - CONTROL of 01.4: each of these changes of the long path is seen', function () {
        [['if ( isUnsafeMergeKey(k) ) { continue }\n                        if ( !hasOwn.call(result[a], k) )', 'if ( !hasOwn.call(result[a], k) )'],
            ['if ( !hasOwn.call(result[a], k) ) { result[a][k] = x[k] }', 'if ( !result[a].hasOwnProperty(k) ) { result[a][k] = x[k] }'],
            ['                && y[keyComparison] == x[keyComparison]\n', '                && y.id == x.id\n'],
            ['                && y[localKeyComparison] == x[localKeyComparison]\n', '                && y[localKeyComparison] === x[localKeyComparison]\n'],
            ["return isKeyed(options[0]) && isKeyed(target[0]);", "return isKeyed(options[0]);"],
            ['y != null && !/null/i.test(y) && x != null\n                && typeof(y[keyComparison])', 'y != null && x != null\n                && typeof(y[keyComparison])'],
            ['                && y[keyComparison] == x[keyComparison]\n', '                && y[keyComparison] === x[keyComparison]\n'],
            ['            } else if ( isPlain && !held.get(key) ) {', "            } else if ( isPlain && typeof(x) != 'function' && !held.get(key) ) {"]
        ].forEach(function (c) {
            assert.ok(compare(build('Infinity'), build('-1', c[0], c[1]), 20000, 13034, some, KEYS, true) > 0, 'not seen: ' + c[0]);
        });
    });
    it('01.6 - collections: the same result with and without the line that skips a key already held', function () {
        var line = '                                next = n+1;\n\n                            } else if( _options[n] != null', without = '\n                            } else if( _options[n] != null';
        assert.equal(compare(build('32'), build('32', line, without), 4000, 13033, collection), 0);
    });
});

describe('02 - each list is read once, and values are looked up by a text', function () {
    var N = 5000;
    it('02.1 - CONTROL of the count', function () { assert.equal(reads(function () { [1, 2, 3].indexOf(3); new Set([1]).has(1); }), 4); });
    [['numbers', function (i) { return i; }], ['one number, repeated', function () { return 1; }], ['texts', function (i) { return 't' + i; }], ['objects', function (i) { return { b: i }; }],
        ['lists', function (i) { return [i]; }], ['numbers and objects', function (i) { return i % 2 ? i : { b: i }; }]
    ].forEach(function (c, i) {
        it('02.' + ( i + 2 ) + ' - #B1281: ' + c[0], function () {
            var source = upTo(N, c[1]), n = reads(function () { merge({}, { a: source }); });
            assert.ok(n <= 10 * N, 'read ' + n + ' times for ' + N + ' elements');
        });
    });
    it('02.8 - #B1284: a collection whose first key equals no other', function () {
        var source = [{ id: {} }].concat(upTo(N, function (i) { return { id: i }; })), n = reads(function () { merge({}, { a: source }); });
        assert.ok(n <= 10 * N, 'read ' + n + ' times for ' + N + ' elements');
    });
    it('02.9 - #B1281: whatever reads them, the elements of a long target and of a long source are read a few times each', function () {
        [[1500, 1500], [1500, 1], [1, 1500]].forEach(function (size) {
            var n = elementsRead(function (wrap) { merge(wrap(upTo(size[0], function (i) { return 't' + i; })), wrap(upTo(size[1], function (i) { return i; }))); });
            assert.ok(n >= size[0], 'CONTROL: the count sees the reads');
            assert.ok(n <= 20 * ( size[0] + size[1] ), 'read ' + n + ' elements for ' + size.join(' and '));
        });
    });
    it('02.10 - #B1281: no number, and no text that reads as one, is a key of a Map or of a Set', function () {
        var bare = function (k) { return typeof(k) == 'number' || typeof(k) == 'string' && /^\d+$/.test(k); }, number = function (i) { return 7 * i; }, text = function (i) { return String(i); };
        assert.equal(keysGiven(function () { new Set().has(7); new Map().get('7'); }).filter(bare).length, 2, 'CONTROL');
        [upTo(50, number), upTo(50, text), upTo(50, function (i) { return { id: number(i) }; }), upTo(50, function (i) { return { id: text(i) }; }),
            [{ id: {} }].concat(upTo(50, function (i) { return { id: number(i) }; }))
        ].forEach(function (source, i) {
            [false, true].forEach(function (override) {
                var given = keysGiven(function () { merge({}, { a: source }, override); merge({ a: source.slice(0, 40) }, { a: source }, override); });
                assert.ok(override || given.length > 50, 'CONTROL: values are looked up, list ' + i);
                assert.equal(given.filter(bare).length, 0, 'list ' + i + ( override ? ', override' : '' ));
            });
        });
    });
});

describe('03 - what a long list gives', function () {
    var forty = upTo(40, function (i) { return i; });
    it('03.1 - CONTROL: the target first, then what it lacks', function () {
        assert.deepEqual(merge(forty.slice(), [39, 40, 'a', 'a', null, null]), forty.concat([40, 'a', null]));
        assert.deepEqual(merge({ k: ['z'] }, { k: forty }).k, ['z'].concat(forty));
    });
    it('03.2 - CONTROL: a number that the source repeats is topped up, and a second merge adds nothing', function () {
        var once = merge(forty.slice(), [25, 25, 25]);
        assert.deepEqual(once, forty.concat([25, 25]));
        assert.deepEqual(merge(once.slice(), [25, 25, 25]), once);
    });
    it('03.3 - CONTROL: `true` as the last argument takes the source', function () {
        assert.deepEqual(merge({ k: forty.slice() }, { k: [1, 1] }, true).k, [1, 1]);
    });
    it('03.4 - CONTROL: a list of objects keeps the objects of the source, in order', function () {
        var source = upTo(40, function (i) { return { b: i }; }), out = merge({}, { k: source }).k;
        assert.equal(out.length, 40);
        out.forEach(function (o, i) { assert.strictEqual(o, source[i]); });
    });
});

describe('04 - the browser bundle', function () {
    it('04.1 - carries the path of the long lists', function () {
        var js = fs.readFileSync(DIST, 'utf8');
        assert.equal(js.split(LIMIT).length - 1, 1);
        assert.equal(js.split('newTarget = mergeLongArrays(options, target, keyComparison);').length - 1, 1);
    });
});
