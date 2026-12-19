/**
 * #B520 — a numbered variant of an entity trigger (`<trigger>1`, `<trigger>2`, …) emitted from a
 * loop or a recursive function threw inside `emit`.
 *
 * The entity's `emit` gave every new numbered variant a listener that applied
 * `_callbacks[<trigger>]` as a function. Since the per-call queues (#M2) that slot holds an array,
 * or nothing when no call is pending, so the emit threw a TypeError at the caller's own line: in
 * a timer or an I/O callback, an uncaught exception.
 *
 * A numbered variant is an event of its own. It reaches the listeners the application put on it,
 * it never settles a call (only `<trigger>` does), and it leaves nothing behind on the entity.
 *
 * The names below carry no digit: the idiom is recognised by removing the digits of the event
 * name, so a name with digits of its own can never reach it.
 *
 * Harness: entity-b441-dispatch-signals.test.js. `B440_ENTITY_SRC=<file>` compiles another file's
 * bytes as entity.js.
 */
'use strict';

process.env.NODE_ENV_IS_DEV = 'false';

var fs   = require('fs');
var path = require('path');
var { promisify } = require('util');
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');

var REPO    = path.resolve(__dirname, '..', '..');
var GINA_FW = path.resolve(require(path.join(REPO, 'test', 'fw')));
require(GINA_FW + '/helpers');

var ModelUtil = require(GINA_FW + '/lib/model');
var mu        = new ModelUtil();
var ginaMain  = require.resolve(REPO);
var _inherits = require(GINA_FW + '/lib/inherits/src/main.js');
var _merge    = require(GINA_FW + '/lib/merge/src/main.js');

var logger = Object.assign({}, console, { warn: function () {}, debug: function () {} });
if (!require.cache[ginaMain] || !require.cache[ginaMain].exports.lib) {
    require.cache[ginaMain] = {
        id: ginaMain, filename: ginaMain, loaded: true,
        exports: { lib: { logger: logger, helpers: {}, inherits: _inherits, merge: _merge, Model: ModelUtil } }
    };
}

var entityPath = GINA_FW + '/core/model/entity.js', EntitySuper;
delete require.cache[require.resolve(entityPath)];
if (process.env.B440_ENTITY_SRC) {
    var Module = require('module');
    var m = new Module(entityPath, null);
    m.filename = entityPath;
    m.paths = Module._nodeModulePaths(path.dirname(entityPath));
    m._compile(fs.readFileSync(process.env.B440_ENTITY_SRC, 'utf8'), entityPath);
    EntitySuper = m.exports;
} else {
    EntitySuper = require(entityPath);
}

var REG = {}, n = 0, LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/**
 * Builds an entity whose `getRecord(key)` runs `body`, under a name that carries no digit.
 * In `body`, `T` is the trigger, `ent` the instance, and `tryEmit(name, …)` emits and records
 * what the emit returned or threw in `out`.
 */
function build(body) {
    var tag = 'numbered' + LETTERS.charAt(n++), name = tag.charAt(0).toUpperCase() + tag.slice(1) + 'Ent', out = [];
    function E() {}
    E = _inherits(E, EntitySuper);
    E.prototype.name     = name;
    E.prototype.model    = 'model_' + name;
    E.prototype.bundle   = 'bundle_' + name;
    E.prototype.database = 'testdb';
    E.prototype.getRecord = new Function('REG', 'out',
        "return function getRecord(key) { var ent = REG['" + tag + "']; var T = '" + tag + "Ent#getRecord';" +
        "function tryEmit() { try { out.push({ type: arguments[0], returned: ent.emit.apply(ent, arguments) }); } catch (e) { out.push({ type: arguments[0], threw: e }); } }" +
        body + " };")(REG, out);
    mu.setConnection('bundle_' + name, 'model_' + name, null);
    mu.setModelEntity('bundle_' + name, 'model_' + name, name + 'Entity', E);
    EntitySuper[EntitySuper.key('bundle_' + name, 'model_' + name, name)] = { initialized: true };
    var inst = new E(null, null, null);
    REG[tag] = inst;
    return { inst: inst, T: tag + 'Ent#getRecord', out: out };
}
function settle(p, ms) {
    return Promise.race([
        Promise.resolve(p).then(function (v) { return { state: 'resolved', v: v }; }, function (e) { return { state: 'rejected', e: e }; }),
        new Promise(function (r) { setTimeout(function () { r({ state: 'PENDING' }); }, ms); })
    ]);
}
function threw(out) { return out.filter(function (o) { return o.threw; }).map(function (o) { return o.type + ': ' + o.threw.message; }); }
function size(inst) {
    return {
        triggers: inst._triggers.length, listeners: inst._listeners.length, max: inst._maxListeners,
        buffered: Object.keys(inst._arguments || {}), events: Object.keys(inst._events || {}).length
    };
}
var FORMS = [
    ['util.promisify form', function (ent) { return promisify(ent.getRecord); }],
    ['direct call form', function (ent) { return function (k) { return ent.getRecord(k); }; }]
];
// two numbered emits, then the completion: the loop idiom
var LOOP = "setTimeout(function () { tryEmit(T + '1', false, { step: 1 }); tryEmit(T + '2', false, { step: 2 }); }, 5);" +
           "setTimeout(function () { ent.emit(T, false, { key: key }); }, 20);";


