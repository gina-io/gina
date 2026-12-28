'use strict';
/**
 * #B1322 — an extension that `core/mime.types` does not list is never taken for a file type.
 *
 *   §01 the instrument: the header check, the names, the regions lifted from the source
 *   §02 the loader (core/config.js): the three tables hold their own entries, and nothing else
 *   §03 the static decision (core/server.js): only a listed extension makes a URL a file
 *   §04 the server's error answer (core/server.js, throwError) over HTTP/1.1, §05 over HTTP/2
 *   §06 the controller's error answer (core/controller/controller.js) over HTTP/1.1, §07 over HTTP/2
 *   §08 `downloadFromLocal()` with the table that the loader gives
 *
 * Arms named CONTROL are green before the change as well; every arm of §02 to §08 that is not is red
 * before it. The URL or the file name of an arm is in its message, not in its title.
 *
 * How: the lines of the loader, the static decision and the server's `throwError` are lifted from the
 * source and run with the real helpers; the controller is the real one (`createTestInstance`). §03 to §07
 * read a PLAIN table (what `JSON.parse` gives), so they hold whatever the loader does; §02 and §08 read
 * the table of the lifted loader. Over HTTP/1.1 the stand-in response refuses a header value as Node.js
 * does, inside `writeHead()` / `setHeader()`. The HTTP/2 one only records it, and the test judges it
 * afterwards with the same check. Nothing is booted.
 *
 * Seam: `B1322_FW=<framework dir>` reads another tree's framework.
 *
 * Run standalone:
 *   node --test test/core/file-type-own-entry-b1322.test.js
 */
var { describe, it, after } = require('node:test');
var assert       = require('node:assert/strict');
var fs           = require('fs');
var os           = require('os');
var path         = require('path');
var http         = require('http');
var crypto       = require('crypto');
var { Writable } = require('stream');

var FW      = process.env.B1322_FW || require('../fw');
var CFG     = fs.readFileSync(path.join(FW, 'core/config.js'), 'utf8');
var SRV     = fs.readFileSync(path.join(FW, 'core/server.js'), 'utf8');
var SRC_CTL = path.join(FW, 'core/controller/controller.js');

// what a bundle process has: the framework folder on the module path, gina's helpers, its core path
process.env.NODE_PATH = ( process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '' ) + FW;
require('module').Module._initPaths();
require(path.join(FW, '../../utils/prototypes'));
require(path.join(FW, 'helpers'));
/* global _, getPath, setPath, requireJSON, safeDecodeURI */
setPath('gina', { core: path.join(FW, 'core') });


// ─── the regions ─────────────────────────────────────────────────────────────

/**
 * The index of a text that a source holds exactly once.
 *
 * @inner
 * @param {string} src
 * @param {string} needle
 * @returns {number}
 */
function once(src, needle) {
    var i = src.indexOf(needle);
    assert.ok(i > -1 && src.indexOf(needle, i + 1) === -1, 'anchor not found exactly once: ' + needle);
    return i;
}

/**
 * The text that goes from one anchor, found once, to the first end text after it, end included.
 *
 * @inner
 * @param {string} src
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function lift(src, from, to) {
    var a = once(src, from), b = src.indexOf(to, a);
    assert.ok(b > -1, 'end not found: ' + to);
    return src.slice(a, b + to.length);
}

var LOADER   = lift(CFG, "var corePath = getPath('gina').core;\n                    //statusCodes = ", 'encoding    : encoding\n                    };');
var DECISION = lift(SRV, '                var ext = request.url.match(', '                ext = null;\n                isImage = null;\n');
var THROW    = SRV.slice(once(SRV, '    var throwError = function(res, code, msg, next) {'), once(SRV, '\n};\n\nServer = inherits(Server, EventEmitter);'));
var LOG      = SRV.slice(once(SRV, 'function escapeLogControlChars(value) {'), once(SRV, '/**\n * #B662'));
var PROTOCOL = lift(SRV, '    var getResponseProtocol = function (response) {', '\n    }\n');
var PAGE     = lift(SRV, 'var _mintErrorRef = function(supplied) {', '\n};\n')
             + lift(SRV, 'var _escapeHtml = function(value) {', '\n};\n')
             + lift(SRV, 'var a11yLangTag = function(req) {', '\n};\n')
             + lift(SRV, 'var a11yErrorDocument = function(code, bodyHtml, req) {', '\n};\n');

/* eslint-disable no-new-func */
var LOCALES = { marker: 'the locales, handed on as they are' };

