'use strict';
/**
 * #B1288, #B1291, #B1294 — what a request's nested field names and structured values may reach.
 *
 * #B1288: the walk that nests a bracket name (`a[b]=1`) read each level through the prototype chain. A segment that
 * names an inherited member was followed into that member instead of being a key of the data.
 * #B1291: the server form validator writes each field's outcome back at its place in the data. In a list, that place
 * could be `length`, or a slot past the end.
 * #B1294: `isString` answered valid for an object or a list. `isEmail`, `isJsonWebToken` and `isBic` read a list of one
 * element as its text.
 *
 * Fix: a segment names one of the level's own keys, and only an object or a list is a level; a list is written at a slot
 * it already holds; the four rules refuse a structure. A number or a boolean still passes `isString`.
 *
 *   §01 the walk, server and browser copies
 *   §02 the walk, through the server form validator and a route DTO
 *   §03 the write back into a list
 *   §04 rules on a text
 *   §05 a declared field of a route DTO is sent under one name (#B1293, #B1296)
 *   §06 source and bundle pins
 *
 * Arms named CONTROL are green before the fix as well. The keys of the shared functions are compared around each call and
 * put back at once, so a failing arm cannot disturb the next one.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var path   = require('path');
var fs     = require('fs');

var FW    = require('../fw');
var strip = require('../strip-comments');

process.env.NODE_ENV_IS_DEV = process.env.NODE_ENV_IS_DEV || 'false';
process.setMaxListeners(0);
require(path.join(FW, '../../utils/prototypes'));
require(path.join(FW, 'helpers'));
/* global getContext, setContext, formatDataFromString */
if (typeof getContext('gina') === 'undefined') { setContext('gina', { forms: null }); }
setContext('bundle', 'b1288bundle');

var DATA = path.join(FW, 'helpers/data/src/main.js');
var MAIN = path.join(FW, 'core/plugins/lib/validator/src/main.js');
var FORM = path.join(FW, 'core/plugins/lib/validator/src/form-validator.js');
var DIST = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js');

var Validator = require(MAIN);
var pipe      = require(path.join(FW, 'lib/dto-pipe/src/main.js'));
var dto       = require(path.join(FW, 'lib/dto/src/main.js'));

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
function split(name) { return name.replace(/\]/g, '').split(/\[/g); }
/** Nests [name, value] pairs as one document. */
function nest(walk, pairs, start) {
    var o = start || {}, budget = { n: 1000 };
    pairs.forEach(function (p) { walk(o, split(p[0]), 0, p[1], budget); });
    return o;
}

/** The functions that the built-in classes hold: every request of a process shares them. */
var ownKeys = Reflect.ownKeys, describeKey = Object.getOwnPropertyDescriptor, SHARED = [];
[['Object', Object], ['Function', Function], ['Array', Array], ['String', String], ['Number', Number], ['Boolean', Boolean], ['Date', Date]].forEach(function (c) {
    [[c[0], c[1]], [c[0] + '.prototype', c[1].prototype]].forEach(function (h) {
        ownKeys(h[1]).forEach(function (k) {
            var d = describeKey(h[1], k);
            if (d && typeof(d.value) == 'function') { SHARED.push({ name: h[0] + '.' + String(k), fn: d.value, keys: ownKeys(d.value) }); }
        });
    });
});
/** Runs `fn`, then names the keys that a shared function gained and takes them away before anything else runs. */
function around(fn) {
    var r = { value: undefined, error: null, gained: [] };
    try { r.value = fn(); } catch (e) { r.error = e; }
    for (var i = 0; i < SHARED.length; ++i) {
        var now = ownKeys(SHARED[i].fn);
        for (var j = 0; j < now.length; ++j) {
            if (SHARED[i].keys.indexOf(now[j]) < 0) { delete SHARED[i].fn[now[j]]; r.gained.push(SHARED[i].name + ' gained ' + String(now[j])); }
        }
    }
    if (r.error) { r.error = String(r.error.message); }
    return r;
}
/** Asserts that `fn` throws nothing and changes no shared function, and returns its value. */
function clean(fn, label) {
    var r = around(fn);
    assert.deepEqual(r.gained, [], (label || '') + ': no shared function gained a key');
    assert.equal(r.error, null, (label || '') + ': nothing is thrown');
    return r.value;
}
function validate(rules, data) { var r = Validator(rules, data, 'b1288form'); return { ok: r.isValid(), error: r.error, data: r.data }; }
function plain(v) { return JSON.parse(JSON.stringify(v)); }
var MAIL = { email: { isRequired: true, isEmail: true } };

