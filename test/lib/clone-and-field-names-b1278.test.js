'use strict';
/**
 * #B1278 + #B1285 — reserved names in the fields that the server form validator receives.
 *
 * #B1278: JSON.clone read the class of an object through its `constructor` property. A plain object with an own
 * field of that name was taken for a class instance and returned as it is, not copied. The validator builds its field
 * objects and its values from two clones of the same data: when both are one object, writing a value replaces the
 * field and its errors.
 * #B1285: the validator matches bracket-named and nested fields to their rules through dotted aliases, then writes each
 * outcome back along the field's path. The path was followed through inherited members too.
 *
 * Fix: the class is the function that the prototype names, any other value under `constructor` is data; an own
 * `__proto__` key is not copied, is not a field and is not a path segment; the path is followed through own properties
 * only. With a rules object nothing else changes for a field named `constructor` or `prototype`; by hand, a field named
 * `constructor` is checked like any other.
 *
 *   §01 JSON.clone, server and browser copies
 *   §02 the validator, by hand and with a rules object
 *   §03 a field's path is followed through the data's own fields
 *   §04 a route DTO
 *   §05 lib/merge foresees what the clone will hold
 *   §06 source and bundle pins
 *
 * Arms named CONTROL are green before the fix as well. After each arm, no shared object may hold a key of this file.
 */
var { describe, it, afterEach } = require('node:test');
var assert = require('node:assert/strict');
var path   = require('path');
var fs     = require('fs');
var vm     = require('vm');

var FW    = require('../fw');
var strip = require('../strip-comments');

process.env.NODE_ENV_IS_DEV = process.env.NODE_ENV_IS_DEV || 'false';
process.setMaxListeners(0);
require(path.join(FW, '../../utils/prototypes'));
require(path.join(FW, 'helpers'));
/* global getContext, setContext */
if (typeof getContext('gina') === 'undefined') { setContext('gina', { forms: null }); }
setContext('bundle', 'b1278bundle');

var SERVER_CLONE = path.join(FW, '../../utils/prototypes.json_clone.js');
var POLYFILL     = path.join(FW, 'core/asset/plugin/src/vendor/gina/utils/polyfill.js');
var MAIN         = path.join(FW, 'core/plugins/lib/validator/src/main.js');
var PIPE         = path.join(FW, 'lib/dto-pipe/src/main.js');
var MERGE        = path.join(FW, 'lib/merge/src/main.js');
var DIST         = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js');

var serverClone = require(SERVER_CLONE);
var merge       = require(path.join(FW, 'lib/merge'));
var Validator   = require(MAIN);
var pipe        = require(PIPE);
var dto         = require(path.join(FW, 'lib/dto/src/main.js'));

/** The browser copy, installed in a realm of its own; values travel as JSON text so that they belong to that realm. */
var realm = vm.createContext({});
vm.runInContext(fs.readFileSync(POLYFILL, 'utf8'), realm, { filename: 'polyfill.js' });
function inRealm(expression) { return vm.runInContext(expression, realm); }

function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function active(src) { return strip.lines(src); }

/** The objects that every request of a process shares, and the functions they hold. */
var SHARED = [];
[['Object', Object], ['Function', Function], ['Array', Array], ['String', String], ['Number', Number], ['Boolean', Boolean]].forEach(function (c) {
    SHARED.push(c, [c[0] + '.prototype', c[1].prototype]);
});
SHARED.slice().forEach(function (s) {
    Object.getOwnPropertyNames(s[1]).forEach(function (k) {
        var d = Object.getOwnPropertyDescriptor(s[1], k);
        if (d && typeof d.value == 'function') { SHARED.push([s[0] + '.' + k, d.value]); }
    });
});
/** Removes every `b1278*` key from the shared objects, so that one failing arm cannot disturb the next, and names them. */
function sweep() {
    var added = [];
    SHARED.forEach(function (s) {
        Object.getOwnPropertyNames(s[1]).forEach(function (k) { if (k.indexOf('b1278') === 0) { delete s[1][k]; added.push(s[0] + '.' + k); } });
    });
    return added;
}
afterEach(function () { assert.deepEqual(sweep(), [], 'a shared object gained a key'); });

