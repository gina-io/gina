/**
 * #B1208 / #B1200 — drainAfterAnswer(): over HTTP/1.1, what is left of a refused body is read and dropped, for a
 * bounded time, then the connection is closed if that body has not ended.
 *
 * 01  source pins (comment-stripped): the helper is declared once, at the scope of its module (#B1209 moved it, with its
 *     bounds, from core/server.js to core/server.drain-after-answer.js), and the places that refuse a
 *     request while its body is arriving call it: after their answer, the multipart refusals' stop, the parser's
 *     'error', the 431 of the byte counter and the 413 (the last two leave their request.destroy() to HTTP/2); ahead of
 *     its answer, the 431 read from the content-length, only when the connection closes after it.
 * 02  the helper, extracted from the source and run on stand-ins with short bounds: what it leaves alone (HTTP/2, no
 *     socket, a body already read), the end of the body, the two bounds, an answer still being produced, the last answer
 *     of a connection, a socket with no destroySoon() (Bun), and that no listener or override outlives it.
 * 03  the helper on a real http server: which request pipelined behind a refused body is run, and
 *     the bounds where a stand-in cannot tell: a body nobody had started to read, an answer stuck on its client (on
 *     Bun the first is skipped, and the second before 1.4.3: see there).
 *
 * Seams: B1208_SERVER_SRC=<path to a core/server.js> and B1208_HELPER_SRC=<path to a core/server.drain-after-answer.js>
 * read THOSE files (red-first on the files before this change: every 01 arm fails and the 02 arms are cancelled, their
 * before() finding no helper).
 *
 * The booted-bundle arms: test/integration/container-boot-h1-refused-body-b1208.test.js.
 */
var { describe, it, before } = require('node:test');
var assert       = require('node:assert/strict');
var path         = require('path');
var fs           = require('fs');
var EventEmitter = require('events');
var http         = require('http');
var net          = require('net');

var FW         = require('../fw');
var SERVER_SRC = process.env.B1208_SERVER_SRC || path.join(FW, 'core/server.js');
// #B1209 — the helper and its bounds live in their own module, which core/server.js and core/server.isaac.js require
var HELPER_SRC = process.env.B1208_HELPER_SRC || path.join(FW, 'core/server.drain-after-answer.js');
var LF         = '\n';
var DECL       = 'var drainAfterAnswer = function(request, response, cap) {';

function stripComments(src) { return src.split(LF).filter(function (l) { return !/^\s*(\/\/|\/\*|\*)/.test(l); }).join(LF); }
function countOf(text, needle) { return text.split(needle).length - 1; }
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

/** The helper, extracted from its module; the function returned takes its three bounds. */
function lift() {
    var raw = fs.readFileSync(HELPER_SRC, 'utf8');
    var a = raw.indexOf(DECL), b = raw.indexOf('\nmodule.exports = {', a);
    assert.ok(a > -1 && b > a, '[instrument] the helper is located');
    return new Function('DRAIN_AFTER_ANSWER_MS', 'DRAIN_AFTER_ANSWER_BYTES', 'DRAIN_ANSWER_WAIT_MS', raw.slice(a, b) + LF + 'return drainAfterAnswer;');
}

