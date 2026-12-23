/**
 * #B1220 — `gina image:run` must not print the text of a malformed env entry.
 *
 * composeEnvLines() quoted a refused `--env-file` line (or `--env-var`) whole in its error
 * message, and image:run prints that message on stdout. A value that spans lines, such as a
 * private key, is refused on its second line, so that line of the secret reached a terminal,
 * a CI log or a GUI. The key's message leaked too: the last line of a base64 block ends in
 * `=` and reads as `KEY=`.
 *
 * Pinned/tested:
 *   01 composeEnvLines(): no message holds the refused text, `index` says which entry it is;
 *      the newline message still names its (valid) key; valid pairs still pass (controls)
 *   02 the CLI in an isolated HOME: a refused file line is named by its real line number
 *      (blank lines and comments count), a refused `--env-var` by its position, in text and
 *      in the --stream error frame; a valid file passes the env gate (control: the next gate,
 *      an unusable container host, is the one that refuses)
 *
 * Red first: on the previous tree every « not shown » arm of 01 and 02 fails on the text
 * found in the message, and the `index` arm on a missing property; the controls pass.
 */

'use strict';

var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { spawnSync } = require('child_process');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var FW         = require('../fw');
var imageBuild = require(path.join(FW, 'lib/image-build'));

var ROOT    = path.resolve(__dirname, '../..');
var TMP     = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1220-'));
var LINK    = path.join(TMP, 'gina');                 // named like an install
var CLI     = path.join(LINK, 'bin', 'cli');
var HOME    = path.join(TMP, 'home');
var MQ_PORT = null;

// Stands for the lines of a private key; none of it may appear in any output.
var FIRST_LINE = 'c2VjcmV0LW1hdGVyaWFsLWxpbmUtb25l';
var LAST_LINE  = 'c2VjcmV0LWxhc3QtbGluZQ==';
var LAST_KEY   = 'c2VjcmV0LWxhc3QtbGluZQ';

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
 * Runs `gina image:run` through a `gina`-named link with an isolated HOME. The container host
 * is a value gina refuses, so nothing is spawned and no network is used whatever the arm.
 *
 * @inner
 * @param {string[]} args - Arguments after the image reference
 * @returns {{ status: (number|null), out: string }}
 */
function imageRun(args) {
    var env = Object.assign({}, process.env, {
        HOME: HOME, GINA_LOG_STDOUT: 'true', GINA_MQ_PORT: MQ_PORT, GINA_CONTAINER_HOST: 'not-a-host'
    });
    delete env.GINA_HOMEDIR;
    var r = spawnSync(process.execPath, [CLI, 'image:run', 'localhost/shop/demo:prod'].concat(args), {
        env: env, cwd: HOME, encoding: 'utf8', timeout: 20000
    });
    return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/**
 * Writes an env file under the isolated HOME.
 *
 * @inner
 * @param {string} name    - File name
 * @param {string[]} lines - Its lines
 * @returns {string} Its absolute path
 */
function envFile(name, lines) {
    var p = path.join(HOME, name);
    fs.writeFileSync(p, lines.join('\n') + '\n', { mode: 0o600 });
    return p;
}

before(async function () {
    MQ_PORT = String(await freePort());
    fs.symlinkSync(ROOT, LINK);
    fs.mkdirSync(HOME, { recursive: true });
});

after(function () {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

describe('01 - composeEnvLines() names the entry, never its text', function () {

    /**
     * The error composeEnvLines() throws for a list of pairs.
     *
     * @inner
     * @param {string[]} pairs - The pairs
     * @returns {Error}
     */
    function refusal(pairs) {
        try { imageBuild.composeEnvLines(pairs); } catch (e) { return e; }
        assert.fail('composeEnvLines accepted ' + pairs.length + ' pair(s)');
    }

    it('a line without `=` is not shown', function () {
        var e = refusal(['A=1', 'KEY=-----BEGIN', FIRST_LINE]);
        assert.match(e.message, /expected KEY=VALUE/);
        assert.equal(e.message.indexOf(FIRST_LINE), -1, 'the refused line is in the message');
        assert.equal(e.index, 2);
    });

    it('a line that starts with `=` is not shown', function () {
        var e = refusal(['=' + FIRST_LINE]);
        assert.equal(e.message.indexOf(FIRST_LINE), -1, 'the refused line is in the message');
        assert.equal(e.index, 0);
    });

    it('a base64 line that ends in `=` is not shown as a key', function () {
        // `+` makes it an invalid key; without it the line is a valid `KEY=` pair
        var e = refusal(['A=1', '+' + LAST_LINE]);
        assert.match(e.message, /invalid env key/);
        assert.equal(e.message.indexOf(LAST_KEY), -1, 'the refused key is in the message');
        assert.equal(e.index, 1);
    });

    it('CONTROL: the newline message still names its key, which is valid, and not the value', function () {
        var e = refusal(['TOKEN=' + FIRST_LINE + '\nmore']);
        assert.match(e.message, /`TOKEN` contains a newline/);
        assert.equal(e.message.indexOf(FIRST_LINE), -1);
    });

    it('every refusal says which entry it is, the newline one too', function () {
        assert.equal(refusal(['A=1', 'TOKEN=a\nb']).index, 1);
    });

    it('CONTROL: valid pairs pass through unchanged', function () {
        assert.deepEqual(imageBuild.composeEnvLines(['A=1', 'B=x=y==', 'C=']), ['A=1', 'B=x=y==', 'C=']);
    });
});

describe('02 - gina image:run names the place, never the text', function () {

    it('CONTROL: a valid file passes the env gate; the container host is what refuses', function () {
        var r = imageRun(['--env-file=' + envFile('ok.env', ['# comment', 'A=1', '', 'B=2']), '--env-var=C=3']);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /not-a-host/);
        assert.doesNotMatch(r.out, /invalid env/);
    });

    it('a refused file line is named by its own line number', function () {
        var p = envFile('pem.env', ['# a private key does not fit this format', '', 'KEY=-----BEGIN PRIVATE KEY-----', FIRST_LINE, LAST_LINE]);
        var r = imageRun(['--env-file=' + p]);
        assert.equal(r.status, 1, r.out);
        assert.equal(r.out.indexOf(FIRST_LINE), -1, 'the refused line was printed');
        assert.ok(r.out.indexOf('line 4 of `' + p + '`') > -1, r.out);
    });

    it('a refused --env-var is named by its position, after the file\'s lines', function () {
        var p = envFile('two.env', ['A=1', 'B=2']);
        var r = imageRun(['--env-file=' + p, '--env-var=C=3', '--env-var=' + FIRST_LINE]);
        assert.equal(r.status, 1, r.out);
        assert.equal(r.out.indexOf(FIRST_LINE), -1, 'the refused value was printed');
        assert.match(r.out, /--env-var number 2: invalid env entry/);
    });

    it('--stream: the error frame does not hold the text either', function () {
        var p = envFile('pem2.env', ['KEY=x', FIRST_LINE]);
        var r = imageRun(['--env-file=' + p, '--stream']);
        assert.equal(r.status, 1, r.out);
        assert.equal(r.out.indexOf(FIRST_LINE), -1, 'the refused line was printed');
        var frames = r.out.split('\n').filter(function (l) { return /^\{"type":/.test(l); }).map(JSON.parse);
        assert.equal(frames.length, 1, r.out);
        assert.equal(frames[0].type, 'error');
        assert.match(JSON.stringify(frames[0]), /line 2 of/);
    });
});