describe('01 - a segment of a nested name is a key of the data', function () {
    // [name, value, expected data]
    var ROWS = [
        ['toString[b1288]', '1', { toString: { b1288: '1' } }],
        ['a[toString][b1288]', '1', { a: { toString: { b1288: '1' } } }],
        ['hasOwnProperty[call]', 'x', { hasOwnProperty: { call: 'x' } }],
        ['hasOwnProperty[call][b1288]', '1', { hasOwnProperty: { call: { b1288: '1' } } }],
        ['count[min]', '1', { count: { min: '1' } }],
        ['stats[count][b1288]', '1', { stats: { count: { b1288: '1' } } }],
        ['toString[name][replace][b1288]', '1', { toString: { name: { replace: { b1288: '1' } } } }],
        ['valueOf[0]', '1', { valueOf: ['1'] }]
    ];
    Object.keys(WALK).forEach(function (copy, c) {
        ROWS.forEach(function (row, n) {
            it('01.' + c + '.' + (n + 1) + ' - #B1288: ' + row[0] + ' is data, ' + copy + ' copy', function () {
                assert.deepEqual(clean(function () { return nest(WALK[copy], [[row[0], row[1]]]); }, row[0]), row[2]);
            });
        });
        it('01.' + c + '.9 - #B1288: a number, a boolean, a text or a function is not a level, ' + copy + ' copy', function () {
            [[{ a: true }, 'a[toString][b1288]'], [{ a: 5 }, 'a[toFixed][b1288]'], [{ a: 5 }, 'a[b][c]'], [{ a: [5] }, 'a[0][c][d]']].forEach(function (x) {
                var before = JSON.stringify(x[0]);
                assert.equal(JSON.stringify(clean(function () { return nest(WALK[copy], [[x[1], '1']], x[0]); }, x[1])), before, x[1]);
            });
            [5, true, 'text', null, undefined].forEach(function (v) {
                assert.strictEqual(clean(function () { return WALK[copy](v, ['a', 'b'], 0, 'x'); }, String(v)), v);
            });
            // a slot that the level cannot take: the inherited value is neither walked nor written
            var buf = Buffer.from('ab'); clean(function () { return WALK[copy]({ b: buf }, ['b', 'buffer', 'b1288'], 0, '1'); });
            assert.equal(buf.buffer.b1288, undefined); delete buf.buffer.b1288;
            var f = function () {};
            assert.strictEqual(clean(function () { return WALK[copy](f, ['b1288'], 0, 'x'); }), f);
            assert.equal(f.b1288, undefined);
        });
        it('01.' + c + '.10 - #B1288: a far index under an inherited name builds no list, ' + copy + ' copy', function () {
            var budget = { n: 1000 }, o = {};
            clean(function () { WALK[copy](o, ['toString', '9999999'], 0, '1', budget); });
            assert.deepEqual(o, { toString: { 9999999: '1' } }); assert.equal(budget.n, 1000);
        });
        it('01.' + c + '.11 - CONTROL: ordinary names, lists, mixed levels, a replaced null or text, and an inherited name at the end, ' + copy + ' copy', function () {
            [
                [[['a[b]', '1'], ['a[toString]', 'x']], { a: { b: '1', toString: 'x' } }],
                [[['item[0][id]', 'x'], ['item[1][id]', 'y']], { item: [{ id: 'x' }, { id: 'y' }] }],
                [[['l[0]', 'x'], ['l[name]', 'y']], { l: { 0: 'x', name: 'y' } }],
                [[['a', null], ['a[b]', '1']], { a: { b: '1' } }],
                [[['a', 't'], ['a[b]', '1']], { a: { b: '1' } }],
                [[['tags[]', 'x']], { tags: { '': 'x' } }],
                [[['__proto__[b1288]', '1'], ['a[constructor][b1288]', '1'], ['a[b]', '1']], { a: { b: '1' } }]
            ].forEach(function (x) { assert.deepEqual(clean(function () { return nest(WALK[copy], x[0]); }, x[0][0][0]), x[1]); });
        });
    });

    it('01.12 - #B1288: the same through formatDataFromString, plain and percent-encoded', function () {
        [['hasOwnProperty[call]=x', { hasOwnProperty: { call: 'x' } }], ['hasOwnProperty%5Bcall%5D=x', { hasOwnProperty: { call: 'x' } }], ['a[hasOwnProperty][call]=x&b=2', { a: { hasOwnProperty: { call: 'x' } }, b: '2' }],
            ['a={"n":5}&a[n][toFixed][b1288]=1', { a: { n: 5 } }]].forEach(function (x) {
            assert.deepEqual(clean(function () { return plain(formatDataFromString(x[0])); }, x[0]), x[1]);
        });
    });
});