/** The `core` configuration that the shipped loader builds from the three real files. */
var CORE = new Function('getPath', 'requireJSON', '_', 'fs', 'self', 'locales',
    'var statusCodes = null, mime = null, encoding = null;\n' + LOADER + '\nreturn self.envConf.core;')(
    getPath, requireJSON, _, fs, { envConf: {} }, LOCALES);

/** The shipped static decision: true when the URL is taken for a file. */
var decide = new Function('request', 'self', 'staticProps', DECISION + '\nreturn staticProps.isStaticFilename;');

/** What `throwError` takes from the module it lives in. */
var H = new Function('crypto', PAGE + '\nreturn { mint: _mintErrorRef, escapeHtml: _escapeHtml, page: a11yErrorDocument };')(crypto);


// ─── the inputs ──────────────────────────────────────────────────────────────

/** The file-type table as `JSON.parse` gives it: a plain object. */
var PLAIN = JSON.parse(fs.readFileSync(path.join(FW, 'core/mime.types'), 'utf8'));

/** The names of letters and digits that every plain object answers to; the table lists none of them. */
var NAMES = Object.getOwnPropertyNames(Object.prototype).filter(function (n) { return /^[A-Za-z0-9]{2,}$/.test(n); });

/** URLs whose extension the table does not list: [what the arm is, the URL]. */
var UNLISTED = [
    ['the extension of the last level',                 '/a/b.count'],
    ['another one',                                     '/a/b.functionCount'],
    ['a third one',                                     '/a/b.constructor'],
    ['the extension of a level that is not the last',   '/x.count/y'],
    ['an extension whose dot is percent-encoded',       '/a%2Ecount'],
    ['an extension read in a query',                    '/absent.txt?a=.count'],
    ['an extension read in a query of two fields',      '/nope?a=.count&b=1'],
    ['an extension after a percent-encoded `?`',        '/absent.txt%3Fa=.count'],
    ['an extension read in a fragment',                 '/absent.txt#.count']
];

/**
 * Whether Node.js accepts a value in a header.
 *
 * @inner
 * @param {*} value
 * @returns {boolean}
 */
function isAccepted(value) {
    try { http.validateHeaderValue('content-type', value); return true; }
    catch (e) { return false; }
}

/** Raises what Node.js raises when one of the headers cannot be sent. */
function checkHeaders(headers) {
    Object.keys(headers || {}).forEach(function (k) { http.validateHeaderValue(k, headers[k]); });
}


// ─── the drivers ─────────────────────────────────────────────────────────────

/**
 * A request and its response, with what was answered.
 *
 * @inner
 * @param {string} way - `h1` or `h2`
 * @param {string} url
 * @param {boolean} xhr
 * @returns {{req: object, res: object, seen: object}} `seen` holds `threw`, `status`, `type`, `body`, `ends`
 */