describe('01 - JSON.clone copies a plain object that has a field named `constructor`', function () {
    ['"x"', 'null', '{}', '[1]', '"function Object() { [native code] }"'].forEach(function (value, n) {
        it('01.' + (n + 1) + ' - #B1278: `constructor` = ' + value + ', at the top, nested and in a list, both copies', function () {
            var text = '{"constructor":' + value + ',"a":{"constructor":' + value + ',"b":{"c":1}},"l":[{"constructor":' + value + ',"d":1}]}';
            var s = JSON.parse(text), c = serverClone(s);
            assert.notStrictEqual(c, s); assert.notStrictEqual(c.a, s.a); assert.notStrictEqual(c.a.b, s.a.b); assert.notStrictEqual(c.l[0], s.l[0]);
            assert.equal(JSON.stringify(c), text, 'the field is kept as data');
            assert.equal(inRealm('(function () { var s = ' + text + ', c = JSON.clone(s); return [c === s, c.a === s.a, c.a.b === s.a.b, c.l[0] === s.l[0]].join() + " " + JSON.stringify(c); })()'), 'false,false,false,false ' + text);
        });
    });

    it('01.6 - #B1278: an own `__proto__` key is not copied, and the copy keeps its ordinary prototype', function () {
        ['{"zz":1}', 'null', '"t"'].forEach(function (v) {
            var c = serverClone(JSON.parse('{"a":1,"__proto__":' + v + '}'));
            assert.deepEqual(Object.getOwnPropertyNames(c), ['a']);
            assert.strictEqual(Object.getPrototypeOf(c), Object.prototype, 'server, value ' + v);
            assert.equal(inRealm('(function () { var c = JSON.clone(JSON.parse(\'{"a":1,"__proto__":' + v + '}\')); return Object.keys(c).join() + "|" + (Object.getPrototypeOf(c) === Object.prototype); })()'), 'a|true', 'browser, value ' + v);
        });
    });

    it('01.7 - CONTROL: a class instance, a Date, a RegExp, a Buffer, an Error and an object without a prototype come back as they are', function () {
        function Svc() { this.k = { v: 1 }; }
        // an instance whose class inherits another one without naming itself: `constructor` is the parent's
        function Child() { this.c = 1; } Child.prototype = Object.create(Svc.prototype);
        [new Svc(), new Child(), new Date(0), /x/g, Buffer.from('ab'), new Error('e'), new Map([[1, 2]]), Object.create(null), Object.create(Object.create(null))].forEach(function (v) {
            assert.strictEqual(serverClone(v), v);
            assert.strictEqual(serverClone({ v: v }).v, v);
        });
        assert.equal(inRealm('(function () { function Svc() {} var a = [new Svc(), new Date(0), /x/g, Object.create(null)]; return a.every(function (v) { return JSON.clone(v) === v; }); })()'), true);
    });

    it('01.8 - CONTROL: a plain document is a deep, equal, independent copy, and an array stays an array', function () {
        var s = { a: { b: [1, { c: 2 }] }, prototype: { p: 1 }, toString: 'x', n: null }, c = serverClone(s);
        assert.deepEqual(c, s); c.a.b[1].c = 3; assert.equal(s.a.b[1].c, 2); assert.ok(Array.isArray(c.a.b));
        var text = '{"a":{"b":[1,{"c":2}]},"prototype":{"p":1},"n":null}';
        assert.equal(inRealm('(function () { var s = ' + text + ', c = JSON.clone(s); return [c.a === s.a, c.a.b === s.a.b, c.a.b[1] === s.a.b[1], Array.isArray(c.a.b)].join() + " " + JSON.stringify(c); })()'), 'false,false,false,true ' + text);
    });

    it('01.9 - #B1278: a function in a field named `constructor` does not make the object an instance of it', function () {
        var fn = function () {}, s = { constructor: fn, a: { b: 1 } }, c = serverClone(s);
        assert.notStrictEqual(c, s); assert.notStrictEqual(c.a, s.a); assert.strictEqual(c.constructor, fn);
        assert.equal(inRealm('(function () { var f = function () {}, s = { constructor: f, a: { b: 1 } }, c = JSON.clone(s); return [c === s, c.a === s.a, c.constructor === f].join(); })()'), 'false,false,true');
    });

    // Object.assign() gives its target the prototype that an own `__proto__` key of the source holds
    ['{"constructor":"x","adm":1}', '{"constructor":null}', '{"constructor":{}}', '[]'].forEach(function (proto, n) {
        it('01.' + (n + 10) + ' - #B1278: the prototype itself was filled from data, ' + proto + ': the copy is a plain object with the own keys', function () {
            var text = '{"__proto__":' + proto + ',"e":{"k":1}}', s = Object.assign({}, JSON.parse(text)), c = serverClone(s);
            assert.notStrictEqual(Object.getPrototypeOf(s), Object.prototype, 'premise: the source has the prototype of the data');
            assert.notStrictEqual(c, s); assert.notStrictEqual(c.e, s.e); assert.strictEqual(Object.getPrototypeOf(c), Object.prototype);
            assert.equal(JSON.stringify(c), '{"e":{"k":1}}'); assert.equal(c.adm, undefined);
            assert.equal(inRealm('(function () { var s = Object.assign({}, JSON.parse(\'' + text + '\')), c = JSON.clone(s); return [c === s, c.e === s.e, Object.getPrototypeOf(c) === Object.prototype].join() + " " + JSON.stringify(c); })()'), 'false,false,true {"e":{"k":1}}');
        });
    });

    it('01.14 - CONTROL: a copy is never the shared `Object.prototype`, at the top or nested', function () {
        var c = serverClone(({})['__proto__']), d = serverClone({ p: Object.prototype });
        assert.notStrictEqual(c, Object.prototype); assert.notStrictEqual(d.p, Object.prototype);
        assert.equal(inRealm('JSON.clone(Object.prototype) === Object.prototype || JSON.clone({ p: Object.prototype }).p === Object.prototype'), false);
    });

    it('01.15 - #B1278: an object that refers to itself cannot be copied, with a field named `constructor` or without', function () {
        ['konstructor', 'constructor'].forEach(function (name) {
            var s = { a: {} }; s.a[name] = 'x'; s.a.self = s.a;
            assert.throws(function () { serverClone(s); }, RangeError, name);
        });
    });
});

