'use strict';
/**
 * #B1297 — `gina.session.timeout`, the browser's session countdown, does not depend on the visitor's clock.
 *
 * The getter compared the session's `lastModified` (the server's clock) with `new Date()` (the visitor's): negative on a
 * computer whose clock is ahead, too long on one that is behind, and `null` for a session without a `lastModified`. A page
 * that gives such a value to `setTimeout()` runs its code at once.
 *
 * Fix: the server's session block carries `remaining`, the milliseconds left when the page is rendered, and the getter
 * counts down from it since the page loaded. Two copies: `utils/loader.js` (the bootstrap put in every page) and `core.js`
 * (its fallback).
 *
 *   §01 the server's block
 *   §02 the getter, both copies, on a visitor's clock that the test sets
 *   §03 a layout that the render cache kept from an earlier release is primed again
 *   §04 the two copies are the same, and the built bundles carry the change
 *
 * Arms named CONTROL are green before the fix as well.
 */
var { describe, it, before, after, mock } = require('node:test');
var assert = require('node:assert/strict');
var path   = require('path');
var fs     = require('fs');

var FW         = process.env.B1297_FW || require('../fw');
var CONTROLLER = path.join(FW, 'core', 'controller');
var CLIENT     = path.join(FW, 'core', 'asset', 'plugin', 'src', 'vendor', 'gina');
var DIST       = path.join(FW, 'core', 'asset', 'plugin', 'dist', 'vendor', 'gina', 'js');
if (typeof(Date.prototype.format) != 'function') {
    require(path.join(FW, 'helpers', 'prototypes'))({ dateFormat: require(path.join(FW, 'helpers', 'dateFormat'))() });
}
var renderSession = require(path.join(CONTROLLER, 'render-session.js'));

var RealDate = Date, SERVER_NOW = RealDate.UTC(2026, 11, 26, 13, 0, 0), MIN = 60000, LEFT = 15 * MIN;
before(function () { mock.timers.enable({ apis: ['Date'], now: SERVER_NOW }); });
after(function () { mock.timers.reset(); });

/** A request whose session ends `left` ms from the server's now. */
function request(left, extra) {
    return { session: Object.assign({ id: 'sid', cookie: { _expires: new Date(SERVER_NOW + left) } }, extra || {}) };
}
var STAMP = { lastModified: new RealDate(SERVER_NOW).toISOString() };

/** The session part of a copy, from the shipped text: its variables, the getter and `gina.session`. */
function part(name) {
    var file = name == 'loader' ? path.join(CLIENT, 'utils', 'loader.js') : path.join(CLIENT, 'core.js');
    var src = fs.readFileSync(file, 'utf8'), a = src.indexOf('var sessionLeftAtLoad');
    if (a < 0) { a = name == 'loader' ? src.indexOf('var getTimeout = function') : src.indexOf("if ( typeof(getTimeout) == 'undefined' ) {"); }
    var b = src.indexOf("gina['session'].timeout;", a);
    assert.ok(a > -1 && b > a, 'the session part of ' + name + ' is found');
    return src.slice(a, b + "gina['session'].timeout;".length) + ( name == 'loader' ? '' : '\n}' );
}
/** Fills the session placeholders as the delegates do: the block's value, or nothing. */
function fill(text, block) {
    return text.replace(/\{\{ page\.data\.session\.([a-zA-Z]+) \}\}/g, function (s, k) { return ( block && block[k] !== undefined && block[k] !== null ) ? String(block[k]) : ''; });
}
/**
 * Loads a copy in a page. `clock.now` is the visitor's clock and `clock.tick` the page's monotonic one, both in ms.
 * @returns {object} `gina.session`
 */
