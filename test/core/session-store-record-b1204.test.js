'use strict';
/**
 * #B1204, #B1205 — what a session store writes when the record changed while the request was running.
 *
 * - #B1204: a session loaded from the store replaces its record and never creates it: a record removed
 *   meanwhile stays removed. A new session creates its record, once.
 * - #B1205: `touch()` extends the record as it is now, so what another request saved is kept.
 *
 * The six REAL store files run here, over clients that keep their records in memory: SQLite is a real
 * database, the others reproduce the documented semantics of the writes used (an absent key, a stale CAS,
 * `XX`, `upsert: false`, a CQL write that creates an absent row). No server is needed.
 *
 * Red-first: GINA_CONNECTORS_DIR=<the pre-change core/connectors> node --test <this file>.
 */
var { describe, it } = require('node:test');
var assert       = require('node:assert/strict');
var fs           = require('fs');
var path         = require('path');
var EventEmitter = require('events');

var FW         = require('../fw');
var CONNECTORS = process.env.GINA_CONNECTORS_DIR || path.join(FW, 'core/connectors');
var RECORD     = path.join(CONNECTORS, 'session-record.js');

// ─── express-session's part: a base Store that builds a loaded session through createSession() ───

function Store() { EventEmitter.call(this); }
Object.setPrototypeOf(Store.prototype, EventEmitter.prototype);
Store.prototype.createSession = function (req, sess) { return Object.assign(newSession(), sess); };

/** A request's new session: an object with a cookie, one hour long. */
function newSession(data) { return Object.assign({ cookie: { originalMaxAge: 3600000, maxAge: 3600000 } }, data); }

var quiet = { debug: function () {}, log: function () {}, info: function () {}, warn: function () {}, error: function () {} };

/** The real store file, compiled with the few framework globals it reads at load. */
function load(file) {
    var real = path.join(CONNECTORS, file), dir = path.dirname(real), mod = { exports: {} };
    var req  = function (id) {
        if (/core\/gna$/.test(id)) { return { lib: { logger: quiet, helpers: { dateFormat: {} } } }; }
        if (/debug$/.test(id))     { return function () { return function () {}; }; }
        return require(id[0] === '.' ? path.resolve(dir, id) : id);
    };
    new Function('require', 'module', 'exports', '_', 'getPath', 'getConfig', 'getContext', fs.readFileSync(real, 'utf8'))(
        req, mod, mod.exports, function (p) { return p; }, function () { return ''; },
        function () { return { demo: { dev: {} } }; }, function () { return { env: 'dev' }; });
    return mod.exports({ Store: Store }, 'demo');
}

function named(name) { var e = new Error(name); e.name = name; return e; }

// ─── one client per store: `raw` reads the stored JSON, `put` writes it as another request would, `drop` removes it ───

