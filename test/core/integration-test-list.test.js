/**
 * #B1194 — every test file under test/integration is run by `npm test`, or is named here with its reason.
 *
 * `npm test` globs test/core, test/lib and test/bin, but names each test/integration file one by one,
 * because two of them need a running gina framework. A new file that is not added to that list runs
 * nowhere: CI runs `npm test` too, so nothing goes red. container-boot-h2-upload-refusal-b1086 was left
 * out that way for six weeks.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var path   = require('path');

var ROOT = path.resolve(__dirname, '../..');
var DIR  = 'test/integration/';

/**
 * The files `npm test` leaves out on purpose, with the reason.
 *
 * @constant {Object<string, string>}
 */
var NOT_IN_NPM_TEST = {
    'bundle-start.test.js' : 'needs a running framework socket and a project created by hand',
    'smoke.test.js'        : 'needs a running framework socket, and creates a project in the real ~/.gina'
};

/**
 * Compares the files on disk with the words of the `test` script.
 *
 * @param {string[]} onDisk - file names in test/integration
 * @param {string} script - the `test` script of package.json
 * @param {Object<string, string>} exceptions - file name to reason
 * @returns {{unlisted: string[], missing: string[], stale: string[]}} `unlisted`: on disk, neither listed
 *   nor an exception; `missing`: listed, not on disk; `stale`: an exception that is listed, or not on disk
 * @example
 * compare(['a.test.js'], 'node --test test/core/*.test.js', {}).unlisted; // ['a.test.js']
 */
function compare(onDisk, script, exceptions) {
    var listed = script.split(/\s+/)
        .filter(function (w) { return w.indexOf(DIR) === 0; })
        .map(function (w) { return w.slice(DIR.length); });
    return {
        unlisted : onDisk.filter(function (f) { return listed.indexOf(f) < 0 && !Object.hasOwn(exceptions, f); }),
        missing  : listed.filter(function (f) { return onDisk.indexOf(f) < 0; }),
        stale    : Object.keys(exceptions).filter(function (f) { return listed.indexOf(f) > -1 || onDisk.indexOf(f) < 0; })
    };
}

describe('integration-test-list — test/integration against the `npm test` list (#B1194)', function () {

    var onDisk = fs.readdirSync(path.join(ROOT, DIR)).filter(function (f) { return /\.test\.js$/.test(f); });
    var script = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts.test;

    it('01 - every integration test file is in the `test` script, or is an exception named here', function () {
        assert.ok(onDisk.length > 0, 'no test file was read from ' + DIR);
        assert.deepEqual(compare(onDisk, script, NOT_IN_NPM_TEST).unlisted, [],
            'these files run nowhere: add them to the `test` script of package.json, or to NOT_IN_NPM_TEST with a reason');
    });

    it('02 - every integration test file that the `test` script names exists', function () {
        assert.deepEqual(compare(onDisk, script, NOT_IN_NPM_TEST).missing, []);
    });

    it('03 - every exception is still needed', function () {
        assert.deepEqual(compare(onDisk, script, NOT_IN_NPM_TEST).stale, []);
    });

    it('04 - CONTROL: the comparison reports a file left out, a name with no file, and a stale exception', function () {
        var r = compare(['a.test.js', 'b.test.js', 'c.test.js'],
            'node --test test/core/*.test.js test/integration/a.test.js test/integration/gone.test.js',
            { 'a.test.js': 'listed', 'c.test.js': 'left out on purpose', 'd.test.js': 'not on disk' });
        assert.deepEqual(r, { unlisted: ['b.test.js'], missing: ['gone.test.js'], stale: ['a.test.js', 'd.test.js'] });
    });
});