function page(name, block, clock, filled) {
    function VisitorDate(v) { return arguments.length ? new RealDate(v) : new RealDate(clock.now); }
    VisitorDate.now = function () { return clock.now; };
    var gina = {}, win = clock.tick === null ? {} : { performance: { now: function () { return clock.tick; } } };
    new Function('gina', 'window', 'Date', filled === false ? part(name) : fill(part(name), block))(gina, win, VisitorDate);
    return gina.session;
}
function clockAt(skew) { return { now: SERVER_NOW + (skew || 0), tick: 1234.5 }; }

describe('01 - the block that the server puts in the page', function () {
    it('01.1 - #B1297: `remaining` runs from now to the expiry, with a stamp or without, and is never negative', function () {
        assert.equal(renderSession.sessionBlock(request(LEFT)).remaining, LEFT);
        assert.equal(renderSession.sessionBlock(request(LEFT, { lastModified: new Date(SERVER_NOW - 10 * MIN).toISOString() })).remaining, LEFT);
        assert.equal(renderSession.sessionBlock(request(-MIN)).remaining, 0);
        var data = { page: {} }; renderSession.addSessionBlock(data, request(LEFT));
        assert.equal(data.page.data.session.remaining, LEFT);
    });
    it('01.2 - #B1297: a `lastModified` that is `null` or not a date counts from now', function () {
        [null, 'not a date'].forEach(function (v) { assert.equal(renderSession.sessionBlock(request(LEFT, { lastModified: v })).timeout, LEFT, String(v)); });
    });
    it('01.3 - CONTROL: `timeout` runs from a stamp that is a date, and there is no block without a session', function () {
        assert.equal(renderSession.sessionBlock(request(LEFT, { lastModified: new Date(SERVER_NOW - 10 * MIN).toISOString() })).timeout, 25 * MIN);
        assert.equal(renderSession.sessionBlock({}), null);
    });
});

['loader', 'core'].forEach(function (name, n) {
    describe('02.' + n + ' - gina.session.timeout, ' + name + '.js', function () {
        function open(left, extra, skew) { var c = clockAt(skew); return { c: c, s: page(name, renderSession.sessionBlock(request(left, extra)), c) }; }

        it('CONTROL: a session with a stamp and two clocks that agree: the time left, then less as time passes', function () {
            var p = open(LEFT, STAMP);
            assert.equal(p.s.timeout, LEFT);
            p.c.now += MIN; p.c.tick += MIN;
            assert.equal(p.s.timeout, LEFT - MIN); assert.equal(p.s.expiresAt.getTime(), SERVER_NOW + LEFT);
        });
        it('#B1297: a session without a `lastModified`', function () { assert.equal(open(LEFT).s.timeout, LEFT); });
        it('#B1297: a visitor whose clock is 2 h ahead, 16 min ahead, or 2 h behind', function () {
            [120, 16, -120].forEach(function (m) {
                var p = open(LEFT, STAMP, m * MIN);
                assert.equal(p.s.timeout, LEFT, m + ' min'); assert.equal(p.s.expiresAt.getTime(), p.c.now + LEFT, 'expiresAt is on the clock of the visitor');
            });
        });
        it('#B1297: 0 once the session has ended, never negative', function () {
            var p = open(LEFT, STAMP); p.c.now += 20 * MIN; p.c.tick += 20 * MIN;
            assert.equal(p.s.timeout, 0); assert.ok(p.s.expiresAt.getTime() < p.c.now);
        });
        it('#B1297: a computer that slept (the monotonic clock stood still), and a clock set back while the page is open', function () {
            var p = open(LEFT); p.c.now += 5 * MIN;
            assert.equal(p.s.timeout, 10 * MIN);
            p = open(LEFT); p.c.now -= 60 * MIN; p.c.tick += 5 * MIN;
            assert.equal(p.s.timeout, 10 * MIN);
        });
        it('#B1297: a browser without `performance`', function () {
            var c = { now: SERVER_NOW, tick: null }, s = page(name, renderSession.sessionBlock(request(LEFT)), c); c.now += MIN;
            assert.equal(s.timeout, LEFT - MIN);
        });
        it('#B1297: a session of 30 days: the longest delay of a timer, and the real date in expiresAt', function () {
            var days = 30 * 24 * 60 * MIN, p = open(days);
            assert.equal(p.s.timeout, 2147483647); assert.equal(p.s.expiresAt.getTime(), SERVER_NOW + days);
        });
        it('CONTROL: a page without a session: `null`', function () { assert.equal(page(name, null, clockAt()).timeout, null); });
        it('#B1297: placeholders that nothing filled: `null`, not NaN', function () { assert.equal(page(name, null, clockAt(), false).timeout, null); });
    });
});

