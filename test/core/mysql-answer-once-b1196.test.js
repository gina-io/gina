/**
 * #B1196 — a MySQL connection lost during the prepare step answered an entity method twice.
 *
 * mysql2's `execute()` queues two commands, the prepare and the execute, and both hold
 * the caller's callback. When the connection is lost while the first one waits, mysql2
 * answers both, with the SAME error object (measured on 3.23.3). An entity method called
 * with a callback then ran it twice, and the method's promise rejected with a message that
 * named the SQL file twice, because the connector prefixes the message at each answer.
 *
 * The guard is `core/connectors/mysql/lib/first-answer.js`. It is not `settle-once.js`:
 * that one also reports and swallows an exception thrown by the caller's callback, which
 * the MySQL connector has always let through.
 *
 * Harness: the REAL factory over a fake pool whose `execute()` answers as mysql2 does.
 *
 *   §01 a connection lost during the prepare step: one answer, the file named once, with a
 *       callback and with a promise; the inspector's index listener too  [red pre-fix]
 *   §02 controls: a result, an error answered once, two calls of one method, and a callback
 *       that throws
 *   §03 firstAnswer                                                      [red pre-fix]
 *
 * Run: node --test test/core/mysql-answer-once-b1196.test.js
 */
'use strict';

process.env.NODE_ENV_IS_DEV = 'false';
process.env.GINA_LOG_STDOUT = 'true';

var path   = require('path');
var fs     = require('fs');
var os     = require('os');
var { describe, it, after } = require('node:test');
var assert = require('node:assert/strict');

var FW   = path.resolve(require('../fw'));
var REPO = path.resolve(__dirname, '../..');

require(FW + '/helpers');
setPath('gina', { core: path.join(FW, 'core') });

var quiet   = { log: function() {}, info: function() {}, debug: function() {}, warn: function() {}, error: function() {} };
var libStub = {
    logger: quiet, inherits: require(FW + '/lib/inherits/src/main.js'), merge: require(FW + '/lib/merge/src/main.js'),
    helpers: {}, math: {}, Config: function Config() {}, connectorError: require(FW + '/lib/connector-error')
};

/** @inner puts a stub in place of a module */
function stub(id, exported) {
    require.cache[id] = { id: id, filename: id, loaded: true, exports: exported };
}
[ require.resolve(path.join(FW, 'core/gna')), require.resolve(REPO) ].forEach(function(id) {
    stub(id, { lib: libStub, onError: function() {} });
});
stub(require.resolve(path.join(FW, 'lib')), libStub);
stub(require.resolve(path.join(FW, 'core/config')), libStub.Config);
libStub.Model = require(path.join(FW, 'lib/model'));

var TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b1196-'));
after(function() { fs.rmSync(TMP, { recursive: true, force: true }); });

/** @inner the error mysql2 reports for a lost connection */
function lost() {
    return Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true });
}

/** @inner a pool that answers each `execute()` with `answer(cb)`, on a later tick */
function poolThat(answer) {
    return { execute: function(sql, values, cb) { setImmediate(answer, cb); } };
}

/** @inner what mysql2 does when the connection is lost during the prepare step */
function lostAtPrepare(cb) {
    var err = lost();
    cb(err);
    cb(err);
}

var seq = 0;

/**
 * Builds the `User` entity of a real model directory, with one method, `add`.
 *
 * @inner
 * @param {object} pool - what the connector uses as its pool
 * @returns {object} the entity's prototype
 */
function user(pool) {
    var db    = 'db' + (++seq);
    var model = path.join(TMP, 'models', db);
    fs.mkdirSync(path.join(model, 'entities'), { recursive: true });
    fs.mkdirSync(path.join(model, 'sql/user'), { recursive: true });
    fs.writeFileSync(path.join(model, 'entities/user.js'), 'module.exports = function UserEntity() {};\n');
    fs.writeFileSync(path.join(model, 'sql/user/add.sql'), 'INSERT INTO t (v) VALUES (1)\n');
    setPath('bundle', TMP);
    return require(path.join(FW, 'core/connectors/mysql/index.js'))(pool, { model: 'm', bundle: 'b', database: db, scope: 'local' }).User.prototype;
}