describe('02 - the validator refuses a bad value whatever the other fields are named', function () {
    var EXTRA = ['"constructor":"x"', '"constructor":null', '"constructor":{}', '"__proto__":null', '"__proto__":{"b1278a":1}', '"konstructor":"x"'];
    EXTRA.forEach(function (extra, n) {
        var label = /konstructor/.test(extra) ? 'CONTROL' : /b1278a/.test(extra) ? '#B1285' : '#B1278';
        it('02.' + (n + 1) + ' - ' + label + ': with ' + extra + ', by hand and with two rules a field', function () {
            var body = '{"mail' + n + '":"nope","age' + n + '":"x",' + extra + '}', h = Validator(undefined, JSON.parse(body), 'f');
            h['mail' + n].isRequired().isEmail(); h['age' + n].isRequired().isInteger();
            assert.equal(h.isValid(), false, 'by hand'); assert.deepEqual(Object.keys(h.getErrors()).sort(), ['age' + n, 'mail' + n]);
            var chain = Validator(undefined, JSON.parse(body), 'f'); chain['mail' + n].isRequired().isString(0, 128).isEmail();
            assert.equal(chain.isValid(), false, 'a chain with two rules that write the value');
            var rules = {}; rules['mail' + n] = { isRequired: true, isEmail: true }; rules['age' + n] = { isRequired: true, isInteger: true };
            var r = Validator(rules, JSON.parse(body), 'f');
            assert.equal(r.isValid(), false, 'with a rules object'); assert.deepEqual(Object.keys(r.error).sort(), ['age' + n, 'mail' + n]);
        });
    });

    // one rule: the outcome is written once, then the field leaves the map of the pass
    EXTRA.forEach(function (extra, n) {
        it('02.' + (n + 10) + ' - ' + ( /konstructor/.test(extra) ? 'CONTROL' : /b1278a/.test(extra) ? '#B1285' : '#B1278' ) + ': with ' + extra + ', ONE rule a field', function () {
            [['isInList', ['user'], 'admin', 'user'], ['isEmail', true, 'nope', 'a@b.co'], ['isInteger', true, 'x', 4], ['isRequired', true, '', 'v']].forEach(function (c, i) {
                var f = 'one' + n + i, rules = {}, good = {}; rules[f] = {}; rules[f][c[0]] = c[1]; good[f] = JSON.parse(JSON.stringify(rules[f]));
                var r = Validator(rules, JSON.parse('{"' + f + '":' + JSON.stringify(c[2]) + ',' + extra + '}'), 'f');
                assert.equal(r.isValid(), false, c[0]); assert.deepEqual(Object.keys(r.error), [f], c[0]);
                var g = Validator(good, JSON.parse('{"' + f + '":' + JSON.stringify(c[3]) + ',' + extra + '}'), 'f');
                assert.equal(g.isValid(), true, c[0] + ', a good value'); assert.equal(g.data[f], c[3], c[0] + ', the value is delivered');
            });
        });
    });

    it('02.7 - #B1278: a field named `constructor` is checked by hand like any other, and delivered', function () {
        var h = Validator(undefined, JSON.parse('{"m27":"a@b.co","constructor":"zz"}'), 'f'); h.constructor.isInteger();
        assert.equal(h.isValid(), false); assert.deepEqual(Object.keys(h.getErrors()), ['constructor']);
        var k = Validator(undefined, JSON.parse('{"m27":"a@b.co","constructor":"zz","prototype":"yy"}'), 'f'); k.m27.isRequired().isEmail();
        assert.equal(k.isValid(), true); assert.equal(JSON.stringify(k.toData()), '{"m27":"a@b.co","constructor":"zz","prototype":"yy"}');
    });

    it('02.8 - CONTROL: a rule on a field named `prototype`, flat or nested, is applied', function () {
        assert.equal(Validator({ 'prototype': { isInteger: true } }, JSON.parse('{"m28":1,"prototype":"zz"}'), 'f').isValid(), false);
        var r = Validator({ 'job28[prototype]': { isInteger: true } }, JSON.parse('{"job28":{"prototype":"zz"}}'), 'f');
        assert.equal(r.isValid(), false); assert.deepEqual(Object.keys(r.error), ['job28[prototype]']);
        ['prototype', 'constructor'].forEach(function (name) {
            var f = 'flat28[' + name + ']', rules = {}, data = {}; rules[f] = { isInteger: true }; data[f] = 'zz';
            var b = Validator(rules, data, 'f'); assert.equal(b.isValid(), false, f); assert.deepEqual(Object.keys(b.error), [f]);
        });
    });

    it('02.9 - CONTROL: nested data named `constructor` or `prototype` is kept in the result', function () {
        var r = Validator({ m29: { isEmail: true } }, JSON.parse('{"m29":"a@b.co","o":{"constructor":"x","prototype":"y","k":1}}'), 'f');
        assert.equal(JSON.stringify(r.data.o), '{"constructor":"x","prototype":"y","k":1}');
    });
});

