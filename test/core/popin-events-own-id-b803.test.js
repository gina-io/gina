'use strict';
/**
 * #B803, #B1201, #B804, #B1011 — popin events and elements with an `id` of their own: unit arms on the REAL source.
 *
 * - #B803: `gina.popin.on('open', …)` and the other events of the popin guide never ran: the name was completed
 *   with the instance id, and the plugin fires it under the popin id.
 * - #B1201: an open served by a preload fired no `loaded`.
 * - #B804: a close element with its own `id` worked on the first open only.
 * - #B1011: a link with its own `id` closed the popin and loaded nothing.
 *
 * 01 executes onPopinManager and relayPopinEvents extracted from the source on jsdom nodes; 02 pins the wiring;
 * 03 the built bundle. The browser behaviour is test/e2e/popin-events-own-id-b803.spec.js's.
 *
 * Red-first: GINA_POPIN_SRC=<the pre-change popin/main.js> node --test <this file> turns 01 and 02 red; 03 reads
 * the dist, red until it is rebuilt.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var path = require('path');
var { JSDOM } = require('jsdom');

var FW        = require('../fw');
var POPIN_SRC = process.env.GINA_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST      = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js');

/** A file without its whole-line comments and end-of-line `// #B…` notes, so no pin reads prose. */
function codeOf(file) {
    return fs.readFileSync(file, 'utf8').split('\n').filter(function(l) { return !/^\s*(\/\/|\*|\/\*)/.test(l); })
        .map(function(l) { return l.replace(/\s+\/\/ #B.*$/, ''); }).join('\n');
}
var _src;
function code() { return _src || (_src = codeOf(POPIN_SRC)); }
function count(s, needle) { return s.split(needle).length - 1; }

/** The balanced `{ … }` block that follows `anchor`, anchor included; the anchor must be unique. */
function blockAt(src, anchor) {
    assert.equal(count(src, anchor), 1, 'must be there once in popin/main.js: ' + anchor);
    var start = src.indexOf(anchor), i = src.indexOf('{', start + anchor.length - 1), depth = 0;
    for (; i < src.length; ++i) {
        if (src[i] === '{') { ++depth; } else if (src[i] === '}' && --depth === 0) { break; }
    }
    return src.slice(start, i + 1);
}

/** The manager and the relay over a jsdom container; `shared` records what reached the shared on(). */
function load() {
    var dom = new JSDOM('<body><div id="c"></div></body>'), doc = dom.window.document, shared = [], late = [];
    var instance = { id: 'i1', target: doc.getElementById('c') }, gina = { popin: instance };
    var api = new Function('instance', 'gina', 'on', 'setTimeout',
        "var POPIN_EVENTS = ['open', 'loaded', 'close', 'success', 'error', 'destroy']; var popinRelays = {};\n"
        + blockAt(code(), 'function onPopinManager(event, cb) {') + '\n' + blockAt(code(), 'function relayPopinEvents($popin) {')
        + '\nreturn { on: onPopinManager, relay: relayPopinEvents, relays: popinRelays };')(
        instance, gina, function(e) { shared.push([this, e]); return this; }, function(fn) { late.push(fn); });
    instance.on = api.on;
    return {
        instance: instance, relays: api.relays, shared: shared, late: late,
        popin: function(id) { var $el = doc.createElement('dialog'); $el.id = id; instance.target.appendChild($el); api.relay({ id: id, target: instance.target }); return $el; },
        inPage: function(id) { var $el = doc.createElement('dialog'); $el.id = id; doc.body.appendChild($el); api.relay({ id: id, target: $el }); return $el; },
        fire: function(el, name, detail) { el.dispatchEvent(new dom.window.CustomEvent(name, { detail: detail, bubbles: true, cancelable: true })); }
    };
}

describe('01 - #B803 gina.popin.on(), from the source', function() {

    it('hears each event of every popin, with its payload, those registered later included', function() {
        var s = load(), seen = [], a = s.popin('a');
        ['open', 'loaded', 'close', 'success', 'error', 'destroy'].forEach(function(k) { s.instance.on(k, function(e, d) { seen.push([k, e.type, d]); }); });
        var b = s.popin('b');
        s.fire(a, 'open.a', { name: 'a' }); s.fire(b, 'loaded.b', '<p>b</p>'); s.fire(s.instance.target, 'close.b', { name: 'b' });
        s.fire(a, 'success.a', { ok: true }); s.fire(a, 'error.a', { status: 500 }); s.fire(s.instance.target, 'destroy.a', { id: 'a' });
        assert.deepEqual(seen, [['open', 'open.a', { name: 'a' }], ['loaded', 'loaded.b', '<p>b</p>'], ['close', 'close.b', { name: 'b' }],
            ['success', 'success.a', { ok: true }], ['error', 'error.a', { status: 500 }], ['destroy', 'destroy.a', { id: 'a' }]]);
        assert.deepEqual(s.shared, []);
    });

    it('keeps every handler, and one that throws does not stop the next one', function() {
        var s = load(), seen = [], a = s.popin('a');
        s.instance.on('open', function() { seen.push(1); throw new Error('mine'); }).on('open', function() { seen.push(2); });
        s.fire(a, 'open.a');
        assert.deepEqual(seen, [1, 2]);
        assert.equal(s.late.length, 1);
        assert.throws(s.late[0], /mine/, 'the error is thrown again, uncaught');
    });

    it('gives `loaded` the body only: the second one of a link\'s load carries the popin', function() {
        var s = load(), seen = [], a = s.popin('a');
        s.instance.on('loaded', function(e, d) { seen.push(d); });
        s.fire(a, 'loaded.a', '<p>x</p>'); s.fire(s.instance.target, 'loaded.a', { id: 'a' });
        assert.deepEqual(seen, ['<p>x</p>']);
    });

    it('hears an in-page dialog, which stands outside the container and fires its `close` on itself, once', function() {
        var s = load(), seen = [], $el = s.inPage('terms');
        ['open', 'close', 'destroy'].forEach(function(k) { s.instance.on(k, function(e) { seen.push(e.type); }); });
        s.fire(s.instance.target, 'open.terms', {}); s.fire($el, 'close.terms', {}); s.fire(s.instance.target, 'destroy.terms', {});
        assert.deepEqual(seen, ['open.terms', 'close.terms', 'destroy.terms']);
        s.fire($el, 'close.terms', {});
        assert.equal(seen.length, 3, 'detached from the dialog too');
    });

    it('relays a popin once however often it is registered, and its destroy detaches it', function() {
        var s = load(), n = 0, a = s.popin('a');
        s.popin('a'); s.instance.on('open', function() { ++n; });
        s.fire(a, 'open.a'); assert.equal(n, 1);
        s.fire(s.instance.target, 'destroy.a', {}); assert.deepEqual(Object.keys(s.relays), []);
        s.fire(a, 'open.a'); assert.equal(n, 1, 'detached');
        s.popin('a'); s.fire(a, 'open.a'); assert.equal(n, 2, 'registered again');
    });

    it('CONTROL: `ready`, an unknown event and another instance go to the shared on()', function() {
        var s = load(), other = { id: 'i2' };
        s.instance.on('ready', function() {}); s.instance.on('nope', function() {}); s.instance.on.call(other, 'open', function() {});
        assert.deepEqual(s.shared, [[s.instance, 'ready'], [s.instance, 'nope'], [other, 'open']]);
    });
});

describe('02 - the wiring in popin/main.js', function() {

    it('#B803: every place that puts a popin in the registry relays it', function() {
        assert.equal(count(code(), 'instance.on         = onPopinManager;'), 2);
        assert.match(code(), /instance\.\$popins\[id\]\s*= \$dialogPopin;\s*relayPopinEvents\(\$dialogPopin\);/);
        assert.match(code(), /registerPopin\(clone, [^;]+;\s*relayPopinEvents\(clone\);/);
        assert.match(code(), /registerPopin\(\$newPopin, options\);\s*relayPopinEvents\(\$newPopin\);/);
        assert.equal((code().match(/[^n] registerPopin\(/g) || []).length, 2, 'registerPopin has two callers');
    });

    it('#B1201: a preloaded body announces `loaded` after it is applied, and the plugin\'s four listeners skip it', function() {
        var body = blockAt(code(), 'function handleLoadedBody(body, $popin, $el) {');
        assert.match(body, /focusInitial\(\$el\);\s*if \( !\$popin\._announcingLoaded \) \{\s*announceLoaded\(\$popin, \$el, body\);/);
        assert.equal((code().match(/if \( (\$popin|existing)\._announcingLoaded \) \{ return; \}\s*(e|loadedEvent)\.preventDefault\(\);/g) || []).length, 4);
        assert.match(code(), /existing\._announcingLoaded = true;\s*try \{\s*handleLoadedBody\(loadedEvent\.detail, existing, ensurePopinDialog\(existing\)\);\s*\} finally \{\s*existing\._announcingLoaded = false;/);
    });

    it('#B804: a close element and a link are bound once per element, not per name', function() {
        assert.match(code(), /if \( !\$close\[b\]\._popinBound \) \{\s*\$close\[b\]\._popinBound = true;\s*register\('close', evt, \$close\[b\]\)/);
        assert.match(code(), /if \( \$link\[i\]\._popinBound \) \{\s*continue;/);
        assert.match(code(), /\$link\[i\]\._popinBound = true;\s*register\('link', evt, \$link\[i\]\)/);
        assert.equal(count(code(), 'gina.events[evt] !='), 0);
    });

    it('#B1011: an own `id` is typed as no `id` is, a legacy trigger apart, and only a close element closes', function() {
        assert.match(code(), /evt = \$link\[i\]\['id'\];\s*if \( !\/\^popin\\\.click\\\.\/\.test\(evt\) \) \{\s*\$link\[i\]\.setAttribute\('data-gina-popin-is-link', isLink\);/);
        assert.equal(count(code(), "if ( !_isClickTrigger && type == 'close' ) {"), 1);
    });
});

describe('03 - the built bundle', function() {

    it('gina.js carries the relay, the announcement and the two bindings', function() {
        var dist = codeOf(path.join(DIST, 'gina.js'));
        ['function relayPopinEvents($popin) {', 'function announceLoaded($popin, $el, body) {', '$close[b]._popinBound = true;', '$link[i]._popinBound = true;']
            .forEach(function(needle) { assert.equal(count(dist, needle), 1, 'gina.js is stale, rebuild the bundle: ' + needle); });
    });
});
