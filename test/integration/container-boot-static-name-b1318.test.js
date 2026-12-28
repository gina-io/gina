/**
 * #B1318 — a static file whose name cannot be read is answered 404, live, through booted bundles
 * (two production boots, and a third one when an express copy is at hand).
 *
 * Boots the REAL `bin/gina-container` on a scaffolded bundle that holds `public/robots.txt` and
 * `public/css/`:
 *
 *   h1       isaac over http/1.1
 *   h2       isaac over http/2 + TLS, asked over HTTP/2 and over HTTP/1.1 through TLS (a reverse
 *            proxy's path to an HTTP/2 bundle)
 *   express  the express engine over http/1.1. gina does not depend on express: the boot runs when
 *            `B1318_EXPRESS_DIR` names a folder that holds express (>= 4 < 6), or when `express`
 *            resolves from this file; the arms are skipped, with the reason, otherwise
 *
 * For each way in:
 *   .1  CONTROL  the file is served, a missing file is a 404
 *   .2  CONTROL  a name that goes through a folder that exists is served, its dots or slashes
 *                percent-encoded or not
 *   .3  a name that goes through a missing folder is a 404
 *   .4  a name that holds a back-slash is a 404
 *   .5  a name that holds a zero byte is a 404
 *   .6  the file is served as before, asked last
 *
 * .3 to .5 ask under the bundle's own public folder and under the folder of gina's own browser
 * files, in upper and lower case escapes. Two seams choose what is asked, one group or one way at a
 * time: `B1318_GROUPS=folder,backslash,zero` and `B1318_WAYS=h1,h1tls,h2,express`. What is not asked
 * is skipped.
 *
 * The clients send the path as it is written: neither `http.request()` nor an HTTP/2 `:path`
 * rewrites it.
 *
 * Isolation: a throwaway HOME under os.tmpdir(), its own port window (15550), project:rm + rmSync
 * at teardown; the HTTP/2 boot gets a self-signed certificate triple. Seam:
 * `B1318_GINA_ROOT=<tree>` boots THAT tree (red-first against a pre-change tree).
 *
 * Run standalone:
 *   node --test test/integration/container-boot-static-name-b1318.test.js
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var net    = require('net');
var http   = require('http');
var https  = require('https');
var http2  = require('http2');
var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { spawnSync, spawn } = require('child_process');


// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

var STAMP      = Date.now();
var FAKE_HOME  = path.join(os.tmpdir(), 'gina-b1318-home-' + STAMP);
var GINA_HOME  = path.join(FAKE_HOME, '.gina');
var PROJ       = 'b1318' + STAMP;
var BUNDLE     = 'web';
var PROJ_DIR   = path.join(FAKE_HOME, 'proj');
var PORT_START = 15550;

var BOOT_TIMEOUT_MS  = 40000;
var POLL_INTERVAL_MS = 250;

var GINA_ROOT = process.env.B1318_GINA_ROOT || path.resolve(__dirname, '../..');
var CLI       = path.join(GINA_ROOT, 'bin', 'cli');
var CONTAINER = path.join(GINA_ROOT, 'bin', 'gina-container');

var CHILD_ENV = Object.assign({}, process.env, { HOME: FAKE_HOME, GINA_LOG_STDOUT: 'true' });
delete CHILD_ENV.GINA_HOMEDIR;

/** The folder of an express copy, or null. */
var EXPRESS_DIR = (function () {
    if (process.env.B1318_EXPRESS_DIR) { return process.env.B1318_EXPRESS_DIR; }
    try { return path.dirname(require.resolve('express/package.json')); } catch (e) { return null; }
})();

/** The boots, and the ways each one is asked. */
var MODES = [
    { name: 'h1', engine: 'isaac',   protocol: 'http/1.1', scheme: 'http',  ways: ['h1'] },
    { name: 'h2', engine: 'isaac',   protocol: 'http/2.0', scheme: 'https', ways: ['h1tls', 'h2'] },
    { name: 'ex', engine: 'express', protocol: 'http/1.1', scheme: 'http',  ways: ['h1'] }
];

