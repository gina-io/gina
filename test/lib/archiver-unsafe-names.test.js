/**
 * lib/archiver decompress() — entry names that leave the target, or that name an
 * `Object.prototype` member (#S33).
 *
 * The vendored JSZip moved from 3.2.1 to 3.10.2. Up to 3.2.1 an entry named
 * `__proto__` was dropped without an error and one named `hasOwnProperty` made the
 * whole archive fail. 3.10.2 reads both, but it also strips `..` from the names it
 * hands out, so the zip-slip guard has to read the archive's own name, and it has
 * to accept the `/` that 3.10.2 makes of a `./` directory entry.
 *
 * The archives are written byte by byte here, never by JSZip: the library under
 * test must not decide which names reach it.
 */

'use strict';

var fs   = require('fs');
var os   = require('os');
var path = require('path');
var zlib = require('zlib');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var FW       = require('../fw');
var MAIN     = path.join(FW, 'lib/archiver/src/main.js');
var mainSrc  = fs.readFileSync(MAIN, 'utf8');
var dcSrc    = mainSrc.slice(mainSrc.indexOf('this.decompress ='), mainSrc.indexOf('this.compressFromStream ='));
var archiver = require(path.join(FW, 'lib/archiver'));

/**
 * Builds a zip archive with stored (uncompressed) entries, names kept verbatim.
 *
 * @inner
 * @param {Array<{name: string, data: (string|undefined)}>} entries - a name ending
 *  with `/` is a directory
 * @returns {Buffer} the archive
 */
function makeZip(entries) {
    var locals = [], central = [], offset = 0;

    entries.forEach(function (e) {
        var name  = Buffer.from(e.name, 'utf8');
        var data  = Buffer.from(e.data || '', 'utf8');
        var crc   = zlib.crc32(data);
        var isDir = /\/$/.test(e.name);

        var local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);              // version needed
        local.writeUInt16LE(0x0800, 6);          // UTF-8 names
        local.writeUInt16LE(0x0021, 12);         // 1980-01-01
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        locals.push(local, name, data);

        var dir = Buffer.alloc(46);
        dir.writeUInt32LE(0x02014b50, 0);
        dir.writeUInt16LE(20, 4);                // made by: DOS
        dir.writeUInt16LE(20, 6);
        dir.writeUInt16LE(0x0800, 8);
        dir.writeUInt16LE(0x0021, 14);
        dir.writeUInt32LE(crc, 16);
        dir.writeUInt32LE(data.length, 20);
        dir.writeUInt32LE(data.length, 24);
        dir.writeUInt16LE(name.length, 28);
        dir.writeUInt32LE(isDir ? 0x10 : 0, 38); // DOS directory attribute
        dir.writeUInt32LE(offset, 42);
        central.push(dir, name);

        offset += local.length + name.length + data.length;
    });

    var directory = Buffer.concat(central);
    var end       = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);

    return Buffer.concat(locals.concat(directory, end));
}

