/**
 * .github/scripts/scan-vendored-cves.js — the list of packages the CVE scan asks
 * about. The JSZip build `lib/archiver` loads is one committed file with no
 * package.json, which the scan did not read (#S33).
 *
 * Only `collectTargets()` runs here: no request leaves the process.
 */

'use strict';

var fs   = require('fs');
var os   = require('os');
var path = require('path');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var ROOT  = path.resolve(__dirname, '../..');
var FW    = require('../fw');
var JSZIP = 'lib/archiver/src/dep/jszip.min.js';

var collectTargets = require(path.join(ROOT, '.github/scripts/scan-vendored-cves.js')).collectTargets;

describe('scan-vendored-cves: the JSZip file lib/archiver loads (#S33)', function () {

    var tmp;

    before(function () {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-cve-scan-'));
    });
    after(function () {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    /**
     * Writes a minimal tree: a manifest declaring the tracked fork, and the
     * vendored file when `banner` is given.
     *
     * @inner
     * @param {string} name - directory name of the tree
     * @param {?string} banner - the vendored file's content, or null for no file
     * @returns {string} the tree's root
     */
    function makeTree(name, banner) {
        var root = path.join(tmp, name);
        var file = path.join(root, 'framework/v9.9.9', JSZIP);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
            version: '9.9.9',
            dependencies: { '@rhinostone/busboy': '1.0.0' }
        }));
        if (banner !== null) {
            fs.writeFileSync(file, banner);
        }
        return root;
    }

    it('lists this tree\'s copy under the version the library reports', function () {
        var collected = collectTargets();
        assert.equal(collected.error, null);
        assert.deepEqual(collected.stale, []);
        var found = collected.targets.filter(function (t) { return t.name === 'jszip'; });
        assert.equal(found.length, 1);
        assert.equal(found[0].version, require(path.join(FW, JSZIP)).version);
    });

    it('still lists the fork\'s upstream coordinates', function () {
        var names = collectTargets().targets.map(function (t) { return t.name; });
        assert.deepEqual(names, ['busboy', 'streamsearch', 'jszip']);
    });

    it('reads the version from the banner', function () {
        var collected = collectTargets(makeTree('banner', '/*!\n\nJSZip v1.2.3 - A JavaScript class\n*/\n'));
        assert.equal(collected.error, null);
        assert.equal(collected.targets[2].version, '1.2.3');
    });

    it('fails when the file is missing', function () {
        var collected = collectTargets(makeTree('missing', null));
        assert.match(collected.error, /jszip\.min\.js: cannot read/);
        assert.deepEqual(collected.targets, []);
    });

    it('fails when the banner names no version', function () {
        var collected = collectTargets(makeTree('no-banner', '!function(e){}();\n'));
        assert.match(collected.error, /no jszip version in its banner/);
        assert.deepEqual(collected.targets, []);
    });
});