function exchange(way, url, xhr) {
    var seen = { threw: null, status: null, type: null, body: null, ends: 0 };
    var req  = {
        method: ( xhr ) ? 'GET' : 'DELETE', url: url, httpVersion: ( way === 'h2' ) ? '2.0' : '1.1', isXMLRequest: xhr,
        headers: { 'user-agent': 'node-test', 'accept-language': 'en' }, params: {}, get: {},
        routing: { rule: 'r@b', param: { control: 'action' } }, _ginaReqId: 'REQ-B1322'
    };
    var res = {
        req: req, statusCode: 200, headersSent: false,
        setHeader: function () {}, getHeader: function () {}, getHeaders: function () { return {}; },
        writeHead: function (code, headers) {
            if ( way === 'h1' ) { checkHeaders(headers); }
            seen.status = code;
            seen.type   = ( headers ) ? headers['content-type'] : null;
        },
        end: function (body) { seen.ends++; seen.body = String(body); res.headersSent = true; }
    };
    if ( way === 'h2' ) {
        res.stream = {
            destroyed: false, closed: false, headersSent: false,
            respond: function (header) { seen.status = header[':status']; seen.type = header['content-type']; },
            end: function (body) { seen.ends++; seen.body = String(body); }
        };
    }
    return { req: req, res: res, seen: seen };
}

/**
 * The server's own error answer (core/server.js) for a URL: a 404, on a bundle with views.
 *
 * @inner
 * @param {string} way
 * @param {string} url
 * @param {boolean} xhr
 * @returns {object} what `exchange()` calls `seen`
 */
function serverAnswer(way, url, xhr) {
    var x     = exchange(way, url, xhr);
    var local = { request: x.req, router: {}, hasViews: { b: true } };
    var self  = {
        appName: 'b', env: 'prod', instance: {},
        conf: { b: { prod: {
            template: true, encoding: 'utf-8',
            server: { protocol: ( way === 'h2' ) ? 'http/2.0' : 'http/1.1', response: { header: {} },
                coreConfiguration: { statusCodes: { 404: 'Not Found' }, mime: PLAIN } },
            content: { templates: { _common: {} } }
        } } },
        isLocalScope: function () { return false; },
        isCacheless: function () { return false; }
    };
    var quiet = function () {};
    var con   = { error: quiet, log: quiet, warn: quiet, info: quiet, debug: quiet };
    var getResponseProtocol = new Function('local', 'self', PROTOCOL + '\nreturn getResponseProtocol;')(local, self);
    var throwError = new Function('local', 'self', 'hasViews', 'getResponseProtocol', '_mintErrorRef', 'checkPreflightRequest',
        'completeHeaders', 'safeDecodeURI', 'routingLib', '_escapeHtml', 'a11yErrorDocument', 'console',
        LOG + THROW + '\nreturn throwError;')(local, self, function () { return true; }, getResponseProtocol, H.mint,
        function (rq) { return rq; }, function (header) { return header; }, safeDecodeURI, {}, H.escapeHtml, H.page, con);
    try { throwError(x.res, 404, 'Page not found', quiet); }
    catch (e) { x.seen.threw = e.code || String(e); }
    return x.seen;
}

var SuperController = null;

/**
 * The real controller, loaded once, outside the local scope.
 *
 * @inner
 * @returns {function}
 */
function controller() {
    if ( !SuperController ) {
        process.env.NODE_SCOPE_IS_LOCAL = 'false';
        SuperController = require(SRC_CTL);
    }
    return SuperController;
}

/**
 * The controller's error answer (`self.throwError()`) for a URL: a 404, on a page request.
 *
 * @inner
 * @param {string} way
 * @param {string} url
 * @param {boolean} xhr
 * @returns {object} what `exchange()` calls `seen`
 */
function controllerAnswer(way, url, xhr) {
    var x      = exchange(way, url, xhr);
    var inst   = controller().createTestInstance({ req: x.req, res: x.res, next: function () {}, options: {
        rule: 'r', control: 'action', encoding: 'utf-8', isXMLRequest: xhr, isUsingTemplate: true,
        conf: {
            bundle: 'b', encoding: 'utf-8',
            server: { protocol: ( way === 'h2' ) ? 'http/2.0' : 'http/1.1', coreConfiguration: { statusCodes: { 404: 'Not Found' }, mime: PLAIN } },
            content: { routing: {}, templates: { _common: {} } }
        }
    } });
    var logger = require(path.join(FW, 'lib')).logger, logError = logger.error;
    logger.error = function () {};
    try { inst.throwError(x.res, 404, 'Page not found'); }
    catch (e) { x.seen.threw = e.code || String(e); }
    finally { logger.error = logError; }
    return x.seen;
}

