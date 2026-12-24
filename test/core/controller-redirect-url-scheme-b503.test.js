'use strict';
/**
 * #B503 — a redirect route whose `param.url` has no scheme.
 *
 * `"param": { "control": "redirect", "url": "web-echo" }` reaches redirect()'s `url && !path` branch, which
 * prefixed the url with `req.scheme`. Node sets `req.scheme` on an HTTP/2 request only (from `:scheme`), so over
 * HTTP/2 the route answered `https://web-echo` and over HTTP/1.1 `undefined://web-echo`. Now, when `req.scheme`
 * is unset, a proxied request takes the client-facing scheme gina derived for it (#B367: the request's
 * `_ginaProxyHostname`), a direct one the bundle's `server.scheme`; HTTP/2 and an application-set `req.scheme`
 * are unchanged.
 *
 * This file drives the REAL redirect() through createTestInstance (the #B1137 test's harness), with real
 * HTTP/1.1 and HTTP/2 (h2c) responses.
 *
 * §01 — source pin (comment lines dropped): the url branch no longer concatenates a bare `req.scheme`.
 * §02 — HTTP/1.1: direct http and https bundles, a proxied request, a slot that is not http(s); controls: an
 *       absolute url, a `req.scheme` set by the application, keep-params on the result.
 * §03 — HTTP/2 (h2c), controls: Node's own `req.scheme` wins, proxied or not.
 *
 * Seam: GINA_B503_CONTROLLER names another controller file (a pre-fix copy) for a red-first run; the CONTROL
 * tests pass on both.
 */
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var path   = require('path');
var http   = require('http');
var http2  = require('http2');
var Module = require('module');

var FW      = require('../fw');
var SRC_CTL = process.env.GINA_B503_CONTROLLER || path.join(FW, 'core/controller/controller.js');

/**
 * Drop full-line comments so a pin cannot be satisfied by prose.
 *
 * @inner
 * @param {string} src
 * @returns {string}
 */
function live(src) {
    return src.split('\n').filter(function (l) {
        var t = l.trim();
        return !( t.indexOf('//') === 0 || t.indexOf('/*') === 0 || t.indexOf('*') === 0 );
    }).join('\n');
}

describe('#B503 §01 — the url branch no longer concatenates a bare `req.scheme`', function () {
    it('no live line reads `req.scheme + \'://\' + url`', function () {
        var src = live(fs.readFileSync(SRC_CTL, 'utf8'));
        // CONTROL on the strip: a live line of redirect(), present before and after the fix, survives it.
        assert.match(src, /var url\s+= req\.routing\.param\.url;/);
        assert.equal(src.split("req.scheme + '://' + url").length - 1, 0);
    });
});

var BOOTSTRAPPED = false;
/**
 * Load gina's helpers and globals once, as the #B1137 test does.
 *
 * @inner
 * @returns {void}
 */
function bootstrap() {
    if (BOOTSTRAPPED) return;
    process.env.NODE_PATH = (process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '') + FW;
    Module._initPaths();
    require(path.join(FW, 'helpers'));
    require(path.join(FW, '..', '..', 'utils', 'prototypes'));
    setPath('gina', { core: path.join(FW, 'core') });
    BOOTSTRAPPED = true;
}

var STATUS_CODES = { '200': 'OK', '301': 'Moved Permanently', '302': 'Found', '303': 'See Other', '404': 'Not Found', '500': 'Internal Server Error' };
var SuperController = null, LIB = null, CUR = null, S1 = null, S2 = null, P1 = 0, P2 = 0, ARM_N = 0, SAVED_LOGGER = {};

/**
 * The stand-in router: builds the request's routing and the test instance, then calls redirect().
 *
 * @inner
 * @param {http.IncomingMessage|http2.Http2ServerRequest} req
 * @param {http.ServerResponse|http2.Http2ServerResponse} res
 * @returns {void}
 */
