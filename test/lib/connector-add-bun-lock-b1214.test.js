'use strict';
/**
 * #B1214 — `connector:add --install` and Bun's text lockfile.
 *
 * The package manager is read from the project's lockfile. Current Bun writes `bun.lock` (text; read
 * from Bun 1.2.21), and the probe list held the older binary `bun.lockb` only, so a Bun project fell through to `npm install`.
 *
 * The probe list and detectPackageManager() are lifted from add.js (the handler parses the CLI's arguments when it
 * is loaded) and run on real folders.
 *
 * Seam: GINA_B1214_ADD names another add.js (a pre-fix copy) for a red-first run; the CONTROL tests pass on both.
 */
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var os     = require('os');
var path   = require('path');

var FW  = require('../fw');
var ADD = process.env.GINA_B1214_ADD || path.join(FW, 'lib/cmd/connector/add.js');
var TMP = null, detect = null, N = 0;

/**
 * The text of `src` from `from` to the end of the first `to` after it.
 *
 * @inner
 * @param {string} src
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function cut(src, from, to) {
    var i = src.indexOf(from), j = src.indexOf(to, i);
    assert.ok(i > -1 && j > i, 'harness: `' + from + '` is in add.js');
    return src.slice(i, j + to.length);
}

/**
 * What the detector answers for a folder that holds these files.
 *
 * @inner
 * @param {string[]} files
 * @returns {{pm: string, lockfile: ?string, add: string}}
 */
function withFiles(files) {
    var dir = path.join(TMP, 'p' + (++N));
    fs.mkdirSync(dir);
    files.forEach(function (f) { fs.writeFileSync(path.join(dir, f), ''); });
    return detect(dir);
}

before(function () {
    var src = fs.readFileSync(ADD, 'utf8');
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1214-'));
    detect = new Function('fs', '_', cut(src, 'var PACKAGE_MANAGERS = [', '];') + '\n'
        + cut(src, 'var detectPackageManager = function', '\n    };') + '\nreturn detectPackageManager;')(fs, function (p) { return p; });
});
after(function () { fs.rmSync(TMP, { recursive: true, force: true }); });

describe('#B1214 — a project that holds `bun.lock`', function () {
    it('is a Bun project', function () {
        assert.deepEqual(withFiles(['bun.lock']), { pm: 'bun', lockfile: 'bun.lock', add: 'add' });
    });
    it('is one even beside a `package-lock.json`, as with `bun.lockb`', function () {
        assert.equal(withFiles(['bun.lock', 'package-lock.json']).pm, 'bun');
    });
    it('is announced in the help, after `bun.lockb`', function () {
        assert.match(fs.readFileSync(path.join(FW, 'lib/cmd/connector/help.txt'), 'utf8'), /in this order: bun\.lockb →\s+bun\.lock →/);
    });
});

describe('#B1214 — CONTROLS, the same before and after', function () {
    it('`bun.lockb` is still read first', function () {
        assert.deepEqual(withFiles(['bun.lockb']), { pm: 'bun', lockfile: 'bun.lockb', add: 'add' });
        assert.equal(withFiles(['bun.lockb', 'bun.lock']).lockfile, 'bun.lockb');
    });
    it('the other managers and the fallback are unchanged', function () {
        assert.deepEqual(withFiles(['pnpm-lock.yaml']), { pm: 'pnpm', lockfile: 'pnpm-lock.yaml', add: 'add' });
        assert.deepEqual(withFiles(['yarn.lock']), { pm: 'yarn', lockfile: 'yarn.lock', add: 'add' });
        assert.deepEqual(withFiles(['package-lock.json']), { pm: 'npm', lockfile: 'package-lock.json', add: 'install' });
        assert.deepEqual(withFiles([]), { pm: 'npm', lockfile: null, add: 'install' });
    });
});
