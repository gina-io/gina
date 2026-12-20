'use strict';
/**
 * #B642 — a watched file stays watched when it is replaced: arms on the REAL lib/watcher, on temp files.
 *
 * `fs.watch` follows the file, not its name. After a save that renames a new file over the watched one
 * (many editors, `mv`), the entry heard nothing more until the next start(), and on macOS a `change`
 * entry missed that save too. So a `watchers.json` entry, and gina's own dev hot reload of its
 * controller files, died at the first such save. 01 drives the saves, 02 stop() and the limits, 03 pins
 * the `rename` twin core/gna.js needs for the bundle's controllers DIRECTORY, whose entry is unchanged.
 *
 * An arm asserts that a listener was called, never how often: one save can give two events (Linux).
 *
 * Red-first: GINA_WATCHER_SRC=<the pre-change lib/watcher/src/main.js> node --test <this file> turns the
 * arms of 01 red but for its two controls.
 */
var { describe, it, after } = require('node:test');
var assert = require('node:assert/strict');
var fs   = require('fs');
var os   = require('os');
var path = require('path');
var { spawnSync } = require('child_process');

var FW          = path.resolve(require('../fw'));
var WATCHER_SRC = process.env.GINA_WATCHER_SRC || path.join(FW, 'lib/watcher/src/main.js');
var Watcher     = require(WATCHER_SRC);

var ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b642-'));
after(function() { fs.rmSync(ROOT, { recursive: true, force: true }); });

var seq = 0, sleep = function(ms) { return new Promise(function(r) { setTimeout(r, ms); }); };

/** Renames a new file over `file`, as an atomic save does. */
function replace(file) { fs.writeFileSync(file + '.new', 'v' + (++seq)); fs.renameSync(file + '.new', file); }
/** Writes `file` in place. */
function write(file) { fs.writeFileSync(file, 'v' + (++seq)); }
/** Moves `file` away, then writes a new one under its name, as a backup-style save does. */
function backup(file) { fs.renameSync(file, file + '~'); write(file); }

/** A started watcher on a new file, with the events its one entry received. */
async function scene(event) {
    var file = path.join(ROOT, 'f' + (++seq) + '.json'), calls = [], w = new Watcher();
    write(file);
    w.register('f', file, event ? { event: event } : undefined);
    w.on('f', function(e, p) { calls.push([e, p]); });
    w.start();
    await sleep(120); // the handle is live
    return { file: file, calls: calls, w: w };
}

/** Runs `act`, then waits until the entry heard something (3 s at most) and the burst is over. */
async function heard(s, act) {
    s.calls.length = 0;
    await act(s.file);
    var until = Date.now() + 3000;
    while (!s.calls.length && Date.now() < until) { await sleep(20); }
    await sleep(150);
    return s.calls.slice();
}

describe('01 - #B642 a replaced file is still watched', function() {

    it('CONTROL: an in-place write reaches a `change` entry, with the path', async function() {
        var s = await scene();
        try {
            assert.deepEqual((await heard(s, write))[0], ['change', s.file]);
        } finally { s.w.stop(); }
    });

    [['an atomic save', replace], ['a save that moves the old file away first', backup]].forEach(function(c) {
        it(c[0] + ' reaches a `change` entry, and so does every later save', async function() {
            var s = await scene();
            try {
                for (const [what, act] of [['the first', c[1]], ['the second', c[1]], ['an in-place write after them', write], ['a third', c[1]]]) {
                    var calls = await heard(s, act);
                    assert.ok(calls.length > 0, what + ' must be heard');
                    assert.ok(calls.every(function(x) { return x[0] === 'change' && x[1] === s.file; }), JSON.stringify(calls));
                }
            } finally { s.w.stop(); }
        });
    });

    it('a file deleted, then written again later, is heard and stays watched', async function() {
        var s = await scene();
        try {
            assert.ok((await heard(s, async function(f) { fs.unlinkSync(f); await sleep(200); write(f); })).length > 0);
            assert.ok((await heard(s, write)).length > 0, 'the next write');
        } finally { s.w.stop(); }
    });

    it('a `rename` entry hears each replacement, as `rename`, and no in-place write', async function() {
        var s = await scene('rename');
        try {
            for (var i = 0; i < 2; i++) {
                var calls = await heard(s, replace);
                assert.ok(calls.length > 0 && calls.every(function(x) { return x[0] === 'rename'; }), 'replacement ' + i + ': ' + JSON.stringify(calls));
            }
            s.calls.length = 0; write(s.file); await sleep(400);
            assert.deepEqual(s.calls, []);
        } finally { s.w.stop(); }
    });

    it('CONTROL: a deletion alone tells a `change` entry nothing new once the file is gone', async function() {
        var s = await scene();
        try {
            fs.unlinkSync(s.file); await sleep(300);
            s.calls.length = 0; await sleep(300);
            assert.deepEqual(s.calls, []);
        } finally { s.w.stop(); }
    });
});

