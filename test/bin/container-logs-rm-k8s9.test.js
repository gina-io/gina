/**
 * #K8s9 — `gina container:logs` and `gina container:rm`, through the real bin/gina.
 *
 * bin/gina, not bin/cli: from a folder named `gina`, as on CI, bin/cli run directly also starts the
 * log listener, which prints a line of its own on stdout. The command a user types does not.
 *
 * No container host is reached. GINA_CONTAINER_HOST names an ssh host, and two stubs stand first
 * on PATH:
 *   - `ssh` drops its options and its target, then hands the words left to a shell, as sshd
 *     does: a token that would be split or expanded on a real host is split or expanded here;
 *   - `podman` answers from files, with the exit codes and the messages measured on podman
 *     5.8.11: `rm --force` of a missing name exits 0 and says nothing, `container inspect` of one
 *     prints `[]` and exits 125, a running container is refused with exit 2, and the state of a
 *     running or never-started container carries an exit code of 0.
 *
 * Sections: 01 the text form · 02 `--tail` · 03 `--stream` · 04 `--follow` · 05 failures of
 * `container:logs` · 06 `container:rm`.
 *
 * Isolation (the image-run-name-b779 shape): HOME points at a temp dir, every inherited GINA_*
 * variable is removed, and the run, log and tmp dirs and the MQ port are pinned into it.
 */

'use strict';

var fs   = require('fs');
var os   = require('os');
var net  = require('net');
var path = require('path');
var { spawn, spawnSync } = require('child_process');
var { describe, it, before, after, beforeEach, afterEach } = require('node:test');
var assert = require('node:assert/strict');

var GINA_ROOT = path.resolve(__dirname, '..', '..');
var CLI       = path.join(GINA_ROOT, 'bin', 'gina');

var TMP      = fs.mkdtempSync(path.join(os.tmpdir(), 'container-logs-rm-k8s9-'));
var HOME     = path.join(TMP, 'home');
var STUB_DIR = path.join(TMP, 'stub-bin');
var BOX      = path.join(TMP, 'box');       // the stub host's containers
var CALLS    = path.join(TMP, 'calls.log'); // every command line the stub host received
var HOST     = 'ssh://probe@k8s9.invalid';
var MQ_PORT  = null;
var started  = [];                          // the gina processes a test left running

var SSH_STUB = [
    '#!/bin/sh',
    'while [ $# -gt 0 ]; do case "$1" in -o|-p) shift 2 ;; *) break ;; esac; done',
    'shift',
    'printf \'%s\\n\' "$*" >> "' + CALLS + '"',
    'echo $$ > "' + BOX + '/ssh.pid"', // so that a log can end the connection that carries it
    'exec sh -c "$*"',
    ''
].join('\n');

var PODMAN_STUB = [
    '#!/bin/sh',
    'BOX="' + BOX + '"',
    '[ -f "$BOX/no-podman" ] && { echo "sh: podman: command not found" >&2; exit 127; }',
    'for t; do :; done', // the target is the last word
    'case "$1" in',
    'container)',
    '    [ -f "$BOX/$t.json" ] && { cat "$BOX/$t.json"; exit 0; }',
    '    echo "[]"; echo "Error: no such container \\"$t\\"" >&2; exit 125 ;;',
    'logs)',
    '    [ -f "$BOX/$t.fail" ] && { cat "$BOX/$t.fail" >&2; exit 125; }',
    '    [ -f "$BOX/$t.sh" ] && { echo $$ > "$BOX/$t.pid"; . "$BOX/$t.sh"; }',
    '    exit 0 ;;',
    'rm)',
    '    if [ ! -f "$BOX/$t.json" ]; then',
    '        [ "$2" = --force ] && exit 0',
    '        echo "Error: no container with ID or name \\"$t\\" found: no such container" >&2; exit 1',
    '    fi',
    '    [ -f "$BOX/$t.rmfail" ] && { cat "$BOX/$t.rmfail" >&2; exit 2; }',
    '    if grep -q \'"Status":"running"\' "$BOX/$t.json" && [ "$2" != --force ]; then',
    '        echo "Error: cannot remove container $t as it is running - running or paused containers cannot be removed without force: container state improper" >&2; exit 2',
    '    fi',
    '    rm -f "$BOX/$t.json"; echo "$t" ;;',
    'esac',
    ''
].join('\n');