function couchbase() {
    var db = new Map(), n = 0, c = { fail: null, beforeReplace: null };
    function put(k, v, ttl) { db.set(k, { v: v, cas: String(++n), ttl: ttl }); return { cas: String(n) }; }
    function answer(run, cb) {
        var p = new Promise(function (ok) { ok(run()); });
        if (cb) { p.then(function (r) { cb(null, r); }); p.catch(function (e) { cb(e, null); }); } // as SDK 4.4.4 does: a failed callback-form call also leaves an unhandled rejection
        return p;
    }
    return { c: c, raw: function () { return db.has('sess:s1') ? db.get('sess:s1').v : null; }, ttl: function () { return db.get('sess:s1').ttl; },
        put: function (v) { put('sess:s1', v, 3600); }, drop: function () { db.delete('sess:s1'); },
        fields: { client: {
            get: function (k) { return answer(function () { if (!db.has(k)) { throw named('DocumentNotFoundError'); } return { value: db.get(k).v, cas: db.get(k).cas }; }); },
            upsert: function (k, v, o, cb) { return answer(function () { if (c.fail) { throw c.fail; } return put(k, v, o.expiry); }, cb); },
            replace: function (k, v, o, cb) { return answer(function () {
                if (c.beforeReplace) { c.beforeReplace(); }
                if (c.fail) { throw c.fail; }
                if (!db.has(k)) { throw named('DocumentNotFoundError'); }
                if (o.cas && o.cas !== db.get(k).cas) { throw named('CasMismatchError'); }
                return put(k, v, o.expiry);
            }, cb); }
        } } };
}
function redis() {
    var db = new Map(), c = { fail: null };
    return { c: c, raw: function () { return db.has('sess:s1') ? db.get('sess:s1').v : null; }, ttl: function () { return db.get('sess:s1').ttl; },
        put: function (v) { db.set('sess:s1', { v: v, ttl: 3600 }); }, drop: function () { db.delete('sess:s1'); },
        fields: { client: {
            setex: function (k, ttl, v, cb) { if (c.fail) { return cb(c.fail); } db.set(k, { v: v, ttl: ttl }); cb(null, 'OK'); },
            set: function (k, v, ex, ttl, xx, cb) {
                assert.deepEqual([ex, xx], ['EX', 'XX']);
                if (c.fail) { return cb(c.fail); }
                if (!db.has(k)) { return cb(null, null); }
                db.set(k, { v: v, ttl: ttl }); cb(null, 'OK');
            },
            expire: function (k, ttl, cb) { if (db.has(k)) { db.get(k).ttl = ttl; } cb(null, db.has(k) ? 1 : 0); }
        } } };
}
function mongodb() {
    var db = new Map(), c = { fail: null, beforeReplace: null };
    function later(run) { return new Promise(function (ok) { if (c.fail) { throw c.fail; } ok(run()); }); }
    return { c: c, raw: function () { return db.has('s1') ? db.get('s1').sess : null; }, ttl: function () { return Math.round((db.get('s1').expiresAt - Date.now()) / 1000); },
        put: function (v) { db.set('s1', { _id: 's1', sess: v, expiresAt: new Date() }); }, drop: function () { db.delete('s1'); },
        fields: { _ensureTTL: function (cb) { cb(null); }, _coll: {
            findOne: function (q) { return later(function () { return db.get(q._id) || null; }); },
            replaceOne: function (q, doc, o) { return later(function () { if (db.has(q._id) || o.upsert) { db.set(q._id, doc); } }); },
            updateOne: function (q, u) { return later(function () {
                if (c.beforeReplace) { c.beforeReplace(); }
                var d = db.get(q._id);
                if (d && (!('sess' in q) || q.sess === d.sess)) { db.set(q._id, Object.assign({}, d, u.$set)); }
            }); }
        } } };
}
function scylladb() {
    var db = new Map(), c = { fail: null };
    return { c: c, raw: function () { return db.has('s1') ? db.get('s1').v : null; }, ttl: function () { return db.get('s1').ttl; },
        put: function (v) { db.set('s1', { v: v, ttl: 3600 }); }, drop: function () { db.delete('s1'); },
        fields: { table: 't', client: { execute: function (q, p) { return new Promise(function (ok) {
            if (c.fail && !/^SELECT/.test(q)) { throw c.fail; }
            if (/^SELECT/.test(q)) { return ok({ rows: db.has(p[0]) ? [{ sess: db.get(p[0]).v }] : [] }); }
            if (/^INSERT/.test(q)) { db.set(p[0], { v: p[1], ttl: p[2] }); } else { db.set(p[2], { v: p[1], ttl: p[0] }); } // both create an absent row
            ok({ rows: [] });
        }); } } } };
}
function sqlite() {
    var DatabaseSync = require(path.join(FW, 'lib/sqlite-driver')).getDatabaseSync(), db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE sessions (sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL)');
    // the statements of the shipped constructor, prepared on this database
    var fields = {};
    fs.readFileSync(path.join(CONNECTORS, 'sqlite/lib/session-store.js'), 'utf8')
        .replace(/this\.(_stmt\w+)\s*= this\.db\.prepare\('([^']+)'\)/g, function (all, name, sql) { fields[name] = db.prepare(sql); return all; });
    function row() { return db.prepare("SELECT data, expires FROM sessions WHERE sid = 'sess:s1'").get(); }
    return { c: {}, raw: function () { return row() ? row().data : null; }, ttl: function () { return row().expires - Math.floor(Date.now() / 1000); },
        put: function (v) { db.prepare('INSERT OR REPLACE INTO sessions (sid, data, expires) VALUES (?, ?, ?)').run('sess:s1', v, Math.floor(Date.now() / 1000) + 60); },
        drop: function () { db.exec('DELETE FROM sessions'); }, fields: fields };
}

var STORES = [
    ['couchbase v4', 'couchbase/lib/session-store.v4.js', couchbase],
    ['couchbase v3', 'couchbase/lib/session-store.v3.js', couchbase],
    ['mongodb',      'mongodb/lib/session-store.js',      mongodb],
    ['redis',        'redis/lib/session-store.js',        redis],
    ['scylladb',     'scylladb/lib/session-store.js',     scylladb],
    ['sqlite',       'sqlite/lib/session-store.js',       sqlite]
];

/** A store over a fresh client. `call` resolves with the error its callback receives, `undefined` read as null. */
function scene(file, client) {
    var StoreClass = load(file), s = client(), store = Object.create(StoreClass.prototype);
    Store.call(store);
    Object.assign(store, { prefix: 'sess:', ttl: null }, s.fields);
    s.call = function (method, sess) {
        return new Promise(function (ok) { store[method]('s1', sess, function (err) { ok(err || null); }); });
    };
    /** What a request gets: the stored record, through the store's own createSession(). */
    s.loaded = function (data) { s.put(JSON.stringify(newSession(data))); return store.createSession({}, JSON.parse(s.raw())); };
    s.json   = function () { return JSON.parse(s.raw()); };
    return s;
}

