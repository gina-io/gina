/**
 * @module connect-retry
 *
 * #B1195 — opens a connector at boot, and dials again while its server is not up yet.
 *
 * Why this exists: the MySQL, PostgreSQL and ScyllaDB connectors dialled their server
 * once, and lib/model.js answers any connector error with `process.exit(1)`. A bundle
 * started a few seconds before its database (a host that reboots, a compose file, a pod
 * scheduled next to its database) was gone by the time the database answered, and
 * nothing brought it back.
 *
 * The model layer (core/model/index.js) is the only caller. It runs at boot, so nothing
 * here sits on a query path: what happens to a query when the network drops later is not
 * this module's concern.
 *
 * What it does, per connector type (`POLICY`):
 * - mysql, postgresql, scylladb: dial, pause, dial again, until the server answers, the
 *   failure is one that no retry can fix, or the budget is spent;
 * - mongodb: one dial inside the same budget, because its driver already retries for 30 s;
 * - any other type: its `onReady` is called as it always was (couchbase has its own retry
 *   and its own `readyTimeout`, #B541; the others dial no server at boot).
 *
 * The budget is the entry's `readyTimeout`, 50 s by default as for couchbase: the CLI's
 * `bundle:start` ends a boot that is not ready after about 64 s, so the bundle has to
 * report the reason before that.
 */

'use strict';

// Pure and dependency-free, so it is safe to load here, outside the lib registry.
var classify = require('./../../lib/connector-error').classify;

/** Budget of a boot connection, in ms, when the entry sets no `readyTimeout`. @constant {number} */
var DEFAULT_READY_TIMEOUT = 50000;

/** Pause after the first failed dial, in ms; it doubles after each one. @constant {number} */
var FIRST_PAUSE = 500;

/** Longest pause between two dials, in ms. @constant {number} */
var MAX_PAUSE = 5000;

/** Longest delay a timer can hold: above it (or with Infinity), setTimeout fires after 1 ms. @constant {number} */
var MAX_TIMER = 2147483647;

/**
 * The connector types this module opens, and whether it dials them again.
 * No prototype: a type named after an Object.prototype member must not match.
 *
 * @constant {Object.<string, {retry: boolean}>}
 */
var POLICY = Object.assign(Object.create(null), {
    mysql      : { retry: true },
    postgresql : { retry: true },
    scylladb   : { retry: true },
    mongodb    : { retry: false }
});

/**
 * The errors `pg` reports with no `code` when it did not get a usable connection.
 * lib/connector-error classifies on codes and class names, so it calls them permanent.
 *
 * @constant {RegExp}
 */
var PG_NO_CONNECTION = /^(timeout exceeded when trying to connect|timeout expired|Connection terminated due to connection timeout|Connection terminated unexpectedly)/;

/**
 * The budget of a boot connection: the entry's `readyTimeout` when it is a positive
 * number, the default otherwise — the rule couchbase's `readyTimeout` follows.
 *
 * @memberof module:connect-retry
 * @param {*} value - the entry's `readyTimeout`
 * @returns {number} milliseconds, never more than a timer can hold
 *
 * @example
 * resolveReadyTimeout(20000)     // -> 20000
 * resolveReadyTimeout(undefined) // -> 50000
 * resolveReadyTimeout('20000')   // -> 50000
 */
function resolveReadyTimeout(value) {
    return (typeof(value) == 'number' && value > 0) ? Math.min(value, MAX_TIMER) : DEFAULT_READY_TIMEOUT;
}

/**
 * Tells whether a failed dial is worth another one while the bundle boots.
 *
 * It follows lib/connector-error, with three differences that hold at boot only:
 * - `ENOTFOUND` is dialled again: a container network answers it for a server that has
 *   not started yet. Everywhere else it stays a configuration error;
 * - the `pg` connect errors that carry no `code` are dialled again;
 * - a Cassandra / ScyllaDB `NoHostAvailableError` that holds an `AuthenticationError` is
 *   not, although the classifier calls the wrapper transient: the host answered, and it
 *   refused the credentials.
 *
 * @memberof module:connect-retry
 * @param {*} err - the driver's error
 * @returns {boolean} `true` when the server may simply not be up yet
 *
 * @example
 * isRetryableAtBoot({ code: 'ECONNREFUSED' })           // -> true
 * isRetryableAtBoot({ code: 'ER_ACCESS_DENIED_ERROR' }) // -> false
 */
function isRetryableAtBoot(err) {
    if (!err) return false;

    var hosts = err.innerErrors || {};
    for (var host in hosts) {
        if (hosts[host] && hosts[host].name === 'AuthenticationError') return false;
    }
    if (err.code === 'ENOTFOUND') return true;
    if (!err.code && PG_NO_CONNECTION.test(err.message)) return true;

    return classify(err).isTransient;
}

