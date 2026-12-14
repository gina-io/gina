'use strict';
/**
 * #B1180 — getRouteByUrl never writes into a bag the request does not own.
 *
 * Some engines give the request a prototype that holds a function under a method's name: Express's
 * request prototype is one module-level object carrying `get` (`req.get = req.header = function`),
 * shared by every request of every app in the process. A POST owns `get` with the value `undefined`,
 * which hides that function. The restore #B1159 added (0.7.15) deleted that own key after a failed
 * candidate, so the function showed through: the next candidate's placeholder writes landed on it,
 * and every later request read them.
 *
 * §01 — a request that OWNS `get` (as `undefined`), on a prototype that holds a `get` function.
 * §02 — a request that owns no `get` (the prototype's function only).
 * §03 — controls: a plain request, and a lookup that reaches no matcher.
 * §04 — source and dist pins (lib/routing is in the browser bundle).
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');
var Module = require('module');

var FW = require('../fw');
var REPO = path.join(FW, '..', '..');
var ROUTING_SRC = path.join(FW, 'lib/routing/src/main.js');
var DIST_JS = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');
var DIST_MIN = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.min.js');
var strip = require('../strip-comments');

// node:test runs each file in its own process: the globals installed below stay in this file
process.env.NODE_PATH = (process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '') + FW;
Module._initPaths();
require(path.join(FW, 'helpers'));               // installs _, getPath, setContext/getContext …
require(path.join(REPO, 'utils', 'prototypes'));  // installs JSON.clone …
setPath('gina', { core: path.join(FW, 'core') });

var routing = require(ROUTING_SRC);               // the module exports a ready instance

// `s1` binds `grp`, then fails its `id` requirement on a non-numeric segment; `s2` matches the same
// URL. `m1` alone: a miss.
var TABLE = {
    's1@b1180': { method: 'GET', url: '/s/:grp/:id', bundle: 'b1180', param: { control: 'one', grp: ':grp', id: ':id' }, requirements: { id: '/^\\d+$/' }, middleware: [] },
    's2@b1180': { method: 'GET', url: '/s/:x/:grp', bundle: 'b1180', param: { control: 'two', x: ':x', grp: ':grp' }, middleware: [] },
    'm1@b1180': { method: 'GET', url: '/m/:grp/:id', bundle: 'b1180', param: { control: 'mone', grp: ':grp', id: ':id' }, requirements: { id: '/^\\d+$/' }, middleware: [] }
};

/**
 * Points the routing lib at TABLE (getRouteByUrl reads getContext('gina').config).
 *
 * @inner
 * @returns {void}
 */
function useConfig() {
    process.gina = process.gina || {};
    setContext('isProxyHost', false);
    setContext('gina', { config: { env: 'dev', bundle: 'b1180', getRouting: function () { return TABLE; },
        envConf: { b1180: { dev: { hostname: 'http://localhost:3180', server: { webroot: '/' } } } } } });
}

/**
 * A prototype that holds a shared `get` function, as Express's request prototype does.
 *
 * @inner
 * @returns {object}
 */
function sharedGetPrototype() {
    return { get: function header(name) { return name; } };
}

/**
 * A request on `proto`; `ownsGet` makes it own `get` with the value `undefined`, as gina's server
 * leaves a POST.
 *
 * @inner
 * @param {object} proto
 * @param {string} url
 * @param {boolean} ownsGet
 * @returns {object}
 */
function postRequest(proto, url, ownsGet) {
    var r = Object.create(proto);
    r.routing = {}; r.isXMLRequest = false; r.method = 'post'; r.params = {}; r.url = url;
    r.post = { note: 'n1' };
    if (ownsGet) { r.get = undefined; }
    return r;
}

/**
 * redirect()'s second lookup: GET, with the method override; a miss warns, so warnings are muted.
 *
 * @inner
 * @param {string} url
 * @param {object} req
 * @returns {Promise<(object|boolean)>}
 */
async function lookupGet(url, req) {
    var saved = console.warn;
    console.warn = function () {};
    try {
        return await routing.getRouteByUrl(url, 'b1180', 'GET', req, true);
    } finally {
        console.warn = saved;
    }
}