/**
 * The arms of one error answer, over one protocol.
 *
 * @inner
 * @param {string} section - the number of the section
 * @param {string} title
 * @param {function(string, string, boolean): object} answer - `serverAnswer` or `controllerAnswer`
 * @param {string} way
 */
function answers(section, title, answer, way) {

    /** Asserts one complete 404. */
    function assert404(seen, what) {
        assert.equal(seen.threw, null, what + ': raised ' + seen.threw);
        assert.equal(seen.status, 404, what);
        assert.equal(seen.ends, 1, what + ': one answer');
        assert.match(seen.body, /404/, what);
        assert.ok(isAccepted(seen.type), what + ': its content type can be sent');
    }

    /** Asserts a 404 that names the type of any other extension that the table does not list. */
    function assertUnlisted(url) {
        var seen = answer(way, url, false);
        assert404(seen, url);
        assert.equal(seen.type, answer(way, '/a/b.foo', false).type, url);
    }

    describe(section + ' - ' + title + ' (#B1322)', function () {

        it(section + '.1 - CONTROL a listed extension names its type', function () {
            var seen = answer(way, '/a/b.html', false);
            assert404(seen, '/a/b.html');
            assert.equal(seen.type, 'text/html; charset=utf-8');
        });

        it(section + '.2 - CONTROL a URL without an extension is an HTML answer', function () {
            var seen = answer(way, '/page', false);
            assert404(seen, '/page');
            assert.equal(seen.type, 'text/html; charset=utf-8');
        });

        it(section + '.3 - CONTROL an ordinary extension that the table does not list is a 404', function () {
            assert404(answer(way, '/a/b.foo', false), '/a/b.foo');
        });

        it(section + '.4 - CONTROL an XHR request gets the JSON answer, whatever the extension', function () {
            var seen = answer(way, '/a/b.count', true);
            assert404(seen, '/a/b.count');
            assert.equal(seen.type, 'application/json; charset=utf-8');
        });

        UNLISTED.forEach(function (arm, i) {
            it(section + '.' + ( i + 5 ) + ' - not listed: ' + arm[0], function () { assertUnlisted(arm[1]); });
        });

        it(section + '.' + ( UNLISTED.length + 5 ) + ' - not listed: every name that a plain object answers to', function () {
            NAMES.forEach(function (name) { assertUnlisted('/a/b.' + name); });
        });
    });
}


// ─── 01 — the instrument ─────────────────────────────────────────────────────
describe('01 - the instrument (#B1322)', function () {

    it('01.1 - CONTROL the header check refuses a value that holds a line break, and accepts an ordinary one', function () {
        assert.equal(isAccepted('a\nb'), false);
        assert.equal(isAccepted('text/html; charset=utf-8'), true);
        assert.throws(function () { checkHeaders({ 'content-type': 'a\nb' }); }, { code: 'ERR_INVALID_CHAR' });
    });

    it('01.2 - CONTROL gina\'s own helpers are there, and the table lists none of the names', function () {
        ['count', 'functionCount'].forEach(function (name) {
            assert.ok(NAMES.indexOf(name) > -1, name + ' is installed');
            assert.equal(isAccepted(( {} )[name] + '; charset=utf-8'), false, name + ': not a type that a header takes');
        });
        assert.ok(NAMES.length >= 9, 'names: ' + NAMES.join(', '));
        assert.deepEqual(NAMES.filter(function (n) { return Object.prototype.hasOwnProperty.call(PLAIN, n); }), []);
    });

    it('01.3 - CONTROL the table of sections 03 to 07 is a plain object', function () {
        assert.equal(Object.getPrototypeOf(PLAIN), Object.prototype);
        assert.equal(PLAIN.png, 'image/png');
        assert.equal(typeof(PLAIN.foo), 'undefined');
    });

    it('01.4 - CONTROL the regions are the ones that ship', function () {
        assert.ok(LOADER.indexOf("'/mime.types'") > -1 && LOADER.indexOf("'/content.encoding'") > -1, 'the loader');
        assert.ok(DECISION.indexOf('staticProps.isStaticFilename = true') > -1, 'the static decision');
        assert.ok(THROW.indexOf('safeDecodeURI(_req.url)') > -1 && /\n    \}$/.test(THROW), 'the server\'s throwError');
    });
});