/**
 * Opens a connector within its budget, and calls back once.
 *
 * `dial` is one attempt: the connector's own `onReady`. It is called again on the same
 * connector object, which all three retried drivers support. The budget bounds the
 * attempt in flight too, so a server that accepts the connection and never answers
 * cannot hold the boot; an answer that comes after it is ignored.
 *
 * On failure `done` receives an Error whose message holds « Connection failed », with the
 * driver's error as `cause` and its `code` when it has one.
 *
 * ⚠️ `done` is called from outside any try/catch here, on purpose: an exception thrown by
 * the caller's own callback, or a missing callback, must not be taken for a failed dial
 * (#B432).
 *
 * @memberof module:connect-retry
 * @param {object}   options              - what is opened, and how
 * @param {string}   options.type         - the connector type; a type with no policy is dialled once, with `done` itself
 * @param {string}   options.name         - the connectors.json entry, for the log and the error
 * @param {*}        [options.timeout]    - the entry's `readyTimeout` (see `resolveReadyTimeout`)
 * @param {object}   options.logger       - anything exposing `warn(message)`
 * @param {function} dial - `dial(cb)`, one attempt; `cb(err, conn)`
 * @param {function} done - `done(err, conn)`
 * @returns {void}
 *
 * @example
 * connectWithRetry(
 *     { type: 'mysql', name: 'mydb', timeout: entry.readyTimeout, logger: console },
 *     function dial(cb) { connector.onReady(cb); },
 *     function done(err, conn) { if (err) return abort(err); start(conn); }
 * );
 */
function connectWithRetry(options, dial, done) {
    var policy = POLICY[options.type];
    if (!policy) return dial(done);

    var timeout     = resolveReadyTimeout(options.timeout);
    var label       = '[MODEL][' + options.name + '] ';
    var startedAt   = Date.now();
    var attempts    = 0;
    var settled     = false;
    var lastErr     = null;
    var pauseId     = null;
    // Not unref'd: were these timers the only thing left, node would exit 0 and say nothing (#B541).
    var deadlineId  = setTimeout(onDeadline, timeout);

    /** @inner stops both timers; every later answer is ignored */
    function settle() {
        settled = true;
        clearTimeout(deadlineId);
        clearTimeout(pauseId);
    }

    /** @inner @param {Error} failure - what `done` receives @param {Error} [cause] - the driver's error */
    function fail(failure, cause) {
        settle();
        if ( cause && typeof(cause.code) != 'undefined' ) failure.code = cause.code;
        done(failure, null);
    }

    /** @inner the budget is spent: report the last error, or that the only attempt had not finished */
    function onDeadline() {
        var cause = lastErr ? (lastErr.cause || lastErr) : null;
        fail(new Error(
            label + 'Connection failed: the ' + options.type + ' server did not become ready within ' + (timeout / 1000) + 's ('
            + attempts + (attempts > 1 ? ' attempts' : ' attempt') + '). '
            + (lastErr ? 'Last error: ' + lastErr.message : 'The attempt in progress had not finished.')
            + '\nCheck that the server is running and reachable from this host.'
            + '\nRaise `readyTimeout` on this connector entry to wait longer; started with `gina bundle:start`, it must stay under the ~64s bundle-start budget to take effect.',
            cause ? { cause: cause } : undefined
        ), cause);
    }

    /** @inner one attempt */
    function attempt() {
        var answered = false;
        ++attempts;

        dial(function onAnswer(err, conn) {
            if (answered || settled) return;
            answered = true;

            if (!err) {
                settle();
                done(err, conn);
                return;
            }

            // The connectors report « Connection failed » with the driver's error as its cause.
            var cause = err.cause || err;
            if ( !policy.retry || !isRetryableAtBoot(cause) ) {
                fail(err, cause);
                return;
            }

            lastErr = err;
            var pause = Math.min(FIRST_PAUSE * Math.pow(2, attempts - 1), MAX_PAUSE);
            var left  = Math.max(0, Math.round((timeout - (Date.now() - startedAt)) / 1000));
            options.logger.warn(label + 'the ' + options.type + ' server is not ready (attempt ' + attempts + '), next attempt in '
                + (pause / 1000) + 's, giving up in ' + left + 's: ' + err.message);
            pauseId = setTimeout(attempt, pause);
        });
    }

    try {
        attempt();
    } catch (thrown) {
        // Either the dial or `done` threw. Leave no timer behind, and let the caller see it.
        settle();
        throw thrown;
    }
}

module.exports = {
    connectWithRetry    : connectWithRetry,
    isRetryableAtBoot   : isRetryableAtBoot,
    resolveReadyTimeout : resolveReadyTimeout
};