describe('03 - the path of a field is followed through the own fields of the data', function () {
    var SHAPES = [
        '"__proto__":{"b1278b":1}', '"__proto__[b1278b]":1', '"constructor[prototype][b1278b]":1', '"constructor":{"prototype":{"b1278b":1}}',
        '"a":{"__proto__":{"b1278b":1}}', '"a":{},"a[__proto__][b1278b]":1', '"a":{"b":{"__proto__":{"b1278b":1}}}', '"a":{"constructor":{"prototype":{"b1278b":1}}}'
    ];
    [['valid', 'a@b.co'], ['refused', 'nope']].forEach(function (kind) {
        SHAPES.forEach(function (shape, n) {
            it('03.' + kind[0] + '.' + (n + 1) + ' - ' + ( n == 7 ? 'CONTROL' : n == 3 ? '#B1278' : '#B1285' ) + ': ' + shape, function () {
                var f = 'm3' + n + kind[0], rules = {}; rules[f] = { isRequired: true, isEmail: true };
                var r = Validator(rules, JSON.parse('{"' + f + '":"' + kind[1] + '",' + shape + '}'), 'f');
                assert.deepEqual(sweep(), [], 'a shared object gained a key');
                assert.equal(r.isValid(), kind[0] == 'valid');
                if (n == 7) { assert.equal(r.data.a.constructor.prototype.b1278b, 1, 'nested data is kept'); }
            });
        });
    });

    it('03.9 - #B1285: an excluded field whose path meets an inherited member deletes nothing there', function () {
        Object.defineProperty(Object.prototype, 'b1278c', { value: 1, enumerable: false, configurable: true, writable: true });
        try {
            Validator({ m39: { isEmail: true }, 'constructor[prototype][b1278c]': { exclude: true } }, JSON.parse('{"m39":"a@b.co","constructor[prototype][b1278c]":"x"}'), 'f');
            assert.ok(own(Object.prototype, 'b1278c'), 'the inherited member is still there'); assert.equal(Object.prototype.b1278c, 1);
        } finally { delete Object.prototype.b1278c; }
    });

    it('03.10 - CONTROL: a nested and a bracket-named field are still matched, cast and written back at their place', function () {
        var r = Validator({ m310: { isEmail: true }, 'o310[n]': { isInteger: true }, 'p310[q][n]': { isInteger: true }, 'x310[gone]': { exclude: true } },
            JSON.parse('{"m310":"a@b.co","o310":{"n":"4"},"p310[q][n]":"5","x310":{"gone":1,"stay":2}}'), 'f');
        assert.equal(r.isValid(), true); assert.deepEqual(r.data, { m310: 'a@b.co', o310: { n: 4 }, p310: { q: { n: 5 } }, x310: { stay: 2 } });
    });

    it('03.11 - #B1285: a name with a `__proto__` segment is not a field, sent flat or nested: no rule reads it, nothing of it is in the result', function () {
        ['"a311[__proto__][b1278n]":"zz"', '"a311":{"__proto__":{"b1278n":"zz"},"k":1}', '"__proto__":{"b1278n":"zz"}'].forEach(function (shape) {
            var r = Validator({ m311: { isEmail: true }, 'a311[__proto__][b1278n]': { isInteger: true }, b1278n: { isInteger: true } }, JSON.parse('{"m311":"a@b.co",' + shape + '}'), 'f');
            assert.deepEqual(sweep(), [], shape);
            assert.deepEqual(r.error, {}, shape); assert.equal(r.isValid(), true, shape); assert.equal(own(r.data, 'b1278n'), false, shape);
        });
    });

    it('03.12 - #B1285: a member that every object inherits is not replaced', function () {
        var saved = Object.getOwnPropertyDescriptor(Object.prototype, 'toLocaleString'), now = null;
        try {
            Validator({ m312: { isEmail: true } }, JSON.parse('{"m312":"a@b.co","__proto__[toLocaleString]":"b1278"}'), 'f');
            now = Object.prototype.toLocaleString;
        } finally { Object.defineProperty(Object.prototype, 'toLocaleString', saved); }
        assert.strictEqual(now, saved.value);
    });

    it('03.13 - #B1285: a path that starts at a text or a number does not reach the prototype of its class', function () {
        ['"s313":"t","s313[constructor][prototype][b1278s]":1', '"s313":4,"s313[constructor][prototype][b1278s]":1', '"s313":"t","s313[__proto__][b1278s]":1'].forEach(function (shape) {
            Validator({ m313: { isEmail: true } }, JSON.parse('{"m313":"a@b.co",' + shape + '}'), 'f');
            assert.deepEqual(sweep(), [], shape);
        });
    });
});

