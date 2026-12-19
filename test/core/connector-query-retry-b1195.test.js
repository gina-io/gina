/**
 * #B1195 — a query sent while its database is briefly unreachable (slice 2).
 *
 * A MySQL or PostgreSQL query that needed a new connection during a short outage failed
 * at once, although nothing had been sent. The pool now tries to open the connection
 * again for a short time, the entry's `retryTimeout` (core/connectors/connect-retry.js).
 * Once a statement has been sent, nothing is ever sent again: its reply may be lost, and
 * a write could then run twice.
 *
 * Harness: the REAL connectors over fake pools that follow the contract of mysql2 3.23
 * and pg-pool 3: `execute()` / `query()` take their connection through the pool's own
 * `getConnection()` / `connect()`, then send; a full pool queues the caller; mysql2 emits
 * `acquire` or `enqueue`, pg counts in `totalCount`. Each arm has a server of its own,
 * `SERVERS[<database>]`, that records the statements it receives.
 *
 *   §01 an outage shorter than the budget: answered, sent once          [red pre-fix]
 *   §02 an outage longer than the budget: the driver's own error        [red pre-fix]
 *   §03 a dial that is not answered: cut when `retryTimeout` is set     [red pre-fix],
 *       left to the driver when it is not (control)
 *   §04 controls: what must not change — `retryTimeout: 0`, a permanent failure, a
 *       failure after sending, a busy pool, the boot's own dial
 *   §04b an outage met by a full pool: the budget is spent once, and a busy pool is not an
 *       outage                                                          [red before the queue was handled]
 *   §05 pg's `connect()` without a callback
 *   §06 resolveRetryTimeout                                             [red pre-fix]
 *   §07 lib/connector-error: the pg connection errors that carry no code [red pre-fix]
 *
 * Run: node --test test/core/connector-query-retry-b1195.test.js
 */
'use strict';

process.env.NODE_ENV_IS_DEV = 'false';
process.env.GINA_LOG_STDOUT = 'true';

var path   = require('path');
var fs     = require('fs');
var os     = require('os');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');

var FW   = path.resolve(require('../fw'));
var REPO = path.resolve(__dirname, '../..');

require(FW + '/helpers');
setPath('gina', { core: path.join(FW, 'core') });

var lines  = [];
var logger = { log: function() {}, debug: function() {}, error: function() {} };
['warn', 'info'].forEach(function(level) {
    logger[level] = function() { lines.push(level + ' ' + Array.prototype.join.call(arguments, ' ')); };
});
var connectorError = require(FW + '/lib/connector-error');
[ require.resolve(path.join(FW, 'core/gna')), require.resolve(REPO) ].forEach(function(id) {
    require.cache[id] = { id: id, filename: id, loaded: true, exports: { lib: {
        logger: logger, inherits: require(FW + '/lib/inherits/src/main.js'), connectorError: connectorError
    } } };
});

var TMP     = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1195q-'));
var SERVERS = global.__b1195q = {};

// ─── fake pools ──────────────────────────────────────────────────────────────