function onRequest(req, res) {
    var rec = CUR;
    if (!rec || req.headers['x-arm'] !== rec.id) { res.writeHead(599); res.end('no arm'); return; }
    var param = JSON.parse(JSON.stringify(rec.param));
    req.routing = { rule: 'go@b', name: 'go@b', url: '/x', bundle: 'b', method: 'GET, POST', param: param };
    req.get = {}; req.post = {}; req.params = {}; req._ginaReqId = 'REQ-B503';
    if (rec.reqScheme) req.scheme = rec.reqScheme;                    // an application middleware (HTTP/1.1 only)
    req._ginaIsProxyHost = !!rec.proxy;                               // the per-request slot isaac sets (#B65/#B367)
    if (rec.proxy) { req._ginaProxyHostname = rec.proxy; req._ginaProxyHost = rec.proxy.replace(/^[a-z]+:\/\//, ''); }
    var next = function () {};
    var p = null;
    try {
        var inst = SuperController.createTestInstance({ req: req, res: res, next: next, options: {
            rule: 'go@b', control: 'redirect', encoding: 'utf8', isXMLRequest: false, isUsingTemplate: false,
            conf: {
                bundle: 'b', env: 'dev', encoding: 'utf8',
                hostname: rec.scheme + '://127.0.0.1:' + rec.port, host: '127.0.0.1:' + rec.port,
                server: { scheme: rec.scheme, webroot: '/', protocolShort: rec.h2 ? 'http/2' : 'http/1.1',
                    coreConfiguration: { statusCodes: STATUS_CODES, mime: { html: 'text/html', json: 'application/json' } } },
                content: { routing: { 'go@b': { url: '/x', bundle: 'b', method: 'GET, POST', param: param } }, templates: { _common: {} } }
            } } });
        p = inst.redirect(req, res, next);
    } catch (e) {
        rec.syncThrow = e;
    }
    Promise.resolve(p).then(function () {
        var tries = 0;
        (function poll() {
            if (res.headersSent || tries >= 12) { if (!res.headersSent) { res.writeHead(598); res.end(); } rec.settled = 'resolved'; return; }
            tries++; setTimeout(poll, 25);
        })();
    }, function (err) {
        rec.settled = 'rejected'; rec.rejection = err;
        if (!res.headersSent) { res.writeHead(500); res.end(); }
    });
}

/**
 * One HTTP/1.1 or h2c GET to `/x?t=1`, carrying the arm id.
 *
 * @inner
 * @param {boolean} useH2
 * @param {string} id
 * @returns {Promise<{status: number, location: ?string, error: ?string}>}
 */
function request(useH2, id) {
    return new Promise(function (resolve) {
        if (!useH2) {
            var r = http.request({ host: '127.0.0.1', port: P1, path: '/x?t=1', method: 'GET', agent: false, headers: { 'x-arm': id, 'connection': 'close' } }, function (resp) {
                resp.resume();
                resp.on('end', function () { resolve({ status: resp.statusCode, location: (typeof(resp.headers.location) == 'string') ? resp.headers.location : null }); });
            });
            r.on('error', function (e) { resolve({ error: e.code || e.message }); });
            r.end();
            return;
        }
        var client = http2.connect('http://127.0.0.1:' + P2), out = { status: null, location: null };
        client.on('error', function (e) { resolve({ error: e.code || e.message }); });
        var s = client.request({ ':method': 'GET', ':path': '/x?t=1', 'x-arm': id });
        s.on('response', function (h) { out.status = h[':status']; out.location = (typeof(h.location) == 'string') ? h.location : null; });
        s.on('data', function () {});
        s.on('end', function () { try { client.close(); } catch (e) {} resolve(out); });
        s.end();
    });
}
function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

/**
 * Drive the real redirect() once and return what the client read.
 *
 * @inner
 * @param {object} o - `{ url, scheme, h2, proxy, reqScheme, keepParams }`
 * @returns {Promise<{status: number, location: ?string}>}
 */
async function drive(o) {
    var param = { control: 'redirect', url: o.url || 'web-echo' };
    if (o.keepParams) param['keep-params'] = true;
    var rec = { id: 'arm-' + (++ARM_N), param: param, scheme: o.scheme || 'http', h2: !!o.h2, proxy: o.proxy || null,
        reqScheme: o.reqScheme || null, port: o.h2 ? P2 : P1, settled: null, rejection: null, syncThrow: null };
    setContext('gina', { config: { bundle: 'b', env: 'dev', getRouting: function () { return {}; },
        envConf: { b: { dev: { hostname: rec.scheme + '://127.0.0.1:' + rec.port, server: { webroot: '/' } } } } } });
    CUR = rec;
    var client = await request(rec.h2, rec.id);
    for (var k = 0; k < 60 && rec.settled === null; k++) { await wait(10); }
    CUR = null;
    assert.equal(rec.syncThrow, null, 'harness: redirect() threw synchronously');
    assert.equal(rec.settled, 'resolved', 'redirect() resolved' + (rec.rejection ? ' (' + rec.rejection.message + ')' : ''));
    return client;
}

before(async function () {
    bootstrap();
    process.env.NODE_SCOPE_IS_LOCAL = 'false';
    delete require.cache[require.resolve(SRC_CTL)];
    SuperController = require(SRC_CTL);
    LIB = require(path.join(FW, 'lib'));
    ['debug', 'info', 'warn', 'error'].forEach(function (lv) { SAVED_LOGGER[lv] = LIB.logger[lv]; LIB.logger[lv] = function () {}; });
    S1 = http.createServer(onRequest);
    S2 = http2.createServer(); S2.on('request', onRequest);
    P1 = await new Promise(function (r) { S1.listen(0, '127.0.0.1', function () { r(S1.address().port); }); });
    P2 = await new Promise(function (r) { S2.listen(0, '127.0.0.1', function () { r(S2.address().port); }); });
});

after(async function () {
    if (LIB) { Object.keys(SAVED_LOGGER).forEach(function (k) { LIB.logger[k] = SAVED_LOGGER[k]; }); }
    await Promise.all([S1, S2].filter(Boolean).map(function (s) { return new Promise(function (r) { s.close(function () { r(); }); }); }));
});

describe('#B503 §02 — a scheme-less `param.url` over HTTP/1.1', function () {
    it('02.1 a direct request to an http bundle answers `http://web-echo`', async function () {
        var r = await drive({ scheme: 'http' }); assert.equal(r.status, 301); assert.equal(r.location, 'http://web-echo');
    });
    it('02.2 a direct request to an https bundle answers `https://web-echo`', async function () {
        var r = await drive({ scheme: 'https' }); assert.equal(r.location, 'https://web-echo');
    });
    it('02.3 a proxied request takes its client-facing scheme: `https://web-echo` from an http bundle', async function () {
        var r = await drive({ scheme: 'http', proxy: 'https://public.example' }); assert.equal(r.location, 'https://web-echo');
    });
    it('02.4 a proxied slot that does not start with http(s):// is not trusted: the bundle\'s scheme', async function () {
        var r = await drive({ scheme: 'http', proxy: 'ftp://public.example' }); assert.equal(r.location, 'http://web-echo');
    });
    it('02.5 CONTROL: an absolute `param.url` is sent as written', async function () {
        var r = await drive({ url: 'https://other.example/a', scheme: 'http' }); assert.equal(r.location, 'https://other.example/a');
    });
    it('02.6 CONTROL: a `req.scheme` set by the application wins', async function () {
        var r = await drive({ scheme: 'http', reqScheme: 'https' }); assert.equal(r.location, 'https://web-echo');
    });
    it('02.7 keep-params does not carry the caller\'s query to the other origin', async function () {
        var r = await drive({ scheme: 'http', keepParams: true }); assert.equal(r.location, 'http://web-echo');
    });
});

describe('#B503 §03 — HTTP/2 (h2c) keeps Node\'s own `req.scheme` (CONTROLS)', function () {
    it('03.1 a direct h2c request answers `http://web-echo`', async function () {
        var r = await drive({ h2: true, scheme: 'http' }); assert.equal(r.location, 'http://web-echo');
    });
    it('03.2 an h2c request stays `http://web-echo` when proxied and the bundle says https', async function () {
        var r = await drive({ h2: true, scheme: 'https', proxy: 'https://public.example' }); assert.equal(r.location, 'http://web-echo');
    });
});
