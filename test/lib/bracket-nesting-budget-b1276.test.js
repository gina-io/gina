/**
 * #B1276 — a far list index in a field name must not build a list of that length.
 *
 * `a[9999999]=1` built a list of 10,000,000 slots with one in use. Whatever walks a list by
 * its length paid for every slot, and the PUT branch of core/server.js merges the parsed body
 * before routing. A document may now leave at most 1,000 list slots empty: past that, an index
 * is a key and its level an object, the shape a level that mixes indexes and names has (#B596).
 *
 * The helper is the shipped module; the validator twin and the request-data function of
 * core/server.js are lifted from their source text and run. Nothing boots.
 *
 * Arms named CONTROL are green before the fix too.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var path   = require('path');
var FW     = require('../fw');

var DATA_SRC      = path.join(FW, 'helpers', 'data', 'src', 'main.js');
var VALIDATOR_SRC = path.join(FW, 'core', 'plugins', 'lib', 'validator', 'src', 'main.js');
var SERVER_SRC    = path.join(FW, 'core', 'server.js');
var DIST_DIR      = path.join(FW, 'core', 'asset', 'plugin', 'dist', 'vendor', 'gina', 'js');

require(path.resolve(DATA_SRC))();                          // installs the implicit globals
require(path.join(FW, '..', '..', 'utils', 'prototypes'));  // `count()`, read by the request-data function
var parse  = global.formatDataFromString;
var nest   = global.nestBracketNotationKey;
var merge  = require(path.join(FW, 'lib', 'merge'));

var dataSrc   = fs.readFileSync(DATA_SRC, 'utf8');
var mainSrc   = fs.readFileSync(VALIDATOR_SRC, 'utf8');
var serverSrc = fs.readFileSync(SERVER_SRC, 'utf8');

/** The text between two needles, the start one included; both must be found, the start one once. */
function lift(src, start, end, keepEnd) {
    var s = src.indexOf(start), e = src.indexOf(end, s);
    assert.ok(s > -1 && e > s, 'not isolatable: ' + start);
    assert.equal(src.indexOf(start, s + 1), -1, 'found twice: ' + start);
    return src.slice(s, e + (keepEnd ? end.length : 0));
}

// the validator twin — same anchors as the #B92, #B591 and #B596 tests
var twin = new Function(lift(mainSrc, 'var nestBracketNotationKey = function', '/**\n     * send') + '\nreturn nestBracketNotationKey;')();

/** `item[0][id]` -> ['item','0','id'], as every call site does. */
function split(name) { return name.replace(/\]/g, '').split(/\[/g); }

/** Nests `[name, value]` pairs with one budget for all of them, or with none passed. */
function nestPairs(fn, pairs, budget) {
    // a list value is assigned as it is and then written into: each run gets its own
    return pairs.reduce(function (acc, p) { return fn(acc, split(p[0]), 0, ( Array.isArray(p[1]) ) ? p[1].slice() : p[1], budget); }, {});
}

/** The empty list slots of a whole tree. */
function holes(x) {
    if ( x === null || typeof(x) != 'object' ) return 0;
    var n = ( Array.isArray(x) ) ? x.length - Object.keys(x).filter(function (k) { return /^\d+$/.test(k); }).length : 0;
    Object.keys(x).forEach(function (k) { n += holes(x[k]); });
    return n;
}

/** `n` pairs joined by `&`. */
function body(n, f) { var a = []; for (var i = 0; i < n; ++i) a.push(f(i)); return a.join('&'); }


describe('01 - CONTROL: the documented shapes are unchanged', function () {

    it('01.1 - CONTROL: indexes build a list, in any order', function () {
        assert.deepEqual(parse('b[0]=x&b[1]=y'), { b: ['x', 'y'] });
        assert.deepEqual(parse('a[3]=d&a[2]=c&a[1]=b&a[0]=a'), { a: ['a', 'b', 'c', 'd'] });
    });

    it('01.2 - CONTROL: a small gap stays a gap', function () {
        var a = parse('a[1]=b&a[3]=c').a;
        assert.ok(Array.isArray(a));
        assert.equal(a.length, 4);
        assert.deepEqual(Object.keys(a), ['1', '3']);
        assert.ok(JSON.stringify(parse('design[1][id]=s')).indexOf('{"design":[null,') === 0);
    });

    it('01.3 - CONTROL: a list of 5,000 rows stays a list', function () {
        var a = parse(body(5000, function (i) { return 'a[' + i + '][id]=v' + i; })).a;
        assert.ok(Array.isArray(a));
        assert.equal(a.length, 5000);
        assert.deepEqual(a[4999], { id: 'v4999' });
    });

    it('01.4 - CONTROL: 1,000 rows sent highest index first stay a list', function () {
        var a = parse(body(1000, function (i) { return 'a[' + (999 - i) + ']=v'; })).a;
        assert.ok(Array.isArray(a));
        assert.equal(a.length, 1000);
        assert.equal(holes(a), 0);
    });

    it('01.5 - CONTROL: a level that mixes indexes and names is an object', function () {
        assert.deepEqual(parse('a[0]=x&a[b]=y'), { a: { 0: 'x', b: 'y' } });
        assert.deepEqual(parse('a[b]=y&a[0]=x'), { a: { 0: 'x', b: 'y' } });
    });

    it('01.6 - CONTROL: a list given as a JSON value takes the next index', function () {
        assert.deepEqual(parse('a=[1,2]&a[2]=x'), { a: [1, 2, 'x'] });
        assert.deepEqual(parse('a=[null]&a[0][b]=1'), { a: [{ b: '1' }] });
    });
});


