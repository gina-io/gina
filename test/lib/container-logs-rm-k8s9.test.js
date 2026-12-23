/**
 * #K8s9 — `container:logs` and `container:rm`: the pure parts and the registration.
 *
 * The two verbs, driven through the real CLI against a stub container host, are in
 * test/bin/container-logs-rm-k8s9.test.js. Here:
 *   01 — parseContainerState: identity, state, exit code and log driver of ONE container out of
 *        `podman container inspect`. The exit code is null unless the container has ended:
 *        podman answers 0 for a running container and for one that never started (measured,
 *        podman 5.8.11), which reads as a clean exit.
 *   02 — containerHostFollowSpawn: the command that follows a log and ends the remote
 *        `podman logs` when gina goes away. Measured over ssh: without it, a quiet container
 *        leaves the process on the host. Driven here with a stub `podman` that stays silent.
 *   03 — registration: the project exemption and the flag list.
 *   04 — help.txt.
 */

'use strict';

var fs   = require('fs');
var os   = require('os');
var path = require('path');
var { spawn } = require('child_process');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var FW         = require('../fw');
var imageBuild = require(path.join(FW, 'lib/image-build/src/main.js'));
var helpTxt    = fs.readFileSync(path.join(FW, 'lib/cmd/container/help.txt'), 'utf8');
var argsArr    = JSON.parse(fs.readFileSync(path.join(FW, 'lib/cmd/container/arguments.json'), 'utf8'));
var helperSrc  = fs.readFileSync(path.join(FW, 'lib/cmd/helper.js'), 'utf8');

var ID = '745903c26735aa11bb22cc33dd44ee55ff667788990011223344556677889900';

/**
 * An inspect document in podman's shape.
 *
 * @inner
 * @param {string} status - podman's state name
 * @param {number} exitCode - podman's State.ExitCode
 * @param {string} [driver] - The log driver
 * @returns {string}
 */
function doc(status, exitCode, driver) {
    return JSON.stringify([{
        Id: ID, Name: 'demo',
        State: { Status: status, Running: status === 'running', ExitCode: exitCode },
        HostConfig: { LogConfig: { Type: driver || 'k8s-file' } }
    }]);
}

describe('01 - parseContainerState', function () {

    it('01.1 an exited container: identity, state, its own exit code, its log driver', function () {
        assert.deepEqual(imageBuild.parseContainerState(doc('exited', 3)),
            { id: '745903c26735', name: 'demo', state: 'exited', exitCode: 3, logDriver: 'k8s-file' });
    });

    it('01.2 a clean exit keeps its 0', function () {
        assert.equal(imageBuild.parseContainerState(doc('exited', 0)).exitCode, 0);
        assert.equal(imageBuild.parseContainerState(doc('stopped', 0)).exitCode, 0);
    });

    it('01.3 the 0 podman answers before a container has ended is null, not a clean exit', function () {
        ['running', 'created', 'initialized', 'paused', 'stopping'].forEach(function (s) {
            assert.equal(imageBuild.parseContainerState(doc(s, 0)).exitCode, null, s);
            assert.equal(imageBuild.parseContainerState(doc(s, 0)).state, s);
        });
    });

    it('01.4 no container in the document is null: podman prints `[]` for a missing name', function () {
        ['', '[]', 'null', 'not json', '"str"', '[{}]', undefined, null].forEach(function (input) {
            assert.equal(imageBuild.parseContainerState(input), null, 'input: ' + JSON.stringify(input));
        });
    });

    it('01.5 absent fields are null, never a guess', function () {
        assert.deepEqual(imageBuild.parseContainerState('[{"Id":"abc123def4567","Name":"/x"}]'),
            { id: 'abc123def456', name: 'x', state: null, exitCode: null, logDriver: null });
    });
});


