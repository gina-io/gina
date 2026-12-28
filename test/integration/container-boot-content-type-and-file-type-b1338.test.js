/**
 * #B1338 / #B1322 — a multipart request whose content type cannot be read is answered 400, and an extension that
 * `core/mime.types` does not list is not a file type, live, through booted bundles (two production boots, and a
 * third one when an express copy is at hand).
 *
 * Boots the REAL `bin/gina-container` on a scaffolded bundle that holds HTML views, `public/robots.txt`, an upload
 * action, a rule `/item/:id` whose action answers a 404, and a download action that sends a stored file from an
 * asynchronous callback:
 *
 *   01  h1       isaac over http/1.1
 *   02  h2       isaac over http/2 + TLS, asked over HTTP/2
 *   03  express  the express engine over http/1.1. gina does not depend on express: the boot runs when
 *                `B1338_EXPRESS_DIR` names a folder that holds express (>= 4 < 6), or when `express` resolves
 *                from this file; the arms are skipped, with the reason, otherwise
 *
 * For each one:
 *   .1  CONTROL  an upload reaches its action with its file, a page is served, a missing page or file is a 404, with
 *       a query string or without one: its text is not part of the name
 *   .2  CONTROL  a multipart body that cannot be parsed, under a content type that can, is a 400
 *   .3  (multipart) three content types that the parser refuses, with a body and without one, POST and GET: a 400
 *       that says why. Over HTTP/1.1 the same connection then serves its next request, and a client that asked for
 *       the close and writes its body before it reads still gets the 400. Over HTTP/2 the server closes the stream
 *       of a client that has not ended its body, with NO_ERROR, and the session serves its next request
 *   .4  (extension) a URL whose last dot starts a name that the file-type table does not list is a 404
 *   .5  (download) a stored file is sent under the type the table lists for it, and one whose extension the table
 *       does not list gets the answer « Extension not supported »
 *   .6  the upload and the page of .1, asked last
 *
 * After each request the page is asked again and the process is read. A bundle that no longer answers is named in
 * the line of the request it followed, with the code the process ended with, and nothing more is asked of it: the
 * lines after that one read « not asked ». So one run on a tree without the change shows the first difference of
 * each boot only; two seams choose one group and one way at a time: `B1338_GROUPS=multipart,extension,download` and
 * `B1338_WAYS=h1,h2,express`. What is not asked is skipped.
 *
 * The clients send the path and the headers as they are written: raw bytes on a `net` socket over HTTP/1.1, a header
 * list given to `http2` over HTTP/2.
 *
 * Isolation: a throwaway HOME under os.tmpdir(), its own port window (15600), project:rm + rmSync at teardown; the
 * HTTP/2 boot gets a self-signed certificate triple. Seam: `B1338_GINA_ROOT=<tree>` boots THAT tree (red-first
 * against a pre-change tree).
 *
 * Run standalone:
 *   node --test test/integration/container-boot-content-type-and-file-type-b1338.test.js
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var net    = require('net');
var http2  = require('http2');
var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { spawnSync, spawn } = require('child_process');


// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

var STAMP      = Date.now();
var FAKE_HOME  = path.join(os.tmpdir(), 'gina-b1338-home-' + STAMP);
var GINA_HOME  = path.join(FAKE_HOME, '.gina');
var PROJ       = 'b1338' + STAMP;
var BUNDLE     = 'web';
var PROJ_DIR   = path.join(FAKE_HOME, 'proj');
var STAGING    = path.join(FAKE_HOME, 'staging');
var STORED     = path.join(FAKE_HOME, 'stored');
var PORT_START = 15600;

var BOOT_TIMEOUT_MS  = 40000;
var POLL_INTERVAL_MS = 250;
var ANSWER_MS        = 4000;    // for one answer
var LEAVE_MS         = 1000;    // after a request with no answer: the time the process is given to end
var EXIT_MS          = 4000;    // once the page is not served: the time its end is waited for

var KB = 1024, MB = 1024 * 1024;
var LEFT        = 300 * KB;     // a body over what the sockets' buffers hide
var CLOSE_BYTES = 4 * MB;       // written before reading, under the 8 MB that a refusal reads and drops
var CLOSE_TRIES = 3;

var GINA_ROOT = process.env.B1338_GINA_ROOT || path.resolve(__dirname, '../..');
var CLI       = path.join(GINA_ROOT, 'bin', 'cli');
var CONTAINER = path.join(GINA_ROOT, 'bin', 'gina-container');

var CHILD_ENV = Object.assign({}, process.env, { HOME: FAKE_HOME, GINA_LOG_STDOUT: 'true' });
delete CHILD_ENV.GINA_HOMEDIR;

/** The folder of an express copy, or null. */
var EXPRESS_DIR = (function () {
    if (process.env.B1338_EXPRESS_DIR) { return process.env.B1338_EXPRESS_DIR; }
    try { return path.dirname(require.resolve('express/package.json')); } catch (e) { return null; }
})();

