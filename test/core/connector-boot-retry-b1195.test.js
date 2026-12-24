/**
 * #B1195 — a database that is not up yet when a bundle boots.
 *
 * The MySQL, PostgreSQL and ScyllaDB connectors dialled their server once, and
 * lib/model.js answers any connector error with process.exit(1): a bundle started
 * a few seconds before its database was gone by the time the database answered.
 * The model layer now dials again until the server answers or the entry's
 * `readyTimeout` is spent (core/connectors/connect-retry.js). A failure no retry can
 * fix still ends the boot at the first attempt. The MongoDB driver already retries on
 * its own, so MongoDB gets the deadline and no retry.
 *
 * Harness: the REAL model layer (core/model) and the REAL connectors, as lib/model.js
 * runs them at boot, over fake drivers in a temp project's node_modules. The bootstrap
 * is model-entry-dir-b901.test.js's. Each arm has a database of its own, and the fake
 * drivers read that arm's script from `SCRIPTS[<database>]`: one step per dial, the
 * last step repeating.
 *
 *   §00 controls: a first answer is enough; the fake drivers count their dials
 *   §01 a server that answers at the second dial                        [red pre-fix]
 *   §02 a server that never comes up: the deadline, the last error      [red pre-fix]
 *   §03 a dial that is never answered is bounded by the deadline        [red pre-fix]
 *   §04 permanent failures: one dial (control), the driver's error kept [red pre-fix]
 *   §05 an answer that comes after the deadline                         [red pre-fix]
 *   §06 a refused dial whose error has no message                       [red pre-fix]
 *   §07 connect-retry.js on its own: the pauses, the default budget, which errors are
 *       dialled again, callbacks that throw, are missing or come twice  [red pre-fix]
 *   §08 source pins: the one call site, the four `cause`s               [red pre-fix]
 *
 * Run: node --test test/core/connector-boot-retry-b1195.test.js
 */
'use strict';

// Before anything loads: no cache-busting re-requires, and no MQ dial from the logger.
process.env.NODE_ENV_IS_DEV = 'false';
process.env.GINA_LOG_STDOUT = 'true';

var path   = require('path');
var fs     = require('fs');
var os     = require('os');
var { describe, it, before, after, mock } = require('node:test');
var assert = require('node:assert/strict');

var FW    = path.resolve(require('../fw'));
var REPO  = path.resolve(__dirname, '../..');
var RETRY = path.join(FW, 'core/connectors/connect-retry.js');

// ─── globals bootstrap ───────────────────────────────────────────────────────
process.env.NODE_PATH = (process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '') + FW;
require('module').Module._initPaths();
require(FW + '/helpers');
setPath('gina', { core: path.join(FW, 'core') });
if (typeof GINA_FRAMEWORK_DIR == 'undefined') {
    global.GINA_FRAMEWORK_DIR = FW;
}

// ─── gina package + core/config stubs ────────────────────────────────────────
var warnings = [];
var logger = {
    log: function() {}, info: function() {}, debug: function() {}, error: function() {}, emerg: function() {},
    warn: function() { warnings.push(Array.prototype.join.call(arguments, ' ')); }
};
var ginaExports = {
    lib: {
        logger         : logger,
        helpers        : {},
        inherits       : require(FW + '/lib/inherits/src/main.js'),
        merge          : require(FW + '/lib/merge/src/main.js'),
        math           : {},
        connectorError : require(FW + '/lib/connector-error'),
        Config         : function Config() {},
        Model          : require(FW + '/lib/model')
    },
    onError: function() {}
};
[ require.resolve(path.join(FW, 'core/gna')), require.resolve(REPO) ].forEach(function(id) {
    require.cache[id] = { id: id, filename: id, loaded: true, exports: ginaExports };
});
var configId = require.resolve(path.join(FW, 'core/config'));
require.cache[configId] = {
    id: configId, filename: configId, loaded: true,
    exports: function Config() {
        this.getInstance = function() { throw new Error('#B1195 harness: the conf is passed to Model, getInstance must not run'); };
    }
};

var Model = require(path.join(FW, 'core/model'));
var TMP   = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1195-'));

// ─── fake drivers ────────────────────────────────────────────────────────────

/** The password every arm uses, so one search proves that no log line or error carries it. */
var PASSWORD = 'b1195-s3cret';

/**
 * Per-database scripts. A step is `'ok'`, `'silent'` (never answers), an Error (the dial
 * fails with it) or `{ after: <ms> }` (answers that late).
 *
 * @type {Object.<string, {steps: Array, dials: number, released: number}>}
 */
