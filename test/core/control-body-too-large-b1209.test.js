/**
 * #B1209 — over HTTP/1.1, a POST to /_gina/maintenance or /_gina/instrument whose body passes the 4 KB cap of the
 * control-body reader keeps its 400.
 *
 * The reader (`_readInstrumentBody`, one copy per engine) called req.destroy() right after its callback had answered
 * the 400: the connection was closed with the rest of the body unread, and a client still writing often read a reset
 * instead of the answer. The callbacks now hand the request to drainAfterAnswer() (#B1208, moved to
 * core/server.drain-after-answer.js so that both engines call it) ahead of their 400, and the reader no longer destroys
 * a request that a drain has taken (`req._ginaDrain`).
 *
 * 01  source pins (comment-stripped): the module declares the helper and its bounds; each engine requires it once and
 *     declares no copy; each reader destroys only a request no drain has taken; the four callbacks drain ahead of
 *     their 400.
 * 02  each engine's reader and callbacks, extracted from its file and run on a real http server (the drain is this
 *     tree's module), against clients that keep writing 16 KB pieces past 4 KB, kept-alive and `Connection: close`:
 *     every 400 is read, the drain takes every request, and the reader destroys none of them at the answer. The
 *     express path sets the request's encoding first, as core/server.js does; isaac's listener reads raw chunks.
 * 03  the reader on stand-ins: a request no drain has taken is still destroyed past the cap (CONTROL), one a drain has
 *     taken is not, and an HTTP/2 request, which drainAfterAnswer() leaves alone, is still destroyed.
 *
 * Seams (red first): B1209_SERVER_SRC / B1209_ISAAC_SRC read THOSE engine files (the files before this change: the
 * engine arms of 01 fail, the 02 arms lose answers and the reader destroys every request, 03.2 fails).
 */
var { describe, it, before } = require('node:test');
var assert       = require('node:assert/strict');
var path         = require('path');
var fs           = require('fs');
var http         = require('http');
var net          = require('net');
var EventEmitter = require('events');

var FW      = require('../fw');
var MODULE  = path.join(FW, 'core', 'server.drain-after-answer.js');
var ENGINES = [
    { name: 'server.js',       file: process.env.B1209_SERVER_SRC || path.join(FW, 'core', 'server.js'),       encoding: 'utf8', send400: 'response\\.statusCode = 400;' },
    { name: 'server.isaac.js', file: process.env.B1209_ISAAC_SRC  || path.join(FW, 'core', 'server.isaac.js'), encoding: null,   send400: 'return _(?:mt|instr)Send\\(400, ' }
];
var ENDPOINTS = [
    { path: '/_gina/maintenance', from: '── /_gina/maintenance', to: '── /_gina/instrument', callback: 'function(_mbErr, _mbBody) {', errorBranch: 'if ( _mbErr ) {' },
    { path: '/_gina/instrument',  from: '── /_gina/instrument',  to: '── Inspector SPA',     callback: 'function(_bErr, _body) {',     errorBranch: 'if (_bErr) {' }
];
var LF     = '\n';
var READER = 'function _readInstrumentBody(req, cb) {';
var GUARD  = 'if ( !req._ginaDrain ) { try { req.destroy(); } catch (e) {} }';
var MB     = 1024 * 1024;