describe('04 - a route DTO', function () {
    dto.register('B1278', dto.object({ email: dto.string().email().required(), age: dto.integer().required() }, 'B1278'));
    dto.register('B1278one', dto.object({ role: dto.enum(['user', 'guest']), age: dto.integer() }, 'B1278one'));
    function run(text, name) {
        var body = JSON.parse(text), c = { thrown: null }, q = { method: 'POST', routing: { rule: 'r', param: { dto: name || 'B1278' } }, post: body, body: body };
        c.throwError = function (e) { c.thrown = e; return false; };
        return { go: pipe.validateRequestPayload(c, q, {}), thrown: c.thrown, req: q };
    }
    ['"__proto__":{"b1278d":1}', '"__proto__":null', '"__proto__[b1278d]":1', '"constructor":"x"', '"constructor[prototype][b1278d]":1'].forEach(function (extra, n) {
        it('04.' + (n + 1) + ' - ' + ( n == 1 ? 'CONTROL' : n == 3 ? '#B1278' : '#B1285' ) + ': a good payload passes and a bad one gets its 422, with ' + extra, function () {
            var good = run('{"email":"a@b.co","age":"4",' + extra + '}');
            assert.deepEqual(sweep(), []); assert.equal(good.go, true); assert.equal(JSON.stringify(good.req.dto), '{"email":"a@b.co","age":4}');
            assert.strictEqual(Object.getPrototypeOf(good.req.post), Object.prototype); assert.equal(own(good.req.post, 'b1278d'), false, 'the keys of `__proto__` are not fields');
            var bad = run('{"email":"nope","age":"4",' + extra + '}');
            assert.deepEqual(sweep(), []); assert.equal(bad.go, false); assert.equal(bad.thrown.status, 422); assert.deepEqual(Object.keys(bad.thrown.fields), ['email']);
        });
    });
    it('04.6 - CONTROL: an undeclared field passes through', function () {
        assert.equal(run('{"email":"a@b.co","age":"4","other":{"k":1}}').req.post.other.k, 1);
    });
    ['"constructor":"x"', '"constructor":null', '"konstructor":"x"'].forEach(function (extra, n) {
        it('04.' + (n + 7) + ' - ' + ( n == 2 ? 'CONTROL' : '#B1278' ) + ': an optional field, one rule, with ' + extra + ': a bad value gets its 422, a good one is delivered', function () {
            var bad = run('{"role":"admin","age":"x",' + extra + '}', 'B1278one');
            assert.equal(bad.go, false); assert.equal(bad.thrown.status, 422); assert.deepEqual(Object.keys(bad.thrown.fields).sort(), ['age', 'role']);
            var good = run('{"role":"user","age":"4",' + extra + '}', 'B1278one');
            assert.equal(good.go, true); assert.equal(JSON.stringify(good.req.dto), '{"role":"user","age":4}');
        });
    });
});