var SCRIPTS = global.__b1195 = {};

/**
 * Plays the next step of a database's script.
 *
 * @inner
 * @param {string}   db - the arm's database
 * @param {function} cb - `cb(err)`
 * @returns {void}
 */
global.__b1195dial = function(db, cb) {
    var s    = SCRIPTS[db];
    var step = s.steps[ Math.min(s.dials, s.steps.length - 1) ];
    s.dials++;
    if (step === 'silent') return;
    if (step && step.after) return void setTimeout(cb, step.after, null);
    setImmediate(cb, step === 'ok' ? null : step);
};

var DRIVERS = {
    'mysql2': 'exports.createPool = function(c) { return {\n'
        + '  on: function() {},\n'
        + '  getConnection: function(cb) { __b1195dial(c.database, function(err) {\n'
        + '    if (err) return cb(err);\n'
        + '    cb(null, { release: function() { __b1195[c.database].released++; } });\n'
        + '  }); } }; };',
    'pg': 'exports.Pool = function(c) {\n'
        + '  this.on = function() {};\n'
        + '  this.query = function(sql, cb) { __b1195dial(c.database, function(err) { cb(err || null, { rows: [] }); }); };\n'
        + '};',
    'cassandra-driver': 'exports.auth = { PlainTextAuthProvider: function() {} };\n'
        + 'exports.Client = function(c) {\n'
        + '  this.on = function() {};\n'
        + '  this.connect = function() { return new Promise(function(ok, ko) { __b1195dial(c.keyspace, function(err) { err ? ko(err) : ok(); }); }); };\n'
        + '};',
    'mongodb': 'exports.MongoClient = function(uri) {\n'
        + '  var db = uri.split("/").pop();\n'
        + '  this.db = function() { return {}; };\n'
        + '  this.connect = function() { return new Promise(function(ok, ko) { __b1195dial(db, function(err) { err ? ko(err) : ok(); }); }); };\n'
        + '};'
};

