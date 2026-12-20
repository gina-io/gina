/**
 * @module session-record
 *
 * What the session stores share about a session's stored record (#B1204, #B1205).
 *
 * A store receives two kinds of session objects and cannot tell them apart by
 * itself: a NEW one, whose record it has to create, and one it LOADED for this
 * request, whose record it may only replace. While the request was running,
 * another one can have removed that record (a logout, a login that changes the
 * session id) or it can have expired; an unconditional write created it again.
 * This module remembers which session objects have a record.
 *
 * It also holds the one way a `touch()` that has to write the record prepares it:
 * from the record as it is now, never from the request's own copy, which is as
 * old as the request.
 *
 * Sibling of `settle-once` and `param-redact`: loaded by a relative require,
 * dependency-free.
 */

'use strict';

/**
 * Session objects that have a record in the store. Weak: an entry goes with its request.
 *
 * @inner
 * @private
 * @type {WeakSet<object>}
 */
var storedSessions = new WeakSet();

/**
 * The cookie lifetime (`originalMaxAge`) each loaded session object had when it
 * was loaded (#B1207). Weak, like `storedSessions`.
 *
 * @inner
 * @private
 * @type {WeakMap<object, (number|null|undefined)>}
 */
var loadedLifetimes = new WeakMap();

/**
 * Record that a session object has a record in the store.
 *
 * @memberof module:session-record
 * @param {object} sess - the session object, as the store received it
 * @returns {void}
 *
 * @example
 * // once the write that created the record has succeeded
 * sessionRecord.markStored(sess);
 */
function markStored(sess) {
    if ( sess && typeof(sess) == 'object' ) {
        storedSessions.add(sess);
    }
}

/**
 * Tell whether a session object has, or had, a record in the store: it was loaded
 * from it, or its record was created by an earlier write of the same request.
 *
 * @memberof module:session-record
 * @param {object} sess - the session object, as the store received it
 * @returns {boolean} `true`: replace the record only. `false`: create it.
 *
 * @example
 * if ( sessionRecord.isStored(sess) ) {
 *     // write only if the record is still there
 * }
 */
function isStored(sess) {
    return !!sess && typeof(sess) == 'object' && storedSessions.has(sess);
}

/**
 * Make a store class mark every session it loads. express-session builds the
 * request's session from a loaded record through `store.createSession()`, and a
 * new session without it.
 *
 * @memberof module:session-record
 * @param {Function} StoreClass - the store's constructor, its prototype chain set
 * @param {Function} Store - the base class, `session.Store`
 * @returns {void}
 *
 * @example
 * RedisStore.prototype.__proto__ = Store.prototype;
 * sessionRecord.track(RedisStore, Store);
 */
function track(StoreClass, Store) {
    if ( typeof(Store.prototype.createSession) != 'function' ) {
        return;
    }
    StoreClass.prototype.createSession = function(req, sess) {
        var loaded = Store.prototype.createSession.call(this, req, sess);
        markStored(loaded);
        if ( loaded && typeof(loaded) == 'object' ) { // #B1207
            loadedLifetimes.set(loaded, lifetimeOf(loaded));
        }
        return loaded;
    };
}

/**
 * Read a session's cookie lifetime, in milliseconds: `null` for a cookie that
 * lasts as long as the browser session.
 *
 * @inner
 * @private
 * @param {object} sess - the session object
 * @returns {number|null|undefined}
 */
function lifetimeOf(sess) {
    return ( sess && sess.cookie ) ? sess.cookie.originalMaxAge : undefined;
}

/**
 * Tell whether the request changed the cookie lifetime of a session it loaded.
 * express-session leaves the cookie out of its « was the session modified »
 * test, so a lifetime changed alone reaches the store through `touch()`, and a
 * store whose `touch()` only moves the expiry would lose it (#B1207).
 *
 * @memberof module:session-record
 * @param {object} sess - the session object, as the store received it
 * @returns {boolean} `true` only for a loaded session whose lifetime differs from the one it was loaded with
 *
 * @example
 * if ( sessionRecord.lifetimeChanged(sess) ) {
 *     // write the record with the request's cookie, not only a new expiry
 * }
 */
function lifetimeChanged(sess) {
    return isStored(sess) && loadedLifetimes.has(sess) && loadedLifetimes.get(sess) !== lifetimeOf(sess);
}

/**
 * Prepare the record a `touch()` writes: the stored one, with the request's
 * cookie (its new expiry, and a lifetime the application may have just set).
 *
 * @memberof module:session-record
 * @param {string|Buffer|object|null} raw - the record as just read
 * @param {object} sess - the request's session
 * @param {string} [lastModified] - the stamp to write, for a store that stamps on `touch()`
 * @returns {string|null} the record to write, serialised; `null` when there is none
 * @throws {SyntaxError} when the stored record is not valid JSON
 *
 * @example
 * refresh('{"cookie":{},"user":"ada"}', { cookie: { originalMaxAge: 1000 } });
 * // '{"cookie":{"originalMaxAge":1000},"user":"ada"}'
 */
function refresh(raw, sess, lastModified) {
    var record = ( raw && ( typeof(raw) != 'object' || Buffer.isBuffer(raw) ) ) ? JSON.parse(raw.toString()) : raw;
    if ( !record || typeof(record) != 'object' ) {
        return null;
    }
    record.cookie = sess.cookie;
    if ( lastModified ) {
        record.lastModified = lastModified;
    }
    return JSON.stringify(record);
}

/**
 * Match an SDK error by its class name, exactly. The read is guarded: it runs on
 * an error path, where a throwing getter must not hide the error.
 *
 * @memberof module:session-record
 * @param {*} err - what the driver failed with
 * @param {string} name - e.g. `DocumentNotFoundError`
 * @returns {boolean}
 *
 * @example
 * isNamed(err, 'CasMismatchError');
 */
function isNamed(err, name) {
    try {
        return !!err && typeof(err) == 'object'
            && ( err.name === name || ( !!err.constructor && err.constructor.name === name ) );
    } catch (readErr) {
        return false;
    }
}

module.exports = {
    isNamed     : isNamed,
    isStored    : isStored,
    lifetimeChanged : lifetimeChanged,
    markStored  : markStored,
    refresh     : refresh,
    track       : track
};