describe('05 - lib/merge: a collection element with a field named `constructor`', function () {
    it('05.1 - #B1278: an element whose own id is undefined is judged as the clone will hold it', function () {
        // the server clone writes null for an own undefined value; the shortcut must read the same id
        var count = function (e) { return merge([{ id: 'a' }], [{ id: 'a' }, e]).length; };
        var plain = count({ id: undefined, v: 1, konstructor: 'x' });
        assert.equal(count({ id: undefined, v: 1, constructor: 'x' }), plain, 'a text');
        assert.equal(count({ id: undefined, v: 1, constructor: function () {} }), plain, 'a function');
        assert.equal(count(Object.assign({ id: undefined, v: 1 }, JSON.parse('{"__proto__":{"constructor":"x"}}'))), plain, 'on a prototype filled from data');
    });
    it('05.2 - CONTROL: union by id, target first and winning, the element copied', function () {
        var s = [{ id: 'a', v: 2 }, { id: 'b', constructor: 'x', v: 3 }], out = merge([{ id: 'a', v: 1 }], s);
        assert.equal(JSON.stringify(out), '[{"id":"a","v":1},{"id":"b","constructor":"x","v":3}]');
    });
});

describe('06 - pins', function () {
    var LINE = 'if (ctor !== Object && ctor !== Array) return source;';
    var CLASS = "if ( source === Object.prototype || ( typeof(ctor) != 'function' && typeof(ctor) != 'undefined' ) ) { ctor = Object }";
    function count(text, needle) { return text.split(needle).length - 1; }
    it('06.1 - both JSON.clone copies read the class from the prototype, with the same lines, and never from the object', function () {
        [SERVER_CLONE, POLYFILL].forEach(function (f) {
            var src = active(fs.readFileSync(f, 'utf8')); var i = src.search(/function JSONClone\(|var clone = function\(/), body = src.slice(i);
            assert.equal(count(body, LINE), 1, f); assert.equal(count(body, CLASS), 1, f); assert.equal(body.indexOf('source.constructor'), -1, f);
        });
    });
    it('06.2 - lib/merge judges an element with the same test', function () {
        var src = active(fs.readFileSync(MERGE, 'utf8')), i = src.indexOf('var collectionAddsNothing'), body = src.slice(i, src.indexOf('var ', src.indexOf('ids.has(', i)));
        assert.ok(i > -1 && /ctor !== Object && ctor !== Array/.test(body)); assert.equal(count(body, "if ( el === Object.prototype || ( typeof(ctor) != 'function' && typeof(ctor) != 'undefined' ) ) { ctor = Object }"), 1);
        assert.equal(body.indexOf('el.constructor'), -1);
    });
    it('06.3 - gina.js carries the browser copy, the merge test and the four validator guards', function () {
        var js = active(fs.readFileSync(path.join(DIST, 'gina.js'), 'utf8'));
        assert.equal(count(js, LINE), 1); assert.equal(count(js, CLASS), 1); assert.equal(count(js, "if (keys[i] === '__proto__') { i++; continue; }"), 1);
        assert.equal(count(js, 'if ( ctor !== Object && ctor !== Array ) {'), 1);
        ["if ( subKey === '__proto__' ) { continue }", "indexOf('__proto__') > -1 ) { continue }", 'hasOwnProperty.call(parent, segments[s])', "if ( field === '__proto__' ) { continue }"].forEach(function (guard) {
            assert.equal(count(js, guard), 1, guard);
        });
        assert.equal(js.indexOf('source.constructor != Object'), -1);
    });
    it('06.4 - gina.min.js no longer reads the class from the object', function () {
        var min = fs.readFileSync(path.join(DIST, 'gina.min.js'), 'utf8').replace(/\n/g, '');
        assert.equal((min.match(/([\w$]+)\.constructor!=Object&&\1\.constructor!=Array/g) || []).length, 0);
        assert.ok(/!==Object&&[\w$]+!==Array/.test(min));
    });
});
