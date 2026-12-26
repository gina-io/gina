/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */
'use strict';

/**
 * #B1313 — the Couchbase session store (driver 4.x) handed every error of the
 * driver to express-session as `ENOENT`, which express-session reads as « no
 * session found »: a timeout while a session was read gave a signed-in visitor a
 * new, anonymous session.
 *
 * The shipped `get()` is cut out of the store and run, with the bindings it closes
 * over passed in; the client is a stand-in whose errors have the shape of the
 * driver's (a class name, no `code`). `GINA_B1313_STORE_SRC` names another copy of
 * the store, to run this file red-first against the code before the fix: 02 to 05
 * and 07 fail there, 01 and 06 pass.
 *
 * Run standalone: node --test test/core/session-store-get-error-b1313.test.js
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('node:fs');
var path   = require('node:path');

var FW            = require('../fw');
var CONNECTORS    = path.join(FW, 'core', 'connectors');
var STORE_SRC     = process.env.GINA_B1313_STORE_SRC || path.join(CONNECTORS, 'couchbase', 'lib', 'session-store.v4.js');
var settleOnce    = require(path.join(CONNECTORS, 'settle-once.js'));
var sessionRecord = require(path.join(CONNECTORS, 'session-record.js'));

var DECLARATION = 'CouchbaseStore.prototype.get = ';

/** Errors with the shape of the driver's: a class, a name, no `code`. */
class CouchbaseError extends Error {
    constructor(message) { super(message); this.name = this.constructor.name; }
}
class DocumentNotFoundError extends CouchbaseError {}
class DesignDocumentNotFoundError extends CouchbaseError {}
class UnambiguousTimeoutError extends CouchbaseError {}

/**
 * Cuts `get()` out of the store by brace-matching and compiles it with the names
 * that it closes over.
 *
 * @returns {function(string, function)} The shipped method.
 * @inner
 */
function shippedGet() {
    var src = fs.readFileSync(STORE_SRC, 'utf8');
    var at  = src.indexOf(DECLARATION);
    assert.ok(at > -1 && src.indexOf(DECLARATION, at + 1) === -1, 'get() is declared once');
    var start = at + DECLARATION.length, depth = 0, i = src.indexOf('{', start);
    for (; i < src.length; i++) {
        if (src[i] === '{') { depth++; }
        else if (src[i] === '}' && --depth === 0) { break; }
    }
    var quiet = { debug: function () {}, error: function () {}, warn: function () {} };
    return new Function('settleOnce', 'sessionRecord', 'console', 'debug', 'noop', 'bundle', 'return ' + src.slice(start, i + 1))(
        settleOnce, sessionRecord, quiet, function () {}, function () {}, 'demo'
    );
}

/**
 * Reads one session through the shipped `get()`.
 *
 * @param   {function(): Promise} answer - What the driver's `get()` returns.
 * @returns {Promise<Array<Array>>} The arguments of every call of the callback.
 * @inner
 */
async function read(answer) {
    var calls = [];
    await shippedGet().call({ prefix: 'sess:', client: { get: answer } }, 'abc', function () {
        calls.push(Array.prototype.slice.call(arguments));
    });
    await new Promise(function (resolve) { setImmediate(resolve); });
    return calls;
}

describe('session store, couchbase driver 4.x: an error while a session is read (#B1313)', function () {

    it('01 - control: a stored session is returned', async function () {
        var calls = await read(function () { return Promise.resolve({ value: { user: { id: 'u1' } } }); });
        assert.deepEqual(calls, [[null, { user: { id: 'u1' } }]]);
    });

    it('02 - a session that is not stored is an absence, without an error', async function () {
        var calls = await read(function () { return Promise.reject(new DocumentNotFoundError('document not found')); });
        assert.equal(calls.length, 1, 'the callback is called once');
        assert.ok(!calls[0][0], 'no error: ' + (calls[0][0] && calls[0][0].code));
        assert.ok(!calls[0][1], 'no session');
    });

    [ ['a timeout', UnambiguousTimeoutError], ['a lost connection', CouchbaseError], ['a class whose name only contains the other', DesignDocumentNotFoundError] ].forEach(function (pair, n) {
        it('0' + (3 + n) + ' - ' + pair[0] + ' reaches the caller as it is, never as « no session »', async function () {
            var err   = new pair[1]('it failed');
            var calls = await read(function () { return Promise.reject(err); });
            assert.equal(calls.length, 1, 'the callback is called once');
            assert.equal(calls[0][0], err, 'the error of the driver');
            assert.notEqual(calls[0][0].code, 'ENOENT', 'express-session reads this code as « no session found »');
        });
    });

    it('06 - an error that has a code keeps it', async function () {
        var err   = Object.assign(new CouchbaseError('refused'), { code: 'ECONNREFUSED' });
        var calls = await read(function () { return Promise.reject(err); });
        assert.equal(calls[0][0], err);
        assert.equal(calls[0][0].code, 'ECONNREFUSED');
    });

    it('07 - a rejection without a value is still an error', async function () {
        var calls = await read(function () { return Promise.reject(undefined); });
        assert.equal(calls.length, 1, 'the callback is called once');
        assert.ok(calls[0][0] instanceof Error);
    });
});
