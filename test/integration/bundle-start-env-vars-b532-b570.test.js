/**
 * #B532, #B570 — the GINA_* variables an operator sets reach the bundle, through both launchers.
 *
 * Through the framework daemon, GINA_LOG_FORMAT had no effect on a bundle: the daemon hands its
 * variables over in the context argument, and the bundle's logger had settled its format before
 * it read them. Through bin/gina-container, getEnvVar() found only the variables the launcher
 * sets itself. One throwaway project, started by each launcher in turn:
 *
 *   01  a daemon started with GINA_LOG_FORMAT=json: the bundle logs JSON, and `bundle:start` still
 *       reads its start: exit 0, the bundle listens when the command returns, a clean URL line,
 *       and the bundle's boot warning passed on
 *   02  the same daemon, a bundle that logs an emerg while it boots and does not end: exit 1 at
 *       once, « aborted », and not the 64 s the watchdog waits for a bundle that says nothing
 *   03  a daemon started without the variable (the control): the bundle logs text
 *   04  bin/gina-container with GINA_CULTURE, a VENDOR_* variable and a secret: getEnvVar() finds
 *       them, a variable the launcher sets keeps the launcher's value, and the secret is not in
 *       the bundle's command line
 *
 * The bundle reports on itself: its index.js logs one warning and writes what it sees to a file.
 *
 * Isolation: daemon-bundle-start-unusable-file-b890.test.js — a throwaway HOME under os.tmpdir(),
 * the tree linked into its prefix, private ports (14900 daemon, 14901 MQ, 14902 debug, bundles
 * from 14905), settings.json checked before any command can reach a daemon, and never `gina stop`.
 * Seam: `B532_GINA_ROOT=<tree>` runs THAT tree (the red-first run).
 *
 * Run standalone:
 *   node --test test/integration/bundle-start-env-vars-b532-b570.test.js
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var net    = require('net');
var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { spawn, execFileSync } = require('child_process');

var STAMP     = Date.now();
var HOME_DIR  = path.join(os.tmpdir(), 'gina-b532-home-' + STAMP);
var GINA_HOME = path.join(HOME_DIR, '.gina');
var PREFIX    = path.join(HOME_DIR, 'prefix');
var RUN_DIR   = path.join(HOME_DIR, 'run');
var LOG_DIR   = path.join(HOME_DIR, 'log');
var TMP_DIR   = path.join(HOME_DIR, 'tmp');
var PROJ      = 'env' + STAMP;
var BUNDLE    = 'web';
var PROJ_DIR  = path.join(HOME_DIR, 'proj');
var PROBE     = path.join(HOME_DIR, 'probe.json');
var EMERG     = path.join(HOME_DIR, 'emerg');      // when this file exists, the bundle logs an emerg instead of starting
var WARNING   = 'B532-BOOT-WARNING';
var SECRET    = 'b570-secret-' + STAMP;

var DAEMON_PORT = 14900, MQ_PORT = 14901, DEBUG_PORT = 14902, PORT_START = 14905;

var GINA_ROOT = process.env.B532_GINA_ROOT || path.resolve(__dirname, '../..');
var INSTALL   = path.join(PREFIX, 'lib', 'node_modules', 'gina');
var CMD_TIMEOUT_MS = 80000;

var CHILD_ENV = {};
Object.keys(process.env).forEach(function (k) {
    if ( !/^(GINA|VENDOR|USER)_/.test(k) && !/^npm_config_prefix$/i.test(k) ) CHILD_ENV[k] = process.env[k];
});
Object.assign(CHILD_ENV, {
    HOME: HOME_DIR, GINA_PREFIX: PREFIX, GINA_RUNDIR: RUN_DIR, GINA_LOGDIR: LOG_DIR, GINA_TMPDIR: TMP_DIR,
    GINA_PORT: String(DAEMON_PORT), GINA_MQ_PORT: String(MQ_PORT), GINA_DEBUG_PORT: String(DEBUG_PORT)
});

var skip = false, skipReason = '', setupError = null, bundlePort = null, children = [];

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function readJSON(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function plain(s) { return String(s).replace(/\x1b\[[0-9;]*m/g, ''); }
function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
async function waitFor(check, ms) {
    var until = Date.now() + ms;
    while (Date.now() < until) { if (await check()) return true; await sleep(100); }
    return !!(await check());
}
function isOpen(port) {
    return new Promise(function (resolve) {
        var s = net.connect(port, '127.0.0.1');
        s.setTimeout(800);
        s.on('connect', function () { s.destroy(); resolve(true); });
        s.on('error', function () { resolve(false); });
        s.on('timeout', function () { s.destroy(); resolve(false); });
    });
}
function isFree(port) {
    return new Promise(function (resolve) {
        var srv = net.createServer();
        srv.once('error', function () { resolve(false); });
        srv.listen(port, function () { srv.close(function () { resolve(true); }); });
    });
}

/** Runs `gina <args>` as a shell does; resolves with its exit code, its output and its duration. */
function gina(args) {
    return new Promise(function (resolve) {
        var t0 = Date.now(), out = '', code = null, settled = false;
        var child = spawn(process.execPath, [path.join(INSTALL, 'bin', 'gina')].concat(args), { cwd: HOME_DIR, env: CHILD_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
        var done = function () { if (settled) return; settled = true; clearTimeout(timer); resolve({ code: code, out: plain(out), ms: Date.now() - t0 }); };
        var timer = setTimeout(function () { child.kill('SIGKILL'); }, CMD_TIMEOUT_MS);
        child.stdout.on('data', function (d) { out += d; });
        child.stderr.on('data', function (d) { out += d; });
        // a grandchild that holds a pipe must not hold the test
        child.on('exit', function (c) { code = c; setTimeout(done, 3000); });
        child.on('close', done);
    });
}

/** Starts `node <args>` as this file's own child, with `extra` in its environment. */
function launch(args, extra) {
    var child = spawn(process.execPath, args, { cwd: HOME_DIR, env: Object.assign({}, CHILD_ENV, extra), stdio: ['ignore', 'pipe', 'pipe'] });
    child.text = '';
    child.stdout.on('data', function (d) { child.text += d; });
    child.stderr.on('data', function (d) { child.text += d; });
    children.push(child);
    return child;
}
async function startDaemon(extra) {
    var d = launch([path.join(INSTALL, 'bin', 'cli'), 'start'], extra);
    assert.ok(await waitFor(function () { return isOpen(DAEMON_PORT); }, 30000), 'the daemon does not listen:\n' + plain(d.text).slice(-1500));
    return d;
}

/** Ends this project's bundles and this file's children, and waits for their ports. */
async function stopAll() {
    var ps = '', pids = children.map(function (c) { return c.pid; }), re = new RegExp('^\\s*(\\d+)\\s+gina: [a-z0-9_-]+@' + PROJ + '(\\s|$)');
    try { ps = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,command='], { encoding: 'utf8' }); } catch (e) { /* none */ }
    ps.split('\n').forEach(function (l) { var m = l.match(re); if (m) pids.push(Number(m[1])); });
    try { pids.push(parseInt(fs.readFileSync(path.join(RUN_DIR, BUNDLE + '@' + PROJ + '.pid'), 'utf8'), 10)); } catch (e) { /* none */ }
    for (var pid of pids) {
        if (!pid || !isAlive(pid)) continue;
        try { process.kill(pid, 'SIGTERM'); } catch (e) { /* gone */ }
        if (!(await waitFor(function () { return !isAlive(pid); }, 5000))) { try { process.kill(pid, 'SIGKILL'); } catch (e) { /* gone */ } }
    }
    children = [];
    [PROBE, EMERG].forEach(function (f) { fs.rmSync(f, { force: true }); });
    return waitFor(async function () { return await isFree(DAEMON_PORT) && ( !bundlePort || await isFree(bundlePort) ); }, 10000);
}

function ready(t) {
    if (skip) { t.skip(skipReason); return false; }
    assert.equal(setupError, null, setupError);
    return true;
}

describe('bundle-start-env-vars-b532-b570 — an operator\'s GINA_* variables reach the bundle, through the daemon and through gina-container', function () {

    before(async function () {
        if (process.platform === 'win32') { skip = true; skipReason = 'the launchers are Unix-centric'; return; }
        for (var p of [DAEMON_PORT, MQ_PORT, PORT_START]) {
            if (!(await isFree(p))) { skip = true; skipReason = 'port ' + p + ' is busy'; return; }
        }
        [PROJ_DIR, path.dirname(INSTALL), RUN_DIR, LOG_DIR, TMP_DIR].forEach(function (d) { fs.mkdirSync(d, { recursive: true }); });
        fs.symlinkSync(GINA_ROOT, INSTALL, 'dir');

        var r = await gina(['project:add', '@' + PROJ, '--path=' + PROJ_DIR]);
        r = await gina(['bundle:add', BUNDLE, '@' + PROJ, '--start-port-from=' + PORT_START]);
        var key = BUNDLE + '@' + PROJ, portsFile = path.join(GINA_HOME, 'ports.reverse.json');
        if (!fs.existsSync(portsFile) || !readJSON(portsFile)[key]) { setupError = 'bundle:add did not register ' + key + ':\n' + r.out.slice(-1500); return; }

        // nothing below may reach a daemon other than this file's own
        var version = readJSON(path.join(GINA_ROOT, 'package.json')).version;
        var settings = readJSON(path.join(GINA_HOME, version.split('.').slice(0, 2).join('.'), 'settings.json'));
        if (~~settings.port !== DAEMON_PORT || ~~settings.mq_port !== MQ_PORT) { setupError = 'settings.json does not carry the private ports'; return; }
        if (fs.realpathSync(settings.rundir) !== fs.realpathSync(RUN_DIR)) { setupError = 'settings.json does not carry the private run dir'; return; }
        if (fs.realpathSync(path.join(PROJ_DIR, 'node_modules', 'gina')) !== fs.realpathSync(GINA_ROOT)) { setupError = 'the project loads another gina'; return; }
        // without these two, the first start reinstalls the project's node_modules
        fs.mkdirSync(path.join(PROJ_DIR, '.gna'), { recursive: true });
        fs.writeFileSync(path.join(PROJ_DIR, '.gna', 'arch'), String(settings.arch));
        fs.writeFileSync(path.join(PROJ_DIR, '.gna', 'platform'), String(settings.platform));

        var entry = readJSON(path.join(GINA_HOME, 'projects.json'))[PROJ];
        bundlePort = readJSON(portsFile)[key][entry.def_env || 'dev'][entry.def_protocol][entry.def_scheme || 'http'];

        var index = path.join(PROJ_DIR, 'src', BUNDLE, 'index.js'), src = fs.readFileSync(index, 'utf8'), start = BUNDLE + '.start();';
        if (src.split(start).length !== 2) { setupError = 'no single start() in ' + index; return; }
        fs.writeFileSync(index, 'var commandLine = process.argv.join(" ");\n' + src.replace(start, function () {
            return [
                BUNDLE + ".lib.logger.warn('" + WARNING + "');",
                "var seen = {}; ['GINA_LOG_FORMAT', 'GINA_LOG_LEVEL', 'GINA_CULTURE', 'VENDOR_B570', 'GINA_B570_SECRET'].forEach(function (k) { seen[k] = getEnvVar(k) || null; });",
                "require('fs').writeFileSync(" + JSON.stringify(PROBE) + ", JSON.stringify({ seen: seen, commandLine: commandLine }));",
                "if (require('fs').existsSync(" + JSON.stringify(EMERG) + ")) { " + BUNDLE + ".lib.logger.emerg('B532-EMERG'); setInterval(function () {}, 1000); } else { " + start + " }"
            ].join('\n');
        }));
    });

    after(async function () {
        await stopAll();
        fs.rmSync(HOME_DIR, { recursive: true, force: true });
    });

    it('01  a daemon started with GINA_LOG_FORMAT=json: the bundle logs JSON, and its start is read', { timeout: CMD_TIMEOUT_MS + 45000 }, async function (t) {
        if (!ready(t)) return;
        await startDaemon({ GINA_LOG_FORMAT: 'json' });
        var r = await gina(['bundle:start', BUNDLE, '@' + PROJ]), listens = await isOpen(bundlePort);
        assert.equal(r.code, 0, r.out);
        assert.ok(listens, 'the command returned before the bundle listened on ' + bundlePort + '\n' + r.out);

        var lines = r.out.split(/\r?\n/), warning = lines.filter(function (l) { return l.indexOf(WARNING) > -1; });
        assert.equal(warning.length, 1, 'the boot warning is passed on once\n' + r.out);
        assert.equal(JSON.parse(warning[0]).message.trim(), WARNING, 'as JSON');

        var started = r.out.slice(r.out.indexOf('] started'));
        assert.match(started, /This way please -> \S+[ \t]*(\r?\n|$)/, 'the URL line ends with the URL\n' + started);
        assert.doesNotMatch(started, /"(msg|group)"/, started);
    });

    it('02  the same daemon, an emerg while the bundle boots: exit 1 at once, « aborted »', { timeout: CMD_TIMEOUT_MS + 45000 }, async function (t) {
        if (!ready(t)) return;
        await stopAll();
        await startDaemon({ GINA_LOG_FORMAT: 'json' });
        fs.writeFileSync(EMERG, '');
        var r = await gina(['bundle:start', BUNDLE, '@' + PROJ]);
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, /aborted/);
        assert.match(r.out, /B532-EMERG/);
        assert.ok(r.ms < 40000, 'the watchdog did not wait for its 64 s limit: ' + r.ms + ' ms');
    });

    it('03  CONTROL, a daemon started without the variable: the bundle logs text', { timeout: CMD_TIMEOUT_MS + 45000 }, async function (t) {
        if (!ready(t)) return;
        await stopAll();
        await startDaemon({});
        var r = await gina(['bundle:start', BUNDLE, '@' + PROJ]), listens = await isOpen(bundlePort);
        assert.equal(r.code, 0, r.out);
        assert.ok(listens, r.out);
        assert.match(r.out, new RegExp('\\] \\[warn +\\]\\[' + BUNDLE + '@' + PROJ + '\\] ' + WARNING), r.out);
    });

    it('04  gina-container: the container\'s own variables reach getEnvVar(), and not the command line', { timeout: 60000 }, async function (t) {
        if (!ready(t)) return;
        await stopAll();
        var c = launch([path.join(INSTALL, 'bin', 'gina-container'), BUNDLE, '@' + PROJ], {
            GINA_CULTURE: 'fr_FR', VENDOR_B570: 'vendor', GINA_B570_SECRET: SECRET, GINA_LOG_LEVEL: 'debug'
        });
        assert.ok(await waitFor(function () { return isOpen(bundlePort); }, 30000), 'the bundle does not listen:\n' + plain(c.text).slice(-1500));
        var probe = readJSON(PROBE);
        assert.equal(probe.seen.GINA_CULTURE, 'fr_FR');
        assert.equal(probe.seen.VENDOR_B570, 'vendor');
        assert.equal(probe.seen.GINA_B570_SECRET, SECRET);
        assert.equal(probe.seen.GINA_LOG_LEVEL, 'info', 'a variable the launcher sets keeps the launcher\'s value');
        assert.match(probe.commandLine, /"GINA_VERSION"/, 'CONTROL: the context is in the command line');
        assert.equal(probe.commandLine.indexOf(SECRET), -1, 'a container variable must not be in the command line');
    });
});
