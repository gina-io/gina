/**
 * #B1208 / #B1200 — over HTTP/1.1, what is left of a body whose request gina refuses while it is still arriving is
 * read and dropped, for a bounded time.
 *
 * gina answers some requests before their body has been read whole: the refusals the multipart parse gives (an
 * unconfigured upload group, a text-field cap, a write error…), the 400 of a body that is not multipart, the 431 of a
 * body with no content-length past `upload.maxFieldsSize`, the 413 past `server.maxBodySize`. Over HTTP/1.1 the rest of
 * that body is still on the connection. Left unread (the 400s and 500s), it stalled a kept-alive connection until the
 * keep-alive timeout, about six seconds, and the next request sent on it with it. Cut at once (the 431, the 413), the
 * connection was reset and a client still writing often read the reset instead of the answer.
 *
 * This file boots the REAL bin/gina-container with one bundle and drives raw HTTP/1.1 connections, as a proxy with a
 * pool of connections does: the test writes a refused request, then the next one on the SAME socket.
 *   C0       control — an accepted upload, then a GET on the same connection
 *   N1–N6    a refusal with 300 KB or more of body behind it, then a GET on the same connection: an unconfigured group
 *            (behind a staged part, which goes), a malformed body, a text-field cap, a write error, the counted 431, the 413
 *   N7       a refused upload and a GET written in one go (pipelined): both answered, in order
 *   W1–W4    a client that keeps writing while it is refused reads its answer, WRITER_TRIES times out of as many: the 413,
 *            the counted 431, a 400 and the 431 read from the content-length on a `Connection: close` request
 *   L1, L2   the bounds — a client that ignores the answer and keeps writing, slowly then as fast as it can, is cut
 *   H2       control — the same refusal over HTTP/2: answered, its stream closed with NO_ERROR, the session usable
 *
 * Instrument: on the tree before this change N1–N7, L1 and L2 fail every time (no next answer, no close within the
 * window), W4 every time, W1 in most runs; W2 and W3 lose one in a few tries out of a hundred, so a green there says
 * little on its own. C0 and H2 pass on both trees.
 *
 * Isolation: a throwaway HOME and project under os.tmpdir(), its own port window (14950), a self-signed certificate
 * under that HOME, project:rm + rmSync at teardown.
 *
 * Seams, for a reading by hand:
 *   B1208_GINA_ROOT=<tree> boots THAT tree's launcher against a project scaffolded by THAT tree's CLI;
 *   B1208_RUNTIME=<path to a bun binary> runs the bundle on it (from Bun 1.4 for HTTP/1.1 on an HTTP/2 server);
 *            before Bun 1.4.3, L2 fails: it reads the rest of a refused body by itself. With B1208_PLAIN, Bun deals by
 *            itself with a connection the client asked to close, so W4 and the `close` round of L2 fail on 1.4.3 too;
 *   B1208_PLAIN=1 serves plain HTTP/1.1 instead of HTTP/2 over TLS with its HTTP/1.1 fallback (H2 is skipped);
 *   B1208_ENGINE=express does the same on that engine (needs NODE_PATH to reach an `express`).
 *
 * Run standalone:
 *   node --test test/integration/container-boot-h1-refused-body-b1208.test.js
 */
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var net    = require('net');
var tls    = require('tls');
var http2  = require('http2');
var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var crypto = require('crypto');
var { spawnSync, spawn, execFileSync } = require('child_process');

// ---------------------------------------------------------------------------
// Throwaway environment
// ---------------------------------------------------------------------------

var STAMP      = Date.now();
var FAKE_HOME  = path.join(os.tmpdir(), 'gina-b1208-home-' + STAMP);
var GINA_HOME  = path.join(FAKE_HOME, '.gina');
var PROJ       = 'b1208rb' + STAMP;
var PROJ_DIR   = path.join(FAKE_HOME, 'proj');
var STAGING    = path.join(FAKE_HOME, 'staging');
var PORT_START = 14950;

