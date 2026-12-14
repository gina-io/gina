'use strict';
/**
 * #B1193 (B) — redirect() logged its whole target at info: `<METHOD> [<code>] <target>`,
 * query string and fragment included (`core/controller/controller.js`, after the
 * writeHead of its 3xx exit). The target is a URL the action built: a target on another
 * site (an identity provider's authorize URL, a storage provider's signed URL) carries
 * values meant for that site (`state`, `login_hint`, a signature) that no other gina line
 * logs and that name-based redaction cannot all cover; a POST's session-less carry put
 * the request's fields there too. Measured 2026-12-11 on booted bundles (both engines):
 * every `[303]` line held `?inheritedData=…`. The fix: info logs the target without its
 * query and fragment, debug logs the full target (through the same redaction); the
 * Location header is unchanged. A same-site target's query is still logged by the
 * follow-up request's own access line.
 *
 * §01 — source pins (comment lines dropped).
 * §02 — the real redirect() through createTestInstance, real HTTP/1.1 responses: a target
 *       with a query and a fragment.
 * §03 — a POST's session-less carry: on the Location, not on the info line.
 * §04 — controls: a target without a query is logged as before, with no debug line.
 *
 * Harness: the #B1122 test's (`controller-redirect-status-b1122.test.js`), HTTP/1.1 only.
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var path   = require('path');
var http   = require('http');
var Module = require('module');

var FW      = require('../fw');
var SRC_CTL = path.join(FW, 'core/controller/controller.js');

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
function countOf(hay, needle) { return hay.split(needle).length - 1; }

var RAW  = fs.readFileSync(SRC_CTL, 'utf8');
var LIVE = live(RAW);
var PREFIX = "console.info(local.req.method.toUpperCase() +' ['+code+'] '+ ";

// ─── 01 — source pins ─────────────────────────────────────────────────────────
describe('#B1193 §01 — what the redirect exit logs', function () {

    it('CONTROL: the raw file holds the redirect info line (the strip cannot pass on an empty text)', function () {
        assert.ok(countOf(RAW, PREFIX) >= 1);
        assert.equal(countOf(LIVE, 'res.writeHead(code, headInfos);'), 1, 'the 3xx exit is still there');
    });

    it('the whole-target info line is gone from live code; info logs `_logTarget`, debug the full target', function () {
        assert.equal(countOf(LIVE, PREFIX + 'path);'), 0, 'no live info line logs `path`');
        assert.equal(countOf(LIVE, "var _logTarget = String(path).split('#')[0].split('?')[0];"), 1);
        assert.equal(countOf(LIVE, PREFIX + '_logTarget);'), 1);
        assert.equal(countOf(LIVE, "console.debug(local.req.method.toUpperCase() +' ['+code+'] '+ path);"), 1);
    });
});

// ─── harness (the #B1122 test's, HTTP/1.1) ────────────────────────────────────
var BOOTSTRAPPED = false;
function bootstrap() {
    if (BOOTSTRAPPED) return;
    process.env.NODE_PATH = (process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '') + FW;
    Module._initPaths();
    require(path.join(FW, 'helpers'));
    require(path.join(FW, '..', '..', 'utils', 'prototypes'));
    setPath('gina', { core: path.join(FW, 'core') });
    BOOTSTRAPPED = true;
}

var URL_T = 'https://login.example.test/login';
var URL_Q = 'https://login.example.test/authorize?response_type=code&state=S1b1193&login_hint=user%40example.test#frag1193';
var STATUS_CODES = { '200': 'OK', '301': 'Moved Permanently', '302': 'Found', '303': 'See Other', '404': 'Not Found', '500': 'Internal Server Error' };
var SuperController = null, LIB = null;
var CUR = null, S1 = null, P1 = 0;

function route(rule, param) { return { rule: rule, name: rule, url: '/x', bundle: 'b', method: 'GET', param: param }; }
function routingTable() { return { 'login@b': { url: '/login', bundle: 'b', method: 'GET', param: { control: 'login' } } }; }

function onRequest(req, res) {
    var rec = CUR;
    if (!rec || req.headers['x-arm'] !== rec.id) { res.writeHead(599); res.end('no arm'); return; }
    req.routing = JSON.parse(JSON.stringify(rec.current));
    req.get = {}; req.post = rec.post ? JSON.parse(JSON.stringify(rec.post)) : {}; req.params = {}; req._ginaReqId = 'REQ-B1193';
    var next = function () {};
    var p = null;
    try {
        var inst = SuperController.createTestInstance({ req: req, res: res, next: next, options: {
            rule: rec.current.rule, control: 'y', encoding: 'utf8', isXMLRequest: false, isUsingTemplate: false,
            conf: {
                bundle: 'b', env: 'dev', encoding: 'utf8',
                hostname: 'http://127.0.0.1:' + P1, host: '127.0.0.1:' + P1,
                server: { scheme: 'http', webroot: '/', protocolShort: 'http/1.1',
                    coreConfiguration: { statusCodes: STATUS_CODES, mime: { html: 'text/html', json: 'application/json' } } },
                content: { routing: routingTable(), templates: { _common: {} } }
            } } });
        p = inst.redirect.apply(inst, rec.args);
    } catch (e) {
        rec.syncThrow = e;
    }
    Promise.resolve(p).then(function () {
        rec.settled = 'resolved';
        if (!res.headersSent) { res.writeHead(598); res.end(); }
    }, function (err) {
        rec.settled = 'rejected'; rec.rejection = err;
        if (!res.headersSent) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('router stand-in: redirect() rejected'); }
    });
}

function h1(id, method) {
    return new Promise(function (resolve) {
        var r = http.request({ host: '127.0.0.1', port: P1, path: '/x', method: method, agent: false,
            headers: { 'x-arm': id, 'connection': 'close' } }, function (resp) {
            resp.resume();
            resp.on('end', function () { resolve({ status: resp.statusCode, location: resp.headers.location || null }); });
        });
        r.on('error', function (e) { resolve({ error: e.code || e.message }); });
        r.setTimeout(5000, function () { r.destroy(new Error('client timeout')); });
        r.end();
    });
}
function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

var ARM_N = 0;
/**
 * Drive the real redirect() once; return what the client received and the logger lines.
 *
 * @inner
 * @param {object} o - `{ current, args, method, post }`
 * @returns {Promise<{settled: string, client: object, info: string[], debug: string[]}>}
 */
