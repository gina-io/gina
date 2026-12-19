/**
 * @module query-timeout
 *
 * #B1195 — limits how long a MySQL or PostgreSQL statement may wait for its answer: the
 * `queryTimeout` key of a connectors.json entry, in ms, off by default.
 *
 * Why this exists: a statement whose answer never comes (a server that hangs, a link that
 * drops without a word) keeps its caller waiting, and its connection with it.
 *
 * - PostgreSQL: pg's own `query_timeout` is enough. It answers the caller, and the pool
 *   ends the connection. The connector passes the resolved value to it.
 * - MySQL: mysql2's own `timeout` is not (measured on 3.23.3). It starts after the prepare
 *   step of `execute()`, so a server that does not answer that step is waited for without
 *   limit; and the pool gets the connection back only when the answer comes, so a lost
 *   answer takes a slot of the pool for good. `limitStatements` closes the connection.
 *
 * ⛔ Nothing here sends a statement again. The limit says that no answer came, not that
 * nothing ran: a write may have been done, and the server may still be doing it.
 */

'use strict';

/** Longest delay a timer can hold: above it (or with Infinity), setTimeout fires after 1 ms. @constant {number} */
var MAX_TIMER = 2147483647;

/** The mysql2 methods that send a statement. `beginTransaction`, `commit` and `rollback` go through `query`. @constant {string[]} */
var SENDERS = ['execute', 'query'];

/**
 * The limit an entry sets.
 *
 * A value that cannot be used leaves the limit off, and says so: an entry that asks for a
 * limit and silently gets none would be found out during the outage it was meant for. A
 * route's `queryTimeout` accepts `"30s"`, so it is an easy mistake to make.
 *
 * @memberof module:query-timeout
 * @param {*}      value            - the entry's `queryTimeout`
 * @param {object} [report]         - where an unusable value is reported; nothing is logged without it
 * @param {string} report.label     - the start of the log line
 * @param {object} report.logger    - anything exposing `warn(message)`
 * @returns {number} milliseconds, never more than a timer can hold; 0 when there is no limit
 *
 * @example
 * resolveQueryTimeout(5000)      // -> 5000
 * resolveQueryTimeout(undefined) // -> 0
 * resolveQueryTimeout('30s', { label: '[MysqlConnector][mydb] ', logger: console }) // -> 0, and one warning
 */
function resolveQueryTimeout(value, report) {
    if ( typeof(value) == 'number' && value > 0 ) return Math.min(value, MAX_TIMER);

    if ( report && typeof(value) != 'undefined' && value !== null && value !== 0 ) {
        report.logger.warn(report.label + '`queryTimeout` is ignored: ' + (JSON.stringify(value) || String(value))
            + ' is not a number of milliseconds above 0. Statements have no time limit.');
    }
    return 0;
}

/**
 * Makes every connection of a mysql2 pool give up on a statement that gets no answer in
 * time. It covers the pool's own `execute()` and `query()`, and a connection that the
 * application takes by itself for a transaction.
 *
 * At the limit the socket is destroyed with the error. From there mysql2 does what it does
 * for any lost connection: it answers each statement waiting on it with that error, takes
 * the connection out of the pool, and opens another one for the next caller in the queue.
 * The server ends the transaction that was open on it.
 *
 * The clock of a statement starts when it is given to its connection, so the time spent
 * waiting for a busy pool does not count.
 *
 * Call it once per pool, before its first connection is opened.
 *
 * @memberof module:query-timeout
 * @param {object} pool          - a mysql2 pool
 * @param {object} options       - the limit, and how it is reported
 * @param {number} options.ms    - the limit (see `resolveQueryTimeout`); 0 leaves the pool alone
 * @param {string} options.label - the start of the error message
 * @returns {void}
 *
 * @example
 * limitStatements(pool, { ms: 5000, label: '[MysqlConnector][mydb] ' });
 * pool.execute('SELECT SLEEP(60)', cb); // cb(err) after 5 s, err.code === 'PROTOCOL_SEQUENCE_TIMEOUT'
 */
function limitStatements(pool, options) {
    if (!options.ms) return;

    /** @inner closes a connection whose statement got no answer in time @param {object} connection */
    function giveUp(connection) {
        // The code mysql2 gives to its own timeout, so one check covers both.
        connection.stream.destroy(Object.assign(
            new Error(options.label + 'no answer within ' + options.ms + ' ms (`queryTimeout`): the connection is closed. '
                + 'The statement may still have run.'),
            { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }
        ));
    }

    /** @inner @param {object} connection - a connection the pool has just opened */
    function limit(connection) {
        SENDERS.forEach(function(name) {
            var send = connection[name];

            connection[name] = function() {
                var args = Array.prototype.slice.call(arguments);
                var last = args.length - 1;
                var cb   = args[last];

                // mysql2 calls back twice when a connection is lost during the prepare step
                if ( typeof(cb) == 'function' ) {
                    var answered = false;
                    args[last] = function() {
                        if (answered) return;
                        answered = true;
                        return cb.apply(this, arguments);
                    };
                }

                var command = send.apply(connection, args); // it may throw: no timer is set yet
                var timerId = setTimeout(giveUp, options.ms, connection);
                // While an answer can still come, the open socket keeps the process alive.
                timerId.unref();
                command.once('end', function() { clearTimeout(timerId); });
                return command;
            };
        });
    }

    pool.on('connection', limit);
}

module.exports = {
    resolveQueryTimeout : resolveQueryTimeout,
    limitStatements     : limitStatements
};