describe('02 - an index past the budget is a key', function () {

    it('02.1 - #B1276: 1,000 is a list index, 1,001 is a key', function () {
        assert.ok(Array.isArray(parse('a[1000]=1').a));
        assert.deepEqual(parse('a[1001]=1'), { a: { 1001: '1' } });
    });

    it('02.2 - #B1276: a far index gives an object, at every depth', function () {
        assert.deepEqual(parse('a[9999999]=1'), { a: { 9999999: '1' } });
        assert.deepEqual(parse('a[9999999][b]=1'), { a: { 9999999: { b: '1' } } });
        assert.deepEqual(parse('a[b][9999999]=1'), { a: { b: { 9999999: '1' } } });
        assert.deepEqual(parse('a[0][9999999]=1'), { a: [{ 9999999: '1' }] });
    });

    it('02.3 - #B1276: a far index reaching a list makes it an object, and nothing is lost', function () {
        assert.deepEqual(parse('a[0]=x&a[1]=y&a[5000]=z'), { a: { 0: 'x', 1: 'y', 5000: 'z' } });
        assert.deepEqual(parse('a[5000]=z&a[0]=x'), { a: { 0: 'x', 5000: 'z' } });
        assert.deepEqual(parse('a[0][id]=x&a[5000][id]=z'), { a: { 0: { id: 'x' }, 5000: { id: 'z' } } });
    });

    it('02.4 - #B1276: a leading zero makes a name', function () {
        assert.deepEqual(parse('a[01]=1'), { a: { '01': '1' } });
        assert.deepEqual(parse('a[0]=x&a[01]=y'), { a: { 0: 'x', '01': 'y' } });
    });

    it('02.5 - #B1276: an index above the largest list length is a key, and is not wrapped', function () {
        assert.deepEqual(parse('a[4294967295]=1'), { a: { 4294967295: '1' } });
        assert.deepEqual(parse('a[99999999999]=1'), { a: { 99999999999: '1' } });
        assert.deepEqual(parse('a[99999999999999999999]=1'), { a: { '99999999999999999999': '1' } });
    });

    it('02.6 - #B1276: a string or null slot is replaced by an object when the index is refused', function () {
        assert.deepEqual(parse('a=x&a[5000]=1'), { a: { 5000: '1' } });
        assert.deepEqual(parse('a={"b":null}&a[b][5000]=1'), { a: { b: { 5000: '1' } } });
    });

    it('02.7 - #B1276: a list longer than 1,000 rows sent highest index first is an object, whole', function () {
        var a = parse(body(1500, function (i) { return 'a[' + (1499 - i) + ']=v' + (1499 - i); })).a;
        assert.equal(Array.isArray(a), false);
        assert.equal(Object.keys(a).length, 1500);
        assert.equal(a[1499], 'v1499');
    });
});


