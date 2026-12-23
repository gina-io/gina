/**
 * Over HTTP/1.1, reading and dropping what is left of a refused request body, for a bounded time, then closing
 * the connection if that body has not ended (#B1208 / #B1200).
 *
 * A refusal answered while the body is still arriving leaves that body on the connection. Left unread, it stalls a
 * kept-alive connection; closed at once, the connection can be reset before a client still writing has read the
 * answer. {@link drainAfterAnswer} lets the answer go out, then reads and drops the rest within the bounds below.
 *
 * #B1209 — the helper and its bounds lived in `core/server.js`, which calls it after its multipart and size
 * refusals, and were moved here unchanged so that both engines call the same code: the `/_gina/maintenance` and
 * `/_gina/instrument` control endpoints are answered by `core/server.js` on the express engine and by
 * `core/server.isaac.js`'s own request listener on the isaac engine, and both drain a control body refused past
 * its 4 KB cap.
 *
 * Framework-free: it requires nothing, so either engine can load it and a test can run it on its own.
 *
 * @module core/server.drain-after-answer
 */
'use strict';

// #B1208 / #B1200 — the bounds of drainAfterAnswer(): how long after the answer, and at least how much of the
// body, is read and dropped before the connection is closed; and how long an answer still being produced is waited for
/** @constant {number} How long, in milliseconds, the rest of the body is read once the answer has gone out. */
var DRAIN_AFTER_ANSWER_MS    = 2000;
/** @constant {number} At least how many bytes of it are dropped before the connection is closed (a larger cap wins). */
var DRAIN_AFTER_ANSWER_BYTES = 8 * 1024 * 1024;
/** @constant {number} How long, in milliseconds, an answer still being produced is waited for; past the time bound, how long a socket whose answer is stuck may stay idle. */
var DRAIN_ANSWER_WAIT_MS     = 30000;

/**
 * #B1208 / #B1200 — over HTTP/1.1, reads and drops what is left of a body whose request has been refused, for a
 * bounded time, and closes the connection if the body has not ended by then.
 *
 * A refusal answered while the body is still arriving leaves that body on the connection. Left unread, it
 * stalls a kept-alive connection until the keep-alive timeout, and the next request a proxy sends on it with
 * it. A connection closed at once with bytes unread is reset, and a client still writing may read the reset
 * instead of the answer. RFC 9112 § 9.6 describes the way out: answer, keep reading for a while, then close.
 *
 * The request is held until the answer has gone out: an answer still being produced (a custom error page rendered
 * after throwError has returned) is waited for, DRAIN_ANSWER_WAIT_MS at most (and as long again with no byte moving,
 * when it is stuck on a client that does not read). Then the body is read, and nothing is
 * kept: each chunk is counted and dropped. Once the body ends, a kept-alive connection serves its next request. Past
 * the byte bound, or DRAIN_AFTER_ANSWER_MS after the answer, the connection is closed.
 *
 * When the client asked for the connection to close after this request, Node.js closes the socket as soon as the
 * answer has gone out, through socket.destroySoon(): for the time of the drain that call ends the writable side only.
 * A connection the client meant to keep, but that its answer closes (HTTP/1.0 keep-alive, a `connection` response
 * header), is left to Node.js, the rest of its body unread: another request may follow that body, and it could be run
 * but no longer answered. A client still writing can then lose the answer, as it could before.
 *
 * On Bun, the bounds hold from 1.4.3, on a kept-alive connection: an earlier version emits the request's 'end' as soon
 * as the answer is out, then reads the rest by itself, without limit. On a plain HTTP server, Bun itself deals with a
 * connection the client asked to close: at once from 1.4.5; on 1.4.3 the time bound alone holds. A plain HTTP socket has
 * no destroySoon() on Bun 1.2: a drain past its bounds destroys it.
 *
 * #B1209 — the control endpoints of both engines (`/_gina/maintenance`, `/_gina/instrument`) call it too, ahead of
 * the 400 that refuses a body past its 4 KB cap. A request it takes over HTTP/1.1 carries `request._ginaDrain`, a
 * function that resumes the drain: their body reader (`_readInstrumentBody`) checks it and then leaves the request
 * to the drain instead of destroying it, which could reset the connection before the client has read the 400.
 *
 * @param {object} request - The request just refused, no longer piped anywhere.
 * @param {object} response - Its response, answered or being answered.
 * @param {number} [cap] - The request's own size cap in bytes; the byte bound is never under it. The bound counts what
 *   the request emits: with an encoding set (every body but a multipart one), the decoded text.
 * @returns {boolean} `true` when the rest of the body is taken care of, here or by an earlier call, or has ended
 *   already; `false` over HTTP/2, or when the socket is gone, and nothing is done.
 * @example
 * // a refusal given while a multipart body is parsed:
 * throwError(response, 400, 'too many upload fields');
 * drainAfterAnswer(request, response, maxSize); // true over HTTP/1.1; false over HTTP/2, see closeStreamAfterAnswer() in core/server.js
 * @example
 * // a control body past its 4 KB cap (#B1209), ahead of the 400:
 * drainAfterAnswer(request, response); // true over HTTP/1.1: the body reader sees request._ginaDrain and does not destroy the request
 */
