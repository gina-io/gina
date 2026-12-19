/**
 * @module mysql/first-answer
 *
 * #B1196 — passes on the first answer mysql2 gives to a statement, and drops any other.
 *
 * mysql2's `execute()` queues a prepare and an execute, and both hold the caller's
 * callback. When the connection is lost while the prepare waits, mysql2 answers both, with
 * the same error object (measured on 3.23.3 and 3.27.0): the caller ran twice, and a
 * connector that prefixes the message did it twice.
 *
 * Unlike `settle-once.js` (#B432), it leaves an exception thrown by the callback alone: the
 * MySQL connector has always let it go up to the driver.
 */

'use strict';

/**
 * Wraps the callback of ONE statement. Call it per statement, never once for all: the first
 * answer would silence every later one.
 *
 * @memberof module:mysql/first-answer
 * @param {function} cb - the callback given to mysql2
 * @returns {function} calls `cb` the first time, with the same `this`, arguments and result; does nothing after that
 *
 * @example
 * pool.execute(sql, values, firstAnswer(function(err, rows) { … }));
 */
function firstAnswer(cb) {
    var answered = false;

    return function() {
        if (answered) return;
        answered = true;
        return cb.apply(this, arguments);
    };
}

module.exports = firstAnswer;
