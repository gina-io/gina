/**
 * #B1213 — `gina --status` / `gina -t`: lib/cmd/aliases.json, lib/cmd/framework/status.js
 * and lib/cmd-status-format's listRunningBundles().
 *
 * framework/help.txt has advertised `$ gina --status | -t` since 2015, but aliases.json
 * mapped neither flag: `gina -t` became `framework:-t`, which init.js could not resolve, so
 * the CLI answered « gina: 'framework:-t' is not a valid command. » and exited 1. The status
 * command also printed no bundle, while the roadmap's command asked for their count.
 *
 * Pinned/tested:
 *   01 the help.txt contract: every `$ gina --<flag> | -<f>` line resolves, through the
 *      framework aliases, to a handler file (controls: --help/-h and --version/-v)
 *   02 listRunningBundles(): a temp run directory holding a live, a dead, a framework, a
 *      hidden and a non-pid file and malformed names; the result is sorted; a missing
 *      directory lists nothing
 *   03 status.js prints the bundles through that helper, and still runs no shell
 *   04 the CLI in an isolated HOME (the cli-exit-b653 harness): `-t` and `--status` exit 0
 *      with the framework line and the bundle count; `-v` is the control; a bundle pid file
 *      holding a live pid is listed with its pid
 *
 * Red first: on the previous tree 01 fails on `--status` / `-t`, 02 on the missing helper,
 * 03 on the missing call, 04 on the exit status 1 of `-t` and `--status` (the `-v` arm passes).
 */

'use strict';

var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { spawnSync } = require('child_process');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var FW           = require('../fw');
var commentStrip = require('../strip-comments');

var ROOT       = path.resolve(__dirname, '../..');
var HELP_TXT   = path.join(FW, 'lib/cmd/framework/help.txt');
var ALIASES    = path.join(FW, 'lib/cmd/aliases.json');
var STATUS_JS  = path.join(FW, 'lib/cmd/framework/status.js');
var FMT_DIR    = path.join(FW, 'lib/cmd-status-format');

var TMP     = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1213-'));
var LINK    = path.join(TMP, 'gina');                 // named like an install
var CLI     = path.join(LINK, 'bin', 'cli');
var HOME    = path.join(TMP, 'home');
var MQ_PORT = null;

/**
 * A free TCP port on the loopback interface, for the CLI's own MQ listener.
 *
 * @inner
 * @returns {Promise<number>}
 */
function freePort() {
    return new Promise(function (resolve, reject) {
        var srv = require('net').createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', function () {
            var port = srv.address().port;
            srv.close(function () { resolve(port); });
        });
    });
}

/**
 * Runs an offline gina CLI command through the `gina`-named link with an isolated HOME.
 *
 * @inner
 * @param {string[]} args - CLI arguments
 * @returns {{ status: (number|null), signal: (string|null), out: string }}
 */
function runCli(args) {
    var env = Object.assign({}, process.env, { HOME: HOME, GINA_LOG_STDOUT: 'true', GINA_MQ_PORT: MQ_PORT });
    delete env.GINA_HOMEDIR;
    var r = spawnSync(process.execPath, [CLI].concat(args), {
        env: env, cwd: HOME, encoding: 'utf8', timeout: 20000
    });
    return { status: r.status, signal: r.signal, out: (r.stdout || '') + (r.stderr || '') };
}

/**
 * A pid that was alive a moment ago and is no longer: a child that exited.
 *
 * @inner
 * @returns {number}
 */
function deadPid() {
    var r = spawnSync(process.execPath, ['-e', '0']);
    return r.pid;
}

before(async function () {
    MQ_PORT = String(await freePort());
    fs.symlinkSync(ROOT, LINK);
    fs.mkdirSync(HOME, { recursive: true });
});

