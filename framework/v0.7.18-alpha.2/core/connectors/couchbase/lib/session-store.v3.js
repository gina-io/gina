"use strict";
var fs              = require('fs');
var util            = require('util');

var gina            = require('../../../../core/gna');
var lib             = gina.lib;
var console         = lib.logger;

// #B432 — express-session must see exactly one callback. Each method below
// wraps `fn` at entry, so a callback that THROWS can no longer be re-invoked
// by that method's own error path (see core/connectors/settle-once.js).
var settleOnce      = require('./../../settle-once');
var sessionRecord   = require('./../../session-record'); // #B1204
/*!
 * Connect - Couchbase
 * Copyright(c) 2014 Christopher Mina <christopher.mina@gmail.com>
 *
 * MIT Licensed
 *
 * This is an adaption from connect-redis, see:
 * https://github.com/tj/connect-redis
 */

'use strict'

/**
 * Module dependencies.
 */

// #B10 fix: require debug from project node_modules — same pattern as couchbase/index.js.
var debug = require(_(getPath('project') + '/node_modules/debug'))('connect:couchbase');

/**
 * One day in seconds.
 */

var oneDay = 86400;

/**
 * No op
 */
var noop = function () {};

/**
 * Return the `CouchbaseStore` extending `express`'s session Store.
 *
 * @param {object} express session
 * @returns {Function}
 * @api public
 */

