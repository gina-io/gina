'use strict';
/**
 * #B1318 — a static file whose name cannot be read is answered 404, like a file that is missing.
 *
 *   §01 the static handler, asked for names that can be read and names that cannot (production)
 *   §02 the same in dev mode, where the handler also drops the file from the module cache
 *   §03 the source: each use of the name is guarded, and the guard answers 404
 *
 * Arms named CONTROL are green before the change as well.
 *
 * How: the head of `handleStatics` (core/server.js) is lifted from its declaration to the test of
 * `response.headersSent` that comes just before the file is read, and run with the real path helper, the
 * real decoder and the real `confineToBase()` over a temporary public folder. It runs in a child process
 * (this file, called with `--drive`), because the path helper answers in a callback of its own. An outcome
 * that is none of the handler's own is reported as `other (<code>)`. Nothing is booted.
 *
 * Seam: `B1318_FW=<framework dir>` reads another tree's framework.
 *
 * Run standalone:
 *   node --test test/core/server-statics-stat-b1318.test.js
 */
var fs   = require('fs');
var os   = require('os');
var path = require('path');
var FW   = process.env.B1318_FW || require('../fw');
var SRV  = fs.readFileSync(path.join(FW, 'core/server.js'), 'utf8');

var HEAD_FROM = 'var handleStatics = function(staticProps, request, response, next) {';
var HEAD_TO   = '            if (response.headersSent) {\n                // already answered upstream (a gate or a middleware) — never double-send';

/** The arms: [id, URL, dev mode, the outcome expected, what the arm is]. */
var READ = 'reaches the read';
var ARMS = [
    ['01.1',  '/robots.txt',                    false, READ,             'CONTROL an ordinary file is read'],
    ['01.2',  '/css/../robots.txt',             false, READ,             'CONTROL a name that goes through a folder that exists is read'],
    ['01.3',  '/css/%2e%2e/robots.txt',         false, READ,             'CONTROL the same name, its dots percent-encoded'],
    ['01.4',  '/css%2f..%2frobots.txt',         false, READ,             'CONTROL the same name, its slashes percent-encoded'],
    ['01.5',  '/absent.txt',                    false, 'throwError 404', 'CONTROL a missing file is a 404'],
    ['01.6',  '/css/../../outside.txt',         false, 'throwError 404', 'CONTROL a name outside the public folder is a 404'],
    ['01.7',  '/withindex/',                    false, 'writeHead 301',  'CONTROL a folder with an index.html redirects to it'],
    ['01.8',  '/emptydir/',                     false, 'throwError 403', 'CONTROL a folder without one is a 403'],
    ['01.9',  '/dangling.txt',                  false, 'throwError 404', 'CONTROL a link that points nowhere is a 404'],
    ['01.10', '/x/../robots.txt',               false, 'throwError 404', 'a name that goes through a missing folder is a 404'],
    ['01.11', '/x/y/../../robots.txt',          false, 'throwError 404', 'the same, two levels down'],
    ['01.12', '/css/x/../../robots.txt',        false, 'throwError 404', 'the same, below a folder that exists'],
    ['01.13', '/x/%2e%2e/robots.txt',           false, 'throwError 404', 'the same, dots percent-encoded in lower case'],
    ['01.14', '/x/%2E%2E/robots.txt',           false, 'throwError 404', 'the same, dots percent-encoded in upper case'],
    ['01.15', '/x/.%2e/robots.txt',             false, 'throwError 404', 'the same, one dot percent-encoded'],
    ['01.16', '/x%2f..%2frobots.txt',           false, 'throwError 404', 'the same, slashes percent-encoded'],
    ['01.17', '/x%2F%2e%2e%2Frobots.txt',       false, 'throwError 404', 'the same, dots and slashes percent-encoded'],
    ['01.18', '/robots.txt/../robots.txt',      false, 'throwError 404', 'a name that goes through a file is a 404'],
    ['01.19', '/x/../withindex/',               false, 'throwError 404', 'a folder named through a missing folder is a 404'],
    // a back-slash: the path helper reads it as `/`, the file system does not
    ['01.20', '/css/a.css',                     false, READ,             'CONTROL a file in a folder is read'],
    ['01.21', '/js/vendor/gina/g.min.js',       false, READ,             'CONTROL a file of the second mapping is read'],
    ['01.22', '/pct%255C.txt',                  false, READ,             'CONTROL a file whose name holds the text `%5C` is read'],
    ['01.23', '/%5Crobots.txt',                 false, 'throwError 404', 'a name that holds a back-slash is a 404, at the root'],
    ['01.24', '/%5crobots.txt',                 false, 'throwError 404', 'the same, in lower case'],
    ['01.25', '/\\robots.txt',                  false, 'throwError 404', 'the same, not encoded'],
    ['01.26', '/css%5Ca.css',                   false, 'throwError 404', 'the same, between a folder and its file'],
    ['01.27', '/css%5ca.css',                   false, 'throwError 404', 'the same, in lower case'],
    ['01.28', '/css/%5Ca.css',                  false, 'throwError 404', 'the same, in a folder'],
    ['01.29', '/js/vendor/gina/%5Cg.min.js',    false, 'throwError 404', 'the same, in the second mapping'],
    ['01.30', '/js/vendor/gina/%5cg.min.js',    false, 'throwError 404', 'the same, in lower case'],
    ['01.31', '/css%5C..%5C..%5Coutside.txt',   false, 'throwError 404', 'a name outside the public folder, written with back-slashes, is a 404'],
    // a zero byte
    ['01.32', '/pct%2500.txt',                  false, READ,             'CONTROL a file whose name holds the text `%00` is read'],
    ['01.33', '/x%00.txt',                      false, 'throwError 404', 'a name that holds a zero byte is a 404, in a file name'],
    ['01.34', '/robots.txt%00.txt',             false, 'throwError 404', 'the same, after the name of a file that exists'],
    ['01.35', '/x%00/robots.txt',               false, 'throwError 404', 'the same, in a folder name'],
    ['01.36', '/css%00/',                       false, 'throwError 404', 'the same, in the name of a folder asked for itself'],
    ['01.37', '/css/a%00.css',                  false, 'throwError 404', 'the same, in a folder'],
    ['01.38', '/js/vendor/gina/g%00.min.js',    false, 'throwError 404', 'the same, in the second mapping'],
    ['02.1',  '/robots.txt',                    true,  READ,             'CONTROL an ordinary file is read'],
    ['02.2',  '/x/../robots.txt',               true,  'throwError 404', 'a name that goes through a missing folder is a 404'],
    ['02.3',  '/gone.txt',                      true,  READ,             'a file removed while the request is handled reaches the read, which answers 404'],
    ['02.4',  '/%5Crobots.txt',                 true,  'throwError 404', 'a name that holds a back-slash is a 404'],
    ['02.5',  '/x%00.txt',                      true,  'throwError 404', 'a name that holds a zero byte is a 404']
];