/** @inner @returns {Promise<void>} once every answer queued so far has been given */
function settled() {
    return new Promise(function(next) { setImmediate(function() { setImmediate(next); }); });
}

/** @inner how many times a message names the SQL file */
function named(err) {
    return err.message.split('add.sql ]').length - 1;
}

describe('01 - #B1196: a connection lost during the prepare step', function() {

    it('a callback runs once, with one transient error that names the file once', async function() {
        var answers = [];
        user(poolThat(lostAtPrepare)).add(function(err) { answers.push(err); });
        await settled();
        assert.equal(answers.length, 1);
        assert.equal(named(answers[0]), 1, answers[0].message);
        assert.equal(answers[0].transientReason, 'mysql:connection-lost');
    });

    it('a promise rejects with an error that names the file once', async function() {
        var err = await user(poolThat(lostAtPrepare)).add().then(function() { return null; }, function(e) { return e; });
        assert.equal(named(err), 1, err.message);
        assert.equal(err.isTransient, true);
    });

    it('the inspector\'s index listener answers once', async function() {
        var before = process.listeners('inspector#indexes'), answers = [];
        process.env.NODE_ENV_IS_DEV = 'true';
        try { user(poolThat(lostAtPrepare)); } finally { process.env.NODE_ENV_IS_DEV = 'false'; }
        var mine = process.listeners('inspector#indexes').filter(function(l) { return before.indexOf(l) < 0; });
        assert.equal(mine.length, 1, 'the listener is registered in dev mode');
        process.removeListener('inspector#indexes', mine[0]);
        mine[0](function(err, driver) { answers.push([err && err.code, driver]); });
        await settled();
        assert.deepEqual(answers, [['PROTOCOL_CONNECTION_LOST', 'mysql']]);
    });
});

describe('02 - #B1196: what must not change  (controls)', function() {

    it('a result reaches the callback and the promise', async function() {
        var entity = user(poolThat(function(cb) { cb(null, { affectedRows: 1, insertId: 7 }); })), answers = [];
        entity.add(function(err, res) { answers.push([err, res]); });
        assert.deepEqual(await entity.add(), { changes: 1, insertId: 7 });
        assert.deepEqual(answers, [[null, { changes: 1, insertId: 7 }]]);
    });

    it('two calls of one method get an answer each', async function() {
        var entity = user(poolThat(lostAtPrepare)), answers = [];
        entity.add(function() { answers.push('first'); });
        entity.add(function() { answers.push('second'); });
        await settled();
        assert.deepEqual(answers.filter(function(a, i) { return answers.indexOf(a) === i; }), ['first', 'second']);
    });

    it('an exception thrown by the callback still goes up to the driver', async function() {
        var thrown = null;
        user(poolThat(function(cb) { try { cb(lost()); } catch (e) { thrown = e; } })).add(function() { throw new Error('mine'); });
        await settled();
        assert.equal(thrown && thrown.message, 'mine');
    });
});

describe('03 - #B1196: firstAnswer', function() {

    it('passes the first call on, with its arguments, its `this` and its result, and drops the others', function() {
        var firstAnswer = require(path.join(FW, 'core/connectors/mysql/lib/first-answer.js'));
        var calls = [], target = {};
        var once  = firstAnswer(function() { calls.push([this].concat(Array.prototype.slice.call(arguments))); return 'r'; });
        assert.equal(once.call(target, null, 'rows', 'fields'), 'r');
        assert.equal(once.call(target, new Error('late')), undefined);
        assert.equal(calls.length, 1);
        assert.equal(calls[0][0], target);
        assert.deepEqual(calls[0].slice(1), [null, 'rows', 'fields']);
    });
});
