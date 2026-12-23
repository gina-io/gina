/**
 * #CN14 — `gina connector:audit @<project>`, run through the real CLI.
 *
 * Each arm runs `bin/cli` in an isolated HOME, on a registered project, with a fake `npm`
 * first on the PATH: it records its arguments and its folder, then prints a recorded report
 * and exits 1, as npm does with findings. No network. The decisions themselves are covered
 * by connector-audit-report-cn14.test.js.
 *
 *   01 the verdict: findings, the level, clean and missing drivers, the bundle overlay
 *   02 it fails closed: whatever keeps the audit from running exits 1, never « clean »
 *   03 usage errors
 */
'use strict';

var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { spawnSync } = require('child_process');
var { describe, it, before, after, beforeEach } = require('node:test');
var assert = require('node:assert/strict');

var ROOT    = path.resolve(__dirname, '../..');
var FIXTURE = path.join(__dirname, '../fixtures/connector-audit/npm-audit.json');
var TMP     = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-cn14-'));
var HOME    = path.join(TMP, 'home');
var LINK    = path.join(TMP, 'gina');            // named like an install
var BIN     = path.join(TMP, 'bin');             // holds the fake npm
var NO_NPM  = path.join(TMP, 'no-npm');          // a PATH with the tools the CLI starts with, and no npm
var NPM_LOG = path.join(TMP, 'npm.log');
var NPM_OUT = path.join(TMP, 'npm.out');
var PROJECT = 'cn14p' + process.pid;
var DIR     = path.join(HOME, PROJECT);
var setupError = null;

var VERSIONS = { mysql2: '3.9.7', couchbase: '3.2.0', ioredis: '5.4.1' };

/**
 * Runs an offline CLI command in the isolated HOME.
 *
 * @inner
 * @param {string[]} args
 * @param {string} [PATH]
 * @param {string} [home] - Another HOME, also the working directory
 * @returns {{status: number|null, stdout: string, stderr: string, out: string}}
 */