if (process.argv[2] === '--drive') {
    drive();
} else {
    suite();
}

/**
 * The child: asks the lifted handler every URL of ARMS, one after the other, and prints
 * `{ "<id>": "<outcome>" }` on stdout.
 * @inner
 * @private
 */
function drive() {
    process.env.NODE_ENV_IS_DEV = 'false';
    require(path.join(FW, '../../utils/prototypes'));
    require(path.join(FW, 'helpers'));
    /* global _, safeDecodeURIComponent */

    /** The text between two anchors, each found once. */
    function cut(from, to) {
        var a = SRV.indexOf(from), b = SRV.indexOf(to, a);
        if (a < 0 || b < 0 || SRV.indexOf(from, a + 1) > -1) { throw new Error('extraction: `' + from + '`'); }
        return SRV.slice(a, b);
    }
    /* eslint-disable no-new-func */
    var confineToBase = new Function('path', cut('var confineToBase = function(filename, base) {', '\n    }\n') + '\n    }\nreturn confineToBase;')(path);
    var head = cut(HEAD_FROM, HEAD_TO) + '\n report("' + READ + '"); }); };\nreturn handleStatics;';

    var root = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1318-'));
    var pub  = path.join(root, 'public');
    var lib  = path.join(root, 'browser');
    ['css', 'withindex', 'emptydir'].forEach(function (d) { fs.mkdirSync(path.join(pub, d), { recursive: true }); });
    fs.mkdirSync(lib);
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside\n');
    fs.writeFileSync(path.join(lib, 'g.min.js'), '/* g */\n');
    fs.writeFileSync(path.join(pub, 'css', 'a.css'), '/* a */\n');
    fs.writeFileSync(path.join(pub, 'pct%5C.txt'), 'pct\n');
    fs.writeFileSync(path.join(pub, 'pct%00.txt'), 'pct\n');
    fs.writeFileSync(path.join(pub, 'robots.txt'), 'ok\n');
    fs.writeFileSync(path.join(pub, 'gone.txt'), 'soon gone\n');
    fs.writeFileSync(path.join(pub, 'withindex', 'index.html'), '<p>index</p>');
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(pub, 'dangling.txt'));

    // the handler's own `fs`: `gone.txt` is removed right after its stat
    var fsSeen = Object.create(fs);
    fsSeen.statSync = function (name) {
        var s = fs.statSync(name);
        if (/gone\.txt$/.test(name)) { fs.unlinkSync(name); }
        return s;
    };

    var out = {}, i = 0, current = null;
    function done(what) { out[current[0]] = ( current[0] in out ) ? out[current[0]] + ' + ' + what : what; setImmediate(next); }
    process.on('uncaughtException', function (e) { done('other (' + ( e.code || e.message ) + ')'); });

    function next() {
        if (i >= ARMS.length) {
            fs.rmSync(root, { recursive: true, force: true });
            fs.writeSync(1, JSON.stringify(out));
            process.exit(0);
        }
        current = ARMS[i++];
        var self = { appName: 'web', env: 'prod', conf: { web: { prod: {
            publicPath: pub, staticResources: ['/js/vendor/gina/', '/'], content: { statics: { '/js/vendor/gina/': lib, '/': pub } }, encoding: 'utf8', isCacheless: current[2],
            server: { webroot: '/', preferedCompressionEncodingOrder: [], coreConfiguration: { mime: { txt: 'text/plain', html: 'text/html', css: 'text/css', js: 'application/javascript' } } }
        } } } };
        var response = {
            headersSent: false, setHeader: function () {}, getHeaders: function () { return {}; }, end: function () {},
            writeHead: function (code) { done('writeHead ' + code); }
        };
        // an outcome that the handler gives in its own frame is reported like the others.
        // `require` is handed over: the dev branch asks it for the module cache
        var handler = new Function('self', 'fs', '_', 'getResponseProtocol', 'earlyAnswer', 'safeDecodeURIComponent', 'confineToBase', 'throwError', 'checkPreflightRequest', 'completeHeaders', 'report', 'require', head)(
            self, fsSeen, _, function () { return 'http/1.1'; }, { discardThroughRequest: function () {} }, safeDecodeURIComponent, confineToBase,
            function (res, code) { done('throwError ' + code); }, function (rq) { return rq; }, function (hd) { return hd; }, done, require);
        try {
            handler({ isStaticFilename: /\.[A-Za-z0-9]{2,}$/.test(current[1]), firstLevel: '/' + current[1].split('/')[1] + '/' }, { url: current[1], headers: {} }, response, null);
        } catch (e) {
            done('other (' + ( e.code || e.message ) + ')');
        }
    }
    next();
}

