/**
 * @module connect-retry
 *
 * #B1195 — dials a database server again when it cannot be reached: for as long as it
 * takes to start while the bundle boots (`connectWithRetry`), and for a short time when a
 * query needs a connection during an outage (`retryAcquire`).
 *
 * ── At boot ─────────────────────────────────────────────────────────────────────────
 *
 * Why this exists: the MySQL, PostgreSQL and ScyllaDB connectors dialled their server
 * once, and lib/model.js answers any connector error with `process.exit(1)`. A bundle
 * started a few seconds before its database (a host that reboots, a compose file, a pod
 * scheduled next to its database) was gone by the time the database answered, and
 * nothing brought it back.
 *
 * The model layer (core/model/index.js) is the only caller.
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
 *
 * ── For a query ─────────────────────────────────────────────────────────────────────
 *
 * A MySQL or PostgreSQL query that needs a new connection during an outage used to fail
 * at once, although nothing had been sent. `retryAcquire` makes the POOL try again.
 * ⛔ It only ever wraps the method that hands a connection out, and both pools take their
 * connection through it BEFORE they send. A statement that was sent is therefore never
 * sent again: its reply may be what was lost, and a write could run twice.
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

/** How long a query keeps dialling, in ms, when the entry sets no `retryTimeout`. @constant {number} */
var DEFAULT_RETRY_TIMEOUT = 2000;

/** Pause after a query's first failed dial, in ms; it doubles after each one. @constant {number} */
var QUERY_FIRST_PAUSE = 50;

/** Longest pause between two dials of a query, in ms. @constant {number} */
var QUERY_MAX_PAUSE = 500;

/**
 * What pg-pool answers when every client stayed busy for `connectionTimeout`. The server
 * is there, so a query does not dial again for it. A caller that left the queue because the
 * pool dials for it gets the same words for a dial that timed out (#B1197).
 *
 * @constant {RegExp}
 */
var PG_POOL_BUSY = /^timeout exceeded when trying to connect/;

/**
 * The pools `retryAcquire` knows: the method that hands a connection out, the event the
 * pool emits when it has opened a new one, and a probe that tells, right after a call,
 * whether the pool is opening a connection for the caller or puts it in its queue.
 * `moved` names the events after which a pool may open a connection for a caller that is
 * already in its queue, without a word to that caller (see `followQueue`).
 * Only public members of the drivers are read.
 *
 * @constant {Object.<string, {acquire: string, opened: string, moved: string[], watch: function(object): {start: function, isDialing: function}}>}
 */
var POOLS = Object.assign(Object.create(null), {
    mysql: {
        acquire : 'getConnection',
        opened  : 'connection',
        moved   : [], // mysql2 calls the pool's own method again for that caller
        // mysql2 emits `acquire` or `enqueue` before it returns, unless it opens a connection
        watch   : function(pool) {
            var served = false;
            var onServed = function() { served = true; };
            pool.on('acquire', onServed);
            pool.on('enqueue', onServed);
            return {
                start     : function() { served = false; },
                isDialing : function() { return !served; }
            };
        }
    },
    postgresql: {
        acquire : 'connect',
        opened  : 'connect',
        moved   : ['release', 'remove'],
        // pg counts a client from the moment it starts to connect
        watch   : function(pool) {
            var count = 0;
            return {
                start     : function() { count = pool.totalCount; },
                isDialing : function() { return pool.totalCount > count; }
            };
        }
    }
});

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
 * Tells whether a failed dial is worth another one.
 *
 * It follows lib/connector-error, with two differences that hold for a dial only:
 * - `ENOTFOUND` is dialled again: a container network answers it for a server that has
 *   not started yet, or that restarts. Everywhere else it stays a configuration error;
 * - a Cassandra / ScyllaDB `NoHostAvailableError` that holds an `AuthenticationError` is
 *   not, although the classifier calls the wrapper transient: the host answered, and it
 *   refused the credentials.
 *
 * @memberof module:connect-retry
 * @param {*} err - the driver's error
 * @returns {boolean} `true` when the server may simply not be up yet
 *
 * @example
 * isRetryable({ code: 'ECONNREFUSED' })           // -> true
 * isRetryable({ code: 'ER_ACCESS_DENIED_ERROR' }) // -> false
 */