describe('03 - the budget belongs to the document', function () {

    it('03.1 - #B1276: 3,000 lists cannot each leave 900 slots empty', function () {
        var o = parse(body(3000, function (i) { return 'l' + i + '[900]=x'; }));
        assert.equal(Object.keys(o).length, 3000);
        assert.ok(holes(o) <= 1000, holes(o) + ' empty slots');
        assert.ok(Array.isArray(o.l0) && !Array.isArray(o.l1));
    });

    it('03.2 - CONTROL: a slot filled later is given back', function () {
        var o = parse(body(400, function (i) { return 'l' + i + '[2]=c&l' + i + '[1]=b&l' + i + '[0]=a'; }) + '&m[1000]=x');
        assert.deepEqual(o.l399, ['a', 'b', 'c']);
        assert.ok(Array.isArray(o.m), 'the whole budget is available again');
    });

    it('03.3 - #B1276: writing one filled slot twice gives nothing back', function () {
        var o = parse('a[1000]=x&a[1000]=y&a[1000]=z&b[1]=x');
        assert.equal(o.a.length, 1001);
        assert.deepEqual(o.b, { 1: 'x' });
    });

    it('03.4 - #B1276: a JSON document and the elements of a JSON list share one budget', function () {
        assert.deepEqual(parse('{"a[9999999]":1}'), { a: { 9999999: 1 } });
        var o = parse(JSON.stringify([{ 'a[900]': 1 }, { 'a[900]': 1 }]));
        assert.ok(Array.isArray(o[0].a));
        assert.deepEqual(o[1].a, { 900: 1 });
        // the shape a GET query and a declarative browser form arrive in: one object, several keys
        o = parse({ 'a[900]': 1, 'b[900]': 1 });
        assert.ok(Array.isArray(o.a));
        assert.deepEqual(o.b, { 900: 1 });
    });

    it('03.7 - #B1276: the slots of a list that is replaced or converted are not given back', function () {
        assert.deepEqual(parse('a[900]=x&a=plain&c[500]=z').c, { 500: 'z' });
        assert.deepEqual(parse('a[900]=x&a[b]=y&c[500]=z').c, { 500: 'z' });
    });

    it('03.8 - #B1276: a budget that is not a number falls back to 1,000', function () {
        [{}, { n: NaN }, { n: '' + 'x' }, null].forEach(function (b) { assert.deepEqual(nest({}, ['a', '1001'], 0, 'x', b), { a: { 1001: 'x' } }); });
    });

    it('03.5 - CONTROL: two documents do not share one budget', function () {
        assert.ok(Array.isArray(parse('a[1000]=1').a));
        assert.ok(Array.isArray(parse('a[1000]=1').a));
    });

    it('03.6 - #B1276: a direct call without a budget has one of its own', function () {
        assert.deepEqual(nest({}, ['a', '1001'], 0, 'x'), { a: { 1001: 'x' } });
        assert.ok(Array.isArray(nest({}, ['a', '1000'], 0, 'x').a));
    });
});