/**
 * The tests.
 * @inner
 * @private
 */
function suite() {
    var { describe, it, before } = require('node:test');
    var assert = require('node:assert/strict');
    var strip  = require('../strip-comments');
    var { spawnSync } = require('child_process');
    var got = null, failure = null;

    /** One `it` per arm of a section. */
    function arms(section) {
        ARMS.filter(function (a) { return a[0].indexOf(section + '.') === 0; }).forEach(function (a) {
            it(a[0] + ' - ' + a[4] + ': ' + a[1], function () {
                assert.equal(failure, null, failure);
                assert.equal(got[a[0]], a[3]);
            });
        });
    }

    before(function () {
        var env = Object.assign({}, process.env);
        delete env.NODE_TEST_CONTEXT;
        var r = spawnSync(process.execPath, [__filename, '--drive'], { encoding: 'utf8', timeout: 30000, env: env });
        try { got = JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('{'))); }
        catch (e) { failure = 'the child gave no result: exit ' + r.status + '\n' + ( r.stdout + r.stderr ).slice(-1500); }
    });

    describe('01 - a static file whose name cannot be read is a 404, production (#B1318)', function () { arms('01'); });
    describe('02 - the same in dev mode (#B1318)', function () { arms('02'); });

    describe('03 - the source (#B1318)', function () {
        var code = strip.all(SRV.slice(SRV.indexOf(HEAD_FROM), SRV.indexOf(HEAD_TO))).replace(/\s+/g, ' ');

        it('03.1 - CONTROL the region is there, and the name is asked once each way', function () {
            assert.ok(code.length > 2000, 'the region: ' + code.length + ' characters');
            assert.equal(code.split('fs.statSync(filename)').length - 1, 1);
            assert.equal(code.split('require.resolve(filename)').length - 1, 1);
        });

        it('03.2 - the stat is guarded, and its guard returns the 404 of a missing file', function () {
            assert.match(code, /try \{ stat = fs\.statSync\(filename\); isFilenameDir = stat\.isDirectory\(\); \} catch \(\w+\) \{ return throwError\(response, 404, 'Page not found: \\n' \+ pathname, next\); \}/);
        });

        it('03.3 - the module cache entry is dropped under a guard', function () {
            assert.match(code, /if \(isCacheless\) \{ try \{ delete require\.cache\[require\.resolve\(filename\)\]; \} catch \(\w+\) \{\s*\} \}/);
        });

        it('03.4 - a name that holds a zero byte is answered before the path helper is asked', function () {
            assert.match(code, /if \( filename\.indexOf\('\\0'\) > -1 \) \{ return throwError\(response, 404, 'Page not found: \\n' \+ pathname, next\); \} let filenameObj = new _\(filename, true\);/);
        });
    });
}