var BOOT_TIMEOUT_MS  = 25000;
var POLL_INTERVAL_MS = 250;
var KB = 1024, MB = 1024 * 1024;
var CAP          = MB;          // upload.maxFieldsSize and server.maxBodySize of the throwaway bundle
var LEFT         = 300 * KB;    // the body left behind a refusal: over what the sockets' buffers hide
var ANSWER_MS    = 10000;       // for a first answer, on a loaded host
var NEXT_MS      = 4000;        // for the next answer on the connection: the stall was about 6 s
var WRITER_TRIES = 12;
var DRAIN_MS     = 2000;        // the bounds of drainAfterAnswer() in core/server.drain-after-answer.js
var DRAIN_BYTES  = 8 * MB;

var GINA_ROOT = process.env.B1208_GINA_ROOT || path.resolve(__dirname, '../..');
var CLI       = path.join(GINA_ROOT, 'bin', 'cli');
var CONTAINER = path.join(GINA_ROOT, 'bin', 'gina-container');
var RUNTIME   = process.env.B1208_RUNTIME || process.execPath;
var ENGINE    = process.env.B1208_ENGINE || '';
var PLAIN     = !!( process.env.B1208_PLAIN || ENGINE );

var CHILD_ENV = Object.assign({}, process.env, { HOME: FAKE_HOME, GINA_LOG_STDOUT: 'true' });
delete CHILD_ENV.GINA_HOMEDIR;

var skip = false, skipReason = '', setupError = null;
var B = { name: 'web', port: null, webroot: '/web/', child: null, out: '', exit: null };