before(function() {
    Object.keys(DRIVERS).forEach(function(name) {
        var dir = path.join(TMP, 'node_modules', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.js'), DRIVERS[name]);
    });
    fs.mkdirSync(path.join(TMP, 'bundle'), { recursive: true });
    setPath('project', TMP);
    setPath('bundle', path.join(TMP, 'bundle'));
});
after(function() {
    fs.rmSync(TMP, { recursive: true, force: true });
    delete global.__b1195;
    delete global.__b1195dial;
});

/**
 * An Error shaped like a driver's.
 *
 * @inner
 * @param {string} message - the message
 * @param {object} [props] - properties to add (`code`, `name`, `innerErrors`…)
 * @returns {Error} the error
 */
function driverError(message, props) {
    return Object.assign(new Error(message), props || {});
}

/** @inner @returns {Error} a refused dial, as node reports it */
function refused() {
    return driverError('connect ECONNREFUSED 127.0.0.1:1', { code: 'ECONNREFUSED', syscall: 'connect' });
}

/** @inner @returns {Error} a cassandra-driver error that holds `inner` as its host's error */
function noHost(inner) {
    return driverError('All host(s) tried for query failed.', { name: 'NoHostAvailableError', innerErrors: { '127.0.0.1:9042': inner } });
}

/** How long boot() waits before it reports that model#ready never fired. */
var GUARD_MS = 4000;
var seq      = 0;

/**
 * Boots the model layer for one connectors.json entry, as lib/model.js does, and
 * resolves at the first model#ready.
 *
 * @inner
 * @param {string} type  - the connector type
 * @param {Array}  steps - the script of the fake server
 * @param {object} [extra] - more entry keys (`readyTimeout`…)
 * @returns {Promise<{db: string, err: (Error|false|null), conn: *, ms: number, script: object, readyCount: function}>}
 */
function boot(type, steps, extra) {
    var db    = 'b1195_' + type + '_' + (++seq);
    var entry = Object.assign({ connector: type, database: db, username: 'app', password: PASSWORD }, extra || {});
    var conf  = { env: 'dev', bundle: 'app', content: { connectors: {} }, modelsPath: path.join(TMP, 'bundle/models') };
    conf.content.connectors[db] = entry;
    SCRIPTS[db] = { steps: steps, dials: 0, released: 0 };

    return new Promise(function(resolve, reject) {
        var t0 = Date.now(), count = 0;
        var guard = setTimeout(function() {
            reject(new Error('model#ready did not fire within ' + GUARD_MS + ' ms (' + type + ', ' + SCRIPTS[db].dials + ' dial(s))'));
        }, GUARD_MS);
        var model = new Model('app/' + db, conf);
        model.on('model#ready', function() { count++; });
        model.onReady(function(err, bundle, name, conn) {
            clearTimeout(guard);
            resolve({ db: db, err: err, conn: conn, ms: Date.now() - t0, script: SCRIPTS[db], readyCount: function() { return count; } });
        });
    });
}

/** @inner @returns {string[]} the warnings that name `db` */
function warningsOf(db) {
    return warnings.filter(function(l) { return l.indexOf(db) > -1; });
}

var RETRIED = ['mysql', 'postgresql', 'scylladb'];
var ALL     = RETRIED.concat('mongodb');

/** @inner @returns {Error} the error each driver reports for a refused dial */
function refusedBy(type) {
    return type === 'scylladb' ? noHost(refused()) : refused();
}

describe('00 - #B1195: controls', { concurrency: true }, function() {

    ALL.forEach(function(type) {
        it(type + ': a server that answers at once is dialled once, with no warning', async function() {
            var r = await boot(type, ['ok']);
            assert.equal(r.err, false);
            assert.ok(r.conn, 'the connection is handed over');
            assert.equal(r.script.dials, 1);
            assert.deepEqual(warningsOf(r.db), []);
        });
    });
});

describe('01 - #B1195: a server that answers at the second dial', { concurrency: true }, function() {

    RETRIED.forEach(function(type) {
        it(type + ': the boot goes on, after one pause and one warning', async function() {
            var r = await boot(type, [refusedBy(type), 'ok']);
            assert.equal(r.err, false, 'the boot must survive: ' + (r.err && r.err.message));
            assert.ok(r.conn);
            assert.equal(r.script.dials, 2);
            assert.ok(r.ms >= 490, 'it pauses before it dials again: ' + r.ms + ' ms');
            var w = warningsOf(r.db);
            assert.equal(w.length, 1, w.join('\n'));
            assert.match(w[0], /attempt 1/);
            assert.ok(w[0].indexOf(PASSWORD) < 0, 'no password in the log');
        });
    });

    it('mysql: a host name that does not resolve yet is dialled again (a container that is not up)', async function() {
        var r = await boot('mysql', [driverError('getaddrinfo ENOTFOUND db', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }), 'ok']);
        assert.equal(r.err, false);
        assert.equal(r.script.dials, 2);
    });

    it('postgresql: a connect timeout, which pg reports with no code, is dialled again', async function() {
        var r = await boot('postgresql', [driverError('timeout exceeded when trying to connect'), 'ok']);
        assert.equal(r.err, false);
        assert.equal(r.script.dials, 2);
    });
});

describe('02 - #B1195: a server that never comes up', { concurrency: true }, function() {

    RETRIED.forEach(function(type) {
        it(type + ': the boot fails at `readyTimeout`, with the attempts and the last error', async function() {
            var r = await boot(type, [refusedBy(type)], { readyTimeout: 800 });
            assert.ok(r.err instanceof Error);
            assert.equal(r.conn, null);
            assert.equal(r.script.dials, 2, 'at 0 and 500 ms; the third would come at 1500 ms');
            assert.ok(r.ms >= 790 && r.ms < 1400, r.ms + ' ms');
            assert.match(r.err.message, /Connection failed/);
            assert.match(r.err.message, /2 attempts/);
            assert.match(r.err.message, /readyTimeout/);
            assert.ok(r.err.message.indexOf(type === 'scylladb' ? 'All host(s) tried' : 'ECONNREFUSED') > -1, r.err.message);
            assert.ok(r.err.message.indexOf(PASSWORD) < 0);
            assert.ok(r.err.cause, 'the driver\'s error is kept');
            if (type !== 'scylladb') assert.equal(r.err.code, 'ECONNREFUSED');
        });
    });
});

describe('03 - #B1195: a dial that is never answered', { concurrency: true }, function() {

    ALL.forEach(function(type) {
        it(type + ': `readyTimeout` bounds the attempt in flight', async function() {
            var r = await boot(type, ['silent'], { readyTimeout: 300 });
            assert.ok(r.err instanceof Error);
            assert.equal(r.script.dials, 1);
            assert.ok(r.ms >= 290 && r.ms < 900, r.ms + ' ms');
            assert.match(r.err.message, /Connection failed/);
            assert.match(r.err.message, /1 attempt\)\. The attempt in progress had not finished/);
        });
    });
});

