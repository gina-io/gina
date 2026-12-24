/**
 * #B1234 — a folder name may hold a `,` or a `;`.
 *
 * The path helper split a path on `,` and `;` as on `/`, and built it again with `/`. So `mkdirSync()`
 * and `mkdir()` created `a/b` for `a,b` and reported a success, and a removal of `a,b/` (a trailing
 * slash) removed the folder `a/b`, another one.
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');
var h = require('../fixtures/path-helper-harness');

before(h.load);
after(h.unload);

['a,b', 'a;b', 'a, b; c', ',', 'plain'].forEach(function (name) {
    // the folder the split made instead: its own content must never be touched
    var other = name.split(/[,;]/).join('/');

    describe(JSON.stringify(name), function () {

        it('mkdirSync() makes the folder asked for, and no other', function () {
            var dir = h.trialDir(), wanted = path.join(dir, name, 'deep');
            assert.equal(new _(wanted, true).mkdirSync() instanceof Error, false);
            assert.equal(fs.statSync(wanted).isDirectory(), true);
            assert.deepEqual(fs.readdirSync(dir), [name]);
        });

        it('mkdir() calls back with the folder asked for, and makes no other', async function () {
            var dir = h.trialDir(), wanted = path.join(dir, name, 'deep'), seen;
            var rec = h.recorder();
            new _(wanted, true).mkdir(function (err, p) { seen = p; rec.cb(err); });
            await rec.done();
            assert.equal(!!rec.firstError(), false);
            assert.equal(seen, wanted);
            assert.equal(fs.statSync(wanted).isDirectory(), true);
            assert.deepEqual(fs.readdirSync(dir), [name]);
        });

        ['', '/'].forEach(function (slash) {
            function pair() {
                var dir = h.trialDir(), mine = path.join(dir, name);
                fs.mkdirSync(mine); fs.writeFileSync(path.join(mine, 'mine.txt'), 'mine');
                if (other !== name && other.length > 1) {
                    fs.mkdirSync(path.join(dir, other), { recursive: true });
                    fs.writeFileSync(path.join(dir, other, 'other.txt'), 'other');
                }
                return { mine: mine, other: (other !== name && other.length > 1) ? path.join(dir, other, 'other.txt') : null };
            }

            it('rmSync() of `' + name + slash + '` removes that folder, and no other', function () {
                var p = pair();
                assert.equal(new _(p.mine + slash, true).rmSync() instanceof Error, false);
                assert.equal(fs.existsSync(p.mine), false);
                if (p.other) { assert.equal(fs.readFileSync(p.other, 'utf8'), 'other'); }
            });

            it('rm() of `' + name + slash + '` removes that folder, and no other', async function () {
                var p = pair(), rec = h.recorder();
                new _(p.mine + slash, true).rm(rec.cb);
                await rec.done();
                assert.equal(!!rec.firstError(), false);
                assert.equal(fs.existsSync(p.mine), false);
                if (p.other) { assert.equal(fs.readFileSync(p.other, 'utf8'), 'other'); }
            });
        });

        it('cp() into a missing folder of that name copies the files there', async function () {
            var dir = h.trialDir(), src = path.join(dir, 'src'), to = path.join(dir, name, 'copy');
            fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'f.txt'), 'bytes');
            var rec = h.recorder();
            new _(src, true).cp(to, rec.cb);
            await rec.done();
            assert.equal(!!rec.firstError(), false);
            assert.equal(fs.readFileSync(path.join(to, 'f.txt'), 'utf8'), 'bytes');
            assert.deepEqual(fs.readdirSync(dir).sort(), [name, 'src'].sort());
        });

        it('toArray().last() is the whole name', function () {
            assert.equal(new _('/srv/' + name, true).toArray().last(), name);
        });
    });
});