var MARKER = 'b1318-fixture-' + STAMP;

/** The names asked, all under the webroot. */
var SERVED = [
    'css/../robots.txt',
    'css/%2e%2e/robots.txt',
    'css%2f..%2frobots.txt'
];
var GROUPS = [
    { id: 'folder', label: 'a name that goes through a missing folder is a 404', names: [
        'x/../robots.txt',
        'x/y/../../robots.txt',
        'x/%2e%2e/robots.txt',
        'x%2f..%2frobots.txt',
        'x%2F%2e%2e%2Frobots.txt',
        'js/vendor/gina/x/../gina.min.js',
        'js/vendor/gina/x/%2e%2e/gina.min.js'
    ] },
    { id: 'backslash', label: 'a name that holds a back-slash is a 404', names: [
        '%5Crobots.txt',
        '%5crobots.txt',
        'css%5Cb1318.css',
        'css%5cb1318.css',
        'css/%5Cb1318.css',
        'js/vendor/gina/%5Cgina.min.js',
        'js/vendor/gina/%5cgina.min.js'
    ] },
    { id: 'zero', label: 'a name that holds a zero byte is a 404', names: [
        'x%00.txt',
        'robots.txt%00.txt',
        'x%00/robots.txt',
        'css/b1318%00.css',
        'js/vendor/gina/gina%00.min.js'
    ] }
];

/** The list that a seam names, or null when it names none. */
function chosen(name) {
    return process.env[name] ? process.env[name].split(',').map(function (s) { return s.trim(); }) : null;
}
var ONLY_GROUPS = chosen('B1318_GROUPS'), ONLY_WAYS = chosen('B1318_WAYS');
/** Whether a group of names is asked. */
function groupAsked(group) { return ONLY_GROUPS === null || ONLY_GROUPS.indexOf(group.id) > -1; }
/** Whether one way of a boot is asked: `express` names the express boot, the others the way itself. */
function wayAsked(mode, way) { return ONLY_WAYS === null || ONLY_WAYS.indexOf(mode.engine === 'express' ? 'express' : way) > -1; }

