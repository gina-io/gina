/**
 * #B1233 — the `fs` output cache: one URL, one file, inside its own folder.
 *
 * The file name is made from the request URL, query included. An ordinary URL keeps the documented
 * `<kind><url>.<ext>` name; a URL that cannot be a file name as it is (a `.` or `..` segment, `//`,
 * a back-slash, too many bytes …) is stored under the SHA-256 of the URL, in the same folder.
 */
'use strict';

var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var FW = require('../fw');
require(path.join(FW, 'helpers'));
var RenderCache = require(path.join(FW, 'lib/render-cache/src/main'));

var VARIANT = 'v' + 'a'.repeat(32);
var UP      = '/..';
var base, root;

before(function () {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1233-')));
    root = path.join(base, 'app', 'cache');
    fs.mkdirSync(root, { recursive: true });
});
after(function () { fs.rmSync(base, { recursive: true, force: true }); });

/** Every file under `dir`, relative to it, sorted. */
function files(dir) {
    var out = [];
    (function walk(d) {
        fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
            var p = path.join(d, e.name);
            if (e.isDirectory()) { walk(p); } else { out.push(path.relative(dir, p)); }
        });
    })(dir);
    return out.sort();
}

function fresh() {
    var rc = new RenderCache();
    rc.from(new Map(), root);
    return rc;
}

/** Stores `content` for `url` and returns the file it went to. */
async function store(rc, url, content, kind, bundle) {
    kind   = kind   || 'html';
    bundle = bundle || 'demo';
    var key = rc.buildKey(kind === 'data' ? 'data' : 'static', bundle, url, { segment: VARIANT });
    await rc.set('fs', key, {}, { content: content, path: root, bundle: bundle, url: url, kind: kind });
    return { key: key, file: String(rc.get(key).filename) };
}

var kindDir = function (kind, bundle) { return path.join(root, bundle || 'demo', VARIANT, kind || 'html') + path.sep; };

var OTHER_URLS = [
    '/page?x=' + UP + '/home',
    '/page?x=' + UP + UP + UP + UP + UP + '/outside',
    '/page?x=/./home',
    '/page?x=//home',
    '/page?next=https://example.org/a',
    '/page?x=\\..\\home',
    '/page?x=\\..\\..\\..\\..\\..\\outside',
    '/page?x=a,b/c',
    '/page?x=a,..,..,..,..,..,..,made/z',
    '/a;b/',
    '/m;v=1/page',
    '/page?x=' + 'A'.repeat(300),
    '/page?x=' + '\u00e9'.repeat(130),
    '/a/index',
    'http://example.org/page',
    '/~' + '0'.repeat(64)
];

describe('01 - an ordinary URL keeps its documented name', function () {
    [
        ['/page', 'page.html'], ['/a/', 'a/index.html'], ['/', 'index.html'], ['/deep/nested/leaf', 'deep/nested/leaf.html'],
        ['/page?x=1&y=a%2Fb', 'page?x=1&y=a%2Fb.html'], ['/page?x=..', 'page?x=...html'], ['/a.b/c-d_e~f', 'a.b/c-d_e~f.html'],
        ['/page?ids=1,2,3', 'page?ids=1,2,3.html'], ['/indexes', 'indexes.html']
    ].forEach(function (c) {
        it(c[0], async function () {
            var s = await store(fresh(), c[0], 'ordinary');
            assert.equal(s.file, kindDir() + c[1]);
            assert.equal(fs.readFileSync(s.file, 'utf8'), 'ordinary');
        });
    });
});