var drainAfterAnswer = function(request, response, cap) {
    if ( !request || !response || ( request.stream && typeof(request.stream.close) == 'function' ) ) { return false; }
    var socket = request.socket;
    if ( !socket || socket.destroyed ) { return false; }
    if ( request.readableEnded ) { return true; }
    if ( typeof(request._ginaDrain) == 'function' ) { request._ginaDrain(); return true; }

    var limit   = Math.max(( cap > 0 ) ? cap : 0, DRAIN_AFTER_ANSWER_BYTES)
        , dropped = 0
        , isReading = false
        , isLast  = false
        , isOver  = false
        , hasDestroySoon = ( typeof(socket.destroySoon) == 'function' )
        // the client asked for the close, so its parser refuses a later request; Bun does not set shouldKeepAlive then
        , isHeld  = ( hasDestroySoon && ( response.shouldKeepAlive === false || /(^|,)\s*close\s*(,|$)/i.test(( request.headers && request.headers.connection ) || '') ) )
        , timer   = null
    ;
    var finish = function(isCut) {
        if ( isOver ) { return; }
        isOver = true;
        clearTimeout(timer);
        request.removeListener('data', onChunk);
        request.removeListener('end', onDone);
        response.removeListener('finish', onAnswered);
        socket.removeListener('close', onDone);
        if ( isHeld ) { delete socket.destroySoon; } // the prototype's again
        if ( ( isCut || isLast ) && !socket.destroyed ) {
            if ( hasDestroySoon ) { socket.destroySoon(); } else { socket.destroy(); }
        }
    };
    var onDone  = function() { finish(false); };
    var onChunk = function(chunk) {
        dropped += ( typeof(chunk) == 'string' ) ? Buffer.byteLength(chunk) : chunk.length;
        if ( dropped > limit ) { finish(true); }
    };
    var onTimeout  = function() {
        // destroySoon() waits for the bytes still queued: with a client that reads nothing they never leave
        if ( !response.writableFinished ) { socket.setTimeout(DRAIN_ANSWER_WAIT_MS, function() { socket.destroy(); }); }
        finish(true);
    };
    var onAnswered = function() {
        clearTimeout(timer);
        timer = setTimeout(onTimeout, DRAIN_AFTER_ANSWER_MS);
        // the answer has closed a connection the client meant to keep: its parser is fed nothing more
        if ( !isHeld && socket.writableEnded ) { return; }
        isReading = true;
        request.resume();
    };
    if ( isHeld ) {
        socket.destroySoon = function() { isLast = true; socket.end(); };
    }
    // a second refusal of the same request pauses it again (stopRefusedMultipart): the drain goes on
    request._ginaDrain = function() { if ( isReading && !isOver ) { request.resume(); } };
    // the listener comes first: Node.js drops by itself, uncounted, a body nobody has started to read
    request.on('data', onChunk);
    request.pause();
    request.once('end', onDone);
    socket.once('close', onDone);
    // a Node.js response reads writableFinished once its bytes are written, ahead of the 'finish' at which the server
    // decides what the connection becomes, and lets go of the socket
    if ( response.writableFinished && !response.socket ) { onAnswered(); return true; }
    response.once('finish', onAnswered);
    timer = setTimeout(onTimeout, DRAIN_ANSWER_WAIT_MS);
    return true;
};

module.exports = {
    DRAIN_AFTER_ANSWER_MS    : DRAIN_AFTER_ANSWER_MS,
    DRAIN_AFTER_ANSWER_BYTES : DRAIN_AFTER_ANSWER_BYTES,
    DRAIN_ANSWER_WAIT_MS     : DRAIN_ANSWER_WAIT_MS,
    drainAfterAnswer         : drainAfterAnswer
};
