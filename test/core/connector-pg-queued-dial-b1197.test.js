/**
 * #B1197 — a PostgreSQL caller that pg-pool queues first and dials for later.
 *
 * pg-pool's `connect()` puts every caller in its queue when an idle client exists or the
 * pool is full, and opens a missing connection only when the queue moves: on the next tick,
 * or when a client goes away. `retryAcquire` (core/connectors/connect-retry.js, #B1195)
 * looked once, right after the call, so it took these callers for callers of a busy pool:
 * `retryTimeout` did not cut their dial, and the dial's « timeout exceeded when trying to
 * connect » was reported at once instead of being tried again. Found on a real PostgreSQL
 * 17.12 that was paused: two callers waited 10 s with `retryTimeout: 1000`.
 *
 * Harness: the REAL connector over a fake pg pool that queues, pulses and counts as pg-pool
 * 3.14.0 does (`connect`, `_pulseQueue`, `newClient`, `_release`, `_remove`). `server.mode`
 * is what a dial meets: 'ok', 'silent' (accepted, never answered) or an Error.
 *
 *   §01 an unanswered dial for a queued caller is cut at `retryTimeout`   [red pre-fix]
 *   §01b the clock that starts is the one of the caller the pool dials for [red pre-fix]
 *   §02 its timeout is a failed dial: tried again while the budget lasts   [red pre-fix]
 *   §03 controls: a busy pool is not cut and not retried; a small pool serves everybody
 *
 * Run: node --test test/core/connector-pg-queued-dial-b1197.test.js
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
[ require.resolve(path.join(FW, 'core/gna')), require.resolve(REPO) ].forEach(function(id) {
    require.cache[id] = { id: id, filename: id, loaded: true, exports: { lib: {
        logger: logger, inherits: require(FW + '/lib/inherits/src/main.js'), connectorError: require(FW + '/lib/connector-error')
    } } };
});

var TMP     = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1197-'));
var SERVERS = global.__b1197 = {};

// pg-pool's own queue, reduced to what decides who is dialled for, and when.
var PG = `
    var EventEmitter = require('events');
    exports.Pool = function(c) {
        var pool = new EventEmitter(), server = __b1197[c.database], clients = [], idle = [], pending = [];
        Object.defineProperty(pool, 'totalCount',   { get: function() { return clients.length; } });
        Object.defineProperty(pool, 'idleCount',    { get: function() { return idle.length; } });
        Object.defineProperty(pool, 'waitingCount', { get: function() { return pending.length; } });
        function full() { return clients.length >= c.max; }
        function drop(client) { clients = clients.filter(function(k) { return k !== client; }); }
        function pulse() {
            if (!pending.length || (!idle.length && full())) return;
            var item = pending.shift();
            if (idle.length) return give(idle.pop(), item, false);
            newClient(item);
        }
        function give(client, item, isNew) {
            if (isNew) pool.emit('connect', client);
            pool.emit('acquire', client);
            var released = false;
            client.release = function(err) {
                if (released) throw new Error('released twice');
                released = true;
                pool.emit('release', err, client);
                if (err) { drop(client); setImmediate(function() { pool.emit('remove', client); pulse(); }); return; }
                idle.push(client); pulse();
            };
            if (item.timedOut) return client.release();
            item.callback(undefined, client, client.release);
        }
        function newClient(item) {
            var client = {}, over = false;
            clients.push(client); server.dials++;
            function end(err) {
                if (over) return;
                over = true; clearTimeout(tid);
                if (err) { drop(client); pulse(); if (!item.timedOut) item.callback(err, undefined, function() {}); return; }
                give(client, item, true);
            }
            var tid = setTimeout(end, c.connectionTimeoutMillis, new Error('Connection terminated due to connection timeout'));
            if (server.mode !== 'silent') setImmediate(end, server.mode === 'ok' ? undefined : server.mode);
        }
        pool.connect = function(cb) {
            if (!full() && !idle.length) return newClient({ callback: cb });
            if (idle.length) process.nextTick(pulse);
            var item = { callback: function(err, client, done) { clearTimeout(tid); cb(err, client, done); } };
            var tid  = setTimeout(function() {
                pending = pending.filter(function(i) { return i !== item; });
                item.timedOut = true;
                cb(new Error('timeout exceeded when trying to connect'));
            }, c.connectionTimeoutMillis);
            pending.push(item);
        };
        pool.query = function(sql, values, cb) {
            if (typeof values === 'function') cb = values;
            pool.connect(function(err, client) {
                if (err) return cb(err);
                setImmediate(function() { client.release(); cb(undefined, { rows: [] }); });
            });
        };
        return pool;
    };`;

before(function() {
    var dir = path.join(TMP, 'node_modules/pg');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), PG);
    setPath('project', TMP);
});
after(function() {
    fs.rmSync(TMP, { recursive: true, force: true });
    delete global.__b1197;
});

var seq = 0;

/**
 * Opens the shipped connector: its boot ping leaves one idle client in the pool.
 *
 * @inner
 * @param {object} extra - more entry keys
 * @returns {Promise<{server: object, pool: object, ask: function(): Promise, logs: function(): string[]}>}
 */