STORES.forEach(function (t) {

    describe('#B1204 #B1205 ' + t[0], function () {

        ['set', 'touch'].forEach(function (method) {
            it(method + '() of a loaded session does not create its record again once it has been removed', async function () {
                var s = scene(t[1], t[2]), sess = s.loaded({ user: 'ada' });
                s.drop();
                assert.equal(await s.call(method, sess), null, 'skipped, without an error');
                assert.equal(s.raw(), null);
            });
        });

        it('a new session creates its record, saves it again, and does not create it twice', async function () {
            var s = scene(t[1], t[2]), sess = newSession({ user: 'bob' });
            assert.equal(await s.call('set', sess), null);
            assert.equal(s.json().user, 'bob');
            assert.ok(Math.abs(s.ttl() - 3600) <= 1, 'ttl ' + s.ttl());
            sess.step = 2;
            assert.equal(await s.call('set', sess), null);
            assert.equal(s.json().step, 2);
            s.drop();
            assert.equal(await s.call('set', sess), null);
            assert.equal(s.raw(), null);
        });

        it('CONTROL: set() of a loaded session replaces the record that is there, with its ttl', async function () {
            var s = scene(t[1], t[2]), sess = s.loaded({ user: 'ada' });
            sess.theme = 'dark';
            assert.equal(await s.call('set', sess), null);
            assert.deepEqual([s.json().user, s.json().theme], ['ada', 'dark']);
            assert.ok(Math.abs(s.ttl() - 3600) <= 1, 'ttl ' + s.ttl());
        });

        it('touch() keeps what another request saved meanwhile, and extends the record', async function () {
            var s = scene(t[1], t[2]), sess = s.loaded({ user: 'ada' });
            s.put(JSON.stringify(newSession({ user: 'ada', theme: 'dark' })));
            assert.equal(await s.call('touch', sess), null);
            assert.equal(s.json().theme, 'dark');
            assert.ok(Math.abs(s.ttl() - 3600) <= 1, 'ttl ' + s.ttl());
        });

        if (t[0] !== 'sqlite') { // its statements run in the process: no server to fail
            it('a write that fails for another reason still reports its error, and creates nothing', async function () {
                var s = scene(t[1], t[2]), sess = s.loaded({ user: 'ada' }), before = s.raw(), boom = named('TimeoutError');
                s.c.fail = boom;
                assert.equal(await s.call('set', sess), boom);
                if (t[0] !== 'redis') { assert.equal(await s.call('touch', sess), boom); } // EXPIRE writes no record
                assert.equal(s.raw(), before);
            });

            it('a first save that failed can be made again: the record is still created', async function () {
                var s = scene(t[1], t[2]), sess = newSession({ user: 'bob' });
                s.c.fail = named('TimeoutError');
                assert.equal((await s.call('set', sess)).name, 'TimeoutError');
                s.c.fail = null;
                assert.equal(await s.call('set', sess), null);
                assert.equal(s.json().user, 'bob');
            });
        }

        if (t[0] !== 'redis' && t[0] !== 'sqlite') { // these two move the expiry and leave the record alone
            it('touch() writes the request\'s cookie: a lifetime changed alone reaches the record', async function () {
                var s = scene(t[1], t[2]), sess = s.loaded({ user: 'ada' });
                sess.cookie.originalMaxAge = sess.cookie.maxAge = 7200000;
                assert.equal(await s.call('touch', sess), null);
                assert.deepEqual([s.json().cookie.originalMaxAge, s.json().user], [7200000, 'ada']);
            });
        }

        if (/couchbase|mongodb/.test(t[0])) { // a conditional write; ScyllaDB's is not, see its set()
            it('touch() leaves a record that changes between its read and its write to that other write', async function () {
                var s = scene(t[1], t[2]), sess = s.loaded({ user: 'ada' }), other = JSON.stringify(newSession({ user: 'ada', theme: 'late' }));
                s.c.beforeReplace = function () { s.put(other); };
                assert.equal(await s.call('touch', sess), null, 'not an error');
                assert.equal(s.raw(), other);
            });
        }
    });
});