var BOUNDARY  = '----b1208' + STAMP;
var MULTIPART = 'multipart/form-data; boundary=' + BOUNDARY;
var CLOSING   = Buffer.from('\r\n--' + BOUNDARY + '--\r\n');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function readJSON(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function isAlive() { return B.child && B.child.exitCode === null && B.child.signalCode === null; }

function runCli(args) {
    var r = spawnSync(process.execPath, [CLI].concat(args), { env: CHILD_ENV, encoding: 'utf8', timeout: 60000 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function hasOpenssl() {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch (e) { return false; }
}

function isTcpPortOpen(port) {
    return new Promise(function (resolve) {
        var sock = new net.Socket();
        sock.setTimeout(800);
        sock.on('connect', function () { sock.destroy(); resolve(true); });
        sock.on('error',   function () { resolve(false); });
        sock.on('timeout', function () { sock.destroy(); resolve(false); });
        sock.connect(port, '127.0.0.1');
    });
}

/** The head of a file part, tagged with an upload group when `group` is given. */
function fileHead(filename, group) {
    return Buffer.from('--' + BOUNDARY + '\r\nContent-Disposition: form-data; name="f"'
        + ( group ? '; group="' + group + '"' : '' ) + '; filename="' + filename + '"'
        + '\r\nContent-Type: application/octet-stream\r\n\r\n');
}

/** One POST as it goes on the wire: with a content-length (`declared` when the body goes on), or, `chunked`, in 16 KB chunks. */
function post(type, body, chunked, connection, declared) {
    var head = 'POST ' + B.webroot + 'p/upstage HTTP/1.1\r\nHost: 127.0.0.1:' + B.port + '\r\nX-Requested-With: XMLHttpRequest\r\nContent-Type: ' + type
        + ( connection ? '\r\nConnection: ' + connection : '' ) + '\r\n';
    if (!chunked) { return Buffer.concat([Buffer.from(head + 'Content-Length: ' + (declared || body.length) + '\r\n\r\n'), body]); }
    var out = [Buffer.from(head + 'Transfer-Encoding: chunked\r\n\r\n')];
    for (var i = 0; i < body.length; i += 16 * KB) { out.push(chunk(body.subarray(i, i + 16 * KB))); }
    return Buffer.concat(out.concat(chunked === 'open' ? [] : [Buffer.from('0\r\n\r\n')]));
}
function chunk(data) { return Buffer.concat([Buffer.from(data.length.toString(16) + '\r\n'), data, Buffer.from('\r\n')]); }
function ping() { return Buffer.from('GET ' + B.webroot + 'p/ping HTTP/1.1\r\nHost: 127.0.0.1:' + B.port + '\r\nX-Requested-With: XMLHttpRequest\r\n\r\n'); }

/** One HTTP/1.1 connection: everything read on it, and when it closed. The answers are read by their status lines. */
function open() {
    return new Promise(function (resolve, reject) {
        var c = { text: '', closedAt: null, err: null };
        var so = PLAIN
            ? net.connect({ port: B.port, host: '127.0.0.1', allowHalfOpen: true })
            : tls.connect({ port: B.port, host: '127.0.0.1', allowHalfOpen: true, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
        c.so = so;
        c.statuses = function () { return (c.text.match(/HTTP\/1\.1 \d{3}/g) || []).map(function (s) { return Number(s.slice(9)); }); };
        so.on('data', function (d) { c.text += d; });
        so.on('error', function (e) { c.err = c.err || (e.code || e.message); reject(e); });
        so.on('end', function () { c.endedAt = Date.now(); });
        so.on('close', function () { c.closedAt = Date.now(); });
        so.once(PLAIN ? 'connect' : 'secureConnect', function () { resolve(c); });
    });
}

/** Waits until `isDone()` holds; resolves with the time it took, or null past `ms`. */
async function until(isDone, ms) {
    var t0 = Date.now();
    while (!isDone()) {
        if (Date.now() - t0 > ms) { return null; }
        await sleep(5);
    }
    return Date.now() - t0;
}

/** Writes `piece` again and again, at the pace the connection takes it (or one every `paceMs`), until `isDone()`. */
async function keepWriting(c, piece, isDone, max, paceMs) {
    var wrote = 0;
    while (!isDone() && c.closedAt === null && !c.so.destroyed && wrote + piece.length <= max) {
        var isRoom = c.so.write(piece);
        wrote += piece.length;
        if (paceMs) { await sleep(paceMs); }
        else if (!isRoom) { await until(function () { return isDone() || c.closedAt !== null || c.so.writableNeedDrain === false; }, NEXT_MS * 2); }
        else { await new Promise(setImmediate); }
    }
    if (c.so.destroyed) { await until(function () { return c.closedAt !== null; }, NEXT_MS); } // its 'close' comes a little later
    return wrote;
}

function stagedParts() { return fs.readdirSync(STAGING).filter(function (n) { return /\.part$/.test(n); }); }

async function ensureUp() {
    if (isAlive()) { return true; }
    B.exit = null;
    var mine = B.child = spawn(RUNTIME, [CONTAINER, B.name, '@' + PROJ], { env: CHILD_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    mine.stdout.on('data', function (d) { B.out += d; });
    mine.stderr.on('data', function (d) { B.out += d; });
    mine.on('exit', function (code, signal) { if (B.child === mine) { B.exit = { code: code, signal: signal }; } });
    var deadline = Date.now() + BOOT_TIMEOUT_MS;
    while (Date.now() < deadline && !B.exit) {
        if (await isTcpPortOpen(B.port)) { await sleep(300); return true; }
        await sleep(POLL_INTERVAL_MS);
    }
    return false;
}

/** The state every arm ends on: the process is up, a GET on a fresh connection is answered, nothing reached the process. */
async function assertAnswering(label, mark) {
    assert.ok(isAlive(), label + ': the bundle must keep running — exit: ' + JSON.stringify(B.exit) + '\n' + B.out.slice(-1200));
    var c = await open();
    c.so.write(ping());
    await until(function () { return c.statuses().length > 0; }, ANSWER_MS);
    c.so.destroy();
    assert.deepEqual(c.statuses(), [200], label + ': a GET on a fresh connection is answered');
    assert.equal((B.out.slice(mark).match(/uncaughtException/g) || []).length, 0, label + ': nothing may reach the process');
}

/** Routes, actions, the upload settings and the server settings of the throwaway bundle. */
function installScene() {
    var src = path.join(PROJ_DIR, 'src', B.name);
    var strip = function (raw) { return raw.split('\n').filter(function (l) { return !/^\s*\/\//.test(l); }).join('\n'); };

    var rf = path.join(src, 'config', 'routing.json');
    var r = JSON.parse(strip(fs.readFileSync(rf, 'utf8')));
    r.p_ping    = { namespace: 'content', url: '/p/ping',    method: 'GET',  param: { control: 'pping' } };
    r.p_upstage = { namespace: 'content', url: '/p/upstage', method: 'POST', param: { control: 'pupstage' } };
    fs.writeFileSync(rf, JSON.stringify(r, null, 2));

    var upload = {
        maxFieldsSize: '1MB',
        maxTextFieldSize: '1KB',
        tmpPath: STAGING,
        groups: {
            untagged: { path: STAGING, allowedExtensions: '*', isMultipleAllowed: true },
            probe:    { path: STAGING, allowedExtensions: '*', isMultipleAllowed: true, simulateWriteError: true }
        }
    };
    var sf = path.join(src, 'config', 'settings.json');
    var st = fs.readFileSync(sf, 'utf8');
    if (st.indexOf('"upload"') > -1) { throw new Error('settings.json already holds an upload block'); }
    fs.writeFileSync(sf, st.replace('{', '{\n    "upload": ' + JSON.stringify(upload) + ','));
    fs.mkdirSync(STAGING, { recursive: true });

    var cf = path.join(src, 'controllers', 'controller.content.js');
    var c = fs.readFileSync(cf, 'utf8');
    var anchor = '    this.home = function(req, res) {';
    if (c.split(anchor).length !== 2) { throw new Error('controller anchor count ' + (c.split(anchor).length - 1)); }
    fs.writeFileSync(cf, c.replace(anchor, [
        '    this.pping = function(req, res) { self.renderJSON({ ok: true }); };',
        '    this.pupstage = function(req, res) {',
        '        self.renderJSON({ files: (req.files || []).map(function (f) { return { name: f.originalFilename, size: f.size }; }) });',
        '    };',
        ''
    ].join('\n') + anchor));

    var ssFile = path.join(src, 'config', 'settings.server.json');
    var s = fs.readFileSync(ssFile, 'utf8');
    var m = s.match(/"webroot"[ \t]*:[ \t]*"[^"]*"/g) || [];
    if (m.length !== 1) { throw new Error('webroot anchor count ' + m.length); }
    if (/"(protocol|scheme|engine|maxBodySize)"\s*:/.test(s)) { throw new Error('the scaffold already declares a key this file sets'); }
    var add = { maxBodySize: '1MB' };
    if (!PLAIN) { add.protocol = 'http/2.0'; add.scheme = 'https'; }
    if (ENGINE) { add.engine = ENGINE; }
    fs.writeFileSync(ssFile, s.replace(m[0], m[0] + Object.keys(add).map(function (k) { return ',\n    "' + k + '": "' + add[k] + '"'; }).join('')));
    B.webroot = m[0].match(/"([^"]*)"$/)[1].replace(/\/+$/, '') + '/';
}

/** The self-signed certificate triple isaac reads for https (key, certificate, CA bundle). */
function makeCertificate() {
    var dir = path.join(GINA_HOME, 'certificates', 'scopes', 'local', 'localhost');
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'private.key'),
        '-out', path.join(dir, 'certificate.crt'), '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    fs.copyFileSync(path.join(dir, 'certificate.crt'), path.join(dir, 'ca_bundle.crt'));
}

function ready(t) {
    if (skip) { t.skip(skipReason); return false; }
    assert.equal(setupError, null, 'setup failed: ' + setupError);
    return true;
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('container-boot-h1-refused-body — over HTTP/1.1 the rest of a refused body is read and dropped, for a bounded time (#B1208, #B1200)', function () {

    before(async function () {
        if (process.platform === 'win32') { skip = true; skipReason = 'gina-container is Unix-centric (win32 not supported)'; return; }
        if (!PLAIN && !hasOpenssl()) { skip = true; skipReason = 'openssl is not available to mint the test certificate'; return; }
        fs.mkdirSync(PROJ_DIR, { recursive: true });

        runCli(['project:add', '@' + PROJ, '--path=' + PROJ_DIR]);
        var projectsPath = path.join(GINA_HOME, 'projects.json');
        if (!fs.existsSync(projectsPath) || !readJSON(projectsPath)[PROJ]) { setupError = 'project:add did not register @' + PROJ; return; }
        runCli(['bundle:add', B.name, '@' + PROJ, '--start-port-from=' + PORT_START]);
        var portsReversePath = path.join(GINA_HOME, 'ports.reverse.json');
        var ports = fs.existsSync(portsReversePath) ? readJSON(portsReversePath) : {};
        if (!ports[B.name + '@' + PROJ]) { setupError = 'bundle:add did not register the bundle: ' + Object.keys(ports); return; }

        // the project must load the tree under test
        try {
            var target = fs.realpathSync(path.join(PROJ_DIR, 'node_modules', 'gina'));
            if (target !== fs.realpathSync(GINA_ROOT)) { setupError = 'node_modules/gina resolves to ' + target + ', not ' + GINA_ROOT; return; }
        } catch (e) { setupError = 'node_modules/gina is not linked: ' + (e.message || e); return; }

        try {
            installScene();
            if (!PLAIN || ENGINE) { makeCertificate(); } // the express engine reads it on plain HTTP too
        } catch (e) { setupError = 'scene install failed: ' + (e.message || e); return; }

        var env = readJSON(projectsPath)[PROJ].def_env || 'dev';
        try { B.port = ports[B.name + '@' + PROJ][env][PLAIN ? 'http/1.1' : 'http/2.0'][PLAIN ? 'http' : 'https']; } catch (e) { B.port = null; }
        if (!B.port) { setupError = 'could not resolve the bound port'; return; }

        if (!(await ensureUp())) { setupError = B.name + ' did not come up: ' + JSON.stringify(B.exit) + '\n' + B.out.slice(-2000); }
    });

    after(async function () {
        if (isAlive()) {
            try { B.child.kill('SIGTERM'); } catch (e) { /* ignore */ }
            await until(function () { return !isAlive(); }, 4000);
            if (isAlive()) { try { B.child.kill('SIGKILL'); } catch (e) { /* ignore */ } }
        }
        try { runCli(['project:rm', '@' + PROJ, '--force']); } catch (e) { /* ignore */ }
        try { fs.rmSync(FAKE_HOME, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        try { fs.rmdirSync(path.join(os.homedir(), '.' + PROJ)); } catch (e) { /* absent or non-empty: leave it */ }
    });

    /** `first` on a fresh connection, its answer read, then a GET on that same connection. */
    async function thenGet(t, label, first, want, message) {
        assert.ok(await ensureUp(), label + ': the bundle did not come up');
        var mark = B.out.length, before = stagedParts();
        var c = await open();
        c.so.write(first);
        var firstMs = await until(function () { return c.statuses().length > 0 || c.closedAt !== null; }, ANSWER_MS);
        await sleep(30);
        var isSameOpen = c.closedAt === null;
        if (isSameOpen) { c.so.write(ping()); }
        var nextMs = await until(function () { return c.statuses().length > 1 || c.closedAt !== null; }, NEXT_MS);
        c.so.destroy();
        await sleep(200);
        var added = stagedParts().filter(function (n) { return before.indexOf(n) < 0; });
        t.diagnostic(label + ' reading: ' + JSON.stringify({ statuses: c.statuses(), firstMs: firstMs, nextMs: nextMs, err: c.err, staged: added.length }));
        assert.equal(c.statuses()[0], want, label + ': the first answer: ' + c.text.slice(0, 400));
        if (message) { assert.ok(c.text.indexOf(message) > -1, label + ': it says why: ' + c.text.slice(0, 600)); }
        assert.deepEqual(c.statuses(), [want, 200], label + ': the next request on the connection is answered (within ' + NEXT_MS + ' ms; read ' + nextMs + ' ms, ' + c.err + ')');
        await assertAnswering(label, mark);
        return added;
    }

    it('C0  CONTROL — an accepted upload, then a GET on the same connection: 200, 200', async function (t) {
        if (!ready(t)) { return; }
        var added = await thenGet(t, 'C0', post(MULTIPART, Buffer.concat([fileHead('ok.bin'), crypto.randomBytes(LEFT), CLOSING])), 200, '"size":' + LEFT);
        assert.equal(added.length, 1, '[instrument] C0: the accepted part is staged where stagedParts() reads');
    });

    it('N1  an unconfigured upload group behind a staged part, then a GET: 400, 200, the staged part removed', async function (t) {
        if (!ready(t)) { return; }
        var added = await thenGet(t, 'N1', post(MULTIPART, Buffer.concat([fileHead('ok.bin'), crypto.randomBytes(4 * KB), Buffer.from('\r\n'),
            fileHead('a.bin', 'nope'), crypto.randomBytes(LEFT), CLOSING])), 400, 'is not a configured upload group');
        assert.deepEqual(added, [], 'N1: no part of the refused request stays on disk');
    });

    it('N2  a malformed multipart body, then a GET: 400, 200', async function (t) {
        if (!ready(t)) { return; }
        await thenGet(t, 'N2', post(MULTIPART, Buffer.concat([Buffer.from('--' + BOUNDARY + '\r\nno colon in this header line\r\n\r\n'), crypto.randomBytes(LEFT), CLOSING])),
            400, 'Malformed multipart/form-data request');
    });

    it('N3  a text field past upload.maxTextFieldSize ahead of a file, then a GET: 400, 200', async function (t) {
        if (!ready(t)) { return; }
        var field = Buffer.from('--' + BOUNDARY + '\r\nContent-Disposition: form-data; name="t"\r\n\r\n' + 'x'.repeat(2 * KB) + '\r\n');
        var added = await thenGet(t, 'N3', post(MULTIPART, Buffer.concat([field, fileHead('a.bin'), crypto.randomBytes(LEFT), CLOSING])), 400, 'exceeds the allowed size');
        assert.deepEqual(added, [], 'N3: no part of the refused request stays on disk');
    });

    it('N4  a write error (the simulateWriteError probe), then a GET: 500, 200', async function (t) {
        if (!ready(t)) { return; }
        await thenGet(t, 'N4', post(MULTIPART, Buffer.concat([fileHead('a.bin', 'probe'), crypto.randomBytes(LEFT), CLOSING])), 500);
    });

    it('N5  a chunked upload past upload.maxFieldsSize, then a GET: 431, 200', async function (t) {
        if (!ready(t)) { return; }
        var added = await thenGet(t, 'N5', post(MULTIPART, Buffer.concat([fileHead('a.bin'), crypto.randomBytes(CAP + LEFT), CLOSING]), true), 431, 'Attachment exceeded maximum file size');
        assert.deepEqual(added, [], 'N5: no part of the refused request stays on disk');
    });

    it('N6  a JSON body past server.maxBodySize, then a GET: 413, 200', async function (t) {
        if (!ready(t)) { return; }
        await thenGet(t, 'N6', post('application/json', Buffer.concat([Buffer.from('{"a":"'), Buffer.alloc(CAP + LEFT, 97), Buffer.from('"}')])), 413, 'Request body exceeded maximum size');
    });

    it('N7  a refused upload and a GET written in one go: 400 then 200, in that order', async function (t) {
        if (!ready(t)) { return; }
        assert.ok(await ensureUp(), 'N7: the bundle did not come up');
        var mark = B.out.length, c = await open();
        c.so.write(Buffer.concat([post(MULTIPART, Buffer.concat([fileHead('a.bin', 'nope'), crypto.randomBytes(LEFT), CLOSING])), ping()]));
        var ms = await until(function () { return c.statuses().length > 1 || c.closedAt !== null; }, NEXT_MS);
        c.so.destroy();
        t.diagnostic('N7 reading: ' + JSON.stringify({ statuses: c.statuses(), ms: ms, err: c.err }));
        assert.deepEqual(c.statuses(), [400, 200]);
        await assertAnswering('N7', mark);
    });

    /** WRITER_TRIES clients that write until they have read an answer or, `isBlind`, write `max` bytes and only then read; each must read the refusal. */
    async function writers(t, label, first, piece, want, isBlind, max) {
        assert.ok(await ensureUp(), label + ': the bundle did not come up');
        var mark = B.out.length, read = [], errs = {};
        for (var i = 0; i < WRITER_TRIES; ++i) {
            var c = await open();
            var isAnswered = function () { return c.statuses().length > 0; };
            if (isBlind) { c.so.pause(); }
            c.so.write(first);
            // under the byte bound: what is measured is the answer, not the cut
            await keepWriting(c, piece, isAnswered, max || DRAIN_BYTES / 2);
            c.so.resume();
            await until(function () { return isAnswered() || c.closedAt !== null; }, NEXT_MS);
            c.so.destroy();
            read.push(c.statuses()[0] || null);
            if (c.err) { errs[c.err] = (errs[c.err] || 0) + 1; }
        }
        t.diagnostic(label + ' reading: ' + JSON.stringify({ read: read, errs: errs }));
        assert.deepEqual(read, read.map(function () { return want; }), label + ': every client that keeps writing reads its answer');
        await assertAnswering(label, mark);
    }

    it('W1  the 413 past server.maxBodySize is read by a client that keeps writing', async function (t) {
        if (!ready(t)) { return; }
        await writers(t, 'W1', post('application/json', Buffer.from('{"a":"'), 'open'), chunk(Buffer.alloc(16 * KB, 97)), 413);
    });

    it('W2  the 431 counted past upload.maxFieldsSize is read by a client that keeps writing', async function (t) {
        if (!ready(t)) { return; }
        await writers(t, 'W2', post(MULTIPART, fileHead('a.bin'), 'open'), chunk(crypto.randomBytes(16 * KB)), 431);
    });

    it('W3  the 400 of a refused upload is read by a client that sent `Connection: close` and keeps writing', async function (t) {
        if (!ready(t)) { return; }
        await writers(t, 'W3', post(MULTIPART, fileHead('a.bin', 'nope'), 'open', 'close'), chunk(crypto.randomBytes(16 * KB)), 400);
    });

    it('W4  the 431 read from the content-length is read by a client that sent `Connection: close` and writes its whole body before it reads', async function (t) {
        if (!ready(t)) { return; }
        var head = fileHead('a.bin'), size = 6 * MB;
        await writers(t, 'W4', post(MULTIPART, head, false, 'close', head.length + size), crypto.randomBytes(16 * KB), 431, true, size);
    });

    /** A client that reads the refusal, ignores it and keeps writing: when, and after how much, is it cut? */
    async function ignores(t, label, connection, paceMs) {
        assert.ok(await ensureUp(), label + ': the bundle did not come up');
        var mark = B.out.length, c = await open(), piece = chunk(crypto.randomBytes(16 * KB));
        c.so.write(Buffer.concat([post(MULTIPART, fileHead('a.bin', 'nope'), 'open', connection), piece]));
        await until(function () { return c.statuses().length > 0 || c.closedAt !== null; }, ANSWER_MS);
        var answeredAt = Date.now();
        var wrote = await keepWriting(c, piece, function () { return Date.now() - answeredAt > DRAIN_MS * 4; }, DRAIN_BYTES * 16, paceMs);
        var isCut = c.closedAt !== null, cutMs = isCut ? c.closedAt - answeredAt : null;
        c.so.destroy();
        t.diagnostic(label + ' reading: ' + JSON.stringify({ statuses: c.statuses(), cutMs: cutMs, wroteKB: Math.round(wrote / KB), err: c.err }));
        assert.deepEqual(c.statuses(), [400], label + ': the refusal is read');
        assert.ok(isCut, label + ': the connection is closed by the bundle');
        await assertAnswering(label, mark);
        return { cutMs: cutMs, wrote: wrote };
    }

    it('L1  the time bound: a client that ignores the refusal and keeps writing slowly is cut about ' + DRAIN_MS + ' ms after it', async function (t) {
        if (!ready(t)) { return; }
        for (var connection of ['keep-alive', 'close']) {
            var r = await ignores(t, 'L1 ' + connection, connection, 100);
            assert.ok(r.cutMs > DRAIN_MS * 0.4 && r.cutMs < DRAIN_MS * 2.25, 'L1 ' + connection + ': cut after ' + r.cutMs + ' ms');
        }
    });

    it('L2  the byte bound: a client that ignores the refusal and writes as fast as it can is cut near ' + (DRAIN_BYTES / MB) + ' MB', async function (t) {
        if (!ready(t)) { return; }
        for (var connection of ['keep-alive', 'close']) {
            var r = await ignores(t, 'L2 ' + connection, connection, 0);
            // what the sockets' buffers hold is over the bound; a loaded host reaches the time bound first
            assert.ok(r.wrote > CAP * 2 && r.wrote < DRAIN_BYTES * 3 && r.cutMs < DRAIN_MS * 2.25, 'L2 ' + connection + ': cut after ' + r.wrote + ' bytes and ' + r.cutMs + ' ms');
        }
    });

    it('H2  CONTROL — the N1 refusal over HTTP/2: 400, the stream closed with NO_ERROR, then a GET on the same session', async function (t) {
        if (!ready(t)) { return; }
        if (PLAIN) { t.skip('this scene serves no HTTP/2'); return; }
        assert.ok(await ensureUp(), 'H2: the bundle did not come up');
        var mark = B.out.length, session = http2.connect('https://127.0.0.1:' + B.port, { rejectUnauthorized: false });
        session.on('error', function () {});
        var call = function (method, url, body) {
            return new Promise(function (resolve) {
                var r = { status: null, rst: null }, st = session.request(Object.assign({ ':method': method, ':path': B.webroot + url, 'x-requested-with': 'XMLHttpRequest' }, body ? { 'content-type': MULTIPART } : {}), { endStream: !body });
                st.on('response', function (h) { r.status = h[':status']; });
                st.on('error', function (e) { r.err = e.code || e.message; });
                st.on('close', function () { r.rst = st.rstCode; clearTimeout(guard); resolve(r); });
                st.resume();
                var guard = setTimeout(function () { r.err = 'not closed by the server'; st.close(http2.constants.NGHTTP2_CANCEL); }, NEXT_MS);
                if (body) { st.write(body); } // never ended: the close read here is the server's
            });
        };
        var refused = await call('POST', 'p/upstage', Buffer.concat([fileHead('a.bin', 'nope'), crypto.randomBytes(LEFT)]));
        var next = await call('GET', 'p/ping');
        session.close();
        t.diagnostic('H2 reading: ' + JSON.stringify({ refused: refused, next: next }));
        assert.deepEqual(refused, { status: 400, rst: http2.constants.NGHTTP2_NO_ERROR });
        assert.equal(next.status, 200);
        await assertAnswering('H2', mark);
    });
});