after(function () {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

describe('01 - every flag help.txt advertises resolves to a handler', function () {

    var help    = fs.readFileSync(HELP_TXT, 'utf8');
    var aliases = JSON.parse(fs.readFileSync(ALIASES, 'utf8'));
    var pairs   = [];
    help.split(/\r?\n/).forEach(function (line) {
        var m = line.match(/^\$ gina (--[a-z][a-z-]*) \| (-[a-zA-Z])\s*$/);
        if (m) { pairs.push([m[1], m[2]]); }
    });

    it('CONTROL: the parser finds the --help, --version and --status lines', function () {
        var longs = pairs.map(function (p) { return p[0]; });
        assert.ok(longs.indexOf('--help') > -1, 'parsed: ' + JSON.stringify(pairs));
        assert.ok(longs.indexOf('--version') > -1, 'parsed: ' + JSON.stringify(pairs));
        assert.ok(longs.indexOf('--status') > -1, 'parsed: ' + JSON.stringify(pairs));
    });

    it('each advertised flag maps to an action whose handler file exists', function () {
        pairs.forEach(function (pair) {
            pair.forEach(function (flag) {
                var action = aliases.framework[flag];
                assert.equal(typeof action, 'string', flag + ' has no framework alias');
                assert.ok(fs.existsSync(path.join(FW, 'lib/cmd/framework', action + '.js')),
                    flag + ' -> ' + action + '.js does not exist');
            });
        });
    });

    it('-t and --status resolve to status', function () {
        assert.equal(aliases.framework['-t'], 'status');
        assert.equal(aliases.framework['--status'], 'status');
    });
});

describe('02 - listRunningBundles()', function () {

    var fmt = require(FMT_DIR);
    var dir = path.join(TMP, 'run');
    var dead = deadPid();

    before(function () {
        fs.mkdirSync(dir, { recursive: true });
        var live = String(process.pid);
        var files = {
            'zeta@shop.pid'        : live,
            'api@shop.pid'         : live,
            'alpha@other.pid'      : live,
            'web@shop.pid'         : String(dead),   // stale: its process is gone
            'gina-v0.7.17.pid'     : live,           // a framework daemon
            '.hidden@shop.pid'     : live,
            'api@shop.txt'         : live,
            'noat.pid'             : live,
            '@shop.pid'            : live,
            'api@.pid'             : live,
            'junk@shop.pid'        : 'not a pid'
        };
        Object.keys(files).forEach(function (name) {
            fs.writeFileSync(path.join(dir, name), files[name]);
        });
    });

    it('is exported', function () {
        assert.equal(typeof fmt.listRunningBundles, 'function');
    });

    it('CONTROL: the stale pid file exists and readPidfile reads it as not running', function () {
        assert.ok(fs.existsSync(path.join(dir, 'web@shop.pid')));
        assert.equal(fmt.readPidfile(dir, 'web', 'shop').running, false);
    });

    it('lists the live <bundle>@<project> pid files only, sorted', function () {
        assert.deepEqual(fmt.listRunningBundles(dir), [
            { bundle: 'alpha', project: 'other', pid: process.pid },
            { bundle: 'api',   project: 'shop',  pid: process.pid },
            { bundle: 'zeta',  project: 'shop',  pid: process.pid }
        ]);
    });

    it('lists nothing for a missing run directory', function () {
        assert.deepEqual(fmt.listRunningBundles(path.join(TMP, 'no-such-dir')), []);
    });
});

describe('03 - status.js prints the bundles through the helper', function () {

    var src = commentStrip.all(fs.readFileSync(STATUS_JS, 'utf8'));

    it('CONTROL: a live line of status.js survives the comment strip', function () {
        assert.ok(src.indexOf('fs.readdirSync(GINA_RUNDIR)') > -1);
    });

    it('reads the bundles from GINA_RUNDIR through lib.cmdStatusFormat', function () {
        assert.ok(src.indexOf('var fmt         = lib.cmdStatusFormat;') > -1);
        assert.ok(src.indexOf('fmt.listRunningBundles(GINA_RUNDIR)') > -1);
    });

    it('prints them on both paths: framework running and not running', function () {
        assert.ok(src.indexOf('console.log(runningLog + bundlesLog);') > -1);
        assert.ok(src.indexOf("console.log('Gina is not running\\n' + bundlesLog);") > -1);
    });

    it('still runs no shell', function () {
        assert.equal(/\bexecSync\s*\(|\bexec\s*\(/.test(src), false);
    });
});

describe('04 - the CLI, isolated HOME', function () {

    it('CONTROL: -v exits 0 with the version line', function () {
        var r = runCli(['-v']);
        assert.equal(r.signal, null, r.out);
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /Gina I\/O v/);
    });

    ['-t', '--status'].forEach(function (flag) {
        it(flag + ' exits 0 with the framework line and the bundle count', function () {
            var r = runCli([flag]);
            assert.equal(r.signal, null, r.out);
            assert.equal(r.status, 0, r.out);
            // The framework line depends on the host, not on HOME: status.js lists this
            // user's `gina-v*` processes through `ps` and writes their pid files into the
            // run directory (#B763), so a framework (or a test's fake daemon) running on
            // the machine reads « [<pid>] Running: v<version> ». The bundle count reads
            // only `<bundle>@<project>.pid` files, which nothing writes into this HOME.
            assert.match(r.out, /Gina is not running|\] Running: v/);
            assert.match(r.out, /0 bundle\(s\) running/);
        });
    });

    it('-t lists a bundle whose pid file holds a live pid', function () {
        var runDir = path.join(HOME, '.gina', 'run');
        assert.ok(fs.existsSync(runDir), 'CONTROL: the CLI created its run directory at ' + runDir);
        fs.writeFileSync(path.join(runDir, 'demo@b1213p.pid'), String(process.pid));
        var r = runCli(['-t']);
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /1 bundle\(s\) running:/);
        assert.ok(r.out.indexOf('demo@b1213p') > -1, r.out);
        assert.ok(r.out.indexOf('pid ' + process.pid) > -1, r.out);
    });
});