// ─── 02 — the loader ─────────────────────────────────────────────────────────
describe('02 - the loader gives tables that hold their own entries only (#B1322)', function () {
    var TABLES = { statusCodes: 'status.codes', mime: 'mime.types', encoding: 'content.encoding' };

    it('02.1 - CONTROL each table holds the entries of its file, in their order, and the locales are handed on', function () {
        Object.keys(TABLES).forEach(function (t) {
            var file = requireJSON(path.join(FW, 'core', TABLES[t]));
            delete file['_comment'];
            assert.ok(Object.keys(file).length > 0, t);
            assert.equal(JSON.stringify(Object.entries(CORE[t])), JSON.stringify(Object.entries(file)), t);
        });
        assert.equal(CORE.locales, LOCALES);
    });

    it('02.2 - CONTROL a listed key reads as before, in each table', function () {
        assert.equal(CORE.mime.png, 'image/png');
        assert.equal(CORE.statusCodes['404'], 'Not Found');
        assert.equal(CORE.statusCodes[404], 'Not Found');
        assert.equal(CORE.encoding.gzip, '.gz');
    });

    it('02.3 - no table has a prototype', function () {
        Object.keys(TABLES).forEach(function (t) { assert.equal(Object.getPrototypeOf(CORE[t]), null, t); });
    });

    it('02.4 - a name that a table does not list is not found in it', function () {
        Object.keys(TABLES).forEach(function (t) {
            assert.deepEqual(NAMES.filter(function (n) { return typeof(CORE[t][n]) != 'undefined'; }), [], t);
        });
    });
});


// ─── 03 — the static decision ────────────────────────────────────────────────
describe('03 - the static decision takes a listed extension only (#B1322)', function () {

    /** The decision for one URL, on the plain table. */
    function isFile(url) {
        return decide({ url: url }, { appName: 'b', env: 'prod', conf: { b: { prod: { server: { coreConfiguration: { mime: PLAIN } } } } } }, { isStaticFilename: false });
    }

    it('03.1 - CONTROL a listed extension is a file', function () {
        ['/robots.txt', '/img/b.png', '/a/b.html'].forEach(function (url) { assert.equal(isFile(url), true, url); });
    });

    it('03.2 - CONTROL an ordinary extension that is not listed, a folder and a page are not', function () {
        ['/a/b.foo', '/a/b/', '/', '/page'].forEach(function (url) { assert.equal(isFile(url), false, url); });
    });

    it('03.3 - CONTROL an e-mail address is not a file, an image whose name holds an `@` is', function () {
        assert.equal(isFile('/john@example.com'), false);
        assert.equal(isFile('/john@example.png'), true);
    });

    it('03.4 - CONTROL an extension that does not end the URL as it is written is not read', function () {
        ['/x.count/y', '/a%2Ecount'].forEach(function (url) { assert.equal(isFile(url), false, url); });
    });

    it('03.5 - a name that the table does not list is not a file', function () {
        assert.deepEqual(NAMES.filter(function (n) { return isFile('/a/b.' + n); }), []);
    });
});