/**
 * @inner
 * @returns {Promise<number>} A free TCP port on 127.0.0.1, for the MQ listener
 */
function freePort() {
    return new Promise(function (resolve, reject) {
        var srv = net.createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', function () {
            var port = srv.address().port;
            srv.close(function () { resolve(port); });
        });
    });
}

/**
 * @inner
 * @returns {object} The isolated environment, with the stub host
 */
function isolatedEnv() {
    var env = Object.assign({}, process.env);
    Object.keys(env).forEach(function (k) {
        if (/^GINA_/.test(k)) delete env[k];
    });
    delete env.NPM_CONFIG_PREFIX;
    delete env.npm_config_prefix;
    ['prefix', 'run', 'log', 'tmp'].forEach(function (d) {
        fs.mkdirSync(path.join(HOME, d), { recursive: true });
    });
    return Object.assign(env, {
        HOME                : HOME,
        PATH                : STUB_DIR + path.delimiter + process.env.PATH,
        NODE_NO_WARNINGS    : '1',
        GINA_PREFIX         : path.join(HOME, 'prefix'),
        GINA_RUNDIR         : path.join(HOME, 'run'),
        GINA_LOGDIR         : path.join(HOME, 'log'),
        GINA_TMPDIR         : path.join(HOME, 'tmp'),
        GINA_MQ_PORT        : String(MQ_PORT),
        GINA_CONTAINER_HOST : HOST
    });
}

/**
 * Runs bin/gina to its end.
 *
 * @inner
 * @param {string[]} args - CLI arguments, e.g. ['container:logs', 'demo']
 * @returns {{status: number, stdout: string, stderr: string}}
 */