/** The boots, in the order they run: express comes last, its engine key stays in the bundle's settings. */
var MODES = [
    { id: '01', way: 'h1',      engine: 'isaac',   protocol: 'http/1.1', scheme: 'http'  },
    { id: '02', way: 'h2',      engine: 'isaac',   protocol: 'http/2.0', scheme: 'https' },
    { id: '03', way: 'express', engine: 'express', protocol: 'http/1.1', scheme: 'http'  }
];

/** The groups that a seam can choose, each with the title of its arm. */
var GROUPS = [
    { n: 3, id: 'multipart', label: 'a multipart request whose content type cannot be read is a 400, and the next request is answered' },
    { n: 4, id: 'extension', label: 'a URL whose extension the file-type table does not list is a 404, and the next request is answered' },
    { n: 5, id: 'download',  label: 'a stored file whose extension the table does not list gets « Extension not supported », a listed one is sent' }
];

/** The list that a seam names, or null when it names none. */
function chosen(name) {
    return process.env[name] ? process.env[name].split(',').map(function (s) { return s.trim(); }) : null;
}
var ONLY_GROUPS = chosen('B1338_GROUPS'), ONLY_WAYS = chosen('B1338_WAYS');
function groupAsked(id) { return ONLY_GROUPS === null || ONLY_GROUPS.indexOf(id) > -1; }
function wayAsked(way)  { return ONLY_WAYS === null || ONLY_WAYS.indexOf(way) > -1; }

var MARKER    = 'b1338-fixture-' + STAMP;
var ITEM_SAYS = 'b1338 no such item';
var BOUNDARY  = '----b1338' + STAMP;

var GOOD_TYPE    = 'multipart/form-data; boundary=' + BOUNDARY;
var REFUSED      = [
    'multipart/form-data; a=b',
    'multipart/form-data;',
    'text/plain; a="multipart/form-data;"'
];
var REFUSED_SAYS = 'Malformed multipart/form-data content type';
var BODY_SAYS    = 'Malformed multipart/form-data request';

var XHR = [['X-Requested-With', 'XMLHttpRequest']];