describe('04 - #B1195: failures that no retry can fix', { concurrency: true }, function() {

    var PERMANENT = {
        mysql      : driverError("Access denied for user 'app'@'localhost' (using password: YES)", { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 }),
        postgresql : driverError('password authentication failed for user "app"', { code: '28P01' }),
        scylladb   : noHost(driverError('Username and/or password are incorrect', { name: 'AuthenticationError' }))
    };

    Object.keys(PERMANENT).forEach(function(type) {
        it(type + ': a bad password ends the boot at the first dial, and the driver\'s error is kept as `cause`', async function() {
            var r = await boot(type, [PERMANENT[type], 'ok']);
            assert.ok(r.err instanceof Error, 'a bad password must not be dialled again');
            assert.equal(r.script.dials, 1);
            assert.ok(r.ms < 400, r.ms + ' ms');
            assert.match(r.err.message, /Connection failed/);
            assert.deepEqual(warningsOf(r.db), []);
            assert.strictEqual(r.err.cause, PERMANENT[type]);
            if (type !== 'scylladb') assert.equal(r.err.code, PERMANENT[type].code);
        });
    });

    it('scylladb: an unknown keyspace ends the boot at the first dial', async function() {
        var r = await boot('scylladb', [driverError("Keyspace 'nope' does not exist", { name: 'ResponseError', code: 8704 }), 'ok']);
        assert.ok(r.err instanceof Error);
        assert.equal(r.script.dials, 1);
    });

    it('mongodb: a failure is never dialled again, the driver has already retried for 30 s', async function() {
        var first = driverError('connect ECONNREFUSED 127.0.0.1:1', { name: 'MongoServerSelectionError' });
        var r = await boot('mongodb', [first, 'ok']);
        assert.ok(r.err instanceof Error);
        assert.equal(r.script.dials, 1);
        assert.strictEqual(r.err.cause, first);
    });
});

describe('05 - #B1195: an answer that comes after the deadline', { concurrency: true }, function() {

    ALL.forEach(function(type) {
        it(type + ': the boot has already failed, once; the late answer changes nothing', async function() {
            var r = await boot(type, [{ after: 500 }], { readyTimeout: 200 });
            assert.ok(r.err instanceof Error);
            await new Promise(function(next) { setTimeout(next, 500); });
            assert.equal(r.readyCount(), 1, 'model#ready fires once');
            assert.equal(r.script.dials, 1, 'no dial after the deadline');
            if (type === 'mysql') assert.equal(r.script.released, 1, 'the late connection goes back to the pool');
        });
    });
});

describe('06 - #B1195: a refused dial whose error has no message', { concurrency: true }, function() {

    // node answers this for `localhost` when both of its addresses refuse
    function silentRefusal() {
        return driverError('', { name: 'AggregateError', code: 'ECONNREFUSED' });
    }

    ['mysql', 'postgresql'].forEach(function(type) {
        it(type + ': it is dialled again, and the code stands in for the message', async function() {
            var r = await boot(type, [silentRefusal()], { readyTimeout: 800 });
            assert.equal(r.script.dials, 2);
            assert.match(r.err.message, /ECONNREFUSED/);
            assert.match(warningsOf(r.db)[0], /ECONNREFUSED/);
        });
    });
});