describe('02 - the walk through the server form validator', function () {
    it('02.1 - #B1288: a rules object: the verdict stands and the field is delivered as data', function () {
        ['toString[b1288]', 'hasOwnProperty[call]', 'count[call]', 'a[toString][call]'].forEach(function (name) {
            [['a@b.co', true], ['nope', false]].forEach(function (v) {
                var body = { email: v[0] }; body[name] = '1';
                var r = clean(function () { return validate(MAIL, body); }, name);
                assert.equal(r.ok, v[1], name + ' beside ' + v[0]);
                if (v[1]) { assert.deepEqual(plain(r.data), Object.assign(nest(WALK.server, [[name, '1']]), { email: 'a@b.co' })); }
            });
        });
    });
    it('02.2 - #B1288: a route DTO', function () {
        dto.register('B1288', dto.object({ email: dto.string().email().required() }, 'B1288'));
        [['a@b.co', true, undefined], ['nope', false, 422]].forEach(function (v) {
            var body = { email: v[0], 'hasOwnProperty[call]': 'x' }, thrown = null;
            var req = { method: 'POST', routing: { rule: 'r', param: { dto: 'B1288' } }, post: body, body: body };
            var go = clean(function () { return pipe.validateRequestPayload({ throwError: function (e) { thrown = e; } }, req, {}); });
            assert.equal(go, v[1]); assert.equal(thrown ? thrown.status : undefined, v[2]);
        });
    });
    it('02.3 - CONTROL: by hand the names are not nested', function () {
        var r = clean(function () { var h = Validator(undefined, { email: 'a@b.co', 'toString[b1288]': '1' }, 'b1288form'); h.email.isRequired().isEmail(); return [h.isValid(), h.toData()['toString[b1288]']]; });
        assert.deepEqual(r, [true, '1']);
    });
});

describe('03 - a field is written back in a list at a slot that the list holds', function () {
    it('03.1 - #B1291: `length` and a slot past the end are not written', function () {
        [['a[length]', '4294967295'], ['a[4294967294]', 'v'], ['a[1000]', 'v'], ['a[01]', 'v'], ['a[-1]', 'v'], ['a[1.5]', 'v']].forEach(function (x) {
            var body = { email: 'a@b.co' }; body[x[0]] = x[1]; body.a = [];
            var r = clean(function () { return validate(MAIL, body); }, x[0]);
            assert.equal(r.ok, true); assert.ok(Array.isArray(r.data.a)); assert.equal(r.data.a.length, 0, x[0]); assert.deepEqual(Object.keys(r.data.a), [], x[0]);
        });
    });
    it('03.2 - #B1291: a nested list, and a list that a rule sets', function () {
        var r = clean(function () { return validate(MAIL, { email: 'a@b.co', 'a[b]': [], 'a[b][length]': '4294967295' }); });
        assert.deepEqual(plain(r.data.a.b), []);
        r = clean(function () { return validate({ a: { set: [['x', 'y']] } }, { a: { length: '4294967295' } }); });
        assert.deepEqual(plain(r.data.a), ['x', 'y']);
    });
    it('03.3 - CONTROL: an element that the list holds is written, and a level that is an object is written at any name', function () {
        var r = clean(function () { return validate({ 'p[0]': { isInteger: true } }, { 'p[0]': '5' }); });
        assert.equal(r.ok, true); assert.deepEqual(plain(r.data.p), [5]);
        r = clean(function () { return validate(MAIL, { email: 'a@b.co', 'a[1]': 'v', a: ['x', 'y'] }); });
        assert.deepEqual(plain(r.data.a), ['x', 'v']);
        r = clean(function () { return validate(MAIL, { email: 'a@b.co', 'l[2]': 'v', 'o[length]': '7' }); });
        assert.equal(r.data.l.length, 3); assert.equal(r.data.l[2], 'v'); assert.deepEqual(plain(r.data.o), { length: '7' });
    });
});