async function drive(o) {
    var rec = { id: 'arm-' + (++ARM_N), current: o.current, args: o.args, post: o.post || null,
        settled: null, rejection: null, syncThrow: null, info: [], debug: [] };
    setContext('gina', { config: { bundle: 'b', env: 'dev', getRouting: routingTable,
        envConf: { b: { dev: { hostname: 'http://127.0.0.1:' + P1, server: { webroot: '/' } } } } } });
    CUR = rec;
    var client = await h1(rec.id, o.method || 'GET');
    for (var k = 0; k < 40 && rec.settled === null; k++) { await wait(10); }
    CUR = null;
    assert.equal(rec.syncThrow, null, 'harness: redirect() threw synchronously');
    assert.equal(rec.settled, 'resolved', 'redirect() resolved' + (rec.rejection ? ' (rejected: ' + rec.rejection.message + ')' : ''));
    return { client: client, info: rec.info, debug: rec.debug };
}

var SAVED_LOGGER = {};
before(async function () {
    bootstrap();
    process.env.NODE_SCOPE_IS_LOCAL = 'false';
    delete require.cache[require.resolve(SRC_CTL)];
    SuperController = require(SRC_CTL);
    LIB = require(path.join(FW, 'lib'));
    ['debug', 'info', 'warn'].forEach(function (lv) {
        SAVED_LOGGER[lv] = LIB.logger[lv];
        LIB.logger[lv] = function () {
            var line = Array.prototype.slice.call(arguments).map(String).join(' ');
            if (CUR && (lv === 'info' || lv === 'debug') && / \[30[1-8]\] /.test(line)) { CUR[lv].push(line); }
        };
    });
    S1 = http.createServer(onRequest);
    P1 = await new Promise(function (r) { S1.listen(0, '127.0.0.1', function () { r(S1.address().port); }); });
});

after(async function () {
    if (LIB) { Object.keys(SAVED_LOGGER).forEach(function (k) { LIB.logger[k] = SAVED_LOGGER[k]; }); }
    if (S1) { await new Promise(function (r) { S1.close(function () { r(); }); }); }
});

// ─── 02 — a target with a query and a fragment ────────────────────────────────
describe('#B1193 §02 — a target with a query and a fragment', function () {

    it('info logs the target without its query and fragment; debug logs it whole; the Location is unchanged', async function () {
        var r = await drive({ current: route('q-form@b', { control: 'y' }), args: [URL_Q] });
        assert.equal(r.client.status, 301);
        assert.equal(r.client.location, URL_Q, 'the Location still carries the whole target');
        assert.deepEqual(r.info, ['GET [301] https://login.example.test/authorize'], 'info: ' + JSON.stringify(r.info));
        assert.equal(r.debug.length, 1, 'one debug line: ' + JSON.stringify(r.debug));
        assert.ok(r.debug[0].indexOf('state=S1b1193') > -1 && r.debug[0].indexOf('#frag1193') > -1, r.debug[0]);
    });
});

// ─── 03 — the session-less carry ──────────────────────────────────────────────
describe('#B1193 §03 — a POST\'s session-less carry', function () {

    it('rides the 303 Location, not the info line (debug keeps it)', async function () {
        var r = await drive({ current: route('carry@b', { control: 'y' }), args: [URL_T], method: 'POST', post: { f1: 'b1193A' } });
        assert.equal(r.client.status, 303);
        assert.ok(String(r.client.location).indexOf(URL_T + '?inheritedData=') === 0, 'carried on the Location: ' + r.client.location);
        assert.deepEqual(r.info, ['GET [303] ' + URL_T], 'info: ' + JSON.stringify(r.info));
        assert.equal(r.debug.length, 1, 'debug: ' + JSON.stringify(r.debug));
        assert.ok(r.debug[0].indexOf('inheritedData=') > -1 && r.debug[0].indexOf('b1193A') > -1, r.debug[0]);
    });
});

// ─── 04 — controls ────────────────────────────────────────────────────────────
describe('#B1193 §04 — controls', function () {

    it('CONTROL: a target without a query is logged whole at info, with no debug line', async function () {
        var r = await drive({ current: route('plain@b', { control: 'y' }), args: [URL_T] });
        assert.equal(r.client.status, 301);
        assert.equal(r.client.location, URL_T);
        assert.deepEqual(r.info, ['GET [301] ' + URL_T]);
        assert.deepEqual(r.debug, []);
    });
});