module.exports = function(session, bundle){

    /**
     * Express's session Store.
     */

    var Store = session.Store;

    /**
     * Initialize CouchbaseStore with the given `options`.
     *
     * The store does not open its own connection. `options.db` is REQUIRED and
     * must be the already-open Couchbase bucket the model layer created from
     * the bundle's `session` connector entry — obtained with
     * `getModel('session').getConnection()`. Session documents go through the
     * bucket's default collection.
     *
     * #B167 — the former self-connect fallback (host/hosts/username/password/
     * bucket/cachefile options) was removed: it called `cluster.openBucket()`,
     * an SDK v2 API that does not exist on the supported v3/v4 SDKs, so
     * reaching it always threw at bundle init. The options that only fed that
     * path were removed with it.
     *
     * @class CouchbaseStore
     * @constructor
     * @param {object}  options
     * @param {object}  options.db                        - Open Couchbase bucket (required).
     * @param {number}  [options.ttl=null]                - Expiry in seconds. Unset, the cookie's maxAge applies, then one day. Must be > 0 when set — non-positive refuses (#B207).
     * @param {string}  [options.prefix='sess:']          - Document key prefix.
     * @param {number}  [options.connectionTimeout=10000] - Connect-time timeout in ms.
     * @param {number}  [options.operationTimeout=10000]  - Per-operation timeout in ms.
     * @api public
     */

    function CouchbaseStore(options) {

        options = options || {};
        Store.call(this, options);
        this.prefix = null == options.prefix
            ? 'sess:'
            : options.prefix;

        if ( !options.db || typeof(options.db.defaultCollection) != 'function' ) {
            throw new Error('['+ bundle +'][SessionStore v3] `options.db` is required and must be an already-open '
                + 'Couchbase bucket: new CouchbaseStore({ db: getModel(\'session\').getConnection() }) — the '
                + 'zero-argument getConnection() on the model, not an entity\'s getConnection(scope, collection), '
                + 'which returns a collection. The former self-connect fallback (host/bucket/username/password '
                + 'options) was removed: it relied on the SDK v2 openBucket() API, absent from SDK v3/v4 (#B167).');
        }

        this.client = options.db.defaultCollection();

        this.client.connectionTimeout = options.connectionTimeout || 10000;
        this.client.operationTimeout = options.operationTimeout || 10000;

        // #B207 — parity with the redis/sqlite/mongodb/scylladb stores: a
        // non-positive ttl is refused at construction. couchbase collapsed 0
        // at the constructor and still upserted a ZERO expiry — a document
        // that never expires — when the cookie's decaying maxAge resolved to
        // <= 0 at set()/touch().
        if (options.ttl != null && !(options.ttl > 0)) {
            throw new Error('['+ bundle +'][SessionStore v3] `ttl` must be a positive number of seconds or unset — got '
                + JSON.stringify(options.ttl) + ' (store options). `ttl: 0` is not supported (it previously behaved as unset).');
        }
        this.ttl = options.ttl || null;
    }

    /**
     * Inherit from `Store`.
     */

    CouchbaseStore.prototype.__proto__ = Store.prototype;

    // #B1204 — set() tells a session loaded from here from a new one
    sessionRecord.track(CouchbaseStore, Store);

    /**
     * Attempt to fetch session by the given `sid`.
     *
     * @param {String} sid
     * @param {Function} fn
     * @api public
     */

    CouchbaseStore.prototype.get = async function(sid, fn){
        if ('function' !== typeof fn) { fn = noop; }
        fn = settleOnce('couchbase:session#get', fn, console);
        sid = this.prefix + sid;
        console.debug('[SessionStore v3] GET "' + sid + '"');


        // CB-BUG-2 fix: .then()/.catch() callbacks are async microtasks; the original synchronous
        // checks (if err / if !data) always ran before the Promise resolved, so data was always null
        // and every get() call returned fn() with no session. Fixed with async/await (same as v4).
        // Original broken implementation (commented out — CB-BUG-2):
        // var err = false, result = null, data = null;
        // this.client
        //     .get(sid)
        //     .then(function onData(_data) { data = _data; })
        //     .catch(function onErr(_err){ err = _err; });
        // if (err && err.code == 13) { return fn(); }
        // if (err) return fn(err);
        // if (!data || !data.value) return fn();  // ← always true: Promise not yet resolved
        var err = null, data = null, result = null;
        try {
            data = await this.client.get(sid);
        } catch (_err) {
            err = _err;
        }

        //Handle Key Not Found error
        if (err && err.code == 13) {
            return fn();
        }
        if (err) return fn(err);

        if (!data || !data.value) return fn();
        data = data.value.toString();
        console.debug('[SessionStore v3] GOT ' + data);
        try {
            result = JSON.parse(data);
        } catch (err) {
            return fn(err);
        }
        return fn(null, result);
        // if (!result || !result.value) return fn();
        // try {
        //     var data = result.value.toString();
        //     debug('GOT %s', data);
        //     result = JSON.parse( data );
        //     return fn(null, result);
        // } catch (err) {
        //     return fn(err);
        // }
    };

    /**
     * Commit the given `sess` object associated with the given `sid`.
     *
     * Stamps `sess.lastModified` (ISO 8601, UTC) when `ttl > 0`, matching the
     * redis / sqlite / mongodb / scylladb session stores.
     *
     * A new session creates its record; one loaded from the store only replaces
     * it, and the write is skipped, without an error, when the record is gone
     * (#B1204).
     *
     * @param {String} sid
     * @param {Session} sess
     * @param {Function} fn
     * @api public
     */

    CouchbaseStore.prototype.set = async function(sid, sess, fn){
        if ('function' !== typeof fn) { fn = noop; }
        fn = settleOnce('couchbase:session#set', fn, console);
        sid = this.prefix + sid;
        try {

            var maxAge = sess.cookie.maxAge
                , ttl = this.ttl || ('number' == typeof maxAge
                    ? maxAge / 1000 | 0
                    : oneDay)
                ;

            // #B207 — a resolved ttl <= 0 (decaying cookie.maxAge at/past
            // expiry) must never reach the SDK: a zero expiry stores the
            // document WITHOUT expiration, and a negative one is SDK-version-
            // dependent. No-op — the existing record keeps its original
            // expiry (mirrors the #B166 guard the sibling stores carry).
            if (ttl <= 0) {
                return fn(null);
            }

            if (ttl > 0) {
                sess.lastModified = new Date().toISOString();
            }

            // #B1204 — a session loaded from here is replaced, never created: its record may be gone by now
            var live = sess, isStored = sessionRecord.isStored(sess);
            sess = JSON.stringify(sess);

            console.debug('[SessionStore v3] SETEX "' + sid + '" ttl:' + ttl + ' ' + sess);
            // CB-BUG-3 fix: fn() was called immediately before upsert Promise resolved,
            // so writes appeared successful but were unconfirmed. Fixed with async/await.
            // Original broken implementation (commented out — CB-BUG-3):
            // var err = false, result = null;
            // this.client
            //     .upsert(sid, sess, {expiry:ttl})
            //         .then(function onResult(_result){ result = _result; })
            //         .catch(function onError(_err) { err = _err; })
            // if (err) { fn && fn(err); }
            // fn && fn(err, result);  // ← always called before upsert Promise resolves
            if ( isStored ) {
                try {
                    await this.client.replace(sid, sess, {expiry: ttl});
                } catch (replaceErr) {
                    if ( !sessionRecord.isNamed(replaceErr, 'DocumentNotFoundError') ) {
                        throw replaceErr;
                    }
                    debug('Session Set skipped: the record is gone');
                }
            } else {
                await this.client.upsert(sid, sess, {expiry: ttl});
                sessionRecord.markStored(live);
            }
            fn && fn(null);

        } catch (err) {
            fn && fn(err);
        }
    };

    /**
     * Destroy the session associated with the given `sid`.
     *
     * Removing a session that is not in the bucket is a successful delete
     * (#B577), as it is on every other session store the framework ships.
     * express-session's `regenerate()` destroys the current sid before it
     * issues a new one, and a sid that was never persisted
     * (`saveUninitialized: false`, first visit) is absent — so reporting that
     * absence as an error failed every login that rotates the session
     * (`req.login()`, and Passport >= 0.6). Every other error still reaches
     * `fn`, so a logout can never report a session gone that survived.
     *
     * @param {String}   sid  - the session id, without the store prefix.
     * @param {Function} [fn] - `fn(err)`; `err` is `null` when the document was
     *                          removed or was already absent.
     * @returns {void}
     * @api public
     *
     * @example
     * store.destroy(req.sessionID, function (err) {
     *     if (err) { return next(err); } // a real failure: timeout, auth, network
     *     // the session is gone — removed now, or already absent
     * });
     */

    CouchbaseStore.prototype.destroy = function(sid, fn){
        if ('function' !== typeof fn) { fn = noop; }
        fn = settleOnce('couchbase:session#destroy', fn, console);
        sid = this.prefix + sid;
        //this.client.remove(sid, fn);
        this.client
                .remove(sid)
                // CB-BUG-4 fix: same as session-store.v4.js — .then(fn) passes
                // MutationResult as fn's first arg. Call fn(null) explicitly on success. (#CB-BUG-4)
                .then(function onResult() { fn(null); })
                // #B577 — same as session-store.v4.js: this was `.catch(fn)`, which handed
                // a DocumentNotFoundError to express-session as a failed delete. An absent
                // document is a successful delete; it is matched on the SDK class NAME,
                // exactly (SDK 3.x sets name from the constructor, as 4.x does), so a
                // timeout or a DesignDocumentNotFoundError still fails. The read is
                // guarded: a throwing getter must not leave fn uncalled.
                .catch(function onRemoveError(err) {
                    var isAbsent = false;
                    try {
                        isAbsent = !!err && typeof(err) == 'object'
                            && ( err.name === 'DocumentNotFoundError'
                                || ( !!err.constructor && err.constructor.name === 'DocumentNotFoundError' ) );
                    } catch (readErr) {
                        isAbsent = false;
                    }
                    fn( isAbsent ? null : err );
                })
    };


    /**
     * Refresh the time-to-live for the session with the given `sid`.
     *
     * Also re-stamps `sess.lastModified` (ISO 8601, UTC) whenever `ttl > 0`.
     * The stamp is unconditional by design: the write extends the document's
     * expiry on every call, so the stamp must track every extension (#B165;
     * up to 0.7.17 the browser's session countdown started from it, #B1297). A
     * resolved ttl <= 0 is a no-op — never extend with a non-positive
     * expiry (#B207).
     *
     * Two operations: the record is read, then replaced only if nothing changed
     * it meanwhile (CAS), so what another request saved is kept (#B1205) and a
     * removed record is not created again (#B1204).
     *
     * @param {String} sid
     * @param {Session} sess
     * @param {Function} fn
     * @api public
     */

    CouchbaseStore.prototype.touch = function (sid, sess, fn) {
        if ('function' !== typeof fn) { fn = noop; }
        fn = settleOnce('couchbase:session#touch', fn, console);

        var sid = this.prefix + sid
            , maxAge = sess.cookie.maxAge
            , ttl = this.ttl || ('number' == typeof maxAge
                ? maxAge / 1000 | 0
                : oneDay)
            ;

        // #B207 — same guard as set(): never extend with a non-positive
        // expiry (zero = the document never expires; negative is SDK-version-
        // dependent). The #B166 sibling-store guards are identical.
        if (ttl <= 0) {
            return fn(null);
        }

        // #B165 — an idle-check used to gate this stamp. It compared an elapsed
        // value in MILLISECONDS against `ttl` in SECONDS, so it fired ~1000x too
        // eagerly (86.4s idle on the 86400s default). Correcting only the units
        // would have been worse: the write below refreshes expiry on EVERY
        // touch, so `lastModified` must track every extension. Gating it on `ttl`
        // seconds idle would freeze the stamp at the first `set()`, and the
        // browser's countdown (`lastModified + maxAge` up to 0.7.17; since #B1297 it
        // starts from the time left at the render) would then have inflated
        // from a stale origin. The `touchAfter` option the old comment referenced
        // never existed in this codebase.
        if (ttl > 0) {
            sess.lastModified = new Date().toISOString();
        }

        // #B1205 — the record as it is NOW is extended, with this request's cookie and stamp. This wrote the
        // request's whole copy, as old as the request, over what another request had saved meanwhile, and
        // created the record again when it had been removed (#B1204). A record that is gone has nothing to
        // extend, and one that changed since the read was extended by that write.
        // was: this.client.upsert(sid, JSON.stringify(sess), {expiry:ttl})
        var store = this;
        this.client
            .get(sid)
            .then(function onRead(doc) {
                var record = sessionRecord.refresh(doc && doc.value, sess, sess.lastModified);
                return ( record === null ) ? null : store.client.replace(sid, record, {expiry: ttl, cas: doc.cas});
            })
            .catch(function onStale(err) {
                if ( sessionRecord.isNamed(err, 'DocumentNotFoundError') || sessionRecord.isNamed(err, 'CasMismatchError') ) {
                    return null;
                }
                throw err;
            })
            // CB-BUG-4 fix: same as session-store.v4.js — .then(fn.apply(this,arguments))
            // passed MutationResult as fn's first arg (error). Call fn(null) explicitly. (#CB-BUG-4)
            .then(function onResult() {
                fn && fn(null);
            })
            .catch(function onError(err) {
                debug('Session Touch error');
                fn && fn(err);
            })

    };

    return CouchbaseStore;
};