function isRetryable(err) {
    if (!err) return false;

    var hosts = err.innerErrors || {};
    for (var host in hosts) {
        if (hosts[host] && hosts[host].name === 'AuthenticationError') return false;
    }
    if (err.code === 'ENOTFOUND') return true;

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
            if ( !policy.retry || !isRetryable(cause) ) {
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

/**
 * How long a query keeps dialling, from the entry's `retryTimeout`.
 *
 * A limit the entry sets also cuts the dial in progress: it says how long a caller may
 * wait. The default does not, because a connection that is slow to open is not an outage,
 * and the driver has a timeout of its own for it (10 s for mysql2).
 *
 * @memberof module:connect-retry
 * @param {*} value - the entry's `retryTimeout`
 * @returns {{ms: number, cutsDial: boolean}} `ms` is 0 when the entry turns the retry off
 *
 * @example
 * resolveRetryTimeout(1000)      // -> { ms: 1000, cutsDial: true }
 * resolveRetryTimeout(0)         // -> { ms: 0,    cutsDial: false }
 * resolveRetryTimeout(undefined) // -> { ms: 2000, cutsDial: false }
 */
function resolveRetryTimeout(value) {
    if ( typeof(value) != 'number' || !(value >= 0) ) {
        return { ms: DEFAULT_RETRY_TIMEOUT, cutsDial: false };
    }
    return { ms: Math.min(value, MAX_TIMER), cutsDial: value > 0 };
}

/**
 * Makes a pool dial again, for a short time, when it cannot open the connection a caller
 * asks for. Every query of the pool goes through it, and so does a connection that the
 * application takes by itself for a transaction.
 *
 * What it leaves alone:
 * - a statement that was sent (see the module's note);
 * - the wait for a busy pool: the time a caller spends in the queue does not count;
 * - a failure that no retry can fix, which is reported at once.
 *
 * When the time is spent, the caller gets the driver's last error, or a transient
 * `ETIMEDOUT` one when the dial was cut. A connection that opens later goes back to the
 * pool.
 *
 * Call it once per pool, after the boot: the boot has its own retry.
 *
 * @memberof module:connect-retry
 * @param {object}   pool             - a mysql2 or a pg pool; its acquiring method is replaced
 * @param {object}   options          - what is wrapped, and how
 * @param {string}   options.type     - `mysql` or `postgresql`; any other type is left alone
 * @param {string}   options.label    - the start of each log line and error
 * @param {*}        [options.timeout] - the entry's `retryTimeout` (see `resolveRetryTimeout`)
 * @param {object}   options.logger   - anything exposing `warn(message)` and `info(message)`
 * @returns {void}
 *
 * @example
 * retryAcquire(pool, { type: 'mysql', label: '[MysqlConnector][mydb] ', timeout: conf.retryTimeout, logger: console });
 * pool.execute('SELECT 1', cb); // dials again for up to 2 s when the server refuses
 */
function retryAcquire(pool, options) {
    var kind   = POOLS[options.type];
    var budget = resolveRetryTimeout(options.timeout);
    if (!kind || !budget.ms) return;

    var openOne = pool[kind.acquire];
    var probe   = kind.watch(pool);
    // One warning per outage, however many queries meet it.
    var isDown  = false;
    // The callers in the pool's queue, oldest first, each by the function that starts its clock. One
    // that was cut stays until the pool answers it, because the pool still holds it too.
    var queued    = new Set();
    var following = false;

    /** @inner @param {string} reason - the first failure of an outage */
    function goDown(reason) {
        if (isDown) return;
        isDown = true;
        options.logger.warn(options.label + 'the server cannot be reached, each query tries again for up to '
            + budget.ms + ' ms: ' + reason);
        queued.forEach(function(startClock) { startClock(); });
    }

    /**
     * #B1197 — pg-pool puts a caller in its queue when an idle client exists or when the pool is
     * full, and opens a connection for it later, with no event. Its queue is served in order, so
     * when it holds fewer callers than `queued`, the oldest ones are being dialled for: their
     * clocks start. It looks once the pool is done with the current event.
     *
     * @inner
     */
    function followQueue() {
        if ( following || !queued.size || typeof(pool.waitingCount) != 'number' ) return;
        following = true;
        setImmediate(function() {
            following = false;
            var left = queued.size - pool.waitingCount;
            queued.forEach(function(startClock) {
                if (left-- <= 0) return;
                queued.delete(startClock);
                startClock();
            });
        });
    }
    kind.moved.forEach(function(event) { pool.on(event, followQueue); });

    // Only a connection that was just opened proves it: one that was already there does not.
    pool.on(kind.opened, function goUp() {
        if (!isDown) return;
        isDown = false;
        options.logger.info(options.label + 'the server can be reached again');
    });

    /** @inner one caller: `cb(err, connection, …)`, as the driver calls it */
    function acquire(cb) {
        var startedAt = null, tries = 0, settled = false, answered = false, enqueued = false;
        var lastErr   = null, pauseId = null, cutId = null;

        /** @inner starts at the first dial; for a caller in the queue, when the pool dials for it, at its first failure or when the server goes down */
        function startClock() {
            if (startedAt !== null || settled) return;
            startedAt = Date.now();
            if (budget.cutsDial) cutId = setTimeout(onCut, budget.ms);
        }

        /** @inner */
        function settle() {
            settled = true;
            clearTimeout(cutId);
            clearTimeout(pauseId);
        }

        /** @inner */
        function onCut() {
            var err = lastErr || Object.assign(
                new Error(options.label + 'no connection within ' + budget.ms + ' ms (`retryTimeout`)'),
                { code: 'ETIMEDOUT' }
            );
            settle();
            goDown(err.message || err.code);
            cb(err);
        }

        /** @inner what the pool answers to one attempt */
        function onAcquired(err, connection) {
            answered = true;
            // true when the pool took this caller out of its queue to dial for it
            var leftQueue = !queued.delete(startClock) && enqueued;
            followQueue();

            if (settled) {
                if (!err) connection.release();
                return;
            }
            if (!err) {
                settle();
                cb.apply(null, arguments);
                return;
            }

            startClock();
            var left = budget.ms - (Date.now() - startedAt);
            if ( left <= 0 || !isRetryable(err) || (!leftQueue && !err.code && PG_POOL_BUSY.test(err.message)) ) {
                settle();
                cb.apply(null, arguments);
                return;
            }

            lastErr = err;
            goDown(err.message || err.code);
            pauseId = setTimeout(attempt, Math.min(QUERY_FIRST_PAUSE * Math.pow(2, tries - 1), QUERY_MAX_PAUSE, left));
        }

        /** @inner asks the pool for a connection, and notes whether it opens one or puts the caller in its queue */
        function ask() {
            answered = enqueued = false;
            probe.start();
            openOne.call(pool, onAcquired);
            if (answered) return;

            if ( isDown || probe.isDialing() ) startClock();
            if ( !probe.isDialing() ) {
                enqueued = true;
                queued.add(startClock);
                followQueue();
            }
        }

        /** @inner one attempt */
        function attempt() {
            ++tries;
            ask();
        }

        // mysql2 calls the pool's own method again for a caller it takes out of its queue. That is
        // still the same attempt of the same caller, with the same clock.
        onAcquired.ask = ask;
        attempt();
    }

    pool[kind.acquire] = function(cb) {
        if ( cb && cb.ask ) return cb.ask();
        // pg returns a promise when it gets no callback
        if ( typeof(cb) == 'undefined' && options.type === 'postgresql' ) {
            return new Promise(function(resolve, reject) {
                acquire(function(err, client) { if (err) reject(err); else resolve(client); });
            });
        }
        acquire(cb);
    };
}

module.exports = {
    connectWithRetry    : connectWithRetry,
    retryAcquire        : retryAcquire,
    isRetryable         : isRetryable,
    resolveReadyTimeout : resolveReadyTimeout,
    resolveRetryTimeout : resolveRetryTimeout
};