describe('archiver decompress() entry names (#S33)', function () {

    var root, count = 0;

    before(function () {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-dcp-names-'));
    });
    after(function () {
        fs.rmSync(root, { recursive: true, force: true });
    });

    /**
     * Extracts an archive made of `entries` into a fresh directory of its own.
     *
     * @inner
     * @param {(Array|function(string): Array)} entries - the entries, or a function
     *  that builds them from the case directory
     * @returns {Promise<{err: *, box: string, target: string}>} the settled call
     */
    function extract(entries) {
        var box    = path.join(root, 'case-' + (++count));
        var target = path.join(box, 'target');
        fs.mkdirSync(box);
        var zipPath = path.join(box, 'a.zip');
        fs.writeFileSync(zipPath, makeZip(typeof entries === 'function' ? entries(box) : entries));
        return new Promise(function (resolve) {
            archiver.decompress(zipPath, target).onComplete(function (err) {
                resolve({ err: err, box: box, target: target });
            });
        });
    }

    describe('01 - names of Object.prototype members are plain file names', function () {

        ['__proto__', 'hasOwnProperty'].forEach(function (name) {
            it('extracts an entry named `' + name + '` with the others', async function () {
                var res = await extract([
                    { name: 'before.txt', data: 'before' },
                    { name: name, data: 'content' },
                    { name: 'after.txt', data: 'after' }
                ]);
                assert.equal(res.err, false);
                assert.deepEqual(fs.readdirSync(res.target).sort(), ['before.txt', 'after.txt', name].sort());
                assert.equal(fs.readFileSync(path.join(res.target, name), 'utf8'), 'content');
            });
        });
    });

    describe('02 - a name that leaves the target refuses the archive', function () {

        var cases = [
            { label: 'a parent path',             name: function () { return '../escaped.txt'; },             lands: 'escaped.txt' },
            { label: 'a nested parent path',      name: function () { return 'a/../../escaped.txt'; },        lands: 'escaped.txt' },
            { label: 'an absolute path',          name: function (box) { return path.join(box, 'abs.txt'); }, lands: 'abs.txt' },
            { label: 'a sibling that shares the target\'s prefix', name: function () { return '../target-evil/x.txt'; }, lands: 'target-evil' }
        ];

        cases.forEach(function (c) {
            function run() {
                return extract(function (box) {
                    return [{ name: 'ok.txt', data: 'ok' }, { name: 'sub/' }, { name: c.name(box), data: 'PWNED' }];
                });
            }

            it('refuses ' + c.label + ', and names the entry as the archive holds it', async function () {
                var res = await run();
                assert.ok(res.err instanceof Error, 'the archive must be refused');
                assert.equal(res.err.message, 'unsafe entry path in archive: `' + c.name(res.box) + '`');
                assert.equal(fs.existsSync(path.join(res.box, c.lands)), false, 'nothing outside the target');
            });

            it('writes none of the entries listed before ' + c.label, async function () {
                var res = await run();
                assert.ok(res.err instanceof Error, 'the archive must be refused');
                assert.deepEqual(fs.readdirSync(res.target), []);
            });
        });

        ['..', '.', 'a/..'].forEach(function (name) {
            it('refuses a FILE entry named `' + name + '` before anything is written', async function () {
                var res = await extract([{ name: 'ok.txt', data: 'ok' }, { name: name, data: 'x' }]);
                assert.ok(res.err instanceof Error, 'the archive must be refused');
                assert.equal(res.err.message, 'unsafe entry path in archive: `' + name + '`');
                assert.deepEqual(fs.readdirSync(res.target), []);
            });
        });

        it('checks the cleaned name too: on Windows cleaning can uncover a drive', function () {
            // No POSIX name is inside as written and outside once cleaned, so the
            // second half of the check is read in the source.
            assert.equal(path.win32.resolve('C:\\t', 'a/../D:/x').indexOf('C:\\t\\'), 0);
            assert.equal(path.win32.resolve('C:\\t', 'D:/x'), 'D:\\x');
            assert.match(dcSrc, /isUnsafe\(original, entry\.dir\) \|\| isUnsafe\(relPath, entry\.dir\)/);
        });
    });

    describe('03 - names that stay inside the target are extracted', function () {

        it('accepts a `./` directory entry and names written under it', async function () {
            var res = await extract([
                { name: './' },
                { name: './a.txt', data: 'a' },
                { name: './d/' },
                { name: './d/b.txt', data: 'b' },
                { name: 'd/../c.txt', data: 'c' }
            ]);
            assert.equal(res.err, false);
            assert.deepEqual(fs.readdirSync(res.target).sort(), ['a.txt', 'c.txt', 'd']);
            assert.equal(fs.readFileSync(path.join(res.target, 'd', 'b.txt'), 'utf8'), 'b');
            assert.equal(fs.readFileSync(path.join(res.target, 'c.txt'), 'utf8'), 'c');
        });

        it('creates a `../x/` directory entry inside the target, never beside it', async function () {
            var res = await extract([{ name: '../x/' }, { name: 'a.txt', data: 'a' }]);
            assert.equal(res.err, false);
            assert.equal(fs.existsSync(path.join(res.box, 'x')), false, 'nothing outside the target');
            assert.deepEqual(fs.readdirSync(res.target).sort(), ['a.txt', 'x']);
        });

        it('reads back a directory archived by compress()', async function () {
            var src = path.join(root, 'tree');
            fs.mkdirSync(path.join(src, 'sub', 'deep'), { recursive: true });
            fs.writeFileSync(path.join(src, 'one.txt'), 'one');
            fs.writeFileSync(path.join(src, 'sub', 'two.txt'), 'two');
            fs.writeFileSync(path.join(src, 'sub', 'deep', 'three.txt'), 'three');

            var archive = await new Promise(function (resolve, reject) {
                archiver.compress(src, path.join(root, 'tree-out') + '/').onComplete(function (err, p) {
                    err ? reject(err) : resolve(p);
                });
            });
            var target = path.join(root, 'tree-back');
            var err = await new Promise(function (resolve) {
                archiver.decompress(archive, target).onComplete(function (e) { resolve(e); });
            });

            assert.equal(err, false);
            var files = fs.readdirSync(target, { recursive: true })
                .filter(function (f) { return fs.statSync(path.join(target, f)).isFile(); })
                .map(function (f) { return fs.readFileSync(path.join(target, f), 'utf8'); });
            assert.deepEqual(files.sort(), ['one', 'three', 'two']);
        });
    });
});