describe('02 - containerHostFollowSpawn', function () {

    var TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'container-follow-k8s9-'));
    var SSH = { mode: 'ssh', parsed: { sshTarget: 'build@lin', port: 2222 } };
    var env;

    before(function () {
        // follows in silence, like the log of a quiet container; leaves its pid behind.
        // With `ends` as the target it writes a line on each stream and ends by itself.
        fs.writeFileSync(path.join(TMP, 'podman'),
            '#!/bin/sh\nfor t; do :; done\n' +
            'if [ "$t" = ends ]; then echo out; echo err >&2; exit 0; fi\n' +
            'if [ "$t" = fails ]; then echo "Error: boom" >&2; exit 125; fi\n' +
            'echo $$ > "' + TMP + '/$t.pid"; echo first; exec sleep 60\n');
        fs.chmodSync(path.join(TMP, 'podman'), 0o755);
        env = Object.assign({}, process.env, { PATH: TMP + path.delimiter + process.env.PATH });
    });

    after(function () { fs.rmSync(TMP, { recursive: true, force: true }); });

    var alive = function (pid) {
        try { process.kill(pid, 0); return true; } catch (e) { return false; }
    };

    /**
     * Waits until the process `pid` has ended, for at most 5 s, and ends it if it has not.
     *
     * @inner
     * @param {number} pid
     * @param {function} done - Called with true when it outlived the wait
     */
    var outlives = function (pid, done) {
        var limit = Date.now() + 5000;
        var timer = setInterval(function () {
            var left = alive(pid);
            if (left && Date.now() < limit) return;
            clearInterval(timer);
            if (left) process.kill(pid);
            done(left);
        }, 50);
    };

    /**
     * Starts a follow of `target`, closes its stdin once the first line is read, and hands over
     * the pid of the stub podman.
     *
     * @inner
     */
    var cut = function (command, args, target, done) {
        var child = spawn(command, args, { env: env });
        child.stdin.on('error', function () {});
        child.stdout.once('data', function () {
            var pid = parseInt(fs.readFileSync(path.join(TMP, target + '.pid'), 'utf8'), 10);
            assert.equal(alive(pid), true, 'the stub podman is running while the log is followed');
            child.stdin.end();
            done(pid);
        });
    };

    it('02.1 over ssh it is one quoted `sh -c`, after the target, with the descriptor`s port', function () {
        var s = imageBuild.containerHostFollowSpawn(SSH, ['logs', '--follow', 'abc']);
        assert.equal(s.command, 'ssh');
        assert.deepEqual(s.args.slice(0, 9), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', '2222', 'build@lin', 'sh', '-c']);
        assert.equal(s.args.length, 10);
        assert.match(s.args[9], /^'[^']*podman logs --follow abc [^']*'$/, 'one single-quoted script, no quote inside');
    });

    it('02.2 natively it is `sh -c` and the bare script', function () {
        var s = imageBuild.containerHostFollowSpawn({ mode: 'native' }, ['logs', '--follow', 'abc']);
        assert.equal(s.command, 'sh');
        assert.equal(s.args[0], '-c');
        assert.equal(s.args.length, 2);
        assert.doesNotMatch(s.args[1], /'/);
    });

    it('02.3 when its stdin closes, the podman it started is ended', function (t, done) {
        var s = imageBuild.containerHostFollowSpawn({ mode: 'native' }, ['logs', '--follow', 'quiet']);
        cut(s.command, s.args, 'quiet', function (pid) {
            outlives(pid, function (left) {
                assert.equal(left, false, 'podman outlived the follow');
                done();
            });
        });
    });

    it('02.4 the same through a shell that re-reads the ssh words, as sshd does', function (t, done) {
        var s = imageBuild.containerHostFollowSpawn(SSH, ['logs', '--follow', 'remote']);
        cut('sh', ['-c', s.args.slice(7).join(' ')], 'remote', function (pid) {
            outlives(pid, function (left) {
                assert.equal(left, false, 'podman outlived the follow');
                done();
            });
        });
    });

    it('02.5 SUBTRACT: podman started directly outlives the same cut', function (t, done) {
        cut('podman', ['logs', '--follow', 'plain'], 'plain', function (pid) {
            setTimeout(function () {
                var left = alive(pid);
                if (left) process.kill(pid);
                assert.equal(left, true, 'the stub does not watch its stdin, so nothing ends it');
                done();
            }, 700);
        });
    });

    /**
     * Runs a follow of `target` whose stdin stays OPEN, as gina holds it, until it ends by itself.
     *
     * @inner
     */
    var untilEnd = function (target, done) {
        var s     = imageBuild.containerHostFollowSpawn({ mode: 'native' }, ['logs', '--follow', target]);
        var child = spawn(s.command, s.args, { env: env });
        var out   = { stdout: '', stderr: '' };
        ['stdout', 'stderr'].forEach(function (w) { child[w].on('data', function (d) { out[w] += d; }); });
        var late = setTimeout(function () { child.kill(); done(new Error('still running after 5 s')); }, 5000);
        child.on('close', function (code) {
            clearTimeout(late);
            child.stdin.end();
            done(null, code, out);
        });
    };

    it('02.6 a log that ends by itself returns, both streams apart, while stdin is still open', function (t, done) {
        untilEnd('ends', function (err, code, out) {
            if (err) return done(err);
            assert.equal(code, 0);
            assert.deepEqual(out, { stdout: 'out\n', stderr: 'err\n' });
            done();
        });
    });

    it('02.7 podman`s own failure keeps its exit code and its message', function (t, done) {
        untilEnd('fails', function (err, code, out) {
            if (err) return done(err);
            assert.equal(code, 125);
            assert.equal(out.stderr, 'Error: boom\n');
            done();
        });
    });
});


describe('03 - registration', function () {

    it('03.1 the project exemption covers the four container verbs, and nothing that looks like them', function () {
        var m = helperSrc.match(/!(\/\^container[^\n]*?\$\/)\.test\(cmd\.task\)/);
        assert.ok(m, 'the clause is in helper.js');
        var re = new RegExp(m[1].slice(1, -1));
        ['container:ps', 'container:stop', 'container:logs', 'container:rm'].forEach(function (task) {
            assert.equal(re.test(task), true, task);
        });
        ['container:prune', 'container:rmi', 'container:logs2', 'project:rm', 'xcontainer:rm', 'image:rm'].forEach(function (task) {
            assert.equal(re.test(task), false, task);
        });
    });

    it('03.2 the new flags are declared: an unlisted flag is routed to node, not to the command', function () {
        ['--tail', '--follow', '--stream', '--force', '--format'].forEach(function (flag) {
            assert.ok(argsArr.indexOf(flag) > -1, flag);
        });
    });
});


describe('04 - help.txt', function () {

    it('04.1 shows both verbs, their flags and their machine-readable form', function () {
        assert.match(helpTxt, /gina container:logs <name\|id> \[--tail=<n>\] \[--follow\] \[--stream\]/);
        assert.match(helpTxt, /gina container:rm <name\|id> \[--force\] \[--format=json\]/);
        assert.match(helpTxt, /\{ host, id, name, result, exitCode \}/);
        assert.match(helpTxt, /"type":"done"/);
    });
});