// ─── 04 to 07 — the error answers ────────────────────────────────────────────
answers('04', 'the server\'s error answer, HTTP/1.1',     serverAnswer,     'h1');
answers('05', 'the server\'s error answer, HTTP/2',       serverAnswer,     'h2');
answers('06', 'the controller\'s error answer, HTTP/1.1', controllerAnswer, 'h1');
answers('07', 'the controller\'s error answer, HTTP/2',   controllerAnswer, 'h2');


// ─── 08 — downloadFromLocal() ────────────────────────────────────────────────
describe('08 - downloadFromLocal() sends a stored file of a listed type only (#B1322)', function () {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1322-'));

    after(function () { fs.rmSync(dir, { recursive: true, force: true }); });

    /**
     * Stores a file, asks for it, and gives what was answered.
     *
     * @inner
     * @param {string} name - the name of the stored file
     * @returns {Promise<{status: (number|string), type: *, body: string, message: string}>} `status` is 200
     *   for a file that was sent, the code given to `throwError()`, or the error that was raised
     */
    function download(name) {
        return new Promise(function (resolve) {
            var file = path.join(dir, name), headers = {}, chunks = [], timer = null;

            function done(status, message) {
                clearTimeout(timer);
                resolve({ status: status, type: headers['content-type'], body: Buffer.concat(chunks).toString(), message: message || '' });
            }

            fs.writeFileSync(file, 'stored bytes');
            var res = new Writable({ write: function (chunk, enc, cb) { chunks.push(chunk); cb(); } });
            res.setHeader = function (k, v) { http.validateHeaderValue(k, v); headers[k] = v; };
            res.on('finish', function () { done(200); });

            var inst = controller().createTestInstance({
                req: { url: '/x', method: 'GET', routing: { rule: 'r' }, params: {}, get: {}, post: {}, headers: {} },
                res: res,
                options: { rule: 'r', conf: { bundle: 'b', encoding: 'utf-8', content: { routing: { r: {} } }, server: { coreConfiguration: CORE } } }
            });
            inst.throwError = function (r, code, err) { done(code, err && err.message); };
            timer = setTimeout(function () { done('no answer'); }, 5000);
            try { inst.downloadFromLocal(file); } catch (e) { done(e.code || String(e)); }
        });
    }

    /** Asserts the answer that a stored file of an unlisted type has always had. */
    function assertNotSupported(got, name) {
        assert.equal(got.status, 500, name);
        assert.match(got.message, /Extension not supported/, name);
        assert.equal(typeof(got.type), 'undefined', name + ': no content type was set');
        assert.equal(got.body, '', name + ': nothing was sent');
    }

    it('08.1 - CONTROL a stored `.pdf` is sent with its type', async function () {
        var got = await download('report.pdf');
        assert.deepEqual(got, { status: 200, type: 'application/pdf', body: 'stored bytes', message: '' });
    });

    it('08.2 - CONTROL a stored `.png` is sent with its type', async function () {
        var got = await download('logo.png');
        assert.deepEqual(got, { status: 200, type: 'image/png', body: 'stored bytes', message: '' });
    });

    it('08.3 - CONTROL an ordinary extension that the table does not list is « Extension not supported »', async function () {
        assertNotSupported(await download('notes.foo'), 'notes.foo');
    });

    it('08.4 - another extension that it does not list gets the same answer', async function () {
        assertNotSupported(await download('notes.count'), 'notes.count');
    });

    it('08.5 - a stored file whose name has no dot, read as an extension, gets it too', async function () {
        assertNotSupported(await download('constructor'), 'constructor');
    });

    it('08.6 - every name that a plain object answers to gets it', async function () {
        for (var i = 0; i < NAMES.length; i++) {
            assertNotSupported(await download('notes.' + NAMES[i]), 'notes.' + NAMES[i]);
        }
    });
});