function stripComments(src) { return src.split(LF).filter(function (l) { return !/^\s*(\/\/|\/\*|\*)/.test(l); }).join(LF); }
function countOf(text, needle) { return text.split(needle).length - 1; }
function escape(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** The reader's text, from its declaration to the brace that closes it at column 0. */
function readerText(src) {
    var a = src.indexOf(READER);
    assert.ok(a > -1 && src.indexOf(READER, a + 1) === -1, '[instrument] one reader declaration');
    var b = src.indexOf(LF + '}' + LF, a);
    assert.ok(b > a, '[instrument] the reader is closed');
    return src.slice(a, b + 3);
}

/** The region of one endpoint; its end anchor must FOLLOW its start (an anchor declared ahead reads -1 forever). */
function region(src, ep) {
    var a = src.indexOf(ep.from), b = src.indexOf(ep.to, a);
    assert.ok(a > -1 && b > a, '[instrument] the ' + ep.path + ' region is located');
    return src.slice(a, b);
}

/** The reader, extracted: it closes over nothing but globals. */
function liftReader(src) { return new Function(readerText(src) + LF + 'return _readInstrumentBody;')(); }

/**
 * The POST callback of one endpoint, extracted: from its keyword to the region's last `});`, which closes the
 * _readInstrumentBody(request, …) call. Only its error branch runs here, so the names it is given are those that
 * branch reads.
 */
function liftCallback(src, ep) {
    var text = region(src, ep), a = text.indexOf(ep.callback), b = text.lastIndexOf('});');
    assert.ok(a > -1 && b > a, '[instrument] the ' + ep.path + ' callback is located');
    return new Function('request', 'response', 'drainAfterAnswer', '_mtSend', '_instrSend', 'return ' + text.slice(a, b + 1));
}

/** isaac's _mtSend / _instrSend over HTTP/1.1: writeHead, then end with the JSON. */
function sendFor(response) {
    return function (status, payload) {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf8' });
        return response.end(JSON.stringify(payload));
    };
}

// ─── 01 — source pins ─────────────────────────────────────────────────────────
describe('01 - #B1209 source pins (comment-stripped)', function () {
    it('01.1  core/server.drain-after-answer.js declares the helper once, with its three bounds, and exports them', function () {
        var text = stripComments(fs.readFileSync(MODULE, 'utf8'));
        assert.equal(countOf(text, LF + 'var drainAfterAnswer = function(request, response, cap) {'), 1);
        assert.match(text, /\nvar DRAIN_AFTER_ANSWER_MS\s*= 2000;/);
        assert.match(text, /\nvar DRAIN_AFTER_ANSWER_BYTES\s*= 8 \* 1024 \* 1024;/);
        assert.match(text, /\nvar DRAIN_ANSWER_WAIT_MS\s*= 30000;/);
        var m = require(MODULE);
        assert.equal(typeof m.drainAfterAnswer, 'function');
        assert.deepEqual([m.DRAIN_AFTER_ANSWER_MS, m.DRAIN_AFTER_ANSWER_BYTES, m.DRAIN_ANSWER_WAIT_MS], [2000, 8 * MB, 30000]);
    });

    ENGINES.forEach(function (engine) {
        var raw, text;
        before(function () { raw = fs.readFileSync(engine.file, 'utf8'); text = stripComments(raw); });

        it('01.2  ' + engine.name + ' requires the module once and declares no copy of the helper or its bounds', function () {
            assert.equal((text.match(/\n(?:var|const) drainAfterAnswer\s*= require\('\.\/server\.drain-after-answer'\)\.drainAfterAnswer;/g) || []).length, 1);
            assert.equal(countOf(text, 'drainAfterAnswer = function('), 0);
            assert.equal((text.match(/\n(?:var|const) DRAIN_/g) || []).length, 0);
        });

        it('01.3  ' + engine.name + "'s reader destroys a request past the cap only when no drain has taken it", function () {
            var reader = stripComments(readerText(text));
            assert.equal(countOf(reader, GUARD), 1);
            assert.equal(countOf(reader, 'req.destroy()'), 1, 'no other destroy is left in the reader');
            assert.match(reader, new RegExp(escape("_finish(new Error('body too large'));") + '\\s*' + escape(GUARD) + '\\s*return;'));
        });

        ENDPOINTS.forEach(function (ep) {
            it('01.4  ' + engine.name + ' ' + ep.path + ': the callback drains ahead of its 400', function () {
                // the region's anchors are comment lines: it is cut from the raw text, then stripped
                assert.match(stripComments(region(raw, ep)), new RegExp(escape(ep.callback) + '\\s*' + escape(ep.errorBranch)
                    + '\\s*drainAfterAnswer\\(request, response\\);\\s*' + engine.send400));
            });
        });
    });

    it('01.5  server.isaac.js calls the helper at its two control endpoints only', function () {
        assert.equal(countOf(stripComments(fs.readFileSync(ENGINES[1].file, 'utf8')), 'drainAfterAnswer('), 2);
    });
});

// ─── 02 — on a real server ────────────────────────────────────────────────────
describe('02 - #B1209 the 400 of a control body past 4 KB is read over HTTP/1.1', function () {
    var TRIES = 12, drainAfterAnswer;
    before(function () { drainAfterAnswer = require(MODULE).drainAfterAnswer; });

    /** One client that announces 4 MB and keeps writing 16 KB pieces until it sees an answer (1.5 s at most). */
    function client(port, url, connection) {
        return new Promise(function (done) {
            var so = net.connect({ port: port, host: '127.0.0.1' }), text = '', isClosed = false, t0 = Date.now(), piece = Buffer.alloc(16384, 97);
            so.on('data', function (x) { text += x; });
            so.on('error', function () {});
            so.on('close', function () { isClosed = true; });
            so.write('POST ' + url + ' HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nConnection: ' + connection + '\r\nContent-Length: ' + 4 * MB + '\r\n\r\n');
            (function pump() {
                if (isClosed || /HTTP\/1\.1 \d{3}/.test(text) || Date.now() - t0 > 1500) {
                    setTimeout(function () { so.destroy(); done(text); }, 50);
                    return;
                }
                if (so.write(piece)) { setImmediate(pump); return; }
                var go = function () { so.removeListener('drain', go); so.removeListener('close', go); clearTimeout(tm); pump(); }, tm = setTimeout(go, 200);
                so.once('drain', go);
                so.once('close', go);
            })();
        });
    }

    async function drive(engine, ep, connection) {
        var src = fs.readFileSync(engine.file, 'utf8'), read = liftReader(src), make = liftCallback(src, ep);
        var seen = { answers: 0, drained: 0, destroyedAtAnswer: 0, texts: [] };
        var server = http.createServer(function (req, res) {
            var isAnswering = false;
            if (engine.encoding) { req.setEncoding(engine.encoding); }
            var callback = make(req, res, drainAfterAnswer, sendFor(res), sendFor(res));
            read(req, function (err, body) { isAnswering = true; return callback(err, body); });
            // registered after the reader's own listener: it sees, in the same 'data' event, what the reader did
            // right after its callback answered
            req.on('data', function () {
                if (!isAnswering) { return; }
                isAnswering = false;
                if (typeof req._ginaDrain == 'function') { seen.drained++; }
                if (req.destroyed) { seen.destroyedAtAnswer++; }
            });
        });
        await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
        for (var i = 0; i < TRIES; ++i) {
            var text = await client(server.address().port, ep.path, connection);
            if (/^HTTP\/1\.1 400 /.test(text) && text.indexOf(ep.path + ': body too large') > -1) { seen.answers++; }
            else { seen.texts.push(text.slice(0, 40)); }
        }
        server.closeAllConnections();
        await new Promise(function (r) { server.close(r); });
        return seen;
    }

    ENGINES.forEach(function (engine) {
        ENDPOINTS.forEach(function (ep) {
            ['keep-alive', 'close'].forEach(function (connection) {
                it('02  ' + engine.name + ' ' + ep.path + ', Connection: ' + connection + ': ' + TRIES + ' answers of ' + TRIES + ' read', async function () {
                    var seen = await drive(engine, ep, connection);
                    assert.equal(seen.drained, TRIES, 'the drain takes every request at its answer');
                    assert.equal(seen.destroyedAtAnswer, 0, 'the reader destroys none of them at the answer');
                    assert.equal(seen.answers, TRIES, 'answers read; the others began: ' + JSON.stringify(seen.texts));
                });
            });
        });
    });
});

// ─── 03 — the reader, on stand-ins ────────────────────────────────────────────
describe('03 - #B1209 the reader past its cap, on stand-ins', function () {
    var drainAfterAnswer;
    before(function () { drainAfterAnswer = require(MODULE).drainAfterAnswer; });

    /** A request that emits one 5000-byte chunk; `onAnswer` runs as the callback. */
    function run(engine, onAnswer, extra) {
        var read = liftReader(fs.readFileSync(engine.file, 'utf8'));
        var req = new EventEmitter(), out = { err: null };
        req.destroyed = false;
        req.destroy = function () { req.destroyed = true; };
        Object.assign(req, extra || {});
        read(req, function (err) { out.err = err; onAnswer(req); });
        req.emit('data', Buffer.alloc(5000, 97));
        out.destroyed = req.destroyed;
        return out;
    }

    ENGINES.forEach(function (engine) {
        it('03.1  CONTROL — ' + engine.name + ': a request no drain has taken is destroyed past the cap', function () {
            var out = run(engine, function () {});
            assert.equal(out.err && out.err.message, 'body too large');
            assert.equal(out.destroyed, true);
        });

        it('03.2  ' + engine.name + ': a request the callback has handed to a drain is not destroyed', function () {
            var out = run(engine, function (req) { req._ginaDrain = function () {}; });
            assert.equal(out.err && out.err.message, 'body too large');
            assert.equal(out.destroyed, false);
        });

        it('03.3  ' + engine.name + ': an HTTP/2 request, which drainAfterAnswer() leaves alone, is still destroyed', function () {
            var taken = null;
            var out = run(engine, function (req) { taken = drainAfterAnswer(req, new EventEmitter()); },
                { stream: { close: function () {} }, socket: new EventEmitter() });
            assert.equal(taken, false, 'the drain declines an HTTP/2 request');
            assert.equal(out.destroyed, true);
        });
    });
});