describe('07 - #B1195: connect-retry.js on its own', function() {

    var retry = null;
    before(function() { retry = require(RETRY); });

    /** @inner the options of a managed entry, with a logger of its own */
    function options(extra) {
        var lines = [];
        return Object.assign({ type: 'mysql', name: 'db', logger: { warn: function(l) { lines.push(l); } }, lines: lines }, extra || {});
    }

    it('pauses 0.5, 1, 2, 4, then 5 s, and gives up at 50 s by default', function(t) {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        var at = [], got = [], o = options();
        retry.connectWithRetry(o, function(cb) { at.push(Date.now()); cb(refused()); }, function(err, conn) { got.push([err, conn, Date.now()]); });
        for (var i = 0; i < 600; i++) t.mock.timers.tick(100);
        assert.deepEqual(at, [0, 500, 1500, 3500, 7500, 12500, 17500, 22500, 27500, 32500, 37500, 42500, 47500]);
        assert.equal(got.length, 1);
        assert.equal(got[0][2], 50000);
        assert.match(got[0][0].message, /13 attempts/);
        assert.equal(o.lines.length, 13, 'one warning per failed attempt');
    });

    it('resolveReadyTimeout: a positive number as given, anything else 50000, and never more than a timer can hold', function() {
        [0, -1, NaN, '60000', null, undefined, true, {}].forEach(function(v) {
            assert.equal(retry.resolveReadyTimeout(v), 50000, String(v));
        });
        assert.equal(retry.resolveReadyTimeout(1200), 1200);
        assert.equal(retry.resolveReadyTimeout(Infinity), 2147483647, 'setTimeout(Infinity) fires after 1 ms');
        assert.equal(retry.resolveReadyTimeout(3e9), 2147483647);
    });

    it('isRetryable: what is dialled again, and what is not', function() {
        [   refused(),
            driverError('x', { code: 'ENOTFOUND' }),
            driverError('x', { code: 'ETIMEDOUT' }),
            driverError('x', { code: 'PROTOCOL_CONNECTION_LOST' }),
            driverError('the database system is starting up', { code: '57P03' }),
            driverError('timeout exceeded when trying to connect'),
            driverError('timeout expired'),
            driverError('Connection terminated due to connection timeout'),
            driverError('Connection terminated unexpectedly'),
            noHost(refused()),
            noHost(driverError('The host 127.0.0.1:9042 did not reply before timeout 12000 ms', { name: 'OperationTimedOutError' }))
        ].forEach(function(err) { assert.equal(retry.isRetryable(err), true, err.code + ' ' + err.message); });

        [   null,
            undefined,
            driverError('x', { code: 'ER_ACCESS_DENIED_ERROR' }),
            driverError('x', { code: 'ER_BAD_DB_ERROR' }),
            driverError('x', { code: '28P01' }),
            driverError('x', { code: '3D000' }),
            driverError('x', { name: 'ResponseError' }),
            driverError('something else'),
            noHost(driverError('x', { name: 'AuthenticationError' }))
        ].forEach(function(err) { assert.equal(retry.isRetryable(err), false, err && (err.code + ' ' + err.message)); });
    });

    it('a connector that is not in the policy is dialled once, with the caller\'s own callback and no timer', function(t) {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        ['sqlite', 'couchbase', 'redis', 'constructor', undefined].forEach(function(type) {
            var seen = null, done = function() {};
            retry.connectWithRetry(options({ type: type, timeout: 1 }), function(cb) { seen = cb; }, done);
            assert.strictEqual(seen, done, String(type));
        });
    });

    it('a callback that throws runs once, and its exception is not taken for a failed dial', function(t) {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        var dials = 0, calls = 0;
        assert.throws(function() {
            retry.connectWithRetry(options(), function(cb) { dials++; cb(null, {}); }, function() { calls++; throw new Error('cb-boom'); });
        }, /cb-boom/);
        t.mock.timers.tick(60000);
        assert.deepEqual([dials, calls], [1, 1]);
    });

    it('a missing callback stays loud', function(t) {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        assert.throws(function() {
            retry.connectWithRetry(options(), function(cb) { cb(null, {}); });
        }, TypeError);
    });

    it('a dial that answers twice does not start a second loop', function(t) {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        var dials = 0;
        retry.connectWithRetry(options({ timeout: 1400 }), function(cb) { dials++; cb(refused()); cb(refused()); }, function() {});
        t.mock.timers.tick(1400);
        assert.equal(dials, 2, 'at 0 and 500 ms');
    });

    it('a dial that throws ends there: its exception goes to the caller and leaves no timer behind', function(t) {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        var calls = 0;
        assert.throws(function() {
            retry.connectWithRetry(options(), function() { throw new Error('dial-boom'); }, function() { calls++; });
        }, /dial-boom/);
        t.mock.timers.tick(60000);
        assert.equal(calls, 0);
    });
});

describe('08 - #B1195: source pins', function() {

    it('the model layer opens every connector through connectWithRetry', function() {
        var src = fs.readFileSync(path.join(FW, 'core/model/index.js'), 'utf8');
        assert.equal(src.split('connector.onReady(').length - 1, 1, 'one call site');
        assert.ok(src.indexOf('connectWithRetry(') > -1 && src.indexOf('connectWithRetry(') < src.indexOf('connector.onReady('));
    });

    ALL.forEach(function(type) {
        it(type + ': `Connection failed` keeps the driver\'s error as its cause', function() {
            var src = fs.readFileSync(path.join(FW, 'core/connectors/' + type + '/lib/connector.js'), 'utf8');
            assert.match(src, /Connection failed: ' \+ \(err\.message \|\| err\.code\), \{ cause: err \}\)/);
        });
    });
});
