'use strict';
/**
 * #B1338 — a multipart request whose content type cannot be read is answered 400.
 *
 *   §01 the parser package's own answers: the content types it takes, and those it refuses
 *   §02 the lines of core/server.js that build the parser: what the request is answered
 *   §03 the same lines: what is logged
 *   §04 the source: the parser is built inside a `try`, and its `catch` answers and returns
 *
 * Arms named CONTROL are green before the change as well, and so is every arm of §01.
 *
 * How: the lines are lifted from core/server.js between two comments, each found once, and run as the body
 * of a function whose parameters are the names they use: the real parser and the real
 * `escapeLogControlChars()`, stand-ins for the rest. What the stand-ins see is recorded in one list, in
 * order. Nothing is booted.
 *
 * Seam: `B1338_FW=<framework dir>` reads another tree's framework (its own parser when it holds one).
 *
 * Run standalone:
 *   node --test test/core/multipart-content-type-b1338.test.js
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var path   = require('path');
var strip  = require('../strip-comments');

var FW         = ( process.env.B1338_FW ) ? path.resolve(process.env.B1338_FW) : require('../fw');
var SRV        = fs.readFileSync(path.join(FW, 'core/server.js'), 'utf8');
var OWN_PARSER = path.join(FW, 'node_modules/@rhinostone/busboy');
var Busboy     = require(( fs.existsSync(path.join(OWN_PARSER, 'package.json')) ) ? OWN_PARSER : '@rhinostone/busboy');

var LINES_FROM  = "// defParamCharset:'utf8' — decode the Content-Disposition `filename=`";
var LINES_TO    = '// #B92-adjacent (2026-07-12) — capture multipart TEXT fields into the';
var BRANCH_FROM = 'if ( request.isMultipart ) {';
var BRANCH_FLAG = "request.isMultipart = /multipart\\/form-data;/.test(request.headers['content-type'] || '');";
var ESCAPE_FROM = '\nfunction escapeLogControlChars(value) {';

var TEXT     = 'Malformed multipart/form-data content type';
var LOG_HEAD = '[ busboy ] [ onContentTypeError ] ';
var LOG_MAX  = 200;
var MAX_SIZE = 2 * 1024 * 1024;

/** The names that the lifted lines take from the function around them. */
var NAMES = ['Busboy', 'request', 'response', 'next', 'maxTextFields', 'maxTextFieldSize', 'maxSize',
    'throwError', 'closeStreamAfterAnswer', 'drainAfterAnswer', 'escapeLogControlChars', 'console'];

/** The content types that the parser takes: [what it is, the header]. */
var READABLE = [
    ['a boundary',                              'multipart/form-data; boundary=x'],
    ['a quoted boundary',                       'multipart/form-data; boundary="x y"'],
    ['a boundary after another parameter',      'multipart/form-data; charset=utf-8; boundary=x'],
    ['a quoted boundary that is empty',         'multipart/form-data; boundary=""']
];

/** The content types that the parser refuses: [what it is, the header, the parser's message]. */
var REFUSED = [
    ['no parameter after the semicolon',        'multipart/form-data;',                     'Malformed content type'],
    ['a boundary without a value sign',         'multipart/form-data; boundary',            'Malformed content type'],
    ['a boundary without a value',              'multipart/form-data; boundary=',           'Malformed content type'],
    ['a quoted boundary left open',             'multipart/form-data; boundary="x',         'Malformed content type'],
    ['text after the boundary',                 'multipart/form-data; boundary=x y',        'Malformed content type'],
    ['another parameter, no boundary',          'multipart/form-data; a=b',                 'Multipart: Boundary not found'],
    ['a charset, no boundary',                  'multipart/form-data; charset=utf-8',       'Multipart: Boundary not found'],
    ['another type that quotes the text',       'text/plain; a="multipart/form-data;"',     'Unsupported content type: text/plain; a="multipart/form-data;"']
];

/**
 * Finds a text that a source must hold exactly once.
 * @inner
 * @private
 * @param   {string} text   - The source.
 * @param   {string} needle - The text to find.
 * @returns {number} Its index.
 * @throws  {AssertionError} When it is absent, or found more than once.
 */