function runCli(args, PATH, home) {
    home = home || HOME;
    var env = Object.assign({}, process.env, { HOME: home, GINA_LOG_STDOUT: 'true', GINA_MQ_PORT: '0', NPM_LOG: NPM_LOG, NPM_OUT: NPM_OUT });
    delete env.GINA_HOMEDIR;
    if ( PATH ) env.PATH = PATH;
    var r = spawnSync(process.execPath, [path.join(LINK, 'bin', 'cli')].concat(args), { env: env, cwd: home, encoding: 'utf8', timeout: 60000 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out: (r.stdout || '') + (r.stderr || '') };
}

/**
 * Runs `connector:audit` on the project with the fake npm.
 *
 * @inner
 * @param {string[]} [args]
 * @returns {object} See runCli()
 */
function audit(args) {
    return runCli(['connector:audit', '@' + PROJECT].concat(args || []), BIN + path.delimiter + process.env.PATH);
}

/**
 * Writes a file of the project; an object is written as JSON.
 *
 * @inner
 * @param {string} name
 * @param {object|string} content
 */
function write(name, content) {
    var file = path.join(DIR, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content == 'string' ? content : JSON.stringify(content));
}

/**
 * Asserts that the command refused to give a verdict: exit 1, the reason, no report.
 *
 * @inner
 * @param {object} r - From runCli()
 * @param {RegExp} reason
 */
function assertRefused(r, reason) {
    assert.equal(r.status, 1, r.out);
    assert.match(r.stderr, reason);
    assert.doesNotMatch(r.out, /PASS|clean/);
}

before(function () {
    [HOME, BIN, NO_NPM].forEach(function (dir) { fs.mkdirSync(dir, { recursive: true }); });
    ['which', 'printenv', 'sed', 'ps'].forEach(function (tool) {
        var dir = process.env.PATH.split(path.delimiter).filter(function (d) { return d && fs.existsSync(path.join(d, tool)); })[0];
        if ( dir ) fs.symlinkSync(path.join(dir, tool), path.join(NO_NPM, tool));
    });
    fs.symlinkSync(ROOT, LINK);
    fs.writeFileSync(path.join(BIN, 'npm'), '#!/bin/sh\npwd > "$NPM_LOG"\nprintf \'%s\\n\' "$@" >> "$NPM_LOG"\ncat "$NPM_OUT"\nexit 1\n', { mode: 0o755 });
    [['project:add', '@' + PROJECT, '--path=' + DIR], ['bundle:add', 'demo', '@' + PROJECT]].forEach(function (step) {
        var r = runCli(step);
        if ( r.status !== 0 && !setupError ) setupError = step.join(' ') + ' failed:\n' + r.out;
    });
});

after(function () {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

beforeEach(function () {
    assert.equal(setupError, null, setupError || '');
    ['package-lock.json', 'bun.lock', 'node_modules', 'src/demo/config/connectors.json'].forEach(function (name) {
        fs.rmSync(path.join(DIR, name), { recursive: true, force: true });
    });
    fs.rmSync(NPM_LOG, { force: true });
    fs.copyFileSync(FIXTURE, NPM_OUT);
    var packages = { '': { name: PROJECT } };
    Object.keys(VERSIONS).forEach(function (name) { packages['node_modules/' + name] = { version: VERSIONS[name] }; });
    write('package-lock.json', { lockfileVersion: 3, packages: packages });
    write('shared/config/connectors.json', '// the connectors\n' + JSON.stringify({
        $schema : 'https://gina.io/schema/connectors.json',
        db      : { connector: 'mysql' },
        docs    : { connector: 'couchbase' },
        cache   : { connector: 'redis' },
        local   : { connector: 'sqlite' }
    }));
});

describe('01 - the verdict', function () {

    it('findings at or above high: exit 1, with each advisory and the path to it', function () {
        var r = audit();
        assert.equal(r.status, 1, r.out);
        assert.match(r.stdout, /mysql2@3\.9\.7 \(shared\/db\): high/);
        assert.equal(r.stdout.split('mysql2  ').length - 1, 4, 'its four advisories');
        assert.match(r.stdout, /couchbase > parse-duration/);
        assert.match(r.stdout, /ioredis@5\.4\.1 \(shared\/cache\): clean/);
        assert.match(r.stdout, /shared\/local \(sqlite\): built-in driver/);
        assert.match(r.stdout, /3 drivers: 2 vulnerable, 1 clean, 0 not audited\. FAIL/);
    });

    it('npm runs in the project, with the settings that would empty its report overridden', function () {
        audit();
        var log = fs.readFileSync(NPM_LOG, 'utf8').trim().split('\n');
        assert.equal(log[0], fs.realpathSync(DIR));
        assert.deepEqual(log.slice(1), ['audit', '--json', '--offline=false', '--include=dev', '--include=optional', '--include=peer']);
    });

    it('--audit-level=critical: the same findings are printed and pass', function () {
        var r = audit(['--audit-level=critical']);
        assert.equal(r.status, 0, r.out);
        assert.match(r.stdout, /2 vulnerable, 1 clean, 0 not audited\. PASS \(--audit-level=critical\)/);
    });

    it('--format=json: the report, and the same exit code', function () {
        var r = audit(['--format=json']);
        assert.equal(r.status, 1, r.out);
        var report = JSON.parse(r.stdout.split('\n').filter(function (l) { return /^\{"project"/.test(l); })[0]);
        assert.deepEqual([report.project, report.packageManager, report.lockfile, report.auditLevel, report.fail],
            [PROJECT, 'npm', 'package-lock.json', 'high', true]);
        assert.deepEqual(report.drivers.map(function (d) { return [d.name, d.status, d.connectors]; }), [
            ['couchbase', 'vulnerable', ['shared/docs']],
            ['ioredis', 'clean', ['shared/cache']],
            ['mysql2', 'vulnerable', ['shared/db']]
        ]);
        assert.deepEqual(report.skipped.map(function (s) { return s.connector; }), ['shared/local']);
    });

    it('CONTROL: a project whose drivers are clean exits 0', function () {
        write('shared/config/connectors.json', { cache: { connector: 'redis' } });
        var r = audit();
        assert.equal(r.status, 0, r.out);
        assert.match(r.stdout, /1 driver: 0 vulnerable, 1 clean, 0 not audited\. PASS/);
    });

    it('a bundle\'s own connectors are audited, merged over the shared entry of the same name', function () {
        write('shared/config/connectors.json', { cache: { connector: 'redis' }, db: { connector: 'sqlite' } });
        write('src/demo/config/connectors.json', { db: { connector: 'mysql' } });
        var r = audit();
        assert.equal(r.status, 1, r.out);
        assert.match(r.stdout, /mysql2@3\.9\.7 \(demo\/db\): high/);
    });

    it('a shared entry that one bundle overrides is audited too: the other bundles still use it', function () {
        write('shared/config/connectors.json', { db: { connector: 'mysql' } });
        write('src/demo/config/connectors.json', { db: { connector: 'sqlite' } });
        var r = audit();
        assert.equal(r.status, 1, r.out);
        assert.match(r.stdout, /mysql2@3\.9\.7 \(shared\/db\): high/);
    });

    it('a driver that is neither installed nor in the lockfile is reported, and does not fail', function () {
        write('shared/config/connectors.json', { search: { connector: 'mongodb' } });
        var r = audit();
        assert.equal(r.status, 0, r.out);
        assert.match(r.stdout, /mongodb \(shared\/search\): not installed, not audited/);
    });

    it('no npm driver: exit 0, without npm or a lockfile', function () {
        write('shared/config/connectors.json', { local: { connector: 'sqlite' } });
        fs.rmSync(path.join(DIR, 'package-lock.json'));
        var r = audit();
        assert.equal(r.status, 0, r.out);
        assert.match(r.stdout, /No npm driver to audit\. PASS/);
        assert.equal(fs.existsSync(NPM_LOG), false, 'npm did not run');
    });
});

describe('02 - it fails closed', function () {

    it('no lockfile', function () {
        fs.rmSync(path.join(DIR, 'package-lock.json'));
        assertRefused(audit(), /no package-lock\.json .*npm install --package-lock-only/);
    });

    it('a Bun lockfile beside npm\'s: it names `bun audit` and does not run npm', function () {
        write('bun.lock', '{}');
        assertRefused(audit(), /bun\.lock found.*bun audit/);
        assert.equal(fs.existsSync(NPM_LOG), false, 'npm did not run');
    });

    it('npm is not on the PATH', function () {
        assertRefused(runCli(['connector:audit', '@' + PROJECT], NO_NPM), /npm was not found on the PATH/);
    });

    it('the registry does not answer', function () {
        fs.writeFileSync(NPM_OUT, '{"message":"request to http://127.0.0.1:9/ failed, reason: connect ECONNREFUSED","error":{"summary":"","detail":""}}');
        assertRefused(audit(), /the audit could not run: .*ECONNREFUSED/);
    });

    it('npm prints no report', function () {
        fs.writeFileSync(NPM_OUT, '');
        assertRefused(audit(['--format=json']), /the audit could not run: npm audit did not print JSON/);
    });

    it('the lockfile does not parse', function () {
        write('package-lock.json', '{');
        assertRefused(audit(), /could not read package-lock\.json/);
    });

    it('a driver installed without a lockfile entry', function () {
        write('shared/config/connectors.json', { search: { connector: 'mongodb' } });
        write('node_modules/mongodb/package.json', { name: 'mongodb', version: '7.0.0' });
        var r = audit(['--audit-level=critical']);
        assert.equal(r.status, 1, r.out);
        assert.match(r.stdout, /mongodb \(shared\/search\): NOT AUDITED: installed, but not in package-lock\.json/);
    });

    it('a connectors.json that does not parse', function () {
        write('shared/config/connectors.json', '{ "db": ');
        var r = audit();
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /could not parse/);
        assert.doesNotMatch(r.out, /PASS/);
    });
});

describe('03 - usage errors', function () {

    it('a project that is not registered', function () {
        var r = runCli(['connector:audit', '@nosuch']);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /Project \[nosuch\] not found/);
        assert.doesNotMatch(r.out, /PASS/);
    });

    it('the same on a new home, where the CLI takes any name for a project in the current folder', function () {
        var fresh = path.join(TMP, 'fresh');
        fs.mkdirSync(fresh);
        assertRefused(runCli(['connector:audit', '@nosuch'], null, fresh), /@nosuch is not registered/);
    });

    [
        [['--audit-level=severe'], /--audit-level must be one of: info, low, moderate, high, critical \(got `severe`\)/],
        [['--audit-level'],        /--audit-level must be one of/],
        [['--audit-level='],       /--audit-level must be one of.*\(got ``\)/],
        [['--format='],            /--format must be `text` or `json`/],
        [['--format=xml'],         /--format must be `text` or `json`/],
        [['db'],                   /takes no connector or bundle name \(got `db`\)/]
    ].forEach(function (c) {
        it(c[0][0], function () {
            assertRefused(audit(c[0]), c[1]);
            assert.equal(fs.existsSync(NPM_LOG), false, 'npm did not run');
        });
    });
});