describe('01 - a numbered emit inside a call does not throw, and the completion still settles its caller', function () {
    FORMS.forEach(function (form) {
        it(form[0], async function () {
            var e = build(LOOP), call = form[1](e.inst);
            for (var k of ['A', 'B']) {   // the second call meets the variants the first one emitted
                var r = await settle(call(k), 2000);
                assert.equal(r.state, 'resolved');
                assert.deepEqual(r.v, { key: k });
            }
            assert.equal(e.out.length, 4, 'two numbered emits for each of the two calls');
            assert.deepEqual(threw(e.out), []);
        });
    });
});


describe('02 - a numbered emit is not a completion', function () {
    FORMS.forEach(function (form) {
        it(form[0] + ': a call that has only emitted numbered variants is still pending', async function () {
            var e = build("setTimeout(function () { tryEmit(T + '1', false, { step: 1 }); }, 5); setTimeout(function () { ent.emit(T, false, { key: key }); }, 300);");
            var p = form[1](e.inst)('A');
            assert.equal((await settle(p, 120)).state, 'PENDING');
            assert.deepEqual(threw(e.out), []);
            assert.deepEqual((await settle(p, 2000)).v, { key: 'A' });
        });
    });
});


describe('03 - a numbered emit reaches the listeners the application put on it, with its arguments', function () {
    it('each variant reaches its own listener, once per emit', async function () {
        var e = build(LOOP), got = [];
        e.inst.on(e.T + '1', function (err, data) { got.push(['1', err, data]); });
        e.inst.on(e.T + '2', function (err, data) { got.push(['2', err, data]); });
        assert.equal((await settle(e.inst.getRecord('A'), 2000)).state, 'resolved');
        assert.deepEqual(threw(e.out), []);
        assert.deepEqual(got, [['1', false, { step: 1 }], ['2', false, { step: 2 }]]);
        assert.deepEqual(e.out.map(function (o) { return o.returned; }), [true, true], 'emit tells that somebody listened');
    });

    it('with no call pending, and with no listener, it does nothing', function () {
        var e = build(LOOP);
        assert.equal(e.inst.emit(e.T + '7', false, { step: 7 }), false, 'nobody listens: emit returns false, as Node.js does');
    });
});


describe('04 - numbered emits leave nothing behind on the entity', function () {
    it('500 numbered variants emitted twice: no trigger, no listener, no buffered result', function () {
        var e = build(LOOP), before = size(e.inst);
        for (var turn = 0; turn < 2; ++turn) {
            for (var i = 1; i <= 500; ++i) { e.inst.emit(e.T + i, false, { step: i }); }
        }
        assert.deepEqual(size(e.inst), before);
    });
});


describe('05 - CONTROL: the trigger itself is unchanged, green before and after', function () {
    FORMS.forEach(function (form) {
        it(form[0] + ': three callers at once each get their own record', async function () {
            var e = build("setTimeout(function () { ent.emit(T, false, { key: key }); }, key === 'A' ? 30 : 10);"), call = form[1](e.inst);
            var r = await Promise.all(['A', 'B', 'C'].map(function (k) { return settle(call(k), 2000); }));
            assert.deepEqual(r.map(function (x) { return x.v && x.v.key; }), ['A', 'B', 'C']);
        });
    });
});