describe('02 - any other URL stays in the folder of its kind', function () {
    ['html', 'data'].forEach(function (kind) {
        OTHER_URLS.forEach(function (url) {
            it(kind + ' ' + JSON.stringify(url).slice(0, 60), async function () {
                var s = await store(fresh(), url, 'body of ' + url, kind, 'stay');
                assert.equal(s.file.indexOf(kindDir(kind, 'stay')), 0, s.file);
                assert.equal(s.file.indexOf('..'), -1, s.file);
                assert.equal(fs.readFileSync(s.file, 'utf8'), 'body of ' + url);
            });
        });
    });

    it('no folder was made outside the cache folder', function () {
        assert.deepEqual(fs.readdirSync(base), ['app']);
        assert.deepEqual(fs.readdirSync(path.join(base, 'app')), ['cache']);
        assert.deepEqual(fs.readdirSync(path.join(root, 'stay')), [VARIANT]);
        assert.deepEqual(fs.readdirSync(path.join(root, 'stay', VARIANT)).sort(), ['data', 'html']);
    });

    it('nothing was written outside the cache folder', function () {
        assert.ok(files(root).length > 0, 'control: the cache folder holds files');
        assert.deepEqual(files(base).filter(function (f) { return f.indexOf(path.join('app', 'cache') + path.sep) !== 0; }), []);
    });
});

describe('03 - one URL, one file', function () {
    it('no two URLs share a file', async function () {
        var rc = fresh(), seen = {};
        var urls = OTHER_URLS.concat(['/home', '/page?x=/home', '/a/', '/page', '/page?next=https:/example.org/a']);
        for (var u of urls) {
            var s = await store(rc, u, 'one ' + u, 'html', 'uniq');
            assert.equal(typeof seen[s.file], 'undefined', u + ' shares ' + s.file + ' with ' + seen[s.file]);
            seen[s.file] = u;
        }
        assert.equal(Object.keys(seen).length, urls.length);
    });

    it('a query holding /../ does not replace the page of another URL', async function () {
        var rc = fresh();
        var home = await store(rc, '/home', 'the home page', 'html', 'poison');
        await store(rc, '/page?x=' + UP + '/home', 'the other page', 'html', 'poison');
        assert.equal(fs.readFileSync(home.file, 'utf8'), 'the home page');
        assert.equal(fs.readFileSync(String(rc.get(home.key).filename), 'utf8'), 'the home page');
    });

    it('a URL is never answered with a page that another bundle, or another variant, stored', async function () {
        var other = 'v' + 'b'.repeat(32), page = await store(fresh(), '/page', 'the page of back', 'html', 'back');
        // another process: its own index, the same folder
        var front = fresh(), asked = function (bundle, variant, url) {
            var key = front.buildKey('static', bundle, url, { segment: variant });
            return front.has(key) ? front.get(key) : undefined;
        };
        assert.equal(asked('back', VARIANT, '/page').filename, page.file, 'control: its own URL is read back');
        for (var n = 1; n < 8; ++n) {
            ['/back/' + VARIANT + '/html/page', '/' + VARIANT + '/html/page', '/html/page', '/page'].forEach(function (to) {
                assert.equal(asked('front', other, '/any?x=' + UP.repeat(n) + to), undefined, 'front ' + n + ' ' + to);
                assert.equal(asked('back', other, '/any?x=' + UP.repeat(n) + to), undefined, 'back ' + n + ' ' + to);
            });
        }
    });

    it('a file outside the cache is neither replaced nor removed with the entry', async function () {
        var outside = path.join(base, 'app', 'config', 'settings.json');
        fs.mkdirSync(path.dirname(outside), { recursive: true });
        fs.writeFileSync(outside, 'mine');
        var rc = fresh();
        for (var n = 1; n < 8; ++n) {
            var s = await store(rc, '/api?q=' + UP.repeat(n) + '/config/settings', 'theirs', 'data', 'out');
            rc.delete(s.key);
        }
        assert.equal(fs.existsSync(outside), true);
        assert.equal(fs.readFileSync(outside, 'utf8'), 'mine');
        fs.rmSync(path.dirname(outside), { recursive: true });
    });
});

describe('04 - the entry is read back after a restart, and removed with its files', function () {
    OTHER_URLS.concat(['/page?x=1']).forEach(function (url) {
        it(JSON.stringify(url).slice(0, 60), async function () {
            var s = await store(fresh(), url, 'kept ' + url, 'html', 'back');
            var after = fresh();
            assert.equal(after.has(s.key), true);
            assert.equal(fs.readFileSync(String(after.get(s.key).filename), 'utf8'), 'kept ' + url);
            after.delete(s.key);
            assert.equal(fs.existsSync(s.file), false);
            assert.equal(fs.existsSync(s.file + '.meta'), false);
        });
    });
});