describe('02 - #B642 stop() and the limits', function() {

    it('stop() while the file is away ends the search: its return is not heard', async function() {
        var s = await scene();
        fs.unlinkSync(s.file); await sleep(200);
        s.w.stop(); s.calls.length = 0;
        write(s.file); await sleep(400);
        assert.deepEqual(s.calls, []);
    });

    it('stop() called by a listener is final, and start() opens the entry again', async function() {
        var s = await scene('rename');
        s.w.on('f', function() { s.w.stop(); });
        assert.ok((await heard(s, replace)).length > 0);
        s.calls.length = 0; replace(s.file); await sleep(400);
        assert.deepEqual(s.calls, [], 'stopped');
        s.w.start(); await sleep(120);
        assert.ok((await heard(s, replace)).length > 0, 'started again');
        s.w.stop();
    });

    it('a directory entry hears a replaced file on each save, as `rename`', async function() {
        var dir = path.join(ROOT, 'controllers'), calls = [], w = new Watcher(), file = path.join(dir, 'controller.js');
        fs.mkdirSync(dir); write(file);
        w.register('d', dir, { event: 'rename' });
        w.on('d', function(e) { calls.push([e]); });
        w.start(); await sleep(120);
        try {
            for (var i = 0; i < 2; i++) { assert.ok((await heard({ calls: calls, file: file }, replace)).length > 0, 'save ' + i); }
        } finally { w.stop(); }
    });

    it('an entry whose file is gone does not keep the process alive', function() {
        var file = path.join(ROOT, 'gone.json'); write(file);
        var r = spawnSync(process.execPath, ['-e', 'console.debug = function() {};'
            + 'var W = require(process.argv[1]), w = new W(); w.register("g", process.argv[2]); w.start();'
            + 'setTimeout(function() { require("fs").unlinkSync(process.argv[2]); }, 100); setTimeout(function() {}, 400);', WATCHER_SRC, file], { timeout: 8000, encoding: 'utf8' });
        assert.equal(r.status, 0, 'it must exit by itself, long before the 10 s search ends: ' + r.signal + ' ' + r.stderr);
    });
});

describe('03 - #B642 core/gna.js watches the controllers directory for both events', function() {

    it('the `rename` twin sets the flag the `change` entry sets', function() {
        var src = fs.readFileSync(path.join(FW, 'core/gna.js'), 'utf8');
        [
            "_watcher.register('__hot_controllers__', conf.bundlePath + '/controllers');",
            "_watcher.on('__hot_controllers__', function() { _hotDirty.action = true; });",
            "_watcher.register('__hot_controllers_rename__', conf.bundlePath + '/controllers', { event: 'rename' });",
            "_watcher.on('__hot_controllers_rename__', function() { _hotDirty.action = true; });"
        ].forEach(function(line) { assert.equal(src.split(line).length - 1, 1, line); });
    });
});