// `server.dial(cb)` opens a connection; `server.receive(sql, cb)` gets a statement.
var DRIVERS = {
    'mysql2': `
        var EventEmitter = require('events');
        exports.createPool = function(c) {
            var server = __b1195q[c.database], pool = new EventEmitter(), free = [], queue = [], open = 0;
            pool.drop = function() { open -= free.length; free.length = 0; };
            pool.getConnection = function(cb) {
                if (free.length) { var k = free.pop(); pool.emit('acquire', k); return process.nextTick(cb, null, k); }
                if (open >= c.connectionLimit) { pool.emit('enqueue'); return void queue.push(cb); }
                open++;
                server.dial(function(err) {
                    if (err) {
                        open--;
                        if (queue.length) process.nextTick(pool.getConnection.bind(pool, queue.shift()));
                        return cb(err);
                    }
                    var conn = { release: function() {
                        server.released++;
                        if (queue.length) process.nextTick(queue.shift(), null, conn); else free.push(conn);
                    } };
                    pool.emit('connection', conn);
                    pool.emit('acquire', conn);
                    cb(null, conn);
                });
            };
            pool.execute = function(sql, values, cb) {
                pool.getConnection(function(err, conn) {
                    if (err) return cb(err);
                    server.receive(sql, function(e, rows) { conn.release(); cb(e, rows); });
                });
            };
            return pool;
        };`,
    'pg': `
        var EventEmitter = require('events');
        exports.Pool = function(c) {
            var pool = new EventEmitter(), server = __b1195q[c.database], idle = [], queue = [];
            pool.totalCount = 0;
            pool.drop = function() { pool.totalCount -= idle.length; idle.length = 0; };
            function hand(client, cb) { cb(undefined, client, client.release); }
            function open(cb) {
                pool.totalCount++;
                server.dial(function(err) {
                    if (err) {
                        pool.totalCount--;
                        if (queue.length) open(queue.shift()); // pg-pool dials for the next caller in its queue
                        return cb(err, undefined, function() {});
                    }
                    var client = { release: function() {
                        server.released++;
                        if (queue.length) process.nextTick(hand, client, queue.shift()); else idle.push(client);
                    } };
                    pool.emit('connect', client);
                    hand(client, cb);
                });
            }
            pool.connect = function(cb) {
                if (!cb) return new Promise(function(ok, ko) { pool.connect(function(e, k) { e ? ko(e) : ok(k); }); });
                if (idle.length) return void process.nextTick(hand, idle.pop(), cb);
                if (pool.totalCount >= c.max) return void queue.push(cb);
                open(cb);
            };
            pool.query = function(sql, values, cb) {
                if (typeof values === 'function') { cb = values; }
                pool.connect(function(err, client) {
                    if (err) return cb(err);
                    server.receive(sql, function(e, res) { client.release(); cb(e, res); });
                });
            };
            return pool;
        };`
};