describe('04 - a rule on a text refuses an object and a list', function () {
    var TEXT = { p: { isRequired: true, isString: [8, 72] } };
    it('04.1 - #B1294: isString refuses an object, a list, and both shapes of a form body', function () {
        [{ p: { a: 1 } }, { p: { $ne: null } }, { p: ['x'] }, { p: ['a long enough text'] }, formatDataFromString('p%5Ba%5D=1'), formatDataFromString('p=%7B%22a%22%3A1%7D')].forEach(function (body) {
            var r = clean(function () { return validate(TEXT, body); });
            assert.equal(r.ok, false, JSON.stringify(body)); assert.equal(r.error.p.isString, 'Must be a string', JSON.stringify(body));
        });
        var o = clean(function () { return validate({ p: { isString: true } }, { p: [] }); });
        assert.equal(o.ok, false, 'an optional field that holds an empty list');
    });
    it('04.2 - #B1294: by hand and on a route DTO', function () {
        var f = clean(function () { return Validator(undefined, { p: { a: 1 } }, 'b1288form').p.isRequired().isString(8, 72); });
        assert.equal(f.valid, false);
        dto.register('B1294', dto.object({ p: dto.string().required() }, 'B1294'));
        [[{ a: 1 }, false], [['x'], false], ['x', true]].forEach(function (x) {
            var body = { p: x[0] }, thrown = null, req = { method: 'POST', routing: { rule: 'r', param: { dto: 'B1294' } }, post: body, body: body };
            var go = clean(function () { return pipe.validateRequestPayload({ throwError: function (e) { thrown = e; } }, req, {}); });
            assert.equal(go, x[1]); assert.equal(thrown ? thrown.status : null, x[1] ? null : 422);
            if (thrown) { assert.equal(thrown.fields.p.isString, 'Must be a string'); }
        });
    });
    it('04.3 - #B1294: isEmail, isJsonWebToken and isBic refuse a list of one element, and a number', function () {
        [['isEmail', ['a@b.co']], ['isJsonWebToken', ['a.b.c']], ['isJsonWebToken', 1.5], ['isBic', ['DEUTDEFF']]].forEach(function (x) {
            var rule = { p: { isRequired: true } }; rule.p[x[0]] = true;
            var r = clean(function () { return validate(rule, { p: x[1] }); });
            assert.equal(r.ok, false, x[0] + ' on ' + JSON.stringify(x[1])); assert.ok(r.error.p[x[0]], x[0]);
        });
    });
    it('04.4 - CONTROL: what passes and what fails as before', function () {
        [
            [TEXT, { p: 'a long enough text' }, true], [TEXT, { p: 'short' }, false], [TEXT, { p: '' }, false],
            [TEXT, { p: 1 }, true], [TEXT, { p: true }, true],                          // the documented limit
            [{ p: { isString: true } }, { p: null }, true], [{ p: { isString: true } }, { p: '' }, true],
            [{ p: { isDate: 'yyyy-mm-dd', isString: true } }, { p: '2026-01-02' }, true],
            [{ p: { isEmail: true } }, { p: 'a@b.co' }, true], [{ p: { isJsonWebToken: true } }, { p: 'a.b.c' }, true], [{ p: { isBic: true } }, { p: 'DEUTDEFF' }, true]
        ].forEach(function (x) { assert.equal(clean(function () { return validate(x[0], x[1]); }).ok, x[2], JSON.stringify(x[0]) + ' on ' + JSON.stringify(x[1])); });
        var r = clean(function () { return validate(TEXT, { p: '' }); });
        assert.deepEqual(Object.keys(r.error.p), ['isRequired'], 'one message on an empty required field');
    });
});