function _mustFind(text, needle) {
    assert.equal(text.split(needle).length - 1, 1, '[instrument] found exactly once in core/server.js: ' + JSON.stringify(needle));
    return text.indexOf(needle);
}

/**
 * The lines that build the parser, as shipped, comments included.
 * @inner
 * @private
 * @returns {string}
 */
function parserLines() {
    var a = _mustFind(SRV, LINES_FROM), b = _mustFind(SRV, LINES_TO);
    assert.ok(b > a, '[instrument] the two comments are in order');
    return SRV.slice(a, b);
}

/**
 * The shipped `escapeLogControlChars()`.
 * @inner
 * @private
 * @returns {Function}
 */
function shippedEscape() {
    var a = _mustFind(SRV, ESCAPE_FROM), b = SRV.indexOf('\n}\n', a);
    assert.ok(b > a, '[instrument] the end of escapeLogControlChars() is located');
    return new Function(SRV.slice(a, b + 3) + 'return escapeLogControlChars;')(); // eslint-disable-line no-new-func
}

/**
 * Runs the shipped lines for one request.
 * @inner
 * @private
 * @param   {string}  contentType - The request's content type.
 * @param   {object}  [opts]
 * @param   {boolean} [opts.shouldKeepAlive=true] - What the response says of its connection; `undefined`, when
 *   the key is given, stands for a response that has no such property.
 * @param   {number}  [opts.maxTextFields=1000]
 * @param   {number}  [opts.maxTextFieldSize=1048576]
 * @returns {{calls: string[], args: object, logs: string[], thrown: ?string, returned: *, parser: *,
 *   request: object, response: object, next: Function, answer: object, handledAtAnswer: *}}
 *   `calls` is the one ordered record; `parser` is set when the lines were run to their end.
 */
function drive(contentType, opts) {
    opts = opts || {};
    var out = {
        calls: [], args: {}, logs: [], thrown: null, returned: undefined, parser: null, handledAtAnswer: undefined,
        answer: { isAnswer: true }, next: function next() { out.calls.push('next'); }
    };
    /** A stand-in that records its name and its arguments, then gives `value` back. */
    function seen(name, value) {
        return function () { out.calls.push(name); out.args[name] = Array.prototype.slice.call(arguments); return value; };
    }

    out.request  = { url: '/upload', method: 'POST', isMultipart: true, headers: { 'content-type': contentType } };
    ['on', 'once', 'pipe', 'pause', 'resume', 'destroy'].forEach(function (m) { out.request[m] = seen('request.' + m, out.request); });
    out.response = { headersSent: false };
    if ( !( 'shouldKeepAlive' in opts ) ) {
        out.response.shouldKeepAlive = true;
    } else if ( typeof(opts.shouldKeepAlive) != 'undefined' ) {
        out.response.shouldKeepAlive = opts.shouldKeepAlive;
    }

    var answerSeen = seen('answer', out.answer);
    var logger = {};
    ['error', 'warn', 'info', 'log', 'debug'].forEach(function (level) {
        logger[level] = function () { out.logs.push(level + ' ' + Array.prototype.slice.call(arguments).join(' ')); };
    });
    var values = {
        Busboy: Busboy, request: out.request, response: out.response, next: out.next, maxSize: MAX_SIZE,
        maxTextFields: opts.maxTextFields || 1000, maxTextFieldSize: opts.maxTextFieldSize || 1024 * 1024,
        throwError: function () { out.handledAtAnswer = out.request.handled; return answerSeen.apply(null, arguments); },
        closeStreamAfterAnswer: seen('close', false), drainAfterAnswer: seen('drain', true),
        escapeLogControlChars: shippedEscape(), console: logger
    };
    var body = "'use strict';\n" + parserLines() + '\nreturn { parser: busboy };';
    var run  = Function.apply(null, NAMES.concat(body)); // eslint-disable-line no-new-func
    try {
        out.returned = run.apply(null, NAMES.map(function (name) { return values[name]; }));
    } catch (e) {
        // a name missing from NAMES would otherwise read like an arm that fails
        assert.notEqual(e.name, 'ReferenceError', '[instrument] the lifted lines use a name that is not given: ' + e.message);
        out.thrown = e.message;
    }
    if ( out.returned && out.returned !== out.answer ) { out.parser = out.returned.parser; }
    return out;
}