before(function() {
    Object.keys(DRIVERS).forEach(function(name) {
        var dir = path.join(TMP, 'node_modules', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.js'), DRIVERS[name]);
    });
    setPath('project', TMP);
});
after(function() {
    fs.rmSync(TMP, { recursive: true, force: true });
    delete global.__b1195q;
});

/** @inner @returns {Error} an Error shaped like a driver's */
function driverError(message, props) {
    return Object.assign(new Error(message), props || {});
}

/** @inner @returns {Error} a refused dial, as node reports it */
function refused() {
    return driverError('connect ECONNREFUSED 127.0.0.1:1', { code: 'ECONNREFUSED', syscall: 'connect' });
}

/** @inner @returns {Promise<void>} resolves after `ms` */
function wait(ms) {
    return new Promise(function(next) { setTimeout(next, ms); });
}

var seq = 0;

/**
 * Opens a shipped connector on a server that is up, then drops its idle connection, so
 * the next query has to dial.
 *
 * @inner
 * @param {string} type    - `mysql` or `postgresql`
 * @param {object} [extra] - more entry keys (`retryTimeout`, `connectionLimit`…)
 * @returns {Promise<{server: object, pool: object, run: function(string): Promise, logs: function(): string[]}>}
 */
async function open(type, extra) {
    var db     = 'q_' + type + '_' + (++seq);
    var server = SERVERS[db] = {
        steps: ['ok'], dials: 0, released: 0, sent: [], answer: null,
        dial: function(cb) {
            var step = this.steps[Math.min(this.dials, this.steps.length - 1)];
            this.dials++;
            if (step === 'silent') return;
            if (step.after) return void setTimeout(cb, step.after);
            setImmediate(cb, step === 'ok' ? undefined : step);
        },
        receive: function(sql, cb) {
            this.sent.push(sql);
            if (this.answer) return this.answer(sql, cb);
            setImmediate(cb, null, [{ a: 1 }]);
        },
        // the outage starts now: these steps answer the dials to come
        then: function(steps) { this.steps = steps; this.dials = 0; this.released = 0; }
    };
    var Connector = require(path.join(FW, 'core/connectors', type, 'lib/connector.js'));
    var instance  = new Connector(Object.assign({ connector: type, database: db, username: 'app', password: 'x' }, extra || {}));
    var pool = await new Promise(function(ok, ko) {
        instance.onReady(function(err, conn) { err ? ko(err) : ok(conn); });
    });
    await wait(5);
    pool.drop();
    server.sent = []; // pg's boot ping is a statement of its own
    return {
        server: server, pool: pool, instance: instance,
        run: function(sql) {
            var t0 = Date.now();
            return new Promise(function(next) {
                pool[type === 'mysql' ? 'execute' : 'query'](sql, [], function(err, rows) {
                    next({ err: err || null, rows: rows, ms: Date.now() - t0 });
                });
            });
        },
        logs: function() { return lines.filter(function(l) { return l.indexOf(db) > -1; }); }
    };
}

var TYPES = ['mysql', 'postgresql'];
var WRITE = 'INSERT INTO t (v) VALUES (1)';

describe('01 - #B1195: an outage shorter than the budget', { concurrency: true }, function() {

    TYPES.forEach(function(type) {
        it(type + ': the query is answered, and the statement is sent once', async function() {
            var o = await open(type);
            o.server.then([refused(), refused(), 'ok']);
            var r = await o.run(WRITE);
            assert.equal(r.err, null, r.err && r.err.message);
            assert.equal(o.server.dials, 3);
            assert.deepEqual(o.server.sent, [WRITE]);
        });

        it(type + ': a host name that stops resolving is dialled again, it did resolve at boot', async function() {
            var o = await open(type);
            o.server.then([driverError('getaddrinfo ENOTFOUND db', { code: 'ENOTFOUND' }), 'ok']);
            assert.equal((await o.run(WRITE)).err, null);
            assert.equal(o.server.dials, 2);
        });

        it(type + ': one warning for the outage and one line at its end, however many queries wait', async function() {
            var o = await open(type);
            o.server.then([refused(), refused(), refused(), refused(), refused(), 'ok']);
            var all = await Promise.all([1, 2, 3, 4, 5].map(function() { return o.run(WRITE); }));
            all.forEach(function(r) { assert.equal(r.err, null); });
            assert.equal(o.server.sent.length, 5);
            var logs = o.logs();
            assert.equal(logs.length, 2, logs.join('\n'));
            assert.match(logs[0], /^warn .*ECONNREFUSED/);
            assert.match(logs[1], /^info /);
        });
    });
});

describe('02 - #B1195: an outage longer than the budget', { concurrency: true }, function() {

    TYPES.forEach(function(type) {
        it(type + ': the query fails when the budget is spent, with the driver\'s own error, and nothing was sent', async function() {
            var o = await open(type, { retryTimeout: 300 }), last = refused();
            o.server.then([last]);
            var r = await o.run(WRITE);
            assert.strictEqual(r.err, last);
            assert.ok(r.ms >= 280 && r.ms < 900, r.ms + ' ms');
            assert.ok(o.server.dials >= 3, o.server.dials + ' dials');
            assert.deepEqual(o.server.sent, []);
            var dials = o.server.dials;
            await wait(700);
            assert.equal(o.server.dials, dials, 'no dial after the answer');
        });

        it(type + ': the default budget is 2 s', async function() {
            var o = await open(type);
            o.server.then([refused()]);
            var r = await o.run(WRITE);
            assert.equal(r.err.code, 'ECONNREFUSED');
            assert.ok(r.ms >= 1950 && r.ms < 3000, r.ms + ' ms');
        });
    });
});

describe('03 - #B1195: a dial that is not answered', { concurrency: true }, function() {

    TYPES.forEach(function(type) {
        it(type + ': with `retryTimeout` set, the query stops waiting there, and a late connection goes back to the pool', async function() {
            var o = await open(type, { retryTimeout: 200 });
            o.server.then([{ after: 500 }]);
            var r = await o.run(WRITE);
            assert.ok(r.err instanceof Error);
            assert.ok(r.ms >= 180 && r.ms < 450, r.ms + ' ms');
            assert.match(r.err.message, /retryTimeout/);
            assert.equal(connectorError.classify(r.err).isTransient, true);
            assert.equal(o.server.released, 0);
            await wait(500);
            assert.equal(o.server.released, 1, 'the late connection is released');
            assert.deepEqual(o.server.sent, [], 'and the statement is not sent after its caller was answered');
        });

        it(type + ': without it, a slow connection is left to the driver  (control)', async function() {
            var o = await open(type);
            o.server.then([{ after: 2300 }]);
            var r = await o.run(WRITE);
            assert.equal(r.err, null, 'a connection that takes longer than the default budget must still be used');
            assert.equal(o.server.dials, 1);
        });
    });
});

describe('04 - #B1195: what must not change  (controls)', { concurrency: true }, function() {

    TYPES.forEach(function(type) {
        it(type + ': `retryTimeout: 0` turns it off', async function() {
            var o = await open(type, { retryTimeout: 0 });
            o.server.then([refused(), 'ok']);
            var r = await o.run(WRITE);
            assert.equal(r.err.code, 'ECONNREFUSED');
            assert.equal(o.server.dials, 1);
        });

        it(type + ': a failure that no retry can fix is reported at once', async function() {
            var o = await open(type);
            o.server.then([driverError('denied', { code: type === 'mysql' ? 'ER_ACCESS_DENIED_ERROR' : '28P01' }), 'ok']);
            var r = await o.run(WRITE);
            assert.equal(r.err.message, 'denied');
            assert.equal(o.server.dials, 1);
        });

        it(type + ': a statement that was sent is never sent again, even when its connection is lost', async function() {
            var o = await open(type), lost = type === 'mysql'
                ? driverError('Connection lost: The server closed the connection.', { code: 'PROTOCOL_CONNECTION_LOST' })
                : driverError('Connection terminated unexpectedly');
            o.server.answer = function(sql, cb) { setImmediate(cb, lost); };
            var r = await o.run(WRITE);
            assert.strictEqual(r.err, lost);
            await wait(300);
            assert.deepEqual(o.server.sent, [WRITE]);
        });

        it(type + ': a query that waits for a busy pool is not cut by `retryTimeout`', async function() {
            var o = await open(type, { connectionLimit: 1, retryTimeout: 100 });
            o.server.answer = function(sql, cb) { setTimeout(cb, sql === 'SLOW' ? 400 : 1, null, []); };
            var both = await Promise.all([o.run('SLOW'), o.run(WRITE)]);
            assert.equal(both[0].err, null);
            assert.equal(both[1].err, null, 'it waited its turn: ' + (both[1].err && both[1].err.message));
            assert.deepEqual(o.server.sent, ['SLOW', WRITE]);
        });

        it(type + ': a boot attempt is one dial, the boot loop does its own retries', async function() {
            var db = 'q_boot_' + type, dials = 0;
            SERVERS[db] = { released: 0, dial: function(cb) { dials++; setImmediate(cb, refused()); } };
            var Connector = require(path.join(FW, 'core/connectors', type, 'lib/connector.js'));
            var err = await new Promise(function(next) { new Connector({ database: db }).onReady(next); });
            assert.match(err.message, /Connection failed/);
            assert.equal(dials, 1);
        });
    });
});

describe('04b - #B1195: an outage met by a full pool', { concurrency: true }, function() {

    TYPES.forEach(function(type) {
        it(type + ': callers queued behind refused dials spend the budget once, not once per dial', async function() {
            var o = await open(type, { connectionLimit: 1, retryTimeout: 300 });
            o.server.then([refused()]);
            var all = await Promise.all([1, 2, 3, 4].map(function() { return o.run(WRITE); }));
            all.forEach(function(r) {
                assert.equal(r.err && r.err.code, 'ECONNREFUSED');
                assert.ok(r.ms < 560, all.map(function(x) { return x.ms; }).join(', ') + ' ms');
            });
        });

        it(type + ': callers queued behind a dial that is never answered are cut too', async function() {
            var o = await open(type, { connectionLimit: 1, retryTimeout: 200 });
            o.server.then(['silent']);
            var all = await Promise.race([
                Promise.all([1, 2, 3].map(function() { return o.run(WRITE); })),
                wait(1500)
            ]);
            assert.ok(all, 'a queued caller is still waiting after 1.5 s');
            all.forEach(function(r) {
                assert.equal(r.err && r.err.code, 'ETIMEDOUT');
                assert.ok(r.ms < 600, r.ms + ' ms');
            });
            assert.equal(o.logs().length, 1, o.logs().join('\n'));
        });
    });

    it('mysql: a connection that is still alive does not end the outage in the log', async function() {
        var o = await open('mysql', { connectionLimit: 2, retryTimeout: 400 });
        assert.equal((await o.run(WRITE)).err, null); // one live connection in the pool
        o.server.then([refused()]);
        o.server.answer = function(sql, cb) { setTimeout(cb, 30, null, []); };
        for (var i = 0; i < 4; i++) {
            (await Promise.all([o.run(WRITE), o.run(WRITE)])).forEach(function(r) { assert.equal(r.err, null); });
        }
        assert.equal(o.logs().length, 1, o.logs().join('\n'));
    });

    it('postgresql: a pool that stays busy past `connectionTimeout` is not an outage: reported at once, nothing logged', async function() {
        var o = await open('postgresql'), busy = driverError('timeout exceeded when trying to connect');
        o.server.then([busy, 'ok']);
        var r = await o.run(WRITE);
        assert.strictEqual(r.err, busy);
        assert.equal(o.server.dials, 1);
        assert.deepEqual(o.logs(), []);
    });
});

describe('05 - #B1195: pg\'s connect() without a callback', function() {

    it('still returns a promise of the client, through an outage too', async function() {
        var o = await open('postgresql');
        o.server.then([refused(), 'ok']);
        var client = await o.pool.connect();
        assert.equal(typeof client.release, 'function');
        assert.equal(o.server.dials, 2);
    });

    it('rejects with the driver\'s error when the failure is permanent', async function() {
        var o = await open('postgresql'), denied = driverError('denied', { code: '28P01' });
        o.server.then([denied]);
        await assert.rejects(o.pool.connect(), function(err) { return err === denied; });
    });
});

describe('06 - #B1195: resolveRetryTimeout', function() {

    it('a number of 0 or more is a limit; anything else is the default, which cuts no dial', function() {
        var resolve = require(path.join(FW, 'core/connectors/connect-retry.js')).resolveRetryTimeout;
        assert.deepEqual(resolve(1000), { ms: 1000, cutsDial: true });
        assert.deepEqual(resolve(0), { ms: 0, cutsDial: false });
        assert.deepEqual(resolve(Infinity), { ms: 2147483647, cutsDial: true });
        [undefined, null, '1000', NaN, -1, {}].forEach(function(v) {
            assert.deepEqual(resolve(v), { ms: 2000, cutsDial: false }, String(v));
        });
    });
});

describe('07 - #B1195: lib/connector-error, the pg connection errors that carry no code', function() {

    var REASONS = {
        'Connection terminated unexpectedly'              : 'postgres:connection-terminated',
        'Connection terminated due to connection timeout' : 'postgres:connection-timeout',
        'timeout exceeded when trying to connect'         : 'postgres:connection-timeout',
        'timeout expired'                                 : 'postgres:connection-timeout'
    };

    Object.keys(REASONS).forEach(function(message) {
        it('« ' + message + ' » is transient, also behind the source line an entity adds', function() {
            var expected = { isTransient: true, reason: REASONS[message] };
            assert.deepEqual(connectorError.classify(new Error(message)), expected);
            assert.deepEqual(connectorError.classify(new Error('[ /app/sql/User/find.sql ]\n' + message)), expected);
        });
    });

    it('the same words do not outrank an error code, and other messages stay permanent  (control)', function() {
        [   driverError('timeout expired', { code: '23505' }),
            new Error('the order timeout expired'),
            new Error('Connection terminated'),
            new Error('syntax error')
        ].forEach(function(err) {
            assert.deepEqual(connectorError.classify(err), { isTransient: false, reason: null }, err.message);
        });
    });
});
