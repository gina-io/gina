/**
 * #B1206 — the Couchbase v4 connector connects through the SDK's promise, not its callback form.
 *
 * The defect. `connector.v4.js` called `couchbase.connect(url, options, onBucketOpened)`. From SDK 4.8.0
 * on, a Node-style callback prints a deprecation warning (code `CBJS_DEP_CALLBACK`, once per process),
 * and the next major removes that form. Reproduced on a real Couchbase 8.0.2 with SDK 4.8.1: the
 * warning's stack named `connector.v4.js` at the `connect()` call; SDK 4.4.4 printed nothing.
 *
 * The fix hands the same `onBucketOpened` to the SDK's promise, attached before the `await`, so the
 * order stays the one of the callback form: `onBucketOpened` first, then the `await` settles. The
 * failure path, where both run, is driven by `couchbase-boot-deadline.test.js`.
 *
 * What each arm exists for:
 *   §01 the call     — the SDK is reached with two arguments, the boot settles once with an
 *                      instance, and the stub, which warns on a callback as SDK 4.8 does, prints nothing.
 *   §02 control      — the same stub, given a callback, does warn: the capture can read the warning.
 *   §03 source pin   — no `couchbase.connect(` call of the file passes a callback (comments stripped;
 *                      the raw source must still hold `onBucketOpened`, so a broken strip cannot pass).
 *
 * `B1206_CONNECTOR_FILE` (optional) points §01 and §03 at another copy of the file, put in the same
 * folder so its relative requires resolve: with the previous code both go red.
 */
'use strict';

var path   = require('path');
var fs     = require('fs');
var os     = require('os');
var { describe, it, after } = require('node:test');
var assert = require('node:assert/strict');

var FW   = path.resolve(require('../fw'));
var REPO = path.resolve(__dirname, '../..');
var FILE = process.env.B1206_CONNECTOR_FILE || path.join(FW, 'core/connectors/couchbase/lib/connector.v4.js');

// ─── globals bootstrap (mirrors test/core/couchbase-boot-deadline.test.js) ───
process.env.NODE_PATH = (process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '') + FW;
require('module').Module._initPaths();
require(FW + '/helpers');
setPath('gina', { core: path.join(FW, 'core') });

var TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1206-'));
fs.mkdirSync(path.join(TMP, 'node_modules/couchbase'), { recursive: true });
fs.writeFileSync(
    path.join(TMP, 'node_modules/couchbase/index.js'),
    "module.exports = {\n" +
    "    QueryScanConsistency: { NotBounded: 'not_bounded', RequestPlus: 'request_plus' },\n" +
    "    Cluster: function Cluster(url) { this.url = url; },\n" +
    "    connect: function connect() { return global.__B1206_CONNECT__.apply(null, arguments); }\n" +
    "};\n"
);
setPath('project', TMP);
setPath('bundle',  path.join(TMP, 'bundle'));

var quietConsole = {
    log: function() {}, info: function() {}, debug: function() {},
    warn: function() {}, error: function() {}, emerg: function() {}
};
var ginaExports = {
    lib: {
        logger: quietConsole, helpers: {}, inherits: require(FW + '/lib/inherits/src/main.js'),
        merge: require(FW + '/lib/merge/src/main.js'), Model: require(FW + '/lib/model')
    },
    onError: function() {}
};
[ require.resolve(path.join(FW, 'core/gna')), require.resolve(REPO) ].forEach(function(id) {
    require.cache[id] = { id: id, filename: id, loaded: true, exports: ginaExports };
});

var BUNDLE = 'b1206bundle';
var ENV    = 'dev';
setContext('__mock__', { config: function() { return { bundle: BUNDLE }; } });
setContext('bundle', BUNDLE);
setContext('env', ENV);
setContext('gina', {
    config: {
        envConf: (function() {
            var e = {}; e[BUNDLE] = {};
            e[BUNDLE][ENV] = { modelsPath: path.join(TMP, 'no/such/models') };
            return e;
        })()
    }
});

