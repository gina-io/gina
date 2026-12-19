/**
 * #B1195 — a limit on how long a statement may wait for its answer (slice 3): the
 * `queryTimeout` key of a MySQL or PostgreSQL entry, off by default.
 *
 * A statement whose answer never comes (a hung server, a link that dropped without a
 * word) kept its caller waiting, and its connection with it. pg has `query_timeout`,
 * which ends the connection as well, so gina passes the limit to it. mysql2's own
 * `timeout` is not enough (measured on 3.23.3): it does not cover the prepare step of
 * `execute()`, and the connection goes back to the pool only when the answer comes, so a
 * lost answer takes a pool slot for good. gina therefore ends the connection itself
 * (core/connectors/query-timeout.js).
 *
 * Harness: the REAL connectors over fake drivers that follow the contract measured on
 * mysql2 3.23.3 and pg 8.23.1: the statements of a connection are answered in order;
 * `execute()` prepares first; a pool gets its connection back on the command's `end`; a
 * socket destroyed with an error answers every pending statement with it, and answers
 * TWICE the `execute()` whose prepare step was pending; pg ends the connection of a
 * query that timed out. `SERVERS[<database>]` records what each server receives.
 *
 *   §01 mysql: an answer that never comes, at the execute and at the prepare step:
 *       the caller is told at the limit, once                          [red pre-fix]
 *   §02 mysql: the connection is closed and its slot is free again; no statement is
 *       sent twice; a late answer reaches nobody                       [red pre-fix]
 *   §03 mysql: a connection the application takes for a transaction     [red pre-fix]
 *   §04 mysql controls: an answer in time, an error of the server, a call that throws,
 *       a statement without a callback
 *   §05 pg: the limit reaches the driver; a boot ping that times out is dialled again
 *                                                                      [red pre-fix]
 *   §06 off by default, and with 0 (controls); a value that cannot be used is reported
 *                                                                      [red pre-fix]
 *   §07 resolveQueryTimeout                                            [red pre-fix]
 *   §08 lib/connector-error: « Query read timeout » is transient        [red pre-fix]
 *   §09 through an entity method: the promise and the callback get one transient error
 *                                                                      [red pre-fix]
 *
 * Run: node --test test/core/connector-query-timeout-b1195.test.js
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
var libStub = {
    logger: logger, inherits: require(FW + '/lib/inherits/src/main.js'), merge: require(FW + '/lib/merge/src/main.js'),
    helpers: {}, math: {}, Config: function Config() {}, connectorError: connectorError
};
[ require.resolve(path.join(FW, 'core/gna')), require.resolve(REPO) ].forEach(function(id) {
    require.cache[id] = { id: id, filename: id, loaded: true, exports: { lib: libStub, onError: function() {} } };
});
var libId = require.resolve(path.join(FW, 'lib'));
require.cache[libId] = { id: libId, filename: libId, loaded: true, exports: libStub };
var configId = require.resolve(path.join(FW, 'core/config'));
require.cache[configId] = { id: configId, filename: configId, loaded: true, exports: libStub.Config };
libStub.Model = require(path.join(FW, 'lib/model'));

var TMP     = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1195t-'));
var SERVERS = global.__b1195t = {};

// ─── fake drivers ────────────────────────────────────────────────────────────

// `server.answer(step, sql)` is what the server does with a 'prepare' or an 'execute':
// a number of ms before it answers, `null` for never, or an Error.
var DRIVERS = {
    'mysql2': `
        var EventEmitter = require('events');
        exports.createPool = function(c) {
            var server = __b1195t[c.database], pool = new EventEmitter(), free = [], queue = [], open = 0;
            server.config = c;
            function connect(cb) {
                var conn = new EventEmitter(), pending = [], busy = false, inPool = true;
                open++; server.dials++; server.open++;
                function next() {
                    if (busy || !pending.length || conn.lost) return;
                    busy = true;
                    var cmd = pending[0], steps = cmd.prepares ? ['prepare', 'execute'] : ['execute'];
                    (function step() {
                        cmd.step = steps.shift();
                        if (cmd.step === 'execute') server.sent.push(cmd.sql);
                        var d = server.answer(cmd.step, cmd.sql);
                        if (d === null) return;
                        setTimeout(function() {
                            if (conn.lost) { server.late++; return; }
                            if (steps.length && !(d instanceof Error)) return step();
                            busy = false; pending.shift();
                            if (cmd.cb) d instanceof Error ? cmd.cb(d) : cmd.cb(null, { affectedRows: 1, insertId: server.sent.length });
                            cmd.emit('end');
                            next();
                        }, d instanceof Error ? 1 : d);
                    })();
                }
                function command(prepares) {
                    return function(sql, values, cb) {
                        if (typeof values === 'function') { cb = values; values = []; }
                        if (values && values.indexOf(undefined) > -1) throw new TypeError('Bind parameters must not contain undefined');
                        var cmd = Object.assign(new EventEmitter(), { sql: sql, cb: cb, prepares: prepares });
                        if (conn.lost) { if (cb) cb(new Error("Can't add new command when connection is in closed state")); return cmd; }
                        pending.push(cmd); next();
                        return cmd;
                    };
                }
                conn.execute = command(true);
                conn.query   = command(false);
                conn.release = function() {
                    if (!inPool) return;
                    server.released++;
                    if (queue.length) process.nextTick(queue.shift(), null, conn); else free.push(conn);
                };
                conn.stream = { destroy: function(err) {
                    if (conn.lost) return;
                    conn.lost = true; inPool = false; open--; server.open--;
                    if (free.indexOf(conn) > -1) free.splice(free.indexOf(conn), 1);
                    process.nextTick(function() {
                        pending.splice(0).forEach(function(cmd) {
                            if (cmd.cb && cmd.step === 'prepare') cmd.cb(err);
                            if (cmd.cb) cmd.cb(err);
                        });
                        if (queue.length) pool.getConnection(queue.shift());
                    });
                } };
                setImmediate(function() { pool.emit('connection', conn); pool.emit('acquire', conn); cb(null, conn); });
            }
            pool.getConnection = function(cb) {
                if (free.length) { var k = free.pop(); pool.emit('acquire', k); return process.nextTick(cb, null, k); }
                if (open >= c.connectionLimit) { pool.emit('enqueue'); return void queue.push(cb); }
                connect(cb);
            };
            ['execute', 'query'].forEach(function(name) {
                pool[name] = function(sql, values, cb) {
                    pool.getConnection(function(err, conn) {
                        if (err) return cb(err);
                        try { conn[name](sql, values, cb).once('end', function() { conn.release(); }); }
                        catch (e) { conn.release(); cb(e); }
                    });
                };
            });
            return pool;
        };`,
    'pg': `
        var EventEmitter = require('events');
        exports.Pool = function(c) {
            var pool = new EventEmitter(), server = __b1195t[c.database];
            server.config = c; pool.totalCount = 0;
            pool.connect = function(cb) {
                server.dials++; server.open++; pool.totalCount++;
                setImmediate(function() {
                    var client = { release: function() { server.open--; pool.totalCount--; } };
                    pool.emit('connect', client); cb(undefined, client, client.release);
                });
            };
            pool.query = function(sql, values, cb) {
                if (typeof values === 'function') { cb = values; }
                pool.connect(function(err, client) {
                    if (err) return cb(err);
                    server.sent.push(sql);
                    var done = false, d = server.answer('execute', sql);
                    function end(e, res) { if (done) return; done = true; clearTimeout(t); client.release(e); cb(e, res); }
                    var t = c.query_timeout ? setTimeout(end, c.query_timeout, new Error('Query read timeout')) : null;
                    if (d !== null) setTimeout(end, d, undefined, { rows: [], rowCount: 1, fields: [], command: 'INSERT' });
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
    delete global.__b1195t;
});

var seq     = 0;
var TYPES   = ['mysql', 'postgresql'];
var WRITE   = 'INSERT INTO t (v) VALUES (1)';
var HANGS   = 'SELECT SLEEP(1000)';
var MYSQL_T = { isTransient: true, reason: 'mysql:sequence-timeout' };

/** @inner @returns {Promise<void>} resolves after `ms` */
function wait(ms) {
    return new Promise(function(next) { setTimeout(next, ms); });
}