var skip = false, skipReason = '', setupError = null;
var webroot = '/' + BUNDLE + '/';
var results = {};   // way -> { err, express, arms: { <n>: [ { label, want, seen } ] } }


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function runCli(args) {
    var r = spawnSync(process.execPath, [CLI].concat(args), { env: CHILD_ENV, encoding: 'utf8', timeout: 120000 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function readJSON(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
/** The scaffold's JSON files carry whole-line `//` comments only. */
function stripLineComments(raw) { return raw.split('\n').filter(function (l) { return !/^\s*\/\//.test(l); }).join('\n'); }
function readConfig(file) { return JSON.parse(stripLineComments(fs.readFileSync(file, 'utf8'))); }

/** The multipart body of one file part. */
function uploadBody(filename, data) {
    return Buffer.concat([
        Buffer.from('--' + BOUNDARY + '\r\nContent-Disposition: form-data; name="f"; filename="' + filename + '"'
            + '\r\nContent-Type: application/octet-stream\r\n\r\n'),
        data,
        Buffer.from('\r\n--' + BOUNDARY + '--\r\n')
    ]);
}

// ---- the clients: client-check.js runs what stands between this line and the closing one ----

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

/** Waits until `isDone()` holds, `ms` at most. */
async function until(isDone, ms) {
    var t0 = Date.now();
    while (!isDone() && Date.now() - t0 < ms) { await sleep(5); }
}

/**
 * The answers held by what an HTTP/1.1 connection has read, in order, whole ones only.
 * @param {Buffer} raw
 * @returns {Array<{status: number, headers: object, body: string}>}
 */
function parseAnswers(raw) {
    var text = raw.toString('latin1'), at = 0, out = [];
    while (at < text.length) {
        var end = text.indexOf('\r\n\r\n', at);
        if (end < 0) { break; }
        var lines = text.slice(at, end).split('\r\n'), first = lines[0].match(/^HTTP\/1\.1 (\d{3})/), headers = {};
        if (!first) { break; }
        lines.slice(1).forEach(function (l) {
            var c = l.indexOf(':');
            headers[l.slice(0, c).trim().toLowerCase()] = l.slice(c + 1).trim();
        });
        var status = Number(first[1]), body = '', isWhole = true;
        at = end + 4;
        if (status < 200) { continue; }
        if (/chunked/i.test(headers['transfer-encoding'] || '')) {
            isWhole = false;
            while (!isWhole) {
                var nl = text.indexOf('\r\n', at), size = ( nl < 0 ) ? NaN : parseInt(text.slice(at, nl), 16);
                if (isNaN(size) || text.length < nl + 2 + size + 2) { break; }
                body += text.slice(nl + 2, nl + 2 + size);
                at = nl + 2 + size + 2;
                isWhole = ( size === 0 );
            }
        } else if (typeof(headers['content-length']) != 'undefined') {
            var len = Number(headers['content-length']);
            isWhole = ( text.length >= at + len );
            body = text.slice(at, at + len);
            at += len;
        } else if (status !== 204 && status !== 304) {
            body = text.slice(at);
            at = text.length;
        }
        if (!isWhole) { break; }
        out.push({ status: status, headers: headers, body: Buffer.from(body, 'latin1').toString('utf8') });
    }
    return out;
}

/** One HTTP/1.1 connection, or the reason there is none. Never rejects. */
function open(port) {
    return new Promise(function (resolve) {
        var c = { chunks: [], err: null, isOver: false };
        c.answers = function () { return parseAnswers(Buffer.concat(c.chunks)); };
        c.so = net.connect({ port: port, host: '127.0.0.1', allowHalfOpen: true });
        c.so.on('data',  function (d) { c.chunks.push(d); });
        c.so.on('error', function (e) { c.err = c.err || e.code || e.message; });
        c.so.on('end',   function () { c.isOver = true; });
        c.so.on('close', function () { c.isOver = true; resolve(c); });
        c.so.on('connect', function () { resolve(c); });
    });
}

/** One request as it goes on an HTTP/1.1 connection; `body` null sends none and declares none. */
function wire(port, method, reqPath, headers, body) {
    var head = method + ' ' + reqPath + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n'
        + headers.map(function (h) { return h[0] + ': ' + h[1] + '\r\n'; }).join('')
        + ( body ? 'Content-Length: ' + body.length + '\r\n' : '' ) + '\r\n';
    return body ? Buffer.concat([Buffer.from(head, 'latin1'), body]) : Buffer.from(head, 'latin1');
}

/** One request over HTTP/1.1, on a connection of its own. Never rejects: `status` is null with no answer. */
async function askH1(port, method, reqPath, headers, body) {
    var c = await open(port);
    if (!c.isOver) { c.so.write(wire(port, method, reqPath, headers, body)); }
    await until(function () { return c.isOver || c.answers().length > 0; }, ANSWER_MS);
    var a = c.answers()[0];
    c.so.destroy();
    return a || { status: null, headers: {}, body: '', err: c.err || ( c.isOver ? 'the connection was closed' : 'nothing read in ' + ANSWER_MS + ' ms' ) };
}

/**
 * One request on an HTTP/2 session. `isHeld`: the client writes `body` and never ends it, so the close read here is
 * the server's. Never rejects: `status` is null with no answer; `code` is the one the stream closed with.
 */
function askOn(session, method, reqPath, headers, body, isHeld) {
    return new Promise(function (resolve) {
        var st = null, timer = null, isSettled = false, chunks = [];
        var r = { status: null, headers: {}, body: '', code: null, err: null };
        var finish = function (err) {
            if (isSettled) { return; }
            isSettled = true;
            clearTimeout(timer);
            r.body = Buffer.concat(chunks).toString('utf8');
            r.err  = r.err || err || null;
            resolve(r);
        };
        var list = { ':method': method, ':path': reqPath };
        headers.forEach(function (h) { list[h[0].toLowerCase()] = h[1]; });
        session.on('error', function (e) { finish(e.code || e.message); });
        session.on('close', function () { finish('the session was closed'); });
        try { st = session.request(list, { endStream: !body }); } catch (e) { finish(e.code || e.message); return; }
        st.on('response', function (h) { r.headers = h; r.status = Number(h[':status']); });
        st.on('data',  function (d) { chunks.push(d); });
        st.on('error', function (e) { r.err = r.err || e.code || e.message; });
        st.on('close', function () {
            r.code = st.rstCode;
            finish(r.status === null ? 'the stream was closed with the code ' + st.rstCode : null);
        });
        timer = setTimeout(function () {
            finish(( r.status === null ) ? 'nothing read in ' + ANSWER_MS + ' ms' : 'the stream was left open');
            st.close(http2.constants.NGHTTP2_CANCEL);
        }, ANSWER_MS);
        if (body && isHeld) { st.write(body); }
        if (body && !isHeld) { st.end(body); }
    });
}

/** An HTTP/2 session with the bundle. */
function connectH2(port) {
    var session = http2.connect('https://127.0.0.1:' + port, { rejectUnauthorized: false });
    session.on('error', function () { /* each request reads it */ });
    return session;
}

/** One request over HTTP/2, on a session of its own. */
async function askH2(port, method, reqPath, headers, body) {
    var session = connectH2(port);
    var r = await askOn(session, method, reqPath, headers, body, false);
    session.close();
    return r;
}

/** A request, then `next` on the same HTTP/1.1 connection: the statuses read, in order. */
async function askTwice(port, one, next) {
    var c = await open(port);
    if (!c.isOver) { c.so.write(one); }
    await until(function () { return c.isOver || c.answers().length > 0; }, ANSWER_MS);
    await sleep(30);
    if (!c.isOver) { c.so.write(next); }
    await until(function () { return c.isOver || c.answers().length > 1; }, ANSWER_MS);
    var got = c.answers().map(function (a) { return a.status; });
    c.so.destroy();
    return got;
}

/**
 * A client that asks for the close, writes `bytes` of a chunked body and only then reads.
 * @returns {Promise<?number>} the status read, or null
 */
async function askLate(port, method, reqPath, headers, bytes) {
    var c = await open(port), piece = Buffer.alloc(16 * 1024, 97), wrote = 0;
    var chunk = Buffer.concat([Buffer.from(piece.length.toString(16) + '\r\n'), piece, Buffer.from('\r\n')]);
    c.so.pause();
    if (!c.isOver) { c.so.write(wire(port, method, reqPath, headers.concat([['Connection', 'close'], ['Transfer-Encoding', 'chunked']]), null)); }
    var t0 = Date.now();
    while (!c.isOver && !c.so.destroyed && wrote < bytes && Date.now() - t0 < ANSWER_MS) {
        if (c.so.writableNeedDrain) { await sleep(1); continue; }
        c.so.write(chunk);
        wrote += piece.length;
        await new Promise(setImmediate);
    }
    c.so.resume();
    await until(function () { return c.isOver || c.answers().length > 0; }, ANSWER_MS);
    var a = c.answers()[0];
    c.so.destroy();
    return a ? a.status : null;
}

// ---- end of the clients ----

/** Self-signed certificate triple for the HTTP/2 boot (isaac reads all three for https). */
function writeCerts() {
    var certDir = path.join(GINA_HOME, 'certificates', 'scopes', 'local', 'localhost');
    fs.mkdirSync(certDir, { recursive: true });
    var ssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', path.join(certDir, 'private.key'), '-out', path.join(certDir, 'certificate.crt'),
        '-days', '2', '-subj', '/CN=localhost'], { encoding: 'utf8' });
    if (ssl.status !== 0 || !fs.existsSync(path.join(certDir, 'private.key'))) {
        throw new Error('openssl self-signed cert generation failed: ' + (ssl.stderr || ssl.status));
    }
    fs.copyFileSync(path.join(certDir, 'certificate.crt'), path.join(certDir, 'ca_bundle.crt'));
}

/** The page, the stored files, the rules, the actions and the upload settings of the bundle. */
function installFixture() {
    var src = path.join(PROJ_DIR, 'src', BUNDLE);

    var pub = path.join(src, 'public');
    if (!fs.existsSync(pub)) { throw new Error('no public directory: ' + pub); }
    fs.writeFileSync(path.join(pub, 'robots.txt'), 'User-agent: *\nDisallow:\n# ' + MARKER + '\n');

    fs.mkdirSync(STAGING, { recursive: true });
    fs.mkdirSync(STORED, { recursive: true });
    var stored = { pdf: 'notes.pdf', unlisted: 'notes.zzq', inherited: 'notes.constructor', helper: 'notes.count' };
    Object.keys(stored).forEach(function (k) { fs.writeFileSync(path.join(STORED, stored[k]), MARKER + '\n'); });

    var rf = path.join(src, 'config', 'routing.json');
    var r = readConfig(rf);
    r.b1338_up       = { namespace: 'content', url: '/up',       method: 'POST', param: { control: 'b1338Up' } };
    // a `:placeholder` of the url is declared in `param`, bound to itself
    r.b1338_item     = { namespace: 'content', url: '/item/:id', method: 'GET',  param: { control: 'b1338Item', id: ':id' } };
    r.b1338_download = { namespace: 'content', url: '/dl/:id',   method: 'GET',  param: { control: 'b1338Download', id: ':id' } };
    fs.writeFileSync(rf, JSON.stringify(r, null, 2));

    var sf = path.join(src, 'config', 'settings.json');
    var settings = readConfig(sf);
    if (settings.upload) { throw new Error('settings.json already holds an upload block'); }
    settings.upload = {
        maxFieldsSize: '2MB',
        tmpPath: STAGING,
        groups: { untagged: { path: STAGING, allowedExtensions: '*', isMultipleAllowed: true } }
    };
    fs.writeFileSync(sf, JSON.stringify(settings, null, 2));

    var cf = path.join(src, 'controllers', 'controller.content.js');
    var s = fs.readFileSync(cf, 'utf8');
    var anchor = '    this.home = function(req, res) {';
    if (s.split(anchor).length !== 2) { throw new Error('controller anchor count ' + (s.split(anchor).length - 1)); }
    var actions = [
        '    this.b1338Up = function(req, res) {',
        '        self.renderJSON({ files: (req.files || []).map(function (f) { return { name: f.originalFilename, size: f.size }; }) });',
        '    };',
        '    this.b1338Item = function(req, res) {',
        '        return self.throwError(res, 404, new Error(' + JSON.stringify(ITEM_SAYS) + '));',
        '    };',
        '    this.b1338Download = function(req, res) {',
        '        var file = ' + JSON.stringify(STORED + '/') + ' + ' + JSON.stringify(stored) + '[req.params.id];',
        '        require("fs").stat(file, function () { self.downloadFromLocal(file); });',
        '    };',
        ''
    ].join('\n');
    fs.writeFileSync(cf, s.replace(anchor, function () { return actions + anchor; }));
}

/** Sets `engine` in the bundle's settings.server.json, which carries comments: one key, or none. */
function setEngine(engine) {
    var file = path.join(PROJ_DIR, 'src', BUNDLE, 'config', 'settings.server.json');
    var text = fs.readFileSync(file, 'utf8');
    var re = /"engine"[ \t]*:[ \t]*"[^"]*"/g, n = (text.match(re) || []).length;
    if (n > 1) { throw new Error('settings.server.json holds ' + n + ' `engine` keys'); }
    if (n === 1) {
        text = text.replace(re, '"engine": "' + engine + '"');
    } else {
        var line = text.match(/\n([ \t]*)"webroot"[ \t]*:/);
        if (!line) { throw new Error('settings.server.json has no `webroot` line'); }
        text = text.replace(line[0], function () { return '\n' + line[1] + '"engine": "' + engine + '",' + line[0]; });
    }
    fs.writeFileSync(file, text);
}

/** Point the bundle at `mode`'s engine and protocol, then build the prod release. */
function configureAndBuild(mode) {
    var sf = path.join(PROJ_DIR, 'src', BUNDLE, 'config', 'settings.json');
    var settings = readConfig(sf);
    settings.server = Object.assign({}, settings.server, { protocol: mode.protocol, scheme: mode.scheme });
    fs.writeFileSync(sf, JSON.stringify(settings, null, 2));
    if (mode.engine !== 'isaac') { setEngine(mode.engine); }
    var b = runCli(['bundle:build', BUNDLE, '@' + PROJ, '--env=prod', '--scope=local']);
    var relRoot = path.join(PROJ_DIR, 'releases', BUNDLE, 'local', 'prod');
    var built = fs.existsSync(relRoot) && fs.readdirSync(relRoot).some(function (v) {
        return fs.existsSync(path.join(relRoot, v, 'index.js'));
    });
    if (!built) { throw new Error('bundle:build produced no prod release under ' + relRoot + '\n' + (b.stdout + b.stderr).slice(-1500)); }
}

function portFor(mode) {
    return readJSON(path.join(GINA_HOME, 'ports.reverse.json'))[BUNDLE + '@' + PROJ].prod[mode.protocol][mode.scheme];
}


// ---------------------------------------------------------------------------
// What is asked
// ---------------------------------------------------------------------------

/** What a body is: the framework's error page, JSON, or neither. */
function formOf(body) {
    if (/^\s*<!doctype html/i.test(body)) { return 'html'; }
    try { JSON.parse(body); return 'json'; } catch (e) { return 'text'; }
}

/** What was read of one answer, as a line. `look`: { form, says, type, files } — what the line reports. */
function seenOf(r, look) {
    if (r.status === null) { return 'no answer (' + r.err + ')'; }
    var type = String(r.headers['content-type'] || ''), out = String(r.status);
    if (look.form)  { out += ' ' + formOf(r.body); }
    if (look.type)  { out += ', type ' + type.split(';')[0]; }
    if (look.says)  { out += ( r.body.indexOf(look.says) > -1 ) ? ', with its text' : ', with « ' + r.body.replace(/\s+/g, ' ').slice(0, 200) + ' »'; }
    if (look.files) {
        var files = null;
        try { files = JSON.parse(r.body).files.map(function (f) { return f.name + ' ' + f.size; }).join(', '); } catch (e) { files = 'unread: ' + r.body.slice(0, 200); }
        out += ', files: ' + files;
    }
    if (/^function/.test(type)) { out += ', under the type « ' + type.slice(0, 60) + ' »'; }
    return out;
}

/** One request to the bundle, over the protocol of its boot. */
function send(b, method, reqPath, headers, body) {
    return ( b.mode.way === 'h2' ? askH2 : askH1 )(b.port, method, webroot + reqPath, headers, body);
}

/** A step: one request, what its line reports, and the line wanted. */
function step(label, method, reqPath, headers, body, look, want) {
    return { label: label, want: want, run: async function (b) {
        var r = await send(b, method, reqPath, headers, body);
        return { isAnswered: r.status !== null, seen: seenOf(r, look) };
    } };
}
/** A step that asks a page. */
function page(reqPath, look, want, headers) {
    return step('GET ' + ( headers ? '(XHR) ' : '' ) + '/' + reqPath, 'GET', reqPath, headers || [], null, look, want);
}

function goodUpload() {
    return step('POST /up, one file', 'POST', 'up', XHR.concat([['Content-Type', GOOD_TYPE]]), uploadBody('ok.bin', Buffer.alloc(2 * KB, 98)),
        { files: true }, '200, files: ok.bin 2048');
}
function goodPage() { return page('robots.txt', { type: true, says: MARKER }, '200, type text/plain, with its text'); }

/** The steps of the arms that are always asked: the two CONTROL arms, and the last one. */
var ALWAYS = {
    1: function () {
        return [
            goodUpload(),
            goodPage(),
            page('nope', { form: true, type: true }, '404 html, type text/html'),
            page('nope', { form: true }, '404 json', XHR),
            page('img/b.png', { type: true }, '404, type image/png'),
            page('item/x', { form: true, says: ITEM_SAYS }, '404 html, with its text'),
            // an XHR gets the JSON error answer, which names no file type
            page('a/b.count', { form: true }, '404 json', XHR),
            // the text of a query string is not part of the name
            page('absent.txt?a=.count', {}, '404'),
            page('nope?a=.count', { form: true }, '404 html'),
            page('item/x?a=.count', { form: true, says: ITEM_SAYS }, '404 html, with its text')
        ];
    },
    2: function () {
        var body = Buffer.concat([Buffer.from('--' + BOUNDARY + '\r\nno colon in this header line\r\n\r\n'), Buffer.alloc(2 * KB, 98),
            Buffer.from('\r\n--' + BOUNDARY + '--\r\n')]);
        return [step('POST /up, a part header with no colon', 'POST', 'up', XHR.concat([['Content-Type', GOOD_TYPE]]), body,
            { form: true, says: BODY_SAYS }, '400 json, with its text')];
    },
    6: function () { return [goodUpload(), goodPage()]; }
};

/** The steps of the groups that a seam can choose. */
var CHOSEN = {
    multipart: function (way) {
        var steps = [], look = { form: true, says: REFUSED_SAYS }, body = uploadBody('ok.bin', Buffer.alloc(2 * KB, 98));
        REFUSED.forEach(function (type) {
            ['POST', 'GET'].forEach(function (method) {
                [null, body].forEach(function (b) {
                    steps.push(step(method + ' /up, ' + type + ( b ? ', a body' : ', no body' ), method, 'up', XHR.concat([['Content-Type', type]]), b,
                        look, '400 json, with its text'));
                });
            });
        });
        steps.push(step('POST /up, ' + REFUSED[0] + ', not an XHR', 'POST', 'up', [['Content-Type', REFUSED[0]]], body, look, '400 html, with its text'));

        var headers = XHR.concat([['Content-Type', REFUSED[0]]]), big = uploadBody('big.bin', Buffer.alloc(LEFT, 98));
        if (way === 'h2') {
            steps.push({
                label: 'POST /up, ' + REFUSED[0] + ', a body that is not ended, then the page on the same session',
                want:  '400 json, with its text, the stream closed with the code 0, then 200',
                run:   async function (b) {
                    var session = connectH2(b.port);
                    var r    = await askOn(session, 'POST', webroot + 'up', headers, big, true);
                    var next = ( r.status === null ) ? null : await askOn(session, 'GET', webroot + 'robots.txt', [], null, false);
                    session.close();
                    return { isAnswered: r.status !== null, seen: seenOf(r, look)
                        + ( next ? ', ' + ( r.err || 'the stream closed with the code ' + r.code ) + ', then ' + ( next.status || next.err ) : '' ) };
                }
            });
            return steps;
        }
        steps.push({
            label: 'POST /up, ' + REFUSED[0] + ', a large body, then the page on the same connection',
            want:  'read 400, 200',
            run:   async function (b) {
                var got = await askTwice(b.port, wire(b.port, 'POST', webroot + 'up', headers, big), wire(b.port, 'GET', webroot + 'robots.txt', [], null));
                return { isAnswered: got.length > 0, seen: 'read ' + ( got.join(', ') || 'nothing' ) };
            }
        });
        steps.push({
            label: 'POST /up, ' + REFUSED[0] + ', the close asked for, ' + ( CLOSE_BYTES / MB ) + ' MB written before the first read, ' + CLOSE_TRIES + ' times',
            want:  'read ' + new Array(CLOSE_TRIES).fill(400).join(', '),
            run:   async function (b) {
                var got = [];
                for (var i = 0; i < CLOSE_TRIES && b.isAlive(); ++i) { got.push(await askLate(b.port, 'POST', webroot + 'up', headers, CLOSE_BYTES)); }
                return { isAnswered: got.length > 0 && got.indexOf(null) < 0, seen: 'read ' + got.map(String).join(', ') };
            }
        });
        return steps;
    },
    extension: function () {
        return [
            page('a/b.constructor', {}, '404'),
            page('a/b.count', {}, '404'),
            page('a/b.functionCount', {}, '404'),
            page('x.count/y', {}, '404'),
            page('a%2Ecount', {}, '404'),
            page('absent.txt%3Fa=.count', {}, '404'),
            page('item/x.count', { says: ITEM_SAYS }, '404, with its text')
        ];
    },
    download: function () {
        var look = { form: true, says: 'Extension not supported' };
        return [
            page('dl/pdf', { type: true, says: MARKER }, '200, type application/pdf, with its text'),
            page('dl/unlisted',  look, '500 html, with its text'),
            page('dl/inherited', look, '500 html, with its text'),
            page('dl/helper',    look, '500 html, with its text')
        ];
    }
};


// ---------------------------------------------------------------------------
// The drive
// ---------------------------------------------------------------------------

/**
 * Whether the bundle still answers after a step: the page is asked, the process is read. When it does not, `b.gone`
 * says so, with the code the process ended with.
 */
async function stillAnswers(b, isAnswered) {
    // a process on its way out can still serve a page: with no answer, it is given the time to end
    if (!isAnswered) { await until(function () { return !b.isAlive(); }, LEAVE_MS); }
    if (b.isAlive()) {
        var r = await send(b, 'GET', 'robots.txt', [], null);
        if (r.status === 200) { return true; }
        await until(function () { return !b.isAlive(); }, EXIT_MS);
    }
    b.gone = 'the bundle no longer answers (' + ( b.isAlive() ? 'its process runs' : 'its process has ended: ' + JSON.stringify(b.exit) ) + ')';
    return false;
}

/** The steps of one arm, one after the other; once the bundle no longer answers, the others are not asked. */
async function drive(b, steps) {
    var out = [];
    for (var i = 0; i < steps.length; ++i) {
        var seen = null;
        if (b.gone) {
            seen = 'not asked: ' + b.gone;
        } else {
            var r = null;
            try { r = await steps[i].run(b); }
            catch (e) { r = { isAnswered: false, seen: 'the client failed: ' + ( e.message || e ) }; }
            seen = r.seen + ( await stillAnswers(b, r.isAnswered) ? '' : '; then ' + b.gone );
        }
        out.push({ label: steps[i].label, want: steps[i].want, seen: seen });
    }
    return out;
}

/** Boot, drive the arms that are asked, stop. */
async function bootDriveStop(mode) {
    var b = { mode: mode, port: portFor(mode), exit: null, gone: null }, out = '';
    var childEnv = Object.assign({}, CHILD_ENV, { NODE_ENV: 'prod', GINA_SHUTDOWN_TIMEOUT: '1500' });
    if (mode.engine === 'express') {
        // the one folder that NODE_PATH adds holds express and nothing else
        var nm = path.join(FAKE_HOME, 'express', 'node_modules');
        fs.mkdirSync(nm, { recursive: true });
        fs.symlinkSync(EXPRESS_DIR, path.join(nm, 'express'));
        childEnv.NODE_PATH = nm;
    }
    var child = spawn(process.execPath, [CONTAINER, BUNDLE, '@' + PROJ], {
        env: childEnv, cwd: FAKE_HOME, stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', function (d) { out += d; });
    child.stderr.on('data', function (d) { out += d; });
    child.on('exit', function (code, signal) { b.exit = { code: code, signal: signal }; });
    b.isAlive = function () { return child.exitCode === null && child.signalCode === null; };
    var deadline = Date.now() + BOOT_TIMEOUT_MS, up = false;
    while (Date.now() < deadline && !b.exit) {
        if (await isTcpPortOpen(b.port)) { up = true; break; }
        await sleep(POLL_INTERVAL_MS);
    }
    var res = { err: null, express: false, arms: {} };
    if (!up) {
        res.err = 'the bundle did not come up on ' + b.port + ': exit ' + JSON.stringify(b.exit) + '\n' + out.slice(-2500);
    } else {
        await sleep(300);
        res.arms[1] = await drive(b, ALWAYS[1]());
        res.arms[2] = await drive(b, ALWAYS[2]());
        for (var g = 0; g < GROUPS.length; ++g) {
            if (groupAsked(GROUPS[g].id)) { res.arms[GROUPS[g].n] = await drive(b, CHOSEN[GROUPS[g].id](mode.way)); }
        }
        await sleep(300);
        res.arms[6] = await drive(b, ALWAYS[6]());
        res.express = /engine: express v\d/.test(out);
    }
    if (b.isAlive()) {
        try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
        await until(function () { return !b.isAlive(); }, 12000);
        if (b.isAlive()) {
            var m = out.match(/\[ FRAMEWORK \]\[ (\d+) \]/);
            if (m) { try { process.kill(Number(m[1]), 'SIGKILL'); } catch (e) { /* gone */ } }
            try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
        }
    }
    var free = Date.now() + 8000;
    while (Date.now() < free && await isTcpPortOpen(b.port)) { await sleep(150); }
    return res;
}

var isPrepared = false;
/** The project, its bundle and its fixture: once, before the first boot. */
function prepare() {
    if (isPrepared) { return; }
    isPrepared = true;
    if (process.platform === 'win32') { skip = true; skipReason = 'gina-container is Unix-centric (win32 not supported)'; return; }
    if (spawnSync('openssl', ['version'], { encoding: 'utf8' }).status !== 0) { skip = true; skipReason = 'openssl is not available (the HTTP/2 boot needs a certificate)'; return; }
    fs.mkdirSync(PROJ_DIR, { recursive: true });

    runCli(['project:add', '@' + PROJ, '--path=' + PROJ_DIR]);
    var projectsPath = path.join(GINA_HOME, 'projects.json');
    if (!fs.existsSync(projectsPath) || !readJSON(projectsPath)[PROJ]) { setupError = 'project:add did not register @' + PROJ; return; }
    runCli(['bundle:add', BUNDLE, '@' + PROJ, '--start-port-from=' + PORT_START]);
    var portsReversePath = path.join(GINA_HOME, 'ports.reverse.json');
    var key = BUNDLE + '@' + PROJ;
    if (!fs.existsSync(portsReversePath) || !readJSON(portsReversePath)[key]) { setupError = 'bundle:add did not register ' + key; return; }
    // with views, an error is answered by an HTML page unless the request is an XHR
    var va = runCli(['view:add', BUNDLE, '@' + PROJ]);
    if (!fs.existsSync(path.join(PROJ_DIR, 'src', BUNDLE, 'templates', 'html', 'layouts', 'main.html'))) {
        setupError = 'view:add did not install the templates: ' + (va.stdout + va.stderr).slice(-800); return;
    }
    // the project must load the tree under test
    try {
        var target = fs.realpathSync(path.join(PROJ_DIR, 'node_modules', 'gina'));
        if (target !== fs.realpathSync(GINA_ROOT)) { setupError = 'node_modules/gina resolves to ' + target + ', not ' + GINA_ROOT; return; }
    } catch (e) { setupError = 'node_modules/gina is not linked: ' + (e.message || e); return; }
    try {
        var ss = fs.readFileSync(path.join(PROJ_DIR, 'src', BUNDLE, 'config', 'settings.server.json'), 'utf8');
        var wr = (ss.match(/"webroot"\s*:\s*"([^"]*)"/) || [])[1] || ('/' + BUNDLE);
        webroot = wr.replace(/\$\{bundle\}/g, BUNDLE).replace(/\/+$/, '') + '/';
    } catch (e) { webroot = '/' + BUNDLE + '/'; }
    try { installFixture(); } catch (e) { setupError = 'fixture install failed: ' + (e.message || e); return; }
    try { writeCerts(); } catch (e) { setupError = e.message; }
}


// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('43 - container-boot-content-type-and-file-type-b1338 — a content type that cannot be read is a 400, an extension that is not listed is not a file type, live (#B1338, #B1322)', function () {

    after(async function () {
        if (!isPrepared) { return; }
        try { runCli(['project:rm', '@' + PROJ, '--force']); } catch (e) { /* ignore */ }
        try { fs.rmSync(FAKE_HOME, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        try { fs.rmdirSync(path.join(os.homedir(), '.' + PROJ)); } catch (e) { /* absent or non-empty: leave it */ }
    });

    MODES.forEach(function (mode) {
        var where = mode.engine + ' ' + mode.protocol;

        describe(mode.id + ' - ' + where, function () {

            before(async function () {
                if (!wayAsked(mode.way) || ( mode.engine === 'express' && !EXPRESS_DIR )) { return; }
                prepare();
                if (skip || setupError) { return; }
                try {
                    configureAndBuild(mode);
                    results[mode.way] = await bootDriveStop(mode);
                } catch (e) { results[mode.way] = { err: String(e.stack || e), express: false, arms: {} }; }
            });

            /** Compares the lines read by an arm with the lines wanted. `group`: the seam that can leave it out. */
            function check(t, n, group) {
                if (!wayAsked(mode.way)) { t.skip('not asked: B1338_WAYS'); return; }
                if (group && !groupAsked(group)) { t.skip('not asked: B1338_GROUPS'); return; }
                if (mode.engine === 'express' && !EXPRESS_DIR) { t.skip('no express copy: set B1338_EXPRESS_DIR'); return; }
                if (skip) { t.skip(skipReason); return; }
                assert.equal(setupError, null, 'setup failed: ' + setupError);
                var r = results[mode.way];
                assert.ok(r, 'the ' + mode.way + ' boot ran');
                assert.equal(r.err, null, mode.way + ': ' + r.err);
                assert.equal(r.express, mode.engine === 'express', 'the engine that answered');
                assert.ok(r.arms[n].length > 0, 'the arm asked something');
                assert.deepEqual(
                    r.arms[n].map(function (s) { return s.label + ' -> ' + s.seen; }),
                    r.arms[n].map(function (s) { return s.label + ' -> ' + s.want; })
                );
            }

            it(mode.id + '.1 - ' + where + ': CONTROL an upload reaches its action, a page is served, a missing one is a 404', function (t) { check(t, 1); });
            it(mode.id + '.2 - ' + where + ': CONTROL a multipart body that cannot be parsed is a 400', function (t) { check(t, 2); });
            GROUPS.forEach(function (group) {
                it(mode.id + '.' + group.n + ' - ' + where + ': ' + group.label, function (t) { check(t, group.n, group.id); });
            });
            it(mode.id + '.6 - ' + where + ': the upload and the page are answered as before, asked last', function (t) { check(t, 6); });
        });
    });
});