async function open(extra) {
    var db        = 'pgq_' + (++seq);
    var server    = SERVERS[db] = { mode: 'ok', dials: 0 };
    var Connector = require(path.join(FW, 'core/connectors/postgresql/lib/connector.js'));
    var pool      = await new Promise(function(ok, ko) {
        new Connector(Object.assign({ connector: 'postgresql', database: db, username: 'app', password: 'x', connectionLimit: 4, connectionTimeout: 600 }, extra))
            .onReady(function(err, conn) { err ? ko(err) : ok(conn); });
    });
    assert.equal(pool.idleCount, 1, 'the boot left one idle client');
    server.dials = 0;
    return {
        server: server, pool: pool,
        ask: function() {
            var t0 = Date.now();
            return new Promise(function(next) {
                pool.connect(function(err, client) { next({ err: err || null, client: client, ms: Date.now() - t0 }); });
            });
        },
        logs: function() { return lines.filter(function(l) { return l.indexOf(db) > -1; }); }
    };
}

/** @inner @returns {Promise<void>} resolves after `ms` */
function wait(ms) {
    return new Promise(function(next) { setTimeout(next, ms); });
}

describe('01 - #B1197: an unanswered dial for a queued caller is cut at `retryTimeout`', { concurrency: true }, function() {

    it('three callers at once beside one idle client: the first is served, the two others are cut', async function() {
        var db = await open({ retryTimeout: 120 });
        db.server.mode = 'silent';
        var all = await Promise.all([db.ask(), db.ask(), db.ask()]);
        assert.equal(all[0].err, null);
        assert.equal(db.server.dials, 2);
        all.slice(1).forEach(function(r) {
            assert.equal(r.err && r.err.code, 'ETIMEDOUT', r.err && r.err.message);
            assert.ok(r.ms >= 110 && r.ms < 400, r.ms + ' ms');
        });
    });

    it('a caller queued behind a client that goes away is cut too, counted from its dial', async function() {
        var db    = await open({ retryTimeout: 120, connectionLimit: 1 });
        var first = await db.ask();
        db.server.mode = 'silent';
        var second = db.ask();
        await wait(200); // a busy pool: longer than the limit, and it does not count
        var t0 = Date.now();
        first.client.release(new Error('lost'));
        var r = await second, dialled = Date.now() - t0;
        assert.equal(r.err && r.err.code, 'ETIMEDOUT', r.err && r.err.message);
        assert.ok(dialled >= 110 && dialled < 350, dialled + ' ms after the dial');
    });
});

describe('01b - #B1197: the clock that starts is the one of the caller the pool dials for', { concurrency: true }, function() {

    it('the next in the queue waits for a full pool, so its own clock starts later', async function() {
        var db = await open({ retryTimeout: 150, connectionLimit: 2, connectionTimeout: 900 });
        db.server.mode = 'silent';
        // the first keeps the idle client, the second is dialled for, the third waits for a full pool
        var all = await Promise.all([db.ask(), db.ask(), db.ask()]);
        assert.equal(all[0].err, null);
        assert.ok(all[1].ms >= 140 && all[1].ms < 280, 'the second: ' + all[1].ms + ' ms');
        assert.ok(all[2].ms >= 285 && all[2].ms < 600, 'the third, from the start of the outage: ' + all[2].ms + ' ms');
    });
});

describe('02 - #B1197: a queued caller\'s dial that times out is a failed dial', { concurrency: true }, function() {

    it('it is tried again while the budget lasts, and the caller is served once the server answers', async function() {
        var db = await open({ retryTimeout: 3000, connectionTimeout: 150 });
        db.server.mode = 'silent';
        setTimeout(function() { db.server.mode = 'ok'; }, 220);
        var all = await Promise.all([db.ask(), db.ask(), db.ask()]);
        all.forEach(function(r) { assert.equal(r.err, null, r.err && r.err.message); });
        assert.equal(db.logs().filter(function(l) { return /^warn .*cannot be reached/.test(l); }).length, 1, 'one warning for the outage');
    });
});

describe('03 - #B1197: what must not change  (controls)', { concurrency: true }, function() {

    it('a busy pool is not cut by `retryTimeout`', async function() {
        var db    = await open({ retryTimeout: 80, connectionLimit: 1 });
        var first = await db.ask(), second = db.ask();
        setTimeout(function() { first.client.release(); }, 250);
        var r = await second;
        assert.equal(r.err, null, r.err && r.err.message);
        assert.ok(r.ms >= 240, r.ms + ' ms');
        assert.deepEqual(db.logs(), []);
    });

    it('a pool that stays busy past `connectionTimeout` is reported at once, without a retry or a warning', async function() {
        var db = await open({ retryTimeout: 2000, connectionLimit: 1, connectionTimeout: 120 });
        await db.ask();
        var r = await db.ask();
        assert.match(r.err.message, /^timeout exceeded when trying to connect/);
        assert.ok(r.ms < 400, r.ms + ' ms');
        assert.equal(db.server.dials, 0);
        assert.deepEqual(db.logs(), []);
    });

    it('many callers of a small pool are all served, and nothing is logged', async function() {
        var db  = await open({ retryTimeout: 500, connectionLimit: 2 });
        var all = await Promise.all(Array.from({ length: 12 }, function() {
            return db.ask().then(function(r) { if (r.client) r.client.release(); return r; });
        }));
        assert.equal(all.filter(function(r) { return r.err; }).length, 0);
        assert.deepEqual(db.logs(), []);
    });
});