/** @inner the answer of a server that never answers HANGS at `step`, and answers the rest at once */
function hangsAt(step) {
    return function(at, sql) { return (sql === HANGS && at === step) ? null : 1; };
}

/**
 * Opens a shipped connector.
 *
 * @inner
 * @param {string}   type     - `mysql` or `postgresql`
 * @param {object}   [extra]  - more entry keys (`queryTimeout`, `connectionLimit`…)
 * @param {function} [answer] - what the server does, see DRIVERS
 * @returns {Promise<{server: object, pool: object, db: string, run: function(string, string=): Promise, logs: function(): string[]}>}
 */
async function open(type, extra, answer) {
    var db     = 't_' + type + '_' + (++seq);
    var server = SERVERS[db] = {
        dials: 0, open: 0, released: 0, late: 0, sent: [], config: null, answer: function() { return 1; }
    };
    var Connector = require(path.join(FW, 'core/connectors', type, 'lib/connector.js'));
    var instance  = new Connector(Object.assign({ connector: type, database: db, username: 'app', password: 'x' }, extra || {}));
    var pool = await new Promise(function(ok, ko) {
        instance.onReady(function(err, conn) { err ? ko(err) : ok(conn); });
    });
    server.sent = []; // pg's boot ping is a statement of its own
    if (answer) server.answer = answer;
    return {
        server: server, pool: pool, db: db,
        run: function(sql, method, on) { return call(on || pool, method || (type === 'mysql' ? 'execute' : 'query'), sql); },
        logs: function() { return lines.filter(function(l) { return l.indexOf(db) > -1; }); }
    };
}

