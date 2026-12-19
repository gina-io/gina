/**
 * #B532 — `bundle:start` reads a starting bundle that logs JSON.
 *
 * The framework daemon watches the bundle's stdout for text: an emerg header, the two lines that
 * say the bundle has mounted and started, its URL. With GINA_LOG_FORMAT=json each entry is one
 * object that holds its message twice. `createStartTextReader()` gives the watchdog those lines
 * in the logger's text form; these are its arms, with the watchdog's own expressions.
 */
'use strict';

var path = require('path');
var fs   = require('fs');
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');

var FW        = path.resolve(require('../fw'));
var bootLines = require(FW + '/lib/cmd/bundle/inc/boot-lines');

// the watchdog's expressions, as start.js writes them
var EMERG = /(\[|\[\s+)emerg/, FLAGS = /(api@shop mounted !|Bundle started !)/g, URL_LINE = /This way please -> .*/gmi;

function json(level, message) {
    return JSON.stringify({ ts: '2026-12-20T00:10:00.000Z', level: level, bundle: 'api@shop', message: message, group: 'api@shop', msg: message }) + '\n';
}
function read(chunks) {
    var reader = bootLines.createStartTextReader();
    return chunks.map(function (c) { return reader.push(c); });
}

describe('01 - a JSON entry comes back in the logger\'s text form', function () {
    it('an emerg has the header the watchdog looks for', function () {
        var raw = json('emerg', 'no model'), text = read([raw])[0];
        assert.doesNotMatch(raw, EMERG, 'CONTROL: the JSON line does not match');
        assert.match(text, EMERG);
        assert.equal(text, '[2026-12-20T00:10:00.000Z] [emerg  ][api@shop] no model\n');
    });

    it('each start line counts once, not once per copy of its message', function () {
        var raw = json('notice', 'api@shop mounted !');
        assert.equal(raw.match(FLAGS).length, 2, 'CONTROL: the JSON line holds it twice');
        assert.equal(read([raw])[0].match(FLAGS).length, 1);
    });

    it('the URL ends where the message ends', function () {
        var text = read([json('info', 'This way please -> http://localhost:3100')])[0];
        assert.deepEqual(text.match(URL_LINE), ['This way please -> http://localhost:3100']);
    });
});

describe('02 - chunks', function () {
    it('a JSON line cut in two is held until its end', function () {
        var raw = json('emerg', 'no model');
        for (var cut = 1; cut < raw.length; ++cut) {
            var out = read([raw.slice(0, cut), raw.slice(cut)]);
            assert.equal(out[0], '', 'cut at ' + cut);
            assert.match(out[1], EMERG, 'cut at ' + cut);
        }
    });

    it('several entries in one chunk, with a raw line between them', function () {
        assert.equal(read([json('info', 'one') + 'raw line\n' + json('info', 'two')])[0],
            '[2026-12-20T00:10:00.000Z] [info   ][api@shop] one\nraw line\n[2026-12-20T00:10:00.000Z] [info   ][api@shop] two\n');
    });

    it('an unfinished line is not held without bound', function () {
        var reader = bootLines.createStartTextReader(), long = '{' + 'x'.repeat(70 * 1024);
        assert.equal(reader.push(long), long);
        assert.equal(reader.push('y\n'), 'y\n');
    });
});

describe('03 - text output passes through unchanged, and at once', function () {
    [
        '\x1b[33m[2026 Dec 20 00:10:00] [warn   ][api@shop] careful \x1b[39m\n',
        'Listening on port', // no newline: not held
        '{ not JSON }\n',
        '{"a":1}\n',         // JSON, not a log entry
        '\n',
        'a\r\nb\r\n'
    ].forEach(function (chunk) {
        it(JSON.stringify(chunk), function () { assert.deepEqual(read([chunk]), [chunk]); });
    });

    it('nothing in, nothing out', function () { assert.deepEqual(read([null, undefined, '']), ['', '', '']); });
});

describe('04 - start.js reads through it before its checks', function () {
    it('after the boot-line filter, which takes the raw lines, and before the emerg check', function () {
        var src = fs.readFileSync(FW + '/lib/cmd/bundle/start.js', 'utf8');
        var at = ['bootLineFilter.push(data)', 'data = startText.push(data);', 'emerg/.test(data)', 'data.match(checkCaseRe)'].map(function (s) { return src.indexOf(s); });
        assert.ok(at.every(function (i) { return i > -1; }), JSON.stringify(at));
        assert.deepEqual(at.slice().sort(function (a, b) { return a - b; }), at);
    });
});
