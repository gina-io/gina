/**
 * #B1233 — real-bytes boot: the `fs` output cache stores one file per URL, inside its own folder.
 *
 * The file name is made from the request URL, query included. Boots the REAL `bin/gina-container` once
 * against a scaffolded project (HTTP/2 over TLS, HTTP/1.1 allowed) with two routes cached on disk, then
 * asks for URLs whose query holds `/../`, a comma followed by a `/`, or 300 characters:
 *
 *   02  `page?x=/../home` is not answered with the stored page of `home` (HTTP/1.1, then HTTP/2), and
 *       `page?x=/../cold`, asked first, does not become the stored page of `cold`
 *   03  no file and no folder appears outside the cache folder, and a file there keeps its bytes
 *   04  a URL that cannot be a file name is cached too: its second request is a hit
 *
 * Isolation: the container-boot.test.js shape — a throwaway HOME under os.tmpdir(), its own port window
 * (15050), project:rm + rmSync at teardown. The real ~/.gina is never touched. Module-path seam:
 * `B1233_GINA_ROOT=<tree>` boots THAT tree's launcher against a project scaffolded by THAT tree's CLI.
 *
 * Run standalone:
 *   node --test test/integration/container-boot-render-cache-fs-name-b1233.test.js
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var net    = require('net');
var https  = require('https');
var http2  = require('http2');
var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { spawnSync, spawn, execFileSync } = require('child_process');


// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

var STAMP      = Date.now();
var FAKE_HOME  = path.join(os.tmpdir(), 'gina-fsn-home-' + STAMP);
var GINA_HOME  = path.join(FAKE_HOME, '.gina');
var PROJ       = 'fsn' + STAMP;
var BUNDLE     = 'web';
var PROJ_DIR   = path.join(FAKE_HOME, 'proj');
var PORT_START = 15050;

var BOOT_TIMEOUT_MS  = 25000;
var POLL_INTERVAL_MS = 250;

var GINA_ROOT = process.env.B1233_GINA_ROOT || path.resolve(__dirname, '../..');
var CLI       = path.join(GINA_ROOT, 'bin', 'cli');
var CONTAINER = path.join(GINA_ROOT, 'bin', 'gina-container');

var CHILD_ENV = Object.assign({}, process.env, { HOME: FAKE_HOME, GINA_LOG_STDOUT: 'true' });
delete CHILD_ENV.GINA_HOMEDIR;
delete CHILD_ENV.GINA_LOG_FORMAT;

var VICTIM       = path.join(PROJ_DIR, 'victim.json');
var VICTIM_BYTES = '{"mine":true}';
/** URLs that cannot be a file name, each asked twice. */
var AGAIN = ['page?x=/../deep/../z', 'page?next=https://example.org/a', 'page?ids=1,2/3', 'page?q=' + 'A'.repeat(300)];

var skip = false, skipReason = '', setupError = null;
var bundlePort = null, webroot = '/' + BUNDLE + '/';
var child = null, childOut = '', childExit = null, h2session = null;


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

/** HTTP/1.1 over TLS: a fresh connection per request, no ALPN offer of h2. */
function h1(fullPath, headers) {
    return new Promise(function (resolve) {
        var req = https.request({
            host: '127.0.0.1', port: bundlePort, path: fullPath, method: 'GET', headers: headers || {},
            rejectUnauthorized: false, agent: false
        }, function (res) {
            var data = '';
            res.on('data', function (c) { data += c; });
            res.on('end', function () { resolve({ status: res.statusCode, body: data, headers: res.headers }); });
        });
        req.setTimeout(15000, function () { req.destroy(new Error('timeout')); });
        req.on('error', function (e) { resolve({ status: null, err: e.message, body: '', headers: {} }); });
        req.end();
    });
}

/** HTTP/2 over the boot's session. */
function h2(fullPath, headers) {
    return new Promise(function (resolve) {
        var status = null, data = '', hdrs = {};
        var stream = h2session.request(Object.assign({ ':method': 'GET', ':path': fullPath }, headers || {}));
        stream.setTimeout(15000, function () { stream.close(http2.constants.NGHTTP2_CANCEL); });
        stream.on('response', function (h) { status = h[':status']; hdrs = h; });
        stream.on('data', function (c) { data += c; });
        stream.on('error', function (e) { resolve({ status: null, err: e.message, body: data, headers: hdrs }); });
        stream.on('close', function () { resolve({ status: status, body: data, headers: hdrs }); });
        stream.end();
    });
}