/** @inner one statement: its first answer, and how many it got; `{ err: 'NO ANSWER' }` after 1.5 s */
function call(target, method, sql) {
    var t0 = Date.now(), out = { answers: 0 };
    return new Promise(function(next) {
        var giveUp = setTimeout(function() { out.err = 'NO ANSWER'; next(out); }, 1500);
        target[method](sql, [], function(err, rows) {
            if (++out.answers > 1) return;
            out.err = err || null; out.rows = rows; out.ms = Date.now() - t0;
            clearTimeout(giveUp);
            setTimeout(next, 20, out); // a second answer would come by then
        });
    });
}

// ─── 01 - an answer that never comes ─────────────────────────────────────────

describe('01 - #B1195: mysql, an answer that never comes', { concurrency: true }, function() {

    [['execute', 'execute'], ['execute', 'prepare'], ['query', 'execute']].forEach(function(arm) {
        it(arm[0] + '(), no answer at the ' + arm[1] + ' step: the caller is told at the limit, once', async function() {
            var db = await open('mysql', { queryTimeout: 120 }, hangsAt(arm[1]));
            var r  = await db.run(HANGS, arm[0]);
            assert.ok(r.err instanceof Error, String(r.err));
            assert.equal(r.err.code, 'PROTOCOL_SEQUENCE_TIMEOUT');
            assert.ok(r.ms >= 110 && r.ms < 700, r.ms + ' ms');
            assert.equal(r.answers, 1, 'the callback runs once');
            assert.match(r.err.message, /120 ms.*`queryTimeout`/);
            assert.match(r.err.message, /may still have run/);
            assert.deepEqual(connectorError.classify(r.err), MYSQL_T);
        });
    });
});

// ─── 02 - the connection ─────────────────────────────────────────────────────

describe('02 - #B1195: mysql, the connection of a statement that timed out', { concurrency: true }, function() {

    it('is closed, and its slot is free: a pool of 1 answers the next query on a new connection', async function() {
        var db = await open('mysql', { queryTimeout: 120, connectionLimit: 1 }, hangsAt('execute'));
        await db.run(HANGS);
        var r = await db.run(WRITE);
        assert.equal(r.err, null);
        assert.equal(db.server.dials, 2);
        assert.equal(db.server.open, 1, 'the first connection is closed');
        assert.deepEqual(db.server.sent, [HANGS, WRITE], 'each statement is sent once');
    });

    it('a caller that was waiting for the busy pool is served too, with a limit of its own', async function() {
        var db  = await open('mysql', { queryTimeout: 120, connectionLimit: 1 }, hangsAt('execute'));
        var all = await Promise.all([db.run(HANGS), db.run(WRITE)]);
        assert.equal(all[0].err.code, 'PROTOCOL_SEQUENCE_TIMEOUT');
        assert.equal(all[1].err, null, 'the time spent waiting for the pool does not count');
        assert.deepEqual(db.server.sent, [HANGS, WRITE]);
    });

    it('a write that timed out is not sent again', async function() {
        var db = await open('mysql', { queryTimeout: 80 }, function(step) { return step === 'execute' ? null : 1; });
        var r  = await db.run(WRITE);
        await wait(300);
        assert.equal(r.err.code, 'PROTOCOL_SEQUENCE_TIMEOUT');
        assert.deepEqual(db.server.sent, [WRITE]);
    });

    it('an answer that comes after the limit reaches nobody', async function() {
        var db = await open('mysql', { queryTimeout: 80, connectionLimit: 1 }, function(step, sql) { return sql === HANGS && step === 'execute' ? 200 : 1; });
        var r1 = await db.run(HANGS), r2 = await db.run(WRITE);
        await wait(250);
        assert.equal(db.server.late, 1, 'the late answer did come');
        assert.equal(r1.answers, 1);
        assert.equal(r2.answers, 1);
        assert.equal(r2.rows.insertId, 2, 'the second query got its own answer');
    });
});