/**
 * The one line logged for a refused content type, without its level and its head.
 * @inner
 * @private
 * @param   {string} contentType
 * @returns {string}
 */
function loggedFor(contentType) {
    var out = drive(contentType);
    assert.equal(out.thrown, null, 'no error comes out of the lines');
    assert.equal(out.logs.length, 1, 'one line is logged');
    assert.equal(out.logs[0].indexOf('error ' + LOG_HEAD), 0, 'at the error level, under its own name: ' + out.logs[0]);
    return out.logs[0].slice(( 'error ' + LOG_HEAD ).length);
}

// ─── 01 — the parser package ──────────────────────────────────────────────────
describe('01 - the content types that the parser takes, and those it refuses (#B1338)', function () {
    READABLE.forEach(function (c, i) {
        it('01.' + ( i + 1 ) + ' - taken, ' + c[0] + ': ' + c[1], function () {
            assert.equal(typeof(Busboy({ headers: { 'content-type': c[1] } }).write), 'function');
        });
    });

    REFUSED.forEach(function (c, i) {
        it('01.' + ( READABLE.length + i + 1 ) + ' - refused, ' + c[0] + ': ' + c[1], function () {
            assert.throws(function () { Busboy({ headers: { 'content-type': c[1] } }); }, { name: 'Error', message: c[2] });
        });
    });
});

// ─── 02 — the answer ──────────────────────────────────────────────────────────
describe('02 - a multipart request whose content type cannot be read is answered 400 (#B1338)', function () {

    it('02.1 - CONTROL every content type of this file takes the multipart branch', function () {
        _mustFind(SRV, BRANCH_FLAG);
        READABLE.concat(REFUSED).forEach(function (c) { assert.match(c[1], /multipart\/form-data;/); });
        assert.doesNotMatch('multipart/form-data', /multipart\/form-data;/, 'and a header without the semicolon does not');
    });

    READABLE.forEach(function (c, i) {
        it('02.' + ( i + 2 ) + ' - CONTROL ' + c[0] + ': the parser is built and nothing is answered', function () {
            var out = drive(c[1]);
            assert.equal(out.thrown, null);
            assert.equal(typeof(out.parser && out.parser.write), 'function', 'the lines go on with the parser');
            assert.deepEqual(out.calls, []);
            assert.deepEqual(out.logs, []);
            assert.equal(out.request.handled, undefined);
        });
    });

    it('02.6 - CONTROL the parser is given the file-name charset and the two text-field limits', async function () {
        var parser = drive('multipart/form-data; boundary=x', { maxTextFields: 2, maxTextFieldSize: 4 }).parser;
        var got    = { filename: null, fields: [], isPastLimit: false };
        var part   = function (disposition, value) { return '--x\r\nContent-Disposition: form-data; ' + disposition + '\r\n\r\n' + value + '\r\n'; };
        await new Promise(function (resolve, reject) {
            parser.on('file', function (name, file, info) { got.filename = info.filename; file.resume(); });
            parser.on('field', function (name, value, info) { got.fields.push(name + ( ( info.valueTruncated ) ? ' cut' : '' )); });
            parser.on('fieldsLimit', function () { got.isPastLimit = true; });
            parser.on('error', reject);
            parser.on('close', resolve);
            parser.end(Buffer.from(
                part('name="f"; filename="reçu.txt"', 'ok') + part('name="a"', '123') + part('name="b"', '123456') + part('name="c"', '1') + '--x--\r\n', 'utf8'));
        });
        assert.deepEqual(got, { filename: 'reçu.txt', fields: ['a', 'b cut'], isPastLimit: true });
    });

    REFUSED.forEach(function (c, i) {
        it('02.' + ( i + 7 ) + ' - ' + c[0] + ': ' + c[1], function () {
            var out = drive(c[1]);
            assert.equal(out.thrown, null, 'no error comes out of the lines');
            assert.deepEqual(out.calls, ['answer', 'close'], 'one answer, then the close of its stream, and nothing else');
            assert.equal(out.args.answer[0], out.response);
            assert.equal(out.args.answer[1], 400);
            assert.equal(out.args.answer[2], TEXT);
            assert.equal(out.args.answer[3], out.next);
            assert.equal(out.args.close[0], out.request);
            assert.equal(out.handledAtAnswer, true, 'the request is marked as handled before its answer');
            assert.equal(out.returned, out.answer, 'the lines return what the answer returned: nothing below them runs');
        });
    });

    it('02.15 - the client asked for the close: what it still sends is drained, ahead of the answer', function () {
        var out = drive('multipart/form-data; a=b', { shouldKeepAlive: false });
        assert.equal(out.thrown, null, 'no error comes out of the lines');
        assert.deepEqual(out.calls, ['drain', 'answer', 'close']);
        assert.equal(out.args.drain[0], out.request);
        assert.equal(out.args.drain[1], out.response);
        assert.equal(out.args.drain[2], MAX_SIZE);
        assert.equal(out.returned, out.answer);
    });

    it('02.16 - a response that says nothing of its connection (HTTP/2): nothing is drained', function () {
        var out = drive('multipart/form-data; a=b', { shouldKeepAlive: undefined });
        assert.equal(out.thrown, null, 'no error comes out of the lines');
        assert.deepEqual(out.calls, ['answer', 'close']);
        assert.equal(out.returned, out.answer);
    });
});