function run(args) {
    var r = spawnSync(process.execPath, [CLI].concat(args), { env: isolatedEnv(), encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/**
 * Starts bin/gina without waiting for it. Whatever a test leaves running is ended after it, so a
 * gina that hangs fails its test instead of holding the whole file.
 *
 * @inner
 * @param {string[]} args
 * @returns {object} The child process
 */
function start(args) {
    var child = spawn(process.execPath, [CLI].concat(args), { env: isolatedEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    started.push(child);
    return child;
}

/**
 * Runs `container:logs <name> --stream` for a reader that pauses 15 ms after each of its first
 * reads, checks the exit code, and hands over the frames.
 *
 * @inner
 */
function readSlowly(name, slowReads, status, done) {
    var child = start(['container:logs', name, '--stream']);
    var text  = '', err = '', reads = 0;
    child.stderr.on('data', function (d) { err += d; });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function (d) {
        text += d;
        if (++reads > slowReads) return;
        child.stdout.pause();
        setTimeout(function () { child.stdout.resume(); }, 15);
    });
    child.on('close', function (code) {
        assert.equal(code, status, err);
        done(frames(text));
    });
}

/**
 * Puts a container on the stub host, under its name and its short id, like podman.
 *
 * @inner
 * @param {string} name
 * @param {string} state - podman's state name
 * @param {number} exitCode - podman's State.ExitCode
 * @param {string} [log] - The shell lines that write its log
 * @param {string} [driver] - Its log driver
 * @returns {string} Its 12-character id
 */
function put(name, state, exitCode, log, driver) {
    var id  = Buffer.from(name + '------------').toString('hex').substring(0, 12);
    var doc = JSON.stringify([{
        Id: id + '0'.repeat(52), Name: name,
        State: { Status: state, Running: state === 'running', ExitCode: exitCode },
        HostConfig: { LogConfig: { Type: driver || 'k8s-file' } }
    }]);
    [name, id].forEach(function (key) { fs.writeFileSync(path.join(BOX, key + '.json'), doc); });
    if (log) fs.writeFileSync(path.join(BOX, id + '.sh'), log + '\n');
    return id;
}

/** @inner @returns {string[]} The command lines the stub host received */
function calls() {
    return fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').split('\n').filter(Boolean) : [];
}

/** @inner @returns {object[]} The NDJSON frames of a run; a line that is not JSON throws */
function frames(stdout) {
    return stdout.split('\n').filter(Boolean).map(function (l) { return JSON.parse(l); });
}

/** @inner @returns {string} A diagnostic block for assertion messages */
function out(r) {
    return 'rc=' + r.status + '\n--- stdout\n' + r.stdout.slice(-1500) + '\n--- stderr\n' + r.stderr.slice(-1500) + '\n--- calls\n' + calls().join('\n');
}

/** @inner @returns {boolean} */
function alive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return false; }
}

/**
 * Waits until the process `pid` has ended, for at most 5 s, and ends it if it has not.
 *
 * @inner
 * @param {number} pid
 * @param {function} done - Called with true when it outlived the wait
 */
function outlives(pid, done) {
    var limit = Date.now() + 5000;
    var timer = setInterval(function () {
        var left = alive(pid);
        if (left && Date.now() < limit) return;
        clearInterval(timer);
        if (left) process.kill(pid);
        done(left);
    }, 50);
}

before(async function () {
    MQ_PORT = await freePort();
    [STUB_DIR, BOX].forEach(function (d) { fs.mkdirSync(d, { recursive: true }); });
    [['ssh', SSH_STUB], ['podman', PODMAN_STUB], ['buildah', '#!/bin/sh\necho "buildah version 1.44.0 (image-spec 1.1.1)"\n']].forEach(function (s) {
        fs.writeFileSync(path.join(STUB_DIR, s[0]), s[1]);
        fs.chmodSync(path.join(STUB_DIR, s[0]), 0o755);
    });
    // seed the home: a first command initialises it, as on a fresh install
    var r = run(['version']);
    assert.ok(fs.existsSync(path.join(HOME, '.gina', 'main.json')), 'the home was not initialised\n' + out(r));
});

beforeEach(function () {
    fs.rmSync(BOX, { recursive: true, force: true });
    fs.mkdirSync(BOX);
    fs.rmSync(CALLS, { force: true });
});

afterEach(function () {
    started.splice(0).forEach(function (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
});

after(function () { fs.rmSync(TMP, { recursive: true, force: true }); });


describe('01 - container:logs, the text form', function () {

    it('01.1 a crashed container: its stdout on stdout, its stderr on stderr, nothing added, exit 0', function () {
        var id = put('demo', 'exited', 3, 'echo out1; echo "config.json not found" >&2; echo out2');
        var r  = run(['container:logs', 'demo']);
        assert.equal(r.status, 0, out(r));
        assert.equal(r.stdout, 'out1\nout2\n', out(r));
        assert.equal(r.stderr, 'config.json not found\n', out(r));
        assert.deepEqual(calls(), ['podman container inspect demo', 'podman logs ' + id]);
    });

    it('01.2 a container that never started has an empty log: exit 0, nothing printed', function () {
        put('fresh', 'created', 0);
        var r = run(['container:logs', 'fresh']);
        assert.equal(r.status, 0, out(r));
        assert.equal(r.stdout, '', out(r));
    });

    it('01.3 bytes that are not text, and an unterminated last line, come through unchanged', function () {
        put('raw', 'exited', 0, 'printf \'\\001\\377caf\\303\\251\'');
        var r = spawnSync(process.execPath, [CLI, 'container:logs', 'raw'], { env: isolatedEnv(), timeout: 60000 });
        assert.equal(r.status, 0);
        assert.equal(r.stdout.toString('hex'), '01ff636166c3a9');
    });
});


describe('02 - container:logs --tail', function () {

    it('02.1 is handed to podman', function () {
        var id = put('demo', 'exited', 0, 'echo last');
        var r  = run(['container:logs', 'demo', '--tail=5']);
        assert.equal(r.status, 0, out(r));
        assert.equal(calls()[1], 'podman logs --tail 5 ' + id);
    });

    it('02.2 --tail=0 is a number, not « no limit »', function () {
        var id = put('demo', 'exited', 0);
        run(['container:logs', 'demo', '--tail=0']);
        assert.equal(calls()[1], 'podman logs --tail 0 ' + id);
    });

    it('02.3 anything but a whole number is refused before the host is reached', function () {
        put('demo', 'exited', 0, 'echo x');
        [['--tail=abc'], ['--tail=-1'], ['--tail='], ['--tail'], ['--tail', '5'], ['--tail=5;id']].forEach(function (flags) {
            var r = run(['container:logs', 'demo'].concat(flags));
            assert.equal(r.status, 1, flags.join(' ') + '\n' + out(r));
            assert.match(r.stdout, /invalid --tail/, flags.join(' ') + '\n' + out(r));
        });
        assert.deepEqual(calls(), []);
    });
});


describe('03 - container:logs --stream', function () {

    it('03.1 start, log, done: the container`s exit code is in `done`, the command exits 0', function () {
        var id = put('demo', 'exited', 3, 'echo out1; sleep 0.3; echo "settings.json not found" >&2');
        var r  = run(['container:logs', 'demo', '--stream']);
        assert.equal(r.status, 0, out(r));
        assert.deepEqual(frames(r.stdout), [
            { type: 'start', host: HOST, id: id, name: 'demo', state: 'exited' },
            { type: 'log', stream: 'stdout', line: 'out1' },
            { type: 'log', stream: 'stderr', line: 'settings.json not found' },
            { type: 'done', state: 'exited', exitCode: 3 }
        ]);
    });

    it('03.2 a running container: podman`s 0 is not reported as an exit code', function () {
        put('demo', 'running', 0, 'echo up');
        var f = frames(run(['container:logs', 'demo', '--stream']).stdout);
        assert.equal(f[0].state, 'running');
        assert.deepEqual(f[f.length - 1], { type: 'done', state: 'running', exitCode: null });
    });

    it('03.3 a character cut between two reads, and an unterminated last line', function () {
        put('demo', 'exited', 0, 'printf \'caf\\303\'; sleep 0.4; printf \'\\251\\nend\'');
        var lines = frames(run(['container:logs', 'demo', '--stream']).stdout).filter(function (f) { return f.type === 'log'; });
        assert.deepEqual(lines.map(function (f) { return f.line; }), ['café', 'end']);
    });

    it('03.4 a log far larger than a pipe, read by a slow reader: every line, then `done`', { timeout: 20000 }, function (t, done) {
        put('big', 'exited', 1, 'awk \'BEGIN { for (i = 1; i <= 20000; i++) printf "%d %060d\\n", i, i }\'');
        readSlowly('big', 20, 0, function (f) {
            assert.equal(f.length, 20002);
            assert.match(f[20000].line, /^20000 0+20000$/);
            assert.deepEqual(f[20001], { type: 'done', state: 'exited', exitCode: 1 });
            done();
        });
    });

    it('03.5 a last line larger than a pipe: `done` waits behind it, and gina does not exit before both are out', { timeout: 20000 }, function (t, done) {
        put('long', 'exited', 0, 'awk \'BEGIN { for (i = 0; i < 30000; i++) printf "0123456789" }\'');
        readSlowly('long', 100, 0, function (f) {
            assert.equal(f.length, 3);
            assert.equal(f[1].line.length, 300000);
            assert.deepEqual(f[2], { type: 'done', state: 'exited', exitCode: 0 });
            done();
        });
    });
});


describe('04 - container:logs --follow', function () {

    /**
     * Follows `name`, waits for its first line, ends gina with `signal`, and reports whether the
     * podman on the stub host outlived it.
     *
     * @inner
     */
    var cut = function (id, args, signal, done) {
        var child = start(args);
        var seen  = '', sent = false;
        child.stdout.on('data', function (d) {
            seen += d;
            if (sent || seen.indexOf('first') < 0) return;
            sent = true;
            var pid = parseInt(fs.readFileSync(path.join(BOX, id + '.pid'), 'utf8'), 10);
            assert.equal(alive(pid), true, 'podman is running while the log is followed');
            child.kill(signal);
            outlives(pid, done);
        });
    };

    ['SIGINT', 'SIGTERM', 'SIGKILL'].forEach(function (signal, i) {
        it('04.' + (i + 1) + ' ended by ' + signal + ', it leaves no podman on the host, even for a quiet container', { timeout: 20000 }, function (t, done) {
            var id = put('quiet', 'running', 0, 'echo first; exec sleep 60');
            cut(id, ['container:logs', 'quiet', '--follow'], signal, function (left) {
                assert.equal(left, false, 'podman logs outlived gina');
                done();
            });
        });
    });

    it('04.4 the same with --stream', { timeout: 20000 }, function (t, done) {
        var id = put('quiet', 'running', 0, 'echo first; exec sleep 60');
        cut(id, ['container:logs', 'quiet', '--follow', '--stream'], 'SIGTERM', function (left) {
            assert.equal(left, false, 'podman logs outlived gina');
            done();
        });
    });

    it('04.5 with --tail, and the container ends by itself: `done` says how it ended', function () {
        var id    = put('demo', 'running', 0);
        var ended = fs.readFileSync(path.join(BOX, id + '.json'), 'utf8').replace('"running"', '"exited"').replace('"ExitCode":0', '"ExitCode":5');
        fs.writeFileSync(path.join(BOX, 'ended'), ended);
        fs.writeFileSync(path.join(BOX, id + '.sh'), 'echo a; sleep 0.3; echo b >&2; cp "$BOX/ended" "$BOX/$t.json"\n');
        var r = run(['container:logs', 'demo', '--follow', '--stream', '--tail=10']);
        var f = frames(r.stdout);
        assert.equal(r.status, 0, out(r));
        assert.equal(f[0].state, 'running');
        assert.deepEqual(f.slice(1), [
            { type: 'log', stream: 'stdout', line: 'a' },
            { type: 'log', stream: 'stderr', line: 'b' },
            { type: 'done', state: 'exited', exitCode: 5 }
        ]);
        assert.match(calls()[1], new RegExp('podman logs --tail 10 --follow ' + id + ' '));
    });

    it('04.6 the container is removed while it is followed: `done` holds nulls, exit 0', function () {
        var id = put('demo', 'running', 0, 'echo a; rm -f "$BOX/$t.json"');
        var r  = run(['container:logs', 'demo', '--follow', '--stream']);
        var f  = frames(r.stdout);
        assert.equal(r.status, 0, out(r));
        assert.deepEqual(f[f.length - 1], { type: 'done', state: null, exitCode: null });
        assert.ok(id);
    });

    it('04.7 the text form ends with the container, exit 0', function () {
        put('demo', 'running', 0, 'echo a; sleep 0.2; echo b');
        var r = run(['container:logs', 'demo', '--follow']);
        assert.equal(r.status, 0, out(r));
        assert.equal(r.stdout, 'a\nb\n', out(r));
    });
});


describe('05 - container:logs, failures', function () {

    /** @inner Runs both forms and hands the reason of each to `check` */
    var both = function (args, check) {
        var text = run(['container:logs'].concat(args));
        assert.equal(text.status, 1, out(text));
        check(text.stdout);
        var stream = run(['container:logs'].concat(args, '--stream'));
        var f      = frames(stream.stdout);
        assert.equal(stream.status, 1, out(stream));
        assert.equal(f[f.length - 1].type, 'error', out(stream));
        check(f[f.length - 1].error.message);
    };

    it('05.1 no such container', function () {
        both(['nope'], function (m) { assert.match(m, /no such container `nope` on ssh:\/\/probe@k8s9\.invalid \(see `gina container:ps --all`\)/); });
    });

    it('05.2 a host without podman is a build-only host', function () {
        fs.writeFileSync(path.join(BOX, 'no-podman'), '');
        both(['demo'], function (m) { assert.match(m, /podman not found on .*buildah 1\.44\.0 present — build-only host\); container:logs needs podman/); });
    });

    it('05.3 a container started with the `none` log driver', function () {
        put('mute', 'exited', 0, 'echo hidden', 'none');
        both(['mute'], function (m) { assert.match(m, /`mute` keeps no log .*`none` log driver/); });
    });

    it('05.4 podman fails on the log itself: its message comes through, and it is not « podman not found »', function () {
        var id = put('demo', 'exited', 0);
        fs.writeFileSync(path.join(BOX, id + '.fail'), 'Error: log file not found\n');
        both(['demo'], function (m) {
            assert.match(m, /reading the log of `demo` failed \(exit 125\)/);
            assert.doesNotMatch(m, /podman not found/);
        });
        assert.match(run(['container:logs', 'demo']).stderr, /Error: log file not found/);
        assert.match(run(['container:logs', 'demo', '--stream']).stdout, /failed \(exit 125\) on [^"]* — Error: log file not found/);
    });

    it('05.5 podman fails after a last line larger than a pipe: the `error` frame still comes out', { timeout: 20000 }, function (t, done) {
        put('long', 'exited', 0, 'awk \'BEGIN { for (i = 0; i < 30000; i++) printf "0123456789" }\'; exit 125');
        readSlowly('long', 100, 1, function (f) {
            assert.equal(f.length, 3);
            assert.equal(f[1].line.length, 300000);
            assert.match(f[2].error.message, /failed \(exit 125\)/);
            done();
        });
    });

    it('05.6 usage: no target, two targets, a target that is not a name, --format=json', function () {
        put('demo', 'exited', 0, 'echo x');
        both([], function (m) { assert.match(m, /requires a container name or id/); });
        both(['demo', 'other'], function (m) { assert.match(m, /one container at a time/); });
        both(['demo;id'], function (m) { assert.match(m, /invalid container/); });
        both(['demo', '--format=json'], function (m) { assert.match(m, /use --stream/); });
        assert.deepEqual(calls(), []);
    });

    it('05.7 the ssh that carries the log is ended by a signal: the lines read so far, then an `error` frame', { timeout: 20000 }, function (t, done) {
        put('cut', 'running', 0, 'awk \'BEGIN { for (i = 0; i < 30000; i++) printf "0123456789" }\'; kill -TERM $(cat "$BOX/ssh.pid")');
        readSlowly('cut', 100, 1, function (f) {
            assert.equal(f.length, 3);
            assert.equal(f[1].line.length, 300000);
            assert.equal(f[2].type, 'error');
            assert.match(f[2].error.message, /^reading the log of `cut` was ended by SIGTERM on ssh:\/\/probe@k8s9\.invalid$/);
            done();
        });
    });

    it('05.8 the text form has no frame to end with: it exits with the signal`s own code', function () {
        put('cut', 'running', 0, 'echo first; kill -TERM $(cat "$BOX/ssh.pid")');
        var r = run(['container:logs', 'cut']);
        assert.equal(r.status, 143, out(r));
        assert.equal(r.stdout, 'first\n', out(r));
    });

    it('05.9 an answer whose id is not one: refused, never handed to a shell', function () {
        fs.writeFileSync(path.join(BOX, 'odd.json'), '[{"Id":"a;echo b","Name":"odd","State":{"Status":"exited","ExitCode":0}}]');
        both(['odd'], function (m) { assert.match(m, /could not read `odd` on .* — podman answered without a usable container id/); });
        assert.equal(run(['container:rm', 'odd']).status, 1);
        assert.deepEqual(calls(), Array(3).fill('podman container inspect odd'));
    });
});


describe('06 - container:rm', function () {

    it('06.1 a container that has ended: removed by the id that was read, with its exit code', function () {
        var id = put('demo', 'exited', 143);
        var r  = run(['container:rm', 'demo', '--format=json']);
        assert.equal(r.status, 0, out(r));
        assert.deepEqual(JSON.parse(r.stdout), { host: HOST, id: id, name: 'demo', result: 'removed', exitCode: 143 });
        assert.deepEqual(calls(), ['podman container inspect demo', 'podman rm ' + id]);
    });

    it('06.2 the text line', function () {
        put('demo', 'exited', 0);
        var r = run(['container:rm', 'demo']);
        assert.equal(r.status, 0, out(r));
        assert.equal(r.stdout, '[container:rm] demo removed (exit 0) on ' + HOST + '\n');
    });

    it('06.3 a container that never started needs no --force, and has no exit code', function () {
        put('fresh', 'created', 0);
        var r = run(['container:rm', 'fresh', '--format=json']);
        assert.equal(r.status, 0, out(r));
        assert.equal(JSON.parse(r.stdout).exitCode, null);
        assert.equal(JSON.parse(r.stdout).result, 'removed');
    });

    it('06.4 a running container is refused, still there, and the reason says what to do', function () {
        var id = put('live', 'running', 0);
        var r  = run(['container:rm', 'live']);
        assert.equal(r.status, 1, out(r));
        assert.match(r.stdout, /`live` is running on .* — stop it first \(`gina container:stop live`\), or pass --force/);
        assert.equal(fs.existsSync(path.join(BOX, id + '.json')), true);
    });

    it('06.5 --force on a running container: forced, no exit code', function () {
        var id = put('live', 'running', 0);
        var r  = run(['container:rm', 'live', '--force', '--format=json']);
        assert.equal(r.status, 0, out(r));
        assert.deepEqual(JSON.parse(r.stdout), { host: HOST, id: id, name: 'live', result: 'forced', exitCode: null });
        assert.equal(calls()[1], 'podman rm --force ' + id);
    });

    it('06.6 --force on a container that had already ended is `removed`: nothing was forced', function () {
        put('demo', 'exited', 1);
        var r = JSON.parse(run(['container:rm', 'demo', '--force', '--format=json']).stdout);
        assert.equal(r.result, 'removed');
        assert.equal(r.exitCode, 1);
    });

    it('06.7 a name that does not exist is an error, with --force too, and podman rm is never run', function () {
        [[], ['--force']].forEach(function (flags) {
            var r = run(['container:rm', 'nope'].concat(flags));
            assert.equal(r.status, 1, out(r));
            assert.match(r.stdout, /no such container `nope`/);
        });
        assert.deepEqual(calls(), ['podman container inspect nope', 'podman container inspect nope']);
    });

    it('06.8 another refusal of podman comes through', function () {
        var id = put('demo', 'exited', 0);
        fs.writeFileSync(path.join(BOX, id + '.rmfail'), 'Error: cannot remove container as it has active exec sessions: container state improper\n');
        var r = run(['container:rm', 'demo']);
        assert.equal(r.status, 1, out(r));
        assert.match(r.stdout, /removing `demo` failed \(exit 2\) on .* — Error: cannot remove container as it has active exec sessions/);
    });

    it('06.9 usage: no target, two targets, a target that is not a name, an unknown format', function () {
        put('demo', 'exited', 0);
        put('other', 'exited', 0);
        [[[], /requires a container name or id/], [['demo', 'other'], /one container at a time/], [['demo;id'], /invalid container/],
            [['demo', '--format=xml'], /unsupported --format/]].forEach(function (c) {
            var r = run(['container:rm'].concat(c[0]));
            assert.equal(r.status, 1, out(r));
            assert.match(r.stdout, c[1], out(r));
        });
        assert.deepEqual(calls(), []);
    });
});