// ─── 03 - a connection the application takes ─────────────────────────────────

describe('03 - #B1195: mysql, a connection taken for a transaction', { concurrency: true }, function() {

    it('has the same limit; it is closed, and every statement waiting on it is answered', async function() {
        var db   = await open('mysql', { queryTimeout: 120, connectionLimit: 1 }, hangsAt('execute'));
        var conn = await new Promise(function(ok) { db.pool.getConnection(function(e, c) { ok(c); }); });
        assert.equal((await db.run('START TRANSACTION', 'query', conn)).err, null);
        var all = await Promise.all([db.run(HANGS, 'execute', conn), db.run(WRITE, 'execute', conn)]);
        assert.equal(all[0].err.code, 'PROTOCOL_SEQUENCE_TIMEOUT');
        assert.equal(all[1].err.code, 'PROTOCOL_SEQUENCE_TIMEOUT');
        assert.deepEqual(db.server.sent, ['START TRANSACTION', HANGS], 'the statement behind it was not sent');
        assert.equal((await db.run(WRITE)).err, null, 'the pool still works');
    });
});

// ─── 04 - what must not change ───────────────────────────────────────────────

describe('04 - #B1195: mysql, with `queryTimeout` set, what must not change  (controls)', { concurrency: true }, function() {

    it('an answer in time: the connection is kept, also once the limit has passed', async function() {
        var db = await open('mysql', { queryTimeout: 80, connectionLimit: 1 });
        assert.equal((await db.run(WRITE)).err, null);
        await wait(150);
        assert.equal((await db.run(WRITE)).err, null);
        assert.equal(db.server.dials, 1, 'one connection for both');
    });

    it('an error of the server is reported as it is, and the connection is kept', async function() {
        var refused = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
        var db = await open('mysql', { queryTimeout: 80, connectionLimit: 1 }, function(step) { return step === 'execute' ? refused : 1; });
        var r  = await db.run(WRITE);
        await wait(150);
        assert.equal(r.err, refused);
        assert.equal(r.answers, 1);
        assert.equal(db.server.open, 1);
    });

    it('a call that throws still throws, and the connection is kept', async function() {
        var db   = await open('mysql', { queryTimeout: 80, connectionLimit: 1 });
        var conn = await new Promise(function(ok) { db.pool.getConnection(function(e, c) { ok(c); }); });
        assert.throws(function() { conn.execute(WRITE, [undefined], function() {}); }, TypeError);
        await wait(150);
        assert.equal(db.server.open, 1);
    });

    it('a statement without a callback still returns its command', async function() {
        var db   = await open('mysql', { queryTimeout: 80 });
        var conn = await new Promise(function(ok) { db.pool.getConnection(function(e, c) { ok(c); }); });
        await new Promise(function(ok) { conn.query(WRITE).on('end', ok); });
        assert.deepEqual(db.server.sent, [WRITE]);
    });
});

// ─── 05 - pg ─────────────────────────────────────────────────────────────────

describe('05 - #B1195: postgresql, the limit is the driver\'s own', { concurrency: true }, function() {

    it('the entry\'s `queryTimeout` is passed as `query_timeout`', async function() {
        var db = await open('postgresql', { queryTimeout: 120 }, hangsAt('execute'));
        assert.equal(db.server.config.query_timeout, 120);
        var r = await db.run(HANGS);
        assert.deepEqual(connectorError.classify(r.err), { isTransient: true, reason: 'postgres:query-timeout' });
        assert.equal((await db.run(WRITE)).err, null);
        assert.deepEqual(db.server.sent, [HANGS, WRITE], 'each statement is sent once');
    });

    it('a boot ping that times out counts as a server that is not up yet', function() {
        var retry = require(path.join(FW, 'core/connectors/connect-retry.js'));
        assert.equal(retry.isRetryable(new Error('Query read timeout')), true);
    });
});

// ─── 06 - off ────────────────────────────────────────────────────────────────