describe('05 - a declared field of a route DTO is sent under one name', function () {
    dto.register('B1296', dto.object({ email: dto.string().email().required(), nick: dto.string(), role: dto.string().exclude() }, 'B1296'));
    function post(body) {
        var thrown = null, req = { method: 'POST', routing: { rule: 'r', param: { dto: 'B1296' } }, post: body, body: body };
        var go = clean(function () { return pipe.validateRequestPayload({ throwError: function (e) { thrown = e; } }, req, {}); });
        return { go: go, error: thrown, dto: req.dto, post: req.post };
    }
    it('05.1 - #B1293, #B1296: a bracket name under a declared field gets a 422 that names it, beside the plain name or alone', function () {
        [{ email: 'a@b.co', 'email[$ne]': null }, { 'email[$ne]': null, email: 'a@b.co' }, { email: 'a@b.co', 'nick[x]': '1' }, { email: 'a@b.co', 'role[0]': 'admin' }].forEach(function (body) {
            var name = Object.keys(body).filter(function (k) { return /\[/.test(k); })[0], r = post(body);
            assert.equal(r.go, false, name); assert.equal(r.error.status, 422); assert.deepEqual(Object.keys(r.error.fields), [name]);
        });
    });
    it('05.3 - #B1296: the query of a DELETE, whose names are not nested, and a name that nothing would nest', function () {
        var thrown = null, req = { method: 'DELETE', routing: { rule: 'r', param: { dto: 'B1296' } }, 'delete': { email: 'a@b.co', 'nick[x]': '1' } };
        assert.equal(clean(function () { return pipe.validateRequestPayload({ throwError: function (e) { thrown = e; } }, req, {}); }), false);
        assert.equal(thrown.status, 422); assert.deepEqual(Object.keys(thrown.fields), ['nick[x]']);
        assert.deepEqual(Object.keys(post({ email: 'a@b.co', 'nick[': '1' }).error.fields), ['nick[']);
    });
    it('05.4 - CONTROL: a field declared under a bracket name of its own passes, sent as it is or nested', function () {
        dto.register('B1296own', dto.object({ 'user[name]': dto.string() }, 'B1296own'));
        [{ 'user[name]': 'n' }, { user: { name: 'n' } }].forEach(function (body) {
            var req = { method: 'POST', routing: { rule: 'r', param: { dto: 'B1296own' } }, post: body, body: body }, thrown = null;
            assert.equal(clean(function () { return pipe.validateRequestPayload({ throwError: function (e) { thrown = e; } }, req, {}); }), true, JSON.stringify(body)); assert.equal(thrown, null);
        });
    });
    it('05.5 - #B1294, #B1296: a form body is nested first, and the rule of the field answers', function () {
        var r = post(formatDataFromString('email=a@b.co&nick[x]=1'));
        assert.equal(r.go, false); assert.equal(r.error.status, 422); assert.deepEqual(Object.keys(r.error.fields.nick), ['isString']);
    });
    it('05.2 - CONTROL: plain names, an undeclared nested field, and a name that only starts like a declared one', function () {
        [{ email: 'a@b.co', nick: 'n' }, { email: 'a@b.co', 'other[x]': '1' }, { email: 'a@b.co', 'nickname[x]': '1' }].forEach(function (body) { assert.equal(post(body).go, true, JSON.stringify(body)); });
        assert.equal('role' in post({ email: 'a@b.co', role: 'admin' }).post, false);
    });
});

describe('06 - pins', function () {
    function code(file) { return strip.lines(fs.readFileSync(file, 'utf8')); }
    function times(src, needle) { return src.split(needle).length - 1; }
    var OWN = 'if ( !Object.prototype.hasOwnProperty.call(obj, key[k]) || obj[ key[k] ] === null';
    var LEVEL = 'var level = ( Object.prototype.hasOwnProperty.call(obj, slot) ) ? obj[ slot ] : undefined;';
    it('06.1 - #B1288: both copies test own keys, with the same lines, and no copy reads a level through the prototype chain', function () {
        [DATA, MAIN].forEach(function (f) {
            var src = code(f);
            assert.equal(times(src, OWN), 1, f); assert.equal(times(src, LEVEL), 1, f);
            assert.equal(times(src, "if ( obj === null || typeof(obj) != 'object' ) {"), 1, f); assert.equal(times(src, 'var level = obj[ slot ];'), 0, f);
        });
    });
    it('06.2 - #B1291, #B1294: the list guard and the four rules', function () {
        assert.equal(times(code(MAIN), '} else if ( !Array.isArray(parent) || ( /^(0|[1-9]\\d*)$/.test(segments[sLen]) && +segments[sLen] < parent.length ) ) {'), 1);
        var src = code(FORM);
        assert.equal(times(src, "if ( val !== null && typeof(val) == 'object' && !(val instanceof Date) ) {"), 1);
        assert.equal(times(src, "( typeof(this['value']) == 'string' && rgx.test(this['value']) ) ? true : false;"), 3);
        assert.equal(times(src, "= rgx.test(this['value']) ? true : false;"), 0);
    });
    it('06.3 - gina.js carries both copies of the walk, the list guard and the rules', function () {
        var src = code(path.join(DIST, 'gina.js'));
        assert.equal(times(src, OWN), 2); assert.equal(times(src, LEVEL), 2);
        assert.equal(times(src, '+segments[sLen] < parent.length'), 1); assert.equal(times(src, "!(val instanceof Date)"), 1);
    });
});
