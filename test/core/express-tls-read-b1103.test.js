/**
 * #B1103 — the express engine reads the TLS key and certificate only for an
 * https scheme.
 *
 * Before the fix, `ServerEngineClass` in `core/server.express.js` read
 * `options.credentials.privateKey` and `options.credentials.certificate` with
 * `fs.readFileSync` before looking at the scheme. Only its two https branches
 * (HTTP/2 `http2.createSecureServer`, HTTP/1.x `https.createServer`) use them,
 * and gina generates no certificate, so a bundle serving plain http on the
 * express engine, with no certificate on disk, exited at boot with ENOENT on
 * the private key. The isaac engine already reads them under
 * `/https/.test(options.scheme)`; the express engine now does the same, and
 * when they cannot be read it logs isaac's error (« You are trying to start a
 * secured server (https) without sufficient credentials », which the
 * troubleshooting guide quotes) with the read error and exits 1, where it
 * used to print a bare ENOENT.
 *
 * Express is consumer-provided (never a dependency), so this suite cannot
 * construct the engine (see express-engine-compat.test.js): it pins the
 * source, and a live boot of an express bundle with no certificate (http
 * boots, https still exits) is the acceptance check, run per fix and recorded
 * in the ledger entry.
 */

var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');

var ginaRoot = path.resolve(__dirname, '../..');
var version = require(ginaRoot + '/package.json').version;
var strip = require('../strip-comments');
var FW = path.join(ginaRoot, 'framework', 'v' + version);

var ADAPTER = fs.readFileSync(path.join(FW, 'core', 'server.express.js'), 'utf8');
var ISAAC = fs.readFileSync(path.join(FW, 'core', 'server.isaac.js'), 'utf8');
var ADAPTER_ST = strip.all(ADAPTER);
var ISAAC_ST = strip.all(ISAAC);

var GATE = 'if ( /https/.test(options.scheme) ) {';
var WORDING = 'You are trying to start a secured server (https) without sufficient credentials: check your `server settings`';

/**
 * Returns the source text of the https gate that holds `needle`, or null.
 *
 * @inner
 * @param {string} src - Comment-stripped source.
 * @param {string} needle - A literal expected inside the gate.
 * @returns {?string}
 */
function gateHolding(src, needle) {
    var at = src.indexOf(needle);
    var span = gateSpans(src, GATE).filter(function (sp) { return sp[1] !== -1 && at > sp[0] && at < sp[1]; })[0];
    return span ? src.slice(span[0], span[1]) : null;
}

/**
 * Returns the [start, end) spans of every block opened by `gate` in `src`:
 * from the gate's own `{` to its matching `}`.
 *
 * @inner
 * @param {string} src - Comment-stripped source.
 * @param {string} gate - The literal gate text, ending with its `{`.
 * @returns {Array<Array<number>>} The spans, in source order.
 */
function gateSpans(src, gate) {
    var spans = [];
    var at = src.indexOf(gate);
    while ( at !== -1 ) {
        var open = at + gate.length - 1;
        var depth = 0, end = -1;
        for ( var i = open; i < src.length; i++ ) {
            if ( src[i] === '{' ) { depth++; }
            else if ( src[i] === '}' ) {
                depth--;
                if ( depth === 0 ) { end = i + 1; break; }
            }
        }
        spans.push([open, end]);
        at = src.indexOf(gate, at + gate.length);
    }
    return spans;
}

/**
 * Returns the index of every occurrence of `needle` in `src`.
 *
 * @inner
 * @param {string} src - The text searched.
 * @param {string} needle - The literal searched for.
 * @returns {Array<number>} The indexes, in source order.
 */
function indexesOf(src, needle) {
    var out = [];
    var at = src.indexOf(needle);
    while ( at !== -1 ) {
        out.push(at);
        at = src.indexOf(needle, at + needle.length);
    }
    return out;
}

/**
 * True when `index` falls inside one of `spans`.
 *
 * @inner
 * @param {Array<Array<number>>} spans - [start, end) spans from gateSpans().
 * @param {number} index - A source index.
 * @returns {boolean}
 */
function insideAny(spans, index) {
    return spans.some(function (span) {
        return span[1] !== -1 && index > span[0] && index < span[1];
    });
}