// ─── 01 — source pins ─────────────────────────────────────────────────────────
describe('01 - #B1208 source pins (comment-stripped)', function () {
    var active;
    before(function () { active = stripComments(fs.readFileSync(SERVER_SRC, 'utf8')); });

    function region(from, to) {
        assert.equal(countOf(active, from), 1, '[instrument] its first anchor is unique: ' + from);
        var a = active.indexOf(from), b = active.indexOf(to, a);
        assert.ok(b > a, '[instrument] the region is located: ' + from);
        return active.slice(a, b);
    }

    it('01.1  the helper is declared once, at the scope of its module, and seven places of core/server.js call it (#B1209: the two control bodies)', function () {
        var helper = stripComments(fs.readFileSync(HELPER_SRC, 'utf8'));
        assert.equal(countOf(helper, LF + DECL), 1);
        assert.equal(countOf(active, 'drainAfterAnswer('), 7);
        assert.match(helper, /\nvar DRAIN_AFTER_ANSWER_MS\s*= 2000;/);
        assert.match(helper, /\nvar DRAIN_ANSWER_WAIT_MS\s*= 30000;/);
        assert.match(helper, /\nvar DRAIN_AFTER_ANSWER_BYTES\s*= 8 \* 1024 \* 1024;/);
    });

    it("01.2  the multipart refusals' stop drains when there is no HTTP/2 stream to close", function () {
        assert.match(region('var stopRefusedMultipart = function stopRefusedMultipart() {', "busboy.on('error'"),
            /var isStreamClosing = closeStreamAfterAnswer\(request\);\s*if \( !isStreamClosing \) \{ drainAfterAnswer\(request, response, maxSize\); \}/);
    });

    it("01.3  the parser's 'error' drains after its 400", function () {
        var parse = region("busboy.on('error', function onBusboyError(err) {", "busboy.on('finish'");
        var at400 = parse.indexOf("throwError(response, 400, 'Malformed multipart/form-data request', next);");
        assert.ok(at400 > -1 && parse.indexOf('drainAfterAnswer(request, response, maxSize);') > at400);
    });

    it('01.4  the 431 of the byte counter and the 413 drain after their answer, and destroy the request only when nothing is drained', function () {
        assert.match(region('function onMultipartChunk(chunk) {', 'delete busboy.on;'),
            /throwError\(response, 431,[^\n]*\n\s*\}\s*closeStreamAfterAnswer\(request\);\s*if \( drainAfterAnswer\(request, response, maxSize\) \) \{ return; \}\s*try \{ request\.destroy\(\) \}/);
        assert.match(region("throwError(response, 413, 'Request body exceeded maximum size", "request.on('end', function onEnd() {"),
            /closeStreamAfterAnswer\(request\);\s*if \( drainAfterAnswer\(request, response\) \) \{ return \}\s*try \{ request\.destroy\(\) \}/);
    });

    it('01.5  the 431 read from the content-length drains ahead of its answer, only when the connection closes after it', function () {
        assert.match(region('if (maxSize && fileSize > maxSize) {', 'var uploadDir ='),
            /if \( response\.shouldKeepAlive === false \) \{ drainAfterAnswer\(request, response, maxSize\); \}\s*var answered = throwError\(response, 431,/);
    });
});

// ─── 02 — the helper, on stand-ins ────────────────────────────────────────────
describe('02 - #B1208 drainAfterAnswer (extracted from core/server.drain-after-answer.js), on stand-ins', function () {
    var MS = 60, BYTES = 1000, WAIT = 400, make;
    before(function () { make = lift(); });

    /** The surfaces the helper reads. The socket's destroySoon sits on its prototype, as net.Socket's does. */
    function scene(opts) {
        opts = opts || {};
        var calls = [];
        var proto = Object.create(EventEmitter.prototype);
        if (!opts.isBun) { proto.destroySoon = function () { calls.push('destroySoon'); this.destroyed = true; }; }
        var socket = Object.create(proto);
        EventEmitter.call(socket);
        socket.destroyed = false;
        socket.setTimeout = function () {};
        socket.end = function () { calls.push('end'); };
        socket.destroy = function () { calls.push('destroy'); this.destroyed = true; };
        var request = new EventEmitter();
        request.socket = socket;
        request.readableEnded = false;
        request.pause  = function () { calls.push('pause'); };
        request.resume = function () { calls.push('resume'); };
        var response = new EventEmitter();
        response.writableFinished = !!opts.isAnswered;
        response.shouldKeepAlive  = !opts.isClosing;
        return { calls: calls, socket: socket, request: request, response: response, drain: make(MS, BYTES, WAIT),
            answer: function () { response.writableFinished = true; response.emit('finish'); } };
    }
    function assertClean(s) {
        assert.equal(s.request.listenerCount('data') + s.request.listenerCount('end') + s.response.listenerCount('finish') + s.socket.listenerCount('close'), 0, 'no listener is left');
        assert.equal(Object.prototype.hasOwnProperty.call(s.socket, 'destroySoon'), false, 'no override is left on the socket');
    }

    it('02.1  over HTTP/2, or with no live socket or no response: false, nothing done', function () {
        var s = scene();
        s.request.stream = { close: function () {} };
        assert.equal(s.drain(s.request, s.response), false);
        assertClean(s);
        assert.equal(s.drain(undefined, s.response), false);
        assert.equal(s.drain({ socket: null }, s.response), false);
        var gone = scene(); gone.socket.destroyed = true;
        assert.equal(gone.drain(gone.request, gone.response), false);
        var none = scene();
        assert.equal(none.drain(none.request, null), false);
        assert.deepEqual(s.calls.concat(gone.calls, none.calls), []);
    });

    it('02.2  a body already read to its end: true, nothing done', function () {
        var s = scene({ isAnswered: true });
        s.request.readableEnded = true;
        assert.equal(s.drain(s.request, s.response), true);
        assert.deepEqual(s.calls, []);
        assertClean(s);
    });

    it('02.3  the request is held until the answer has gone out, then read; its body ends within the bounds: the connection is left open, nothing outlives the drain', async function () {
        var s = scene();
        assert.equal(s.drain(s.request, s.response), true);
        assert.deepEqual(s.calls, ['pause']);
        s.answer();
        assert.deepEqual(s.calls, ['pause', 'resume']);
        s.request.emit('data', Buffer.alloc(400));
        s.request.emit('end');
        assertClean(s);
        await sleep(MS * 2);
        assert.deepEqual(s.calls, ['pause', 'resume'], 'the timer is cleared');
    });

    it('02.4  the time bound runs from the answer, not from the refusal', async function () {
        var s = scene();
        s.drain(s.request, s.response);
        await sleep(MS * 2);
        assert.deepEqual(s.calls, ['pause'], 'an answer still being produced is waited for');
        s.answer();
        assert.deepEqual(s.calls, ['pause', 'resume']);
        await sleep(MS * 2);
        assert.deepEqual(s.calls, ['pause', 'resume', 'destroySoon']);
        assertClean(s);
    });

    it('02.5  an answer that has gone out already: the time bound runs at once', async function () {
        var s = scene({ isAnswered: true });
        s.drain(s.request, s.response);
        await sleep(MS * 2);
        assert.deepEqual(s.calls, ['pause', 'resume', 'destroySoon']);
        assertClean(s);
    });

    it("02.5b an answer whose bytes are written but whose 'finish' is still to come: the request stays held until it", function () {
        var s = scene({ isAnswered: true });
        s.response.socket = s.socket; // Node.js detaches it at 'finish'
        s.drain(s.request, s.response);
        assert.deepEqual(s.calls, ['pause']);
        s.answer();
        assert.deepEqual(s.calls, ['pause', 'resume']);
        s.request.emit('end');
        assertClean(s);
    });

    it('02.6  the byte bound, once answered: the connection is closed on the chunk that passes it; a string chunk counts in bytes', function () {
        var s = scene({ isAnswered: true });
        s.drain(s.request, s.response);
        s.request.emit('data', 'é'.repeat(BYTES / 2));
        assert.deepEqual(s.calls, ['pause', 'resume'], 'at the bound: still read');
        s.request.emit('data', Buffer.alloc(1));
        assert.deepEqual(s.calls, ['pause', 'resume', 'destroySoon']);
        assertClean(s);
    });

    it("02.7  the request's own cap raises the byte bound and never lowers it", function () {
        var high = scene({ isAnswered: true });
        high.drain(high.request, high.response, BYTES * 3);
        high.request.emit('data', Buffer.alloc(BYTES * 3));
        assert.deepEqual(high.calls, ['pause', 'resume']);
        high.request.emit('data', Buffer.alloc(1));
        assert.deepEqual(high.calls, ['pause', 'resume', 'destroySoon']);
        [10, 0, NaN, undefined].forEach(function (cap) {
            var s = scene({ isAnswered: true });
            s.drain(s.request, s.response, cap);
            s.request.emit('data', Buffer.alloc(BYTES));
            assert.deepEqual(s.calls, ['pause', 'resume'], 'cap ' + cap);
            s.request.emit('end');
        });
    });

    it('02.8  a client that asked for the close: Node.js\'s destroySoon() ends the writable side only, and the socket closes when the body ends', function () {
        var s = scene({ isClosing: true });
        s.response.once('finish', function () { s.socket.destroySoon(); }); // what _http_server does at 'finish', ahead of the helper
        s.drain(s.request, s.response);
        s.answer();
        assert.deepEqual(s.calls, ['pause', 'end', 'resume']);
        s.request.emit('end');
        assert.deepEqual(s.calls, ['pause', 'end', 'resume', 'destroySoon']);
        assertClean(s);
    });

    it('02.9  the client goes away during the drain: nothing is closed again, nothing outlives it', async function () {
        var s = scene({ isAnswered: true });
        s.drain(s.request, s.response);
        s.socket.destroyed = true;
        s.socket.emit('close');
        await sleep(MS * 2);
        assert.deepEqual(s.calls, ['pause', 'resume']);
        assertClean(s);
    });

    it('02.10 a socket with no destroySoon() (Bun): past a bound it is destroyed, and nothing is thrown', async function () {
        var s = scene({ isBun: true, isAnswered: true });
        s.drain(s.request, s.response);
        await sleep(MS * 2);
        assert.deepEqual(s.calls, ['pause', 'resume', 'destroy']);
        assertClean(s);
    });

    it('02.11 called twice for one request (two refusals, the second one pausing it again): one drain, which goes on', function () {
        var s = scene({ isAnswered: true });
        assert.equal(s.drain(s.request, s.response), true);
        s.request.pause();
        assert.equal(s.drain(s.request, s.response), true);
        assert.deepEqual(s.calls, ['pause', 'resume', 'pause', 'resume']);
        assert.equal(s.request.listenerCount('data'), 1);
        s.request.emit('end');
        assertClean(s);
    });

    it('02.12 an answer that never goes out is waited for a bounded time; a second refusal meanwhile does not let the body in', async function () {
        var s = scene();
        s.drain(s.request, s.response);
        s.drain(s.request, s.response);
        await sleep(WAIT / 2);
        assert.deepEqual(s.calls, ['pause']);
        await sleep(WAIT);
        assert.deepEqual(s.calls, ['pause', 'destroySoon']);
        assertClean(s);
    });

    it('02.13 an answer that closes a connection the client meant to keep: nothing more is read, whoever closes it', async function () {
        var node = scene(), bun = scene();
        node.response.once('finish', function () { node.socket.writableEnded = true; node.socket.destroySoon(); });
        node.drain(node.request, node.response);
        node.answer();
        node.drain(node.request, node.response);
        assert.deepEqual(node.calls, ['pause', 'destroySoon'], 'the destroySoon() called is the socket\'s own, and a second refusal reads nothing');
        node.socket.emit('close');
        assertClean(node);
        // Bun ends the writable side and leaves the socket open: the time bound closes it
        bun.response.once('finish', function () { bun.socket.writableEnded = true; });
        bun.drain(bun.request, bun.response);
        bun.answer();
        assert.deepEqual(bun.calls, ['pause']);
        await sleep(MS * 2);
        assert.deepEqual([node.calls, bun.calls], [['pause', 'destroySoon'], ['pause', 'destroySoon']]);
        assertClean(bun);
    });

    it('02.14 a client that asked for the close, on a runtime that does not set shouldKeepAlive (Bun): the body is read, within the bounds', async function () {
        var s = scene();
        s.request.headers = { connection: 'Close' };
        s.response.once('finish', function () { s.socket.writableEnded = true; });
        s.drain(s.request, s.response);
        s.answer();
        assert.deepEqual(s.calls, ['pause', 'resume']);
        await sleep(MS * 2);
        assert.deepEqual(s.calls, ['pause', 'resume', 'destroySoon']);
        assertClean(s);
    });
});

// ─── 03 — on a real server ────────────────────────────────────────────────────
describe('03 - #B1208 drainAfterAnswer on a real http server: the request pipelined behind a refused body', function () {
    // Bun before 1.4.3 ends a request as soon as its answer is written, then reads the rest of the body by itself, without
    // limit: no bound can hold there (measured on a plain server: 1.4.2 no; 1.4.3, 1.4.5 and 1.5.0 yes)
    var bun = ( process.versions.bun || '' ).split('.').map(function (n) { return parseInt(n, 10); });
    var UNBOUNDED = ( bun.length === 3 && bun[0] * 1e6 + bun[1] * 1e3 + bun[2] < 1004003 ) ? 'Bun ' + process.versions.bun + ' reads the rest of an answered body by itself (from 1.4.3 it does not)' : false;
    // the bundle drains that body only when response.shouldKeepAlive is false, and Bun leaves it true on a plain server
    var NEVER_RUN = process.versions.bun ? 'on Bun the bundle leaves this body to the runtime' : false;

    // under about 100 KB Node.js has parsed the whole body, and what follows it, before the refusal can hold the request
    var SIZES = [300 * 1024, 600 * 1024, 2 * 1024 * 1024];

    /** One refused POST and a second one written right behind its body; which ran, and which answers were read. */
    async function pipelined(size, line, headers, answerHeaders) {
        var drain = lift()(2000, 8 * 1024 * 1024, 30000), ran = [], text = '';
        var server = http.createServer(function (req, res) {
            ran.push(req.url);
            if (req.url !== '/refused') { req.resume(); res.end('ok'); return; }
            req.once('data', function () {
                req.pause();
                res.writeHead(400, answerHeaders);
                res.end('no');
                drain(req, res);
            });
        });
        await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
        var so = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true }), isClosed = false;
        so.on('data', function (d) { text += d; });
        so.on('error', function () {});
        so.on('close', function () { isClosed = true; });
        so.write('POST /refused ' + line + '\r\nHost: x\r\n' + headers + 'Content-Length: ' + size + '\r\n\r\n');
        so.write(Buffer.alloc(size, 97));
        so.write('POST /pay HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhi');
        for (var i = 0; i < 100 && !isClosed && ran.length < 2; ++i) { await sleep(10); }
        await sleep(100);
        so.destroy();
        server.closeAllConnections();
        await new Promise(function (r) { server.close(r); });
        return { ran: ran, answers: (text.match(/HTTP\/1\.1 \d{3}/g) || []).map(function (l) { return Number(l.slice(9)); }) };
    }

    it('03.1  CONTROL — a kept-alive connection: it is run, and answered', async function () {
        for (var size of SIZES) { assert.deepEqual(await pipelined(size, 'HTTP/1.1', '', {}), { ran: ['/refused', '/pay'], answers: [400, 200] }, size + ' bytes'); }
    });

    it('03.2  the client asked for the close: it is not run', async function () {
        for (var size of SIZES) { assert.deepEqual((await pipelined(size, 'HTTP/1.1', 'Connection: close\r\n', {})).ran, ['/refused'], size + ' bytes'); }
    });

    it('03.3  the answer closes a connection the client meant to keep (a response header, HTTP/1.0 keep-alive): it is not run', async function () {
        for (var size of SIZES) {
            assert.deepEqual((await pipelined(size, 'HTTP/1.1', '', { connection: 'close' })).ran, ['/refused'], 'a response header, ' + size + ' bytes');
            assert.deepEqual((await pipelined(size, 'HTTP/1.0', 'Connection: keep-alive\r\n', {})).ran, ['/refused'], 'HTTP/1.0, ' + size + ' bytes');
        }
    });

    it('03.4  a body nobody had started to read (the 431 read from the content-length): the byte bound holds there too', { skip: NEVER_RUN }, async function () {
        var MB = 1024 * 1024, drain = lift()(2000, 8 * MB, 30000), wrote = 0, isClosed = false, text = '';
        var server = http.createServer(function (req, res) { drain(req, res); res.writeHead(431); res.end('no'); });
        await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
        var so = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true }), piece = Buffer.alloc(64 * 1024, 97);
        so.on('data', function (d) { text += d; });
        so.on('error', function () {});
        so.on('close', function () { isClosed = true; });
        so.write('POST /refused HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ' + 256 * MB + '\r\n\r\n');
        while (!isClosed && wrote < 128 * MB) {
            wrote += piece.length;
            if (so.write(piece)) { await new Promise(setImmediate); }
            else { await new Promise(function (r) { so.once('drain', r); so.once('close', r); }); }
        }
        so.destroy();
        server.closeAllConnections();
        await new Promise(function (r) { server.close(r); });
        assert.match(text, /^HTTP\/1\.1 431 /);
        assert.ok(isClosed && wrote < 32 * MB, 'closed by the server, after ' + wrote + ' bytes');
    });

    it('03.5  an answer stuck on a client that writes its whole body and reads nothing: the connection is closed all the same', { skip: UNBOUNDED }, async function () {
        var MB = 1024 * 1024, drain = lift()(200, 8 * MB, 300), isClosed = false;
        var server = http.createServer(function (req, res) {
            req.socket.once('close', function () { isClosed = true; });
            req.once('data', function () { req.pause(); res.writeHead(413); res.end(Buffer.alloc(8 * MB, 98)); drain(req, res); });
        });
        await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
        var so = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true });
        so.on('error', function () {});
        so.pause();
        so.write('POST /refused HTTP/1.1\r\nHost: x\r\nContent-Length: ' + 6 * MB + '\r\n\r\n');
        so.write(Buffer.alloc(6 * MB, 97));
        for (var i = 0; i < 500 && !isClosed; ++i) { await sleep(10); }
        so.destroy();
        server.closeAllConnections();
        await new Promise(function (r) { server.close(r); });
        assert.ok(isClosed, 'closed by the server within 5 s; its bounds here are 200 and 300 ms');
    });
});