describe('06 - #B1195: without a usable `queryTimeout`, nothing is limited', { concurrency: true }, function() {

    [undefined, 0].forEach(function(value) {
        it('mysql, ' + value + ': a slow answer is waited for, nothing is logged  (control)', async function() {
            var db = await open('mysql', { queryTimeout: value }, function(step) { return step === 'execute' ? 300 : 1; });
            assert.equal((await db.run(WRITE)).err, null);
            assert.deepEqual(db.logs(), []);
        });
        it('postgresql, ' + value + ': the driver gets no `query_timeout`, nothing is logged  (control)', async function() {
            var db = await open('postgresql', { queryTimeout: value });
            assert.equal('query_timeout' in db.server.config, false);
            assert.deepEqual(db.logs(), []);
        });
    });

    TYPES.forEach(function(type) {
        it(type + ': a value that cannot be used is reported once, and the limit stays off', async function() {
            var db = await open(type, { queryTimeout: '30s' });
            assert.equal((await db.run(WRITE)).err, null);
            assert.equal(db.logs().length, 1, db.logs().join('\n'));
            assert.match(db.logs()[0], /^warn .*`queryTimeout`.*"30s".*milliseconds/);
            assert.equal('query_timeout' in db.server.config, false);
        });
    });
});

// ─── 07 - the value ──────────────────────────────────────────────────────────

describe('07 - #B1195: resolveQueryTimeout', function() {

    it('a positive number is a limit, never more than a timer can hold; anything else is off', function() {
        var resolve = require(path.join(FW, 'core/connectors/query-timeout.js')).resolveQueryTimeout;
        assert.equal(resolve(5000), 5000);
        assert.equal(resolve(Infinity), 2147483647);
        assert.equal(resolve(3000000000), 2147483647);
        [0, -1, NaN, null, undefined, '5000', '30s', true, {}].forEach(function(value) {
            assert.equal(resolve(value), 0, String(value));
        });
    });
});

// ─── 08 - the classifier ─────────────────────────────────────────────────────

describe('08 - #B1195: lib/connector-error, pg\'s « Query read timeout »', function() {

    it('is transient, also behind the source line an entity adds', function() {
        var expected = { isTransient: true, reason: 'postgres:query-timeout' };
        assert.deepEqual(connectorError.classify(new Error('Query read timeout')), expected);
        assert.deepEqual(connectorError.classify(new Error('[ /app/sql/User/find.sql ]\nQuery read timeout')), expected);
    });

    it('the same words do not outrank an error code, and other messages stay permanent  (control)', function() {
        [   Object.assign(new Error('Query read timeout'), { code: '23505' }),
            new Error('the Query read timeout setting is wrong')
        ].forEach(function(err) {
            assert.deepEqual(connectorError.classify(err), { isTransient: false, reason: null }, err.message);
        });
    });
});

// ─── 09 - through an entity ──────────────────────────────────────────────────

describe('09 - #B1195: an entity method whose statement timed out', function() {

    TYPES.forEach(function(type) {
        it(type + ': the promise and the callback get one transient error, with the source file', async function() {
            var db     = await open(type, { queryTimeout: 120 }, function(step) { return step === (type === 'mysql' ? 'prepare' : 'execute') ? null : 1; });
            var bundle = path.join(TMP, 'bundle');
            var model  = path.join(bundle, 'models', db.db);
            fs.mkdirSync(path.join(model, 'entities'), { recursive: true });
            fs.mkdirSync(path.join(model, 'sql/user'), { recursive: true });
            fs.writeFileSync(path.join(model, 'entities/user.js'), 'module.exports = function UserEntity() {};\n');
            fs.writeFileSync(path.join(model, 'sql/user/add.sql'), WRITE + '\n');
            setPath('bundle', bundle);
            var User = require(path.join(FW, 'core/connectors', type, 'index.js'))(db.pool, { model: 'm', bundle: 'b', database: db.db, scope: 'local' }).User;

            var viaPromise = await Promise.race([
                User.prototype.add().then(function() { return null; }, function(e) { return e; }),
                wait(1500).then(function() { return new Error('NO ANSWER'); })
            ]);
            var answers    = [];
            User.prototype.add(function(err) { answers.push(err); });
            await wait(300);

            assert.equal(answers.length, 1, 'the callback runs once');
            [viaPromise, answers[0]].forEach(function(err) {
                assert.equal(err.isTransient, true);
                assert.equal(err.transientReason, type === 'mysql' ? 'mysql:sequence-timeout' : 'postgres:query-timeout');
                assert.match(err.message, /add\.sql \]\n/);
            });
        });
    });
});
