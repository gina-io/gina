/**
 * #B787 — `server.cache.maxEntries: 0` is ignored and the default cap of 1000 applies.
 *
 * `core/server.js` tags the shared render-cache Map with `maxEntries > 0 ? maxEntries : 1000`,
 * as the settings reference says (« A value of `0` or less is ignored and the default applies »).
 * The settings template's comment said « 0 = unlimited » and the server's own comment said « Set to 0
 * to disable »: both promised a setting that does not exist. The comments now say what the code does;
 * the code is unchanged, and §01 pins it so that a comment and its code cannot drift apart again.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');

var ginaRoot = path.resolve(__dirname, '../..');
var version = require(ginaRoot + '/package.json').version;
var FW = path.join(ginaRoot, 'framework', 'v' + version);
var SERVER = fs.readFileSync(path.join(FW, 'core', 'server.js'), 'utf8');
var ENV = fs.readFileSync(path.join(FW, 'core', 'template', 'conf', 'env.json'), 'utf8');

describe('01 - the code: 0 or less gives the default cap (unchanged, the control)', function () {
    it('server.js stamps maxEntries > 0, else 1000', function () {
        assert.ok(SERVER.indexOf('instance._cached._maxEntries = ( _cacheConf.maxEntries > 0 ) ? ~~(_cacheConf.maxEntries) : 1000;') !== -1);
    });
});

describe('02 - the comments say what the code does (#B787)', function () {
    it('the settings template no longer promises 0 = unlimited', function () {
        var line = ENV.split('\n').filter(function (l) { return /Maximum entries in the shared in-process cache/.test(l); });
        assert.equal(line.length, 1, 'the template comment line is found once');
        assert.equal(/unlimited/i.test(line[0]), false, line[0]);
        assert.match(line[0], /0 or less is ignored and the default applies/);
    });
    it('the server comment no longer says 0 disables the cap', function () {
        var at = SERVER.indexOf('Reads server.cache.maxEntries from env.json');
        assert.ok(at !== -1, 'the server comment is found');
        var block = SERVER.slice(at, SERVER.indexOf('\n', SERVER.indexOf('\n', at) + 1));
        assert.equal(/Set to 0 to disable/.test(block), false, block);
        assert.match(block, /0 or less is\s*\n?\s*\/\/ ignored and the default applies/);
    });
});