function runCli(args) {
    var r = spawnSync(process.execPath, [CLI].concat(args), { env: CHILD_ENV, encoding: 'utf8', timeout: 60000 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function isChildAlive() { return child && child.exitCode === null && child.signalCode === null; }
function readJSON(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function hasOpenssl() {
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch (e) { return false; }
}

function isHit(res) { return /;\s*hit\b/.test(String(res.headers['cache-status'] || '')); }

/** Every file and folder under `dir`, relative to it; a folder ends with `/`. `node_modules` is skipped. */
function tree(dir) {
    var found = [];
    (function walk(d) {
        fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
            var p = path.join(d, e.name);
            if ( e.name === 'node_modules' ) { return; }
            found.push(path.relative(dir, p) + (e.isDirectory() ? '/' : ''));
            if ( e.isDirectory() ) { walk(p); }
        });
    })(dir);
    return found.sort();
}

/** What the project holds outside its cache, log and temporary folders. */
function outsideCache() {
    return tree(PROJ_DIR).filter(function (f) { return !/^(cache|logs|tmp)\//.test(f); });
}

/** Three GET routes cached on disk; each answer names its own route. */
function installRoutes() {
    var rf = path.join(PROJ_DIR, 'src', BUNDLE, 'config', 'routing.json');
    var cf = path.join(PROJ_DIR, 'src', BUNDLE, 'controllers', 'controller.content.js');
    var strip = function (raw) { return raw.split('\n').filter(function (l) { return !/^\s*\/\//.test(l); }).join('\n'); };
    var r = JSON.parse(strip(fs.readFileSync(rf, 'utf8')));
    r.fsn_home = { namespace: 'content', url: '/fsn/home', method: 'GET', param: { control: 'fsnHome' }, cache: { type: 'fs', ttl: 300 } };
    r.fsn_page = { namespace: 'content', url: '/fsn/page', method: 'GET', param: { control: 'fsnPage' }, cache: { type: 'fs', ttl: 300 } };
    r.fsn_cold = { namespace: 'content', url: '/fsn/cold', method: 'GET', param: { control: 'fsnCold' }, cache: { type: 'fs', ttl: 300 } };
    fs.writeFileSync(rf, JSON.stringify(r, null, 2));

    var s = fs.readFileSync(cf, 'utf8');
    var anchor = '    this.home = function(req, res) {';
    if ( s.split(anchor).length !== 2 ) { throw new Error('controller anchor count ' + (s.split(anchor).length - 1)); }
    var actions = [
        '    this.fsnHome = function(req, res) {',
        '        self.renderJSON({ route: "home" });',
        '    };',
        '    this.fsnCold = function(req, res) {',
        '        self.renderJSON({ route: "cold" });',
        '    };',
        '    this.fsnPage = function(req, res) {',
        '        self.renderJSON({ route: "page" });',
        '    };',
        ''
    ].join('\n');
    fs.writeFileSync(cf, s.replace(anchor, actions + anchor));
}

/** protocol http/2.0 + scheme https + the render cache on, spliced after the scaffold's webroot line. */
function spliceServer(file) {
    var s = fs.readFileSync(file, 'utf8');
    var m = s.match(/"webroot"[ \t]*:[ \t]*"[^"]*"/g) || [];
    if ( m.length !== 1 ) { throw new Error('webroot anchor count ' + m.length); }
    if ( /"protocol"\s*:/.test(s) || /"scheme"\s*:/.test(s) ) { throw new Error('the scaffold already declares protocol/scheme'); }
    fs.writeFileSync(file, s.replace(m[0], m[0] + ',\n    "protocol": "http/2.0",\n    "scheme": "https",\n    "cache": { "enable": true }'));
}

/** The self-signed certificate triple isaac reads for https (key, certificate, CA bundle). */
function makeCertificate() {
    var dir = path.join(GINA_HOME, 'certificates', 'scopes', 'local', 'localhost');
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'private.key'),
        '-out', path.join(dir, 'certificate.crt'), '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    fs.copyFileSync(path.join(dir, 'certificate.crt'), path.join(dir, 'ca_bundle.crt'));
}

/** Boots the bundle; resolves an error string or null. */
async function boot() {
    childOut = ''; childExit = null;
    var env = Object.assign({}, CHILD_ENV, { GINA_LOG_FORMAT: 'text' });
    child = spawn(process.execPath, [CONTAINER, BUNDLE, '@' + PROJ], { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', function (d) { childOut += d; });
    child.stderr.on('data', function (d) { childOut += d; });
    child.on('exit', function (code, signal) { childExit = { code: code, signal: signal }; });
    var deadline = Date.now() + BOOT_TIMEOUT_MS, up = false;
    while ( Date.now() < deadline && !childExit ) {
        if ( await isTcpPortOpen(bundlePort) ) { up = true; break; }
        await sleep(POLL_INTERVAL_MS);
    }
    if ( !up ) { return 'the bundle did not come up: exit ' + JSON.stringify(childExit) + '\n' + childOut.slice(-2000); }
    await sleep(300);
    h2session = http2.connect('https://127.0.0.1:' + bundlePort, { rejectUnauthorized: false });
    h2session.on('error', function () { /* an arm reads its own stream error */ });
    await new Promise(function (resolve) { h2session.once('connect', resolve); setTimeout(resolve, 5000); });
    return null;
}

async function stop() {
    if ( h2session ) { try { h2session.close(); } catch (e) { /* ignore */ } h2session = null; }
    if ( isChildAlive() ) {
        try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
        var until = Date.now() + 12000;
        while ( Date.now() < until && isChildAlive() ) { await sleep(150); }
        if ( isChildAlive() ) {
            // SIGKILL cannot be forwarded: signal the bundle process too, or it outlives the run
            var m = childOut.match(/\[ FRAMEWORK \]\[ (\d+) \]/);
            if ( m ) { try { process.kill(Number(m[1]), 'SIGKILL'); } catch (e) { /* gone */ } }
            try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
        }
    }
    child = null;
    if ( !bundlePort ) { return; }
    var free = Date.now() + 8000;
    while ( Date.now() < free && await isTcpPortOpen(bundlePort) ) { await sleep(150); }
}


// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('container-boot-render-cache-fs-name-b1233 — one URL, one file, inside the cache folder', function () {

    var r = null, err = null;

    before(async function () {
        if ( process.platform === 'win32' ) { skip = true; skipReason = 'gina-container is Unix-centric (win32 not supported)'; return; }
        if ( !hasOpenssl() ) { skip = true; skipReason = 'openssl is not available to mint the test certificate'; return; }
        fs.mkdirSync(PROJ_DIR, { recursive: true });

        runCli(['project:add', '@' + PROJ, '--path=' + PROJ_DIR]);
        var projectsPath = path.join(GINA_HOME, 'projects.json');
        if ( !fs.existsSync(projectsPath) || !readJSON(projectsPath)[PROJ] ) { setupError = 'project:add did not register @' + PROJ; return; }
        runCli(['bundle:add', BUNDLE, '@' + PROJ, '--start-port-from=' + PORT_START]);
        var portsReversePath = path.join(GINA_HOME, 'ports.reverse.json');
        var key = BUNDLE + '@' + PROJ;
        if ( !fs.existsSync(portsReversePath) || !readJSON(portsReversePath)[key] ) { setupError = 'bundle:add did not register ' + key; return; }

        // the project must load the tree under test (the #B422 Franken-boot trap)
        try {
            var target = fs.realpathSync(path.join(PROJ_DIR, 'node_modules', 'gina'));
            if ( target !== fs.realpathSync(GINA_ROOT) ) { setupError = 'node_modules/gina resolves to ' + target + ', not ' + GINA_ROOT; return; }
        } catch (e) { setupError = 'node_modules/gina is not linked: ' + (e.message || e); return; }

        var ssFile = path.join(PROJ_DIR, 'src', BUNDLE, 'config', 'settings.server.json');
        try {
            installRoutes();
            spliceServer(ssFile);
            makeCertificate();
        } catch (e) { setupError = 'fixture install failed: ' + (e.message || e); return; }

        var env = readJSON(projectsPath)[PROJ].def_env || 'dev';
        try { bundlePort = readJSON(portsReversePath)[key][env]['http/2.0']['https']; } catch (e) { bundlePort = null; }
        if ( !bundlePort ) { setupError = 'could not resolve the http/2.0 https port for ' + key; return; }
        var wr = (fs.readFileSync(ssFile, 'utf8').match(/"webroot"\s*:\s*"([^"]*)"/) || [])[1] || ('/' + BUNDLE);
        webroot = wr.replace(/\/+$/, '') + '/';

        err = await boot();
        if ( !err ) {
            var W = webroot, n;
            fs.writeFileSync(VICTIM, VICTIM_BYTES);
            r = { before: outsideCache() };
            r.homeMiss = await h1(W + 'fsn/home');
            await sleep(400);
            r.homeHit  = await h1(W + 'fsn/home');
            r.plain    = await h1(W + 'fsn/page?x=1');

            r.dots1    = await h1(W + 'fsn/page?x=/../home');
            await sleep(400);
            r.home1    = await h1(W + 'fsn/home');
            r.dots2    = await h2(W + 'fsn/page?y=/../home');
            await sleep(400);
            r.home2    = await h2(W + 'fsn/home');

            r.dots3    = await h1(W + 'fsn/page?z=/../cold');
            await sleep(400);
            r.cold     = await h1(W + 'fsn/cold');

            // the project folder is 8 folders up from the page's own: every depth up to the throwaway HOME
            r.ups = [];
            for ( n = 1; n <= 9; n++ ) {
                r.ups.push((await h1(W + 'fsn/page?x=' + '/..'.repeat(n) + '/victim')).status);
                r.ups.push((await h1(W + 'fsn/page?x=a' + ',..'.repeat(n) + ',made/z')).status);
            }
            await sleep(500);
            r.after  = outsideCache();
            r.victim = fs.existsSync(VICTIM) ? fs.readFileSync(VICTIM, 'utf8') : null;

            r.again = [];
            for ( n = 0; n < AGAIN.length; n++ ) {
                await h1(W + 'fsn/' + AGAIN[n]);
                await sleep(300);
                r.again.push(await h1(W + 'fsn/' + AGAIN[n]));
            }
            r.stored = tree(path.join(PROJ_DIR, 'cache')).filter(function (f) { return /\.json$/.test(f) && /\/data\//.test(f); });
            r.alive = isChildAlive();
        }
        await stop();
    });

    after(async function () {
        await stop();
        try { runCli(['project:rm', '@' + PROJ, '--force']); } catch (e) { /* ignore */ }
        try { fs.rmSync(FAKE_HOME, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    });

    it('01 - the controls: a disk entry is stored, then answers a hit; the bundle stays up', function (t) {
        if ( skip ) { return t.skip(skipReason); }
        assert.equal(setupError, null, setupError);
        assert.equal(err, null, err);
        assert.equal(r.homeMiss.status, 200);
        assert.equal(JSON.parse(r.homeMiss.body).route, 'home');
        assert.ok(isHit(r.homeHit), 'home is a cache hit: ' + r.homeHit.headers['cache-status']);
        assert.equal(JSON.parse(r.homeHit.body).route, 'home');
        assert.equal(JSON.parse(r.plain.body).route, 'page');
        assert.ok(r.stored.some(function (f) { return /\/fsn\/home\.json$/.test(f); }), 'the ordinary URL keeps its name: ' + r.stored.join(' '));
        assert.ok(r.stored.some(function (f) { return /\/fsn\/page\?x=1\.json$/.test(f); }), 'the ordinary query keeps its name');
        assert.equal(r.alive, true, 'the bundle stayed up');
    });

    it('02 - a query holding /../ does not replace the stored page of another URL', function (t) {
        if ( skip ) { return t.skip(skipReason); }
        assert.equal(err, null, err);
        [['HTTP/1.1', r.dots1, r.home1], ['HTTP/2', r.dots2, r.home2]].forEach(function (p) {
            assert.equal(JSON.parse(p[1].body).route, 'page', p[0] + ': the page route answered');
            assert.ok(isHit(p[2]), p[0] + ': home is still a hit: ' + p[2].headers['cache-status']);
            assert.equal(JSON.parse(p[2].body).route, 'home', p[0] + ': home still answers its own page');
        });
    });

    it('02b - asked before the other URL is stored, it does not become its page', function (t) {
        if ( skip ) { return t.skip(skipReason); }
        assert.equal(err, null, err);
        assert.equal(JSON.parse(r.dots3.body).route, 'page');
        assert.equal(JSON.parse(r.cold.body).route, 'cold');
        assert.equal(isHit(r.cold), false, 'cold is asked for the first time: ' + r.cold.headers['cache-status']);
    });

    it('03 - nothing appears outside the cache folder, and a file there keeps its bytes', function (t) {
        if ( skip ) { return t.skip(skipReason); }
        assert.equal(err, null, err);
        assert.deepEqual(r.ups.filter(function (c) { return c !== 200; }), [], 'every request reached the route');
        assert.equal(r.victim, VICTIM_BYTES);
        assert.deepEqual(r.after, r.before);
    });

    it('04 - a URL that cannot be a file name is cached too', function (t) {
        if ( skip ) { return t.skip(skipReason); }
        assert.equal(err, null, err);
        r.again.forEach(function (res, i) {
            assert.equal(res.status, 200);
            assert.ok(isHit(res), AGAIN[i].slice(0, 40) + ' is a hit: ' + res.headers['cache-status']);
            assert.equal(JSON.parse(res.body).route, 'page');
        });
    });
});