var skip = false, skipReason = '', setupError = null;
var webroot = '/' + BUNDLE + '/';
var results = {};   // mode name -> { err, ways: { <way>: { first, absent, served, groups: { <id> }, last } } }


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

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function readJSON(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
/** The scaffold's JSON files carry whole-line `//` comments only. */
function stripLineComments(raw) { return raw.split('\n').filter(function (l) { return !/^\s*\/\//.test(l); }).join('\n'); }
function readConfig(file) { return JSON.parse(stripLineComments(fs.readFileSync(file, 'utf8'))); }

/**
 * One GET, the path sent as written. `way`: 'h1' (plain HTTP/1.1), 'h2' (HTTP/2 over TLS, one
 * session per call) or 'h1tls' (HTTP/1.1 over TLS, ALPN http/1.1).
 * @returns {Promise<{path: string, status: ?number, body: string, err: (string|undefined)}>}
 */
function get(way, port, reqPath) {
    return new Promise(function (resolve) {
        var settled = false, session = null, chunks = [], status = null;
        function finish(err) {
            if (settled) { return; }
            settled = true;
            if (session) { try { session.close(); } catch (e) { /* ignore */ } }
            resolve({ path: reqPath, status: err ? null : status, body: Buffer.concat(chunks).toString('utf8'), err: err });
        }
        var req;
        if (way === 'h2') {
            session = http2.connect('https://127.0.0.1:' + port, { rejectUnauthorized: false });
            session.on('error', function (e) { finish(e.message); });
            session.on('close', function () { finish('the session closed'); });
            req = session.request({ ':path': reqPath });
            req.setTimeout(5000, function () { req.close(); finish('timeout'); });
            req.on('response', function (hs) { status = Number(hs[':status']); });
            req.on('data', function (c) { chunks.push(c); });
            req.on('end', function () { finish(status === null ? 'no response' : undefined); });
            req.on('error', function (e) { finish(e.message); });
            req.end();
            return;
        }
        var opts = { host: '127.0.0.1', port: port, path: reqPath, method: 'GET', agent: false };
        if (way === 'h1tls') { opts.rejectUnauthorized = false; opts.ALPNProtocols = ['http/1.1']; }
        req = ( way === 'h1tls' ? https : http ).request(opts, function (res) {
            status = res.statusCode;
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () { finish(); });
            res.on('error', function (e) { finish(e.message); });
        });
        req.setTimeout(5000, function () { req.destroy(new Error('timeout')); });
        req.on('error', function (e) { finish(e.message); });
        req.end();
    });
}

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

/** The fixture: one file at the root of the public folder, and one folder beside it. */
function installFixture() {
    var pub = path.join(PROJ_DIR, 'src', BUNDLE, 'public');
    if (!fs.existsSync(pub)) { throw new Error('no public directory: ' + pub); }
    fs.writeFileSync(path.join(pub, 'robots.txt'), 'User-agent: *\nDisallow:\n# ' + MARKER + '\n');
    fs.mkdirSync(path.join(pub, 'css'), { recursive: true });
    fs.writeFileSync(path.join(pub, 'css', 'b1318.css'), '/* ' + MARKER + ' */\n');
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

/** Every name of a list, one request after the other. */
async function askAll(way, port, names) {
    var out = [];
    for (var i = 0; i < names.length; ++i) { out.push(await get(way, port, webroot + names[i])); }
    return out;
}

/** Boot, drive every way of the mode, stop. */
async function bootDriveStop(mode) {
    var port = portFor(mode);
    var out = '', exit = null;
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
    child.on('exit', function (code, signal) { exit = { code: code, signal: signal }; });
    var alive = function () { return child.exitCode === null && child.signalCode === null; };
    var deadline = Date.now() + BOOT_TIMEOUT_MS, up = false;
    while (Date.now() < deadline && !exit) {
        if (await isTcpPortOpen(port)) { up = true; break; }
        await sleep(POLL_INTERVAL_MS);
    }
    var res = { err: null, ways: {}, express: false };
    if (!up) {
        res.err = 'the bundle did not come up on ' + port + ': exit ' + JSON.stringify(exit) + '\n' + out.slice(-2500);
    } else {
        await sleep(300);
        var i, g, way, asked = mode.ways.filter(function (w) { return wayAsked(mode, w); });
        // every control of every way first, then the names under test
        for (i = 0; i < asked.length; ++i) {
            way = asked[i];
            res.ways[way] = {
                groups: {},
                first:  await get(way, port, webroot + 'robots.txt'),
                absent: await get(way, port, webroot + 'absent.txt'),
                served: await askAll(way, port, SERVED)
            };
        }
        for (i = 0; i < asked.length; ++i) {
            way = asked[i];
            for (g = 0; g < GROUPS.length; ++g) {
                if (groupAsked(GROUPS[g])) { res.ways[way].groups[GROUPS[g].id] = await askAll(way, port, GROUPS[g].names); }
            }
            await sleep(300);
            res.ways[way].last = await get(way, port, webroot + 'robots.txt');
        }
        res.express = /engine: express v\d/.test(out);
    }
    if (alive()) {
        try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
        var until = Date.now() + 12000;
        while (Date.now() < until && alive()) { await sleep(150); }
        if (alive()) {
            var m = out.match(/\[ FRAMEWORK \]\[ (\d+) \]/);
            if (m) { try { process.kill(Number(m[1]), 'SIGKILL'); } catch (e) { /* gone */ } }
            try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
        }
    }
    var free = Date.now() + 8000;
    while (Date.now() < free && await isTcpPortOpen(port)) { await sleep(150); }
    return res;
}

function brief(r) { return r.path + ' -> ' + r.status + ( r.err ? ' (' + r.err + ')' : '' ); }


// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('42 - container-boot-static-name-b1318 — a static file whose name cannot be read is a 404, live (#B1318)', function () {

    before(async function () {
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
        // the views map gina's own browser files under the webroot
        var va = runCli(['view:add', BUNDLE, '@' + PROJ]);
        if (!fs.existsSync(path.join(PROJ_DIR, 'src', BUNDLE, 'templates', 'html', 'layouts', 'main.html'))) {
            setupError = 'view:add did not install the templates: ' + (va.stdout + va.stderr).slice(-800); return;
        }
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
        try { writeCerts(); } catch (e) { setupError = e.message; return; }

        // express comes last: its engine key stays in the bundle's settings
        for (var i = 0; i < MODES.length; ++i) {
            if (MODES[i].engine === 'express' && !EXPRESS_DIR) { continue; }
            if (!MODES[i].ways.some(wayAsked.bind(null, MODES[i]))) { continue; }
            try { configureAndBuild(MODES[i]); }
            catch (e) { setupError = MODES[i].name + ': ' + e.message; return; }
            results[MODES[i].name] = await bootDriveStop(MODES[i]);
        }
    });

    after(async function () {
        try { runCli(['project:rm', '@' + PROJ, '--force']); } catch (e) { /* ignore */ }
        try { fs.rmSync(FAKE_HOME, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        try { fs.rmdirSync(path.join(os.homedir(), '.' + PROJ)); } catch (e) { /* absent or non-empty: leave it */ }
    });

    /** The answers of one way of one boot, or null when the arm is skipped. */
    function answers(t, mode, way) {
        if (skip) { t.skip(skipReason); return null; }
        if (!wayAsked(mode, way)) { t.skip('not asked: B1318_WAYS'); return null; }
        if (mode.engine === 'express' && !EXPRESS_DIR) { t.skip('no express copy: set B1318_EXPRESS_DIR'); return null; }
        assert.equal(setupError, null, 'setup failed: ' + setupError);
        var r = results[mode.name];
        assert.ok(r, 'the ' + mode.name + ' boot ran');
        assert.equal(r.err, null, mode.name + ': ' + r.err);
        assert.equal(r.express, mode.engine === 'express', 'the engine that answered');
        return r.ways[way];
    }

    var n = 0;
    MODES.forEach(function (mode) {
        mode.ways.forEach(function (way) {
            var id    = ( ++n < 10 ? '0' : '' ) + n;
            var label = mode.engine + ' ' + mode.protocol + ( way === 'h2' ? ', asked over HTTP/2' : way === 'h1tls' ? ', asked over HTTP/1.1 through TLS' : '' );

            it(id + '.1 - ' + label + ': CONTROL the file is served, a missing file is a 404', function (t) {
                var a = answers(t, mode, way);
                if (!a) { return; }
                assert.equal(a.first.status, 200, brief(a.first));
                assert.ok(a.first.body.indexOf(MARKER) > -1, 'the fixture\'s own text');
                assert.equal(a.absent.status, 404, brief(a.absent));
            });

            it(id + '.2 - ' + label + ': CONTROL a name that goes through a folder that exists is served', function (t) {
                var a = answers(t, mode, way);
                if (!a) { return; }
                a.served.forEach(function (r) {
                    assert.equal(r.status, 200, brief(r));
                    assert.ok(r.body.indexOf(MARKER) > -1, brief(r) + ': the fixture\'s own text');
                });
            });

            GROUPS.forEach(function (group, g) {
                it(id + '.' + ( g + 3 ) + ' - ' + label + ': ' + group.label, function (t) {
                    var a = answers(t, mode, way);
                    if (!a) { return; }
                    if (!groupAsked(group)) { t.skip('not asked: B1318_GROUPS'); return; }
                    assert.deepEqual(a.groups[group.id].map(brief), group.names.map(function (p) { return webroot + p + ' -> 404'; }));
                });
            });

            it(id + '.6 - ' + label + ': the file is served as before, asked last', function (t) {
                var a = answers(t, mode, way);
                if (!a) { return; }
                assert.equal(a.last.status, 200, brief(a.last));
                assert.ok(a.last.body.indexOf(MARKER) > -1, 'the fixture\'s own text');
            });
        });
    });
});