function owns(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

// ─── 01 — a request that owns `get` ───────────────────────────────────────────
describe('#B1180 §01 — a request that owns `get` keeps it, and the prototype function is never written', function () {

    it('a hit after a failed candidate: nothing is written onto the function, and the request owns the matched bag', async function () {
        useConfig();
        var proto = sharedGetPrototype();
        var req = postRequest(proto, '/s/g1/xyz', true);
        var route = await lookupGet('/s/g1/xyz', req);
        assert.equal(route.name, 's2@b1180', 'the second rule matches');
        assert.deepEqual(Object.keys(proto.get), [], 'no key on the shared function');
        assert.ok(owns(req, 'get'), 'the request owns its bag');
        assert.equal(req.get.x, 'g1');
        assert.equal(req.get.grp, 'xyz');
    });

    it('a miss puts back the own `undefined`: the function stays hidden', async function () {
        useConfig();
        var proto = sharedGetPrototype();
        var req = postRequest(proto, '/m/g1/xyz', true);
        var route = await lookupGet('/m/g1/xyz', req);
        assert.equal(route, false, 'nothing matches');
        assert.ok(owns(req, 'get'), 'the request still owns `get`');
        assert.equal(req.get, undefined, 'as it came');
        assert.deepEqual(Object.keys(proto.get), [], 'no key on the shared function');
    });

    it('a second request reads its own values, never the first one\'s', async function () {
        useConfig();
        var proto = sharedGetPrototype();
        var a = postRequest(proto, '/s/g1/xyz', true);
        await lookupGet('/s/g1/xyz', a);
        var b = postRequest(proto, '/s/g2/abc', true);
        var route = await lookupGet('/s/g2/abc', b);
        assert.equal(route.name, 's2@b1180');
        assert.equal(b.get.x, 'g2', 'B\'s value, not A\'s');
        assert.equal(b.get.grp, 'abc', 'B\'s value, not A\'s');
        assert.deepEqual(Object.keys(proto.get), [], 'no key on the shared function');
    });
});

// ─── 02 — a request that owns no `get` ─────────────────────────────────────────
describe('#B1180 §02 — a request that owns no `get`: the function is never written', function () {

    it('a hit after a failed candidate: the request owns the matched bag, the function holds nothing', async function () {
        useConfig();
        var proto = sharedGetPrototype();
        var req = postRequest(proto, '/s/g1/xyz', false);
        var route = await lookupGet('/s/g1/xyz', req);
        assert.equal(route.name, 's2@b1180');
        assert.deepEqual(Object.keys(proto.get), [], 'no key on the shared function');
        assert.ok(owns(req, 'get'), 'the matched bag is the request\'s own');
        assert.equal(req.get.grp, 'xyz');
    });

    it('a miss leaves no own key, and the function holds nothing', async function () {
        useConfig();
        var proto = sharedGetPrototype();
        var req = postRequest(proto, '/m/g1/xyz', false);
        var route = await lookupGet('/m/g1/xyz', req);
        assert.equal(route, false);
        assert.equal(owns(req, 'get'), false, 'as it came: no own `get`');
        assert.deepEqual(Object.keys(proto.get), [], 'no key on the shared function');
    });
});

// ─── 03 — controls ──────────────────────────────────────────────────────────────
describe('#B1180 §03 — controls', function () {

    it('CONTROL: a plain request that owns `get` as `undefined` reads `undefined` after a miss', async function () {
        useConfig();
        var req = postRequest({}, '/m/g1/xyz', true);
        var route = await lookupGet('/m/g1/xyz', req);
        assert.equal(route, false, 'the miss path ran');
        assert.equal(typeof(req.get), 'undefined');
    });

    it('CONTROL: a URL no rule shapes leaves the function untouched', async function () {
        useConfig();
        var proto = sharedGetPrototype();
        var req = postRequest(proto, '/zzz', true);
        await lookupGet('/zzz', req);
        assert.deepEqual(Object.keys(proto.get), []);
    });
});

// ─── 04 — source and dist pins ──────────────────────────────────────────────────
describe('#B1180 §04 — source and dist pins', function () {

    var GUARD_DELETE = "if ( !hasOwn(request, method) || typeof(request[method]) == 'undefined' ) {";
    var GUARD_MATCH  = "if ( !hasOwn(request, requestMethod) || typeof(request[requestMethod]) == 'undefined' ) {";
    var OLD_DELETE   = "if ( typeof(request[method]) == 'undefined' ) {";
    var OLD_MATCH    = "if ( typeof(request[requestMethod]) == 'undefined' ) {";
    var RESTORE      = 'if ( snapshot.owned ) {';

    it('source: the owned snapshot, the owned restore and both own-bag guards are live', function () {
        var live = strip.all(fs.readFileSync(ROUTING_SRC, 'utf8'));
        assert.ok(live.indexOf('var owned = hasOwn(request, key);') > -1, 'the snapshot records own-ness');
        assert.ok(live.indexOf(RESTORE) > -1, 'the restore puts back an owned `undefined`');
        assert.ok(live.indexOf(GUARD_DELETE) > -1, 'the DELETE-branch guard');
        assert.ok(live.indexOf(GUARD_MATCH) > -1, 'the fitsWithRequirements guard');
    });

    it('source: the typeof-only guards survive in comments only', function () {
        var raw = fs.readFileSync(ROUTING_SRC, 'utf8');
        var live = strip.all(raw);
        assert.equal(live.indexOf(OLD_DELETE), -1, 'no live typeof-only DELETE guard');
        assert.equal(live.indexOf(OLD_MATCH), -1, 'no live typeof-only matcher guard');
        assert.ok(raw.indexOf(OLD_DELETE) > -1 && raw.indexOf(OLD_MATCH) > -1, 'CONTROL: the was-lines are in the raw text, so the strip ran');
    });

    it('dist: gina.js carries the owned restore', function () {
        assert.ok(fs.readFileSync(DIST_JS, 'utf8').indexOf(RESTORE) > -1, 'rebuild the bundle (lib/routing is browser-bundled)');
    });

    it('dist: gina.min.js carries the `owned` snapshot property (property names survive minification)', function () {
        var min = fs.readFileSync(DIST_MIN, 'utf8');
        assert.ok(min.indexOf('owned:') > -1, 'rebuild the bundle (lib/routing is browser-bundled)');
        assert.ok(min.indexOf('ownValues') > -1, 'CONTROL: the bundle that holds the snapshot');
    });
});