describe('03 - a layout kept by the render cache', function () {
    var src = fs.readFileSync(path.join(CONTROLLER, 'controller.render-swig.js'), 'utf8');
    var a = src.indexOf("typeof(_persistedLayoutText) == 'string'"), b = src.indexOf(') {\n                        shouldWriteLayoutCache = true;', a);
    var primed = new Function('_persistedLayoutText', 'return !!(' + src.slice(a, b) + ');');
    var HOST = "window.onGinaLoaded = 1; '{{ page.environment.hostname }}'";
    it('03.1 - #B1297: one that holds the loader of an earlier release is primed again', function () {
        assert.equal(primed(HOST + "'{{ page.data.session.lastModified }}'"), true);
    });
    it('03.2 - CONTROL: the new loader, a loader without session placeholders, no loader and no text are not; a resolved hostname is', function () {
        assert.equal(primed(HOST + "'{{ page.data.session.lastModified }}' '{{ page.data.session.remaining }}'"), false);
        assert.equal(primed(HOST), false); assert.equal(primed('<html></html>'), false); assert.equal(primed(null), false);
        assert.equal(primed('window.onGinaLoaded = 1;'), true);
    });
});

describe('04 - the copies', function () {
    function body(name) {
        var t = part(name), i = t.indexOf('var getTimeout = function'); t = t.slice(t.indexOf('var sessionLeftAtLoad'), t.indexOf('return ( left > 2147483647 )', i));
        return t.split('\n').map(function (l) { return l.trim(); }).filter(function (l) { return l && !/^(\/\/|\/?\*)/.test(l) && !/^if \( typeof\(getTimeout\)/.test(l); });
    }
    it('04.0 - #B1297: the three engines that fill the bootstrap themselves fill `remaining` too', function () {
        // their own pattern, read from the delegate and run on the shipped loader
        ['controller.render-swig-async.js', 'controller.render-nunjucks.js', 'controller.render-nunjucks-async.js'].forEach(function (f) {
            var m = fs.readFileSync(path.join(CONTROLLER, f), 'utf8').match(/ginaLoader\.replace\(\/(.+?)\/g, function \(s, key\)/);
            assert.ok(m, f + ' holds its fill');
            var keys = [], filled = fs.readFileSync(path.join(CLIENT, 'utils', 'loader.js'), 'utf8').replace(new RegExp(m[1], 'g'), function (s, key) { keys.push(key); return key === 'remaining' ? '1234' : ''; });
            assert.ok(keys.indexOf('remaining') > -1 && keys.indexOf('timeout') > -1, f + ': ' + keys.join());
            assert.ok(filled.indexOf("parseInt('1234', 10)") > -1, f);
        });
    });
    it('04.1 - #B1297: loader.js and core.js count with the same lines', function () {
        assert.ok(body('loader').length > 20); assert.deepEqual(body('core'), body('loader'));
    });
    it('04.2 - the built bootstrap and the built bundles carry `remaining`', function () {
        ['gina.onload.min.js', 'gina.js', 'gina.min.js'].forEach(function (f) { assert.ok(fs.readFileSync(path.join(DIST, f), 'utf8').indexOf('{{ page.data.session.remaining }}') > -1, f); });
    });
    it('04.3 - the built bootstrap holds the cap of the countdown', function () {
        assert.ok(fs.readFileSync(path.join(DIST, 'gina.onload.min.js'), 'utf8').indexOf('2147483647') > -1);
    });
});