describe('01 - the pins read the real source', function () {

    it('the raw and the comment-stripped adapter both hold the two credential reads', function () {
        assert.ok(ADAPTER.indexOf('readFileSync(options.credentials.privateKey)') !== -1, 'raw source: privateKey read');
        assert.ok(ADAPTER.indexOf('readFileSync(options.credentials.certificate)') !== -1, 'raw source: certificate read');
        assert.equal(indexesOf(ADAPTER_ST, 'readFileSync(options.credentials.privateKey)').length, 1,
            'stripped source: exactly one live privateKey read');
        assert.equal(indexesOf(ADAPTER_ST, 'readFileSync(options.credentials.certificate)').length, 1,
            'stripped source: exactly one live certificate read');
    });

    it('the gate finder tells a gated read from an ungated one (its own controls)', function () {
        var gated = 'function f(options) {\n    ' + GATE + '\n        x = read(options.credentials.privateKey);\n    }\n}\n';
        var ungated = 'function f(options) {\n    x = read(options.credentials.privateKey);\n    ' + GATE + '\n        y = 1;\n    }\n}\n';
        var needle = 'read(options.credentials.privateKey)';
        assert.equal(insideAny(gateSpans(gated, GATE), gated.indexOf(needle)), true, 'a read inside the gate reads as inside');
        assert.equal(insideAny(gateSpans(ungated, GATE), ungated.indexOf(needle)), false, 'a read before the gate reads as outside');
        assert.equal(gateSpans('no gate here', GATE).length, 0, 'no gate, no span');
    });
});


describe('02 - the express engine reads key and cert only under the https gate (#B1103)', function () {

    it('the adapter has the https gate', function () {
        assert.ok(gateSpans(ADAPTER_ST, GATE).length >= 1,
            'expected `' + GATE + '` in core/server.express.js');
    });

    it('every live read of options.credentials sits inside the https gate', function () {
        var spans = gateSpans(ADAPTER_ST, GATE);
        var reads = indexesOf(ADAPTER_ST, 'readFileSync(options.credentials.');
        assert.equal(reads.length, 2, 'expected exactly two live credential reads (key and cert), found ' + reads.length);
        reads.forEach(function (index) {
            assert.ok(insideAny(spans, index),
                'a credential read at offset ' + index + ' lies outside the https gate: a plain-http bundle with no certificate would exit at boot');
        });
    });

    it('a failed read under https logs the same error as isaac and exits 1', function () {
        var body = gateHolding(ADAPTER_ST, 'readFileSync(options.credentials.privateKey)');
        assert.ok(body, 'expected the privateKey read inside an https gate');
        assert.match(body, /\}\s*catch\s*\(err\)\s*\{/, 'the reads sit in a try whose catch handles the failure');
        assert.ok(body.indexOf(WORDING) !== -1, 'the catch logs the wording the troubleshooting guide quotes');
        assert.ok(body.indexOf('+ err.stack') !== -1, 'the message carries the read error (the ENOENT naming the file)');
        assert.ok(body.indexOf('process.exit(1)') !== -1, 'the catch stops the process with exit code 1');
    });

    it('the https branches still receive the credentials', function () {
        assert.ok(ADAPTER_ST.indexOf('http2.createSecureServer(this.credentials, this)') !== -1,
            'HTTP/2 over https still builds its server from the credentials');
        assert.ok(ADAPTER_ST.indexOf('https.createServer(this.credentials, this)') !== -1,
            'HTTP/1.x over https still builds its server from the credentials');
    });
});


describe('03 - control: the isaac engine has the same gate', function () {

    it('isaac reads key and cert inside its https gate (the finder fires on a known-gated source)', function () {
        var spans = gateSpans(ISAAC_ST, GATE);
        assert.ok(spans.length >= 1, 'expected the https gate in core/server.isaac.js');
        ['readSync(options.credentials.privateKey)', 'readSync(options.credentials.certificate)'].forEach(function (needle) {
            var reads = indexesOf(ISAAC_ST, needle);
            assert.ok(reads.length >= 1, 'isaac holds ' + needle);
            reads.forEach(function (index) {
                assert.ok(insideAny(spans, index), 'isaac: ' + needle + ' inside the gate');
            });
        });
    });

    it('isaac logs the same wording and exits 1 inside that gate (the wording pin fires on a known source)', function () {
        var body = gateHolding(ISAAC_ST, 'readSync(options.credentials.privateKey)');
        assert.ok(body, 'expected the isaac privateKey read inside an https gate');
        assert.ok(body.indexOf(WORDING) !== -1, 'isaac logs the wording');
        assert.ok(body.indexOf('process.exit(1)') !== -1, 'isaac exits 1');
    });
});