describe('#B1204 session-record', function () {

    it('refresh() reads a string, a Buffer or an object, and answers null when there is no record', function () {
        var r = require(RECORD), sess = { cookie: { originalMaxAge: 5 }, user: 'old' };
        var want = { cookie: { originalMaxAge: 5 }, user: 'now' };
        [JSON.stringify({ cookie: {}, user: 'now' }), Buffer.from('{"cookie":{},"user":"now"}'), { cookie: {}, user: 'now' }].forEach(function (raw) {
            assert.deepEqual(JSON.parse(r.refresh(raw, sess)), want);
        });
        assert.equal(JSON.parse(r.refresh('{"cookie":{}}', sess, 'T')).lastModified, 'T');
        [null, undefined, '', 'null'].forEach(function (raw) { assert.equal(r.refresh(raw, sess), null); });
        assert.throws(function () { r.refresh('{broken', sess); }, SyntaxError);
    });

    it('isNamed() matches the class name exactly and survives an error that cannot be read', function () {
        var r = require(RECORD);
        assert.equal(r.isNamed(named('DocumentNotFoundError'), 'DocumentNotFoundError'), true);
        assert.equal(r.isNamed(named('DesignDocumentNotFoundError'), 'DocumentNotFoundError'), false);
        assert.equal(r.isNamed(null, 'DocumentNotFoundError'), false);
        assert.equal(r.isNamed({ get name() { throw new Error('unreadable'); } }, 'DocumentNotFoundError'), false);
    });

    it('track() leaves a store alone when its base class builds no session', function () {
        function Base() {} function Mine() {}
        require(RECORD).track(Mine, Base);
        assert.equal(Mine.prototype.createSession, undefined);
        assert.equal(require(RECORD).isStored(null), false);
    });
});

// #B1207 — Redis and SQLite: a cookie lifetime changed alone reaches the store through touch(), not set()
[['redis', 'redis/lib/session-store.js', redis], ['sqlite', 'sqlite/lib/session-store.js', sqlite]].forEach(function (t) {

    describe('#B1207 ' + t[0] + ': touch() and the cookie lifetime', function () {

        /** A scene whose Redis stand-in also answers GET, from the record the scene holds. */
        function lifetimeScene() {
            var s = scene(t[1], t[2]);
            if (t[0] === 'redis') { s.fields.client.get = function (k, cb) { if (s.c.fail) { return cb(s.c.fail); } cb(null, s.raw()); }; }
            return s;
        }

        it('a lifetime changed alone reaches the record, with the rest of the record as it is now', async function () {
            var s = lifetimeScene(), sess = s.loaded({ user: 'ada' });
            s.put(JSON.stringify(newSession({ user: 'ada', theme: 'late' }))); // another request saved meanwhile
            sess.cookie.originalMaxAge = sess.cookie.maxAge = 7200000;
            assert.equal(await s.call('touch', sess), null);
            assert.deepEqual([s.json().cookie.originalMaxAge, s.json().user, s.json().theme], [7200000, 'ada', 'late']);
            assert.ok(Math.abs(s.ttl() - 7200) <= 1, 'ttl ' + s.ttl());
        });

        it('CONTROL: an unchanged lifetime moves the expiry only and leaves the record\'s bytes alone', async function () {
            var s = lifetimeScene(), sess = s.loaded({ user: 'ada' }), before = s.raw();
            assert.equal(await s.call('touch', sess), null);
            assert.equal(s.raw(), before);
            assert.ok(Math.abs(s.ttl() - 3600) <= 1, 'ttl ' + s.ttl());
        });

        it('a lifetime changed on a session whose record is gone does not create it again', async function () {
            var s = lifetimeScene(), sess = s.loaded({ user: 'ada' });
            s.drop();
            sess.cookie.originalMaxAge = sess.cookie.maxAge = 7200000;
            assert.equal(await s.call('touch', sess), null);
            assert.equal(s.raw(), null);
        });

        if (t[0] === 'redis') {
            it('a GET that fails is reported, and nothing is written', async function () {
                var s = lifetimeScene(), sess = s.loaded({ user: 'ada' }), before = s.raw();
                sess.cookie.originalMaxAge = sess.cookie.maxAge = 7200000;
                s.c.fail = named('ConnectionError');
                assert.equal((await s.call('touch', sess)).name, 'ConnectionError');
                assert.equal(s.raw(), before);
            });
        }
    });
});

describe('#B1207 session-record: lifetimeChanged()', function () {

    it('is true only for a loaded session whose lifetime differs from the one it was loaded with', function () {
        var r = require(RECORD), Mine = function () {};
        Mine.prototype = Object.create(Store.prototype); r.track(Mine, Store);
        var store = new Mine(), loaded = store.createSession({}, JSON.parse(JSON.stringify(newSession({ user: 'ada' }))));
        assert.equal(r.lifetimeChanged(loaded), false, 'as loaded');
        loaded.cookie.originalMaxAge = loaded.cookie.maxAge = 7200000;
        assert.equal(r.lifetimeChanged(loaded), true, 'changed');
        assert.equal(r.lifetimeChanged(newSession({ user: 'bob' })), false, 'a new session');
        assert.equal(r.lifetimeChanged(null), false);
    });
});