describe('04 - the validator twin nests like the helper', function () {

    var BATTERY = [['a[1]', 'b'], ['a[3]', 'c'], ['b[1001]', '1'], ['c[01]', '1'], ['d[5]', '1'], ['d[x]', '2'], ['e[900]', '1'], ['f[900]', '1'],
        ['g[2]', 'c'], ['g[1]', 'b'], ['g[0]', 'a'], ['h[0][9999999]', '1'], ['i[4294967295]', '1'], ['j[0]', 'x'], ['j[5000]', 'y'], ['k[0][id]', 'a']];

    it('04.1 - #B1276: with one budget, and with none passed', function () {
        assert.deepEqual(nestPairs(twin, BATTERY, { n: 1000 }), nestPairs(nest, BATTERY, { n: 1000 }));
        assert.deepEqual(nestPairs(twin, BATTERY), nestPairs(nest, BATTERY));
        assert.deepEqual(nestPairs(twin, BATTERY, { n: 1000 }).i, { 4294967295: '1' });
    });

    it('04.2 - #B1276: 400 random documents: same tree, same budget left, never above 1,000 empty slots', function () {
        var seed = 1276;
        function rnd(n) { seed = (seed + 0x6D2B79F5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; }
        var segs = ['0', '1', '2', '7', '40', '300', '999', '1000', '1001', '70000', '01', 'x', ''];
        for (var d = 0; d < 400; ++d) {
            var pairs = [];
            for (var p = 0, pn = 1 + rnd(12); p < pn; ++p) {
                var name = 'r' + rnd(3);
                for (var s = 0, sn = 1 + rnd(3); s < sn; ++s) name += '[' + segs[rnd(segs.length)] + ']';
                // now and then a list given as a value, and a plain name that replaces what was built
                pairs.push([( rnd(8) ) ? name : 'r' + rnd(3), ( rnd(5) ) ? 'v' + p : ['x', 'y']]);
            }
            var b1 = { n: 1000 }, b2 = { n: 1000 }, t1 = nestPairs(nest, pairs, b1), t2 = nestPairs(twin, pairs, b2);
            assert.deepEqual(t2, t1, JSON.stringify(pairs));
            assert.equal(b2.n, b1.n);
            assert.ok(b1.n >= 0 && b1.n <= 1000, 'budget ' + b1.n + ' after ' + JSON.stringify(pairs));
            assert.ok(holes(t1) <= 1000, holes(t1) + ' empty slots after ' + JSON.stringify(pairs));
        }
    });

    it('04.3 - #B1276: the block is the same text in both copies', function () {
        var a = lift(dataSrc, '        // #B1276 — a far index must not build', '        for (let i=0', false);
        var b = lift(mainSrc, '        // #B1276 — a far index must not build', '        for (let i = 0', false);
        assert.equal(a, b);
    });
});


describe('05 - the callers that walk a document pass one budget', function () {

    // the request-data function runs on every request, before routing
    var free = { merge: merge, throwError: function (r, code, msg) { throw new Error(code + ' ' + msg); }, handle: function () {}, self: {} };
    var text = [
        lift(serverSrc, 'function ownCount(container) {', '\n}\n', true),
        lift(serverSrc, 'function copyOwnQueryKeys(query) {', '\n}\n', true),
        lift(serverSrc, 'function escapeLogControlChars(value) {', '\n}\n', true),
        lift(serverSrc, 'var processRequestData = function(request, response, next) {', '\n    /**\n     * Looks up the MIME type'),
        'return processRequestData;'
    ].join('\n');

    /** Runs one request through it; returns the method slot the action would read. */
    function drive(method, raw, query) {
        var handed = 0, names = Object.keys(free).concat('loadBundleConfiguration');
        var run = Function.apply(null, names.concat(text)).apply(null, names.map(function (n) { return free[n] || function () { ++handed; }; }));
        var req = { method: method, url: '/any', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: raw, query: query || {} };
        run(req, { headersSent: false, setHeader: function () {}, getHeader: function () {} }, function () {});
        assert.equal(handed, 1, 'the hand-off to routing was not reached');
        return req[method.toLowerCase()];
    }

    it('05.1 - CONTROL: a plain PUT body reaches the action', function () {
        assert.deepEqual(drive('PUT', 'a=1&b[0]=x&b[1]=y'), { a: '1', b: ['x', 'y'] });
    });

    it('05.2 - #B1276: a PUT with a far index hands over an object', function () {
        assert.deepEqual(drive('PUT', 'a[99999]=1'), { a: { 99999: '1' } });
        assert.deepEqual(drive('PUT', 'a[b][2999]=1'), { a: { b: { 2999: '1' } } });
        assert.deepEqual(drive('PUT', 'a[99999][b]=1'), { a: { 99999: { b: '1' } } });
    });

    it('05.3 - #B1276: POST and PATCH too', function () {
        assert.deepEqual(drive('POST', 'a[99999]=1'), { a: { 99999: '1' } });
        assert.deepEqual(drive('PATCH', 'a[99999]=1'), { a: { 99999: '1' } });
    });

    it('05.6 - #B1276: the query of a GET and of a HEAD, one budget for all its keys', function () {
        ['GET', 'HEAD'].forEach(function (method) {
            var got = drive(method, undefined, { 'a[99999]': '1', 'b[900]': '1', 'c[900]': '1' });
            assert.deepEqual(got.a, { 99999: '1' });
            assert.ok(Array.isArray(got.b), method);
            assert.deepEqual(got.c, { 900: '1' });
        });
    });

    it('05.4 - #B1276: the multipart field capture makes one budget per request, outside the field listener', function () {
        var decl = serverSrc.indexOf('var multipartBudget = { n: 1000 };'), listener = serverSrc.indexOf("busboy.on('field'", decl);
        assert.ok(decl > -1 && listener > decl);
        assert.equal(serverSrc.split('multipartBudget').length - 1, 2);
        assert.ok(serverSrc.indexOf(', 0, value, multipartBudget);', listener) > -1);
    });

    it('05.5 - #B1276: send(FormData) makes one budget per call, outside the entries loop', function () {
        var decl = mainSrc.search(/var nestBudget\s*= \{ n: 1000 \};/), loop = mainSrc.indexOf('for (var [key, value] of data.entries() ) {', decl);
        assert.ok(decl > -1 && loop > decl);
        assert.equal(mainSrc.split('nestBudget').length - 1, 2);
        assert.ok(mainSrc.indexOf(', 0, value, nestBudget);', loop) > -1);
    });
});


describe('06 - the built bundles carry the rule (dist pins, red until the rebuild)', function () {

    function count(s, needle) { return s.split(needle).length - 1; }

    it('06.1 - #B1276: gina.js carries the block twice (the data helper and the twin)', function () {
        var js = fs.readFileSync(path.join(DIST_DIR, 'gina.js'), 'utf8');
        assert.equal(count(js, 'budget.n -= slot - obj.length;'), 2);
        assert.equal(count(js, 'nestBudget'), 2);
    });

    it('06.2 - #B1276: gina.min.js carries the index test twice', function () {
        var min = fs.readFileSync(path.join(DIST_DIR, 'gina.min.js'), 'utf8').replace(/\n/g, '');
        assert.equal(count(min, '/^(0|[1-9]\\d{0,14})$/'), 2);
    });
});
