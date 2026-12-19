/**
 * #B1198 — a very large `readyTimeout` on a Couchbase entry ended the boot at once.
 *
 * The connector gave the value to setTimeout() as it was. Node.js holds a timer's delay in a
 * signed 32-bit number: above 2147483647 ms (24.8 days, and Infinity too) it sets the delay to
 * 1 ms, so the deadline meant to be out of reach was the first thing to fire. The value is now
 * capped there, as `connect-retry.js` caps it for the other connectors.
 *
 * The timers are Node's own (a mocked timer has no such limit, so it could not show the defect).
 * Harness: couchbase-boot-deadline.test.js — a planted SDK whose `connect` never answers, so only
 * the deadline can settle the connector.
 */
'use strict';

var path   = require('path');
var fs     = require('fs');
var os     = require('os');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var FW   = path.resolve(require('../fw'));
var REPO = path.resolve(__dirname, '../..');

process.env.NODE_PATH = (process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '') + FW;
require('module').Module._initPaths();
require(FW + '/helpers');
setPath('gina', { core: path.join(FW, 'core') });

var TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1198-'));
fs.mkdirSync(path.join(TMP, 'node_modules/couchbase'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'node_modules/couchbase/index.js'),
    "module.exports = { QueryScanConsistency: {}, Cluster: function Cluster(url) { this.url = url; },\n" +
    "    connect: function connect() { return new Promise(function () {}); } };\n");
setPath('project', TMP);
setPath('bundle',  path.join(TMP, 'bundle'));

var quiet = { log: function () {}, info: function () {}, debug: function () {}, warn: function () {}, error: function () {}, emerg: function () {} };
var ginaExports = {
    lib: {
        logger: quiet, helpers: {}, inherits: require(FW + '/lib/inherits/src/main.js'),
        merge: require(FW + '/lib/merge/src/main.js'), Model: require(FW + '/lib/model')
    },
    onError: function () {}
};
[ require.resolve(path.join(FW, 'core/gna')), require.resolve(REPO) ].forEach(function (id) {
    require.cache[id] = { id: id, filename: id, loaded: true, exports: ginaExports };
});

var BUNDLE = 'b1198bundle', ENV = 'dev', envConf = {};
envConf[BUNDLE] = {};
envConf[BUNDLE][ENV] = { modelsPath: path.join(TMP, 'no/such/models') };
setContext('__mock__', { config: function () { return { bundle: BUNDLE }; } });
setContext('bundle', BUNDLE);
setContext('env', ENV);
setContext('gina', { config: { envConf: envConf } });

var realSetTimeout = global.setTimeout, delays = [];

before(function () {
    // Node's own timer, recorded; a deadline nobody will wait for must not hold this process
    global.setTimeout = function (fn, ms) {
        var t = realSetTimeout.apply(null, arguments);
        if (ms > 1000) { delays.push(ms); t.unref(); }
        return t;
    };
    process.removeAllListeners('warning'); // TimeoutOverflowWarning, on a tree without the cap
});
after(function () {
    global.setTimeout = realSetTimeout;
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* gone */ }
});

/** Boots a connector whose server never answers, and returns what it reported within 60 ms. */
async function boot(version, readyTimeout) {
    var Connector = require(path.join(FW, 'core/connectors/couchbase/lib/connector.' + version + '.js'));
    var settled = [];
    delays = [];
    var c = new Connector({
        connector: 'couchbase', database: 'db_' + version + '_' + String(readyTimeout), protocol: 'couchbase://',
        host: '127.0.0.1', username: 'u', password: 'p', readyTimeout: readyTimeout
    });
    c.onReady(function (err) { settled.push(err); });
    await new Promise(function (r) { realSetTimeout(r, 60); });
    return settled;
}

describe('#B1198 — a `readyTimeout` above what a timer can hold', function () {
    ['v3', 'v4'].forEach(function (version) {
        [2147483648, Infinity].forEach(function (value) {
            it(version + ': ' + value + ' does not end the boot at once', async function () {
                var settled = await boot(version, value);
                assert.deepEqual(settled.map(function (e) { return e && e.message.split('\n')[0]; }), [], 'nothing is reported');
                assert.deepEqual(delays, [2147483647], 'the deadline is armed at the longest delay a timer holds');
            });
        });

        it(version + ': CONTROL, the longest delay is kept as given', async function () {
            assert.deepEqual(await boot(version, 2147483647), []);
            assert.deepEqual(delays, [2147483647]);
        });

        it(version + ': CONTROL, a short one still ends the boot with an error', async function () {
            var settled = await boot(version, 20);
            assert.equal(settled.length, 1);
            assert.match(settled[0].message, /did not become ready within 0\.02s/);
        });
    });
});