var commentStrip = require('../strip-comments');

/** Every process warning, as SDK 4.8 emits its deprecation. */
var warnings = [];
process.on('warning', function(w) { warnings.push(w); });

/**
 * A stand-in SDK `connect` that records how many arguments it got and, like SDK 4.8,
 * warns when the last one is a callback; it answers on both channels, as the SDK does.
 * @param {number[]} calls - receives `arguments.length` of each call
 * @returns {function} the stand-in
 */
function sdkConnect(calls) {
    return function(url, opts, cb) {
        calls.push(arguments.length);
        var conn = {
            bucket: function() { return { name: 'b', defaultCollection: function() { return {}; } }; },
            query: function() {}, close: function() {}
        };
        if (typeof cb == 'function') {
            process.emitWarning('Node-style callbacks are deprecated and will be removed in the next major version.', { type: 'DeprecationWarning', code: 'CBJS_DEP_CALLBACK' });
            queueMicrotask(function() { cb(null, conn); });
        }
        return Promise.resolve(conn);
    };
}

/** Let the awaited promise, the queued microtasks and the warning's nextTick run. */
async function flush() {
    for (var i = 0; i < 6; i++) await Promise.resolve();
    await new Promise(function(r) { setImmediate(r); });
}

function depWarnings() {
    return warnings.filter(function(w) { return w.code === 'CBJS_DEP_CALLBACK'; }).length;
}

after(function() {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
});


describe('01 - #B1206: connect() goes through the SDK promise', function() {

    it('the SDK gets two arguments, the boot settles once with an instance, and no deprecation is printed', async function(t) {
        t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
        try {
            var calls = [], once = [];
            warnings.length = 0;
            global.__B1206_CONNECT__ = sdkConnect(calls);
            var Connector = require(FILE);
            var c = new Connector({ connector: 'couchbase', database: 'b1206', protocol: 'couchbase://', host: '127.0.0.1', username: 'u', password: 'p', readyTimeout: 250 });
            c.onReady(function(err, inst) { once.push({ err: err, inst: inst }); });

            await flush();

            assert.deepEqual(calls, [2], 'connect() is called once, with the URL and the options only');
            assert.equal(once.length, 1, 'the onReady consumer settled exactly once');
            assert.ok(!once[0].err, 'no error: ' + (once[0].err && once[0].err.message));
            assert.ok(once[0].inst, 'an instance was delivered');
            assert.equal(depWarnings(), 0, 'no CBJS_DEP_CALLBACK warning');
            try { clearInterval(c.pingId); } catch (e) {}
        } finally {
            t.mock.timers.reset();
        }
    });
});


describe('02 - control: the capture reads the warning of a callback-form call', function() {

    it('the same stand-in, given a callback, prints CBJS_DEP_CALLBACK', async function() {
        var calls = [], answered = 0;
        warnings.length = 0;
        sdkConnect(calls)('couchbase://127.0.0.1', {}, function() { answered++; });
        await flush();
        assert.deepEqual(calls, [3]);
        assert.equal(answered, 1);
        assert.equal(depWarnings(), 1, 'the warning is captured');
    });
});


describe('03 - source pin: no couchbase.connect( call passes a callback', function() {

    it('every couchbase.connect( call of the file has two arguments', function() {
        var raw = fs.readFileSync(FILE, 'utf8');
        assert.ok(raw.indexOf('function onBucketOpened(') > -1, 'the raw source still holds onBucketOpened (the strip is not vacuous)');
        var src = commentStrip.lines(raw);
        var at = [], i = src.indexOf('couchbase.connect(');
        while (i > -1) { at.push(i); i = src.indexOf('couchbase.connect(', i + 1); }
        assert.ok(at.length >= 1, 'the connect call is found');
        at.forEach(function(p) {
            var call = src.slice(p, src.indexOf(';', p));
            assert.ok(!/function\s*\w*\s*\(/.test(call), 'no callback in: ' + call.slice(0, 160));
        });
    });
});