// ─── 03 — the log line ────────────────────────────────────────────────────────
describe('03 - the line logged for it (#B1338)', function () {

    it('03.1 - it gives the reason of the parser', function () {
        REFUSED.forEach(function (c) { assert.equal(loggedFor(c[1]), c[2]); });
    });

    it('03.2 - the control characters of a header that the reason quotes are visible', function () {
        assert.equal(loggedFor('text/plain; a="multipart/form-data;\tb\u0085c\u009bd"'),
            'Unsupported content type: text/plain; a="multipart/form-data;\\tb\\u0085c\\u009bd"');
    });

    it('03.3 - a long header is cut: the reason holds at most ' + LOG_MAX + ' characters', function () {
        var header = 'text/plain; a="multipart/form-data;' + 'x'.repeat(4000) + '"';
        assert.equal(loggedFor(header), ( 'Unsupported content type: ' + header ).slice(0, LOG_MAX));
    });

    it('03.4 - the cut counts the characters as they are logged', function () {
        var line = loggedFor('text/plain; a="multipart/form-data;' + '\t'.repeat(150) + '"');
        assert.ok(line.length <= LOG_MAX, line.length + ' characters');
        assert.match(line, /;\\t\\t/, 'the tabs are visible');
        assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]/);
    });
});

// ─── 04 — the source ──────────────────────────────────────────────────────────
describe('04 - the source (#B1338)', function () {

    /** The lifted lines, without comments, each run of spaces made one. */
    function code() { return strip.all(parserLines()).replace(/\s+/g, ' ').trim(); }

    it('04.1 - CONTROL the parser is built at one place, and nothing has read the request before it', function () {
        assert.equal(SRV.split('Busboy({').length - 1, 1);
        assert.equal(code().split('busboy = Busboy({').length - 1, 1);
        var reads  = /request\.(on|once|pipe|resume|read)\(/;
        var from   = _mustFind(SRV, BRANCH_FROM), at = _mustFind(SRV, LINES_FROM);
        assert.ok(at > from, '[instrument] the branch starts above the lines');
        assert.doesNotMatch(strip.all(SRV.slice(from, at)), reads);
        assert.match(strip.all(SRV.slice(at, SRV.indexOf('delete busboy.on;', at))), reads, '[instrument] the same test finds the listeners below');
    });

    it('04.2 - it is built inside a `try`, with the options it had', function () {
        assert.match(code(), /try \{ busboy = Busboy\(\{ headers: request\.headers, defParamCharset: 'utf8', limits: \{ fields: maxTextFields, fieldSize: maxTextFieldSize \} \}\); \} catch \(\w+\) \{/);
    });

    it('04.3 - the `catch` answers, closes the stream, and returns: it is the last thing in the lines', function () {
        assert.match(code(), /\} catch \(\w+\) \{ .*var (\w+) = throwError\(response, 400, 'Malformed multipart\/form-data content type', next\); closeStreamAfterAnswer\(request\); return \1; \}$/);
    });
});
