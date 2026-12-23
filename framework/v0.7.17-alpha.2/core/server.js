'use strict';
/**
 * @module gina/core/server
 */
/**
 * Orchestrates the HTTP/HTTPS/HTTP2 server lifecycle for a Gina bundle.
 * Loads routing, initialises the Swig template engine, wires the request
 * pipeline (statics, preflight, middleware, routing), and emits `'configured'`
 * once the server engine is ready.
 *
 * Supports three engine backends selected by `options.conf` server settings:
 * - `engine: 'isaac'` — built-in Gina HTTP/HTTP2 engine (`server.isaac.js`)
 * - `engine: 'express'` — Express.js adapter (`server.express.js`)
 * - default (no engine) — bare Node.js `http`/`https`/`http2`
 *
 * @class Server
 * @constructor
 * @param {object} options - Server initialisation options
 * @param {string} options.projectName - Project name
 * @param {string} options.bundle - Bundle name being started
 * @param {string} options.env - Active environment name
 * @param {string} options.scope - Active scope name
 * @param {boolean} options.isStandalone - When true, multiple bundles share one server port
 * @param {string[]} options.bundles - All bundle names in the project
 * @param {string} options.executionPath - Project root path
 * @param {object} options.conf - Merged env configuration object
 */
//Imports.
const fs            = require('fs');
const os            = require('os');
const path          = require('path');
const EventEmitter  = require('events').EventEmitter;
// Swig is now resolved through lib.swigResolver so a project can opt into
// a pinned @rhinostone/swig (or @rhinostone/swig-twig) via
// settings.json > swig.useProject. Default-off: the resolver falls back to
// the framework's require('@rhinostone/swig') whenever the flag is absent
// or a safety gate rejects the project's pin. The module is cached on
// process.gina._swig after the first call; `swig` below resolves to the
// framework default when no bundle has loaded yet.
// Busboy is consumed from npm as @rhinostone/busboy — a strict superset of the
// dormant upstream busboy@1.6.0 whose only addition is `info.dispositionParams`
// (each part's parsed Content-Disposition params), which is what lets the
// upload handler below read the `group="…"` tag. It replaces the former
// vendored copy at core/deps/busboy-1.6.0, which carried the same capability as
// a local patch that had to be re-applied on every upstream upgrade.
// was: const Busboy = require('./deps/busboy-1.6.0');
const Busboy        = require('@rhinostone/busboy');
const Stream        = require('stream');
const util          = require('util');
const crypto        = require('crypto');
var https           = require('https');
// ssl-checker dependency removed in 0.3.1 — replaced by inline verifyCertificate().

// #M12b — per-request log context (requestId / durationMs in JSON logs).
// Active ONLY when JSON logging is on: the text formatter ('[%d] [%s][%a] %m')
// renders no id field, so running the AsyncLocalStorage in text mode would be pure
// overhead with no reader. Mirrors lib/logger's opt.format precedence
// (GINA_LOG_FORMAT > GINA_LOG_STDOUT), resolved once — the format is fixed for the
// process lifetime.
var _reqCtxLogging = (function() {
    if ( /^json$/i.test(process.env.GINA_LOG_FORMAT) ) { return true; }
    if ( /^text$/i.test(process.env.GINA_LOG_FORMAT) ) { return false; }
    return /^true$/i.test(process.env.GINA_LOG_STDOUT);
})();

// #M12b — resolve the request id: honour a sanitised inbound `X-Request-Id` (so logs
// correlate across an upstream proxy / sibling services), else generate a UUID. The
// inbound value is client-supplied and untrusted — cap length and restrict the
// charset to neutralise log-forging / injection; on any violation fall back to a
// fresh UUID.
var _resolveRequestId = function(request) {
    var _inbound = request && request.headers && request.headers['x-request-id'];
    if ( _inbound && /^[\w.\-]{1,128}$/.test(_inbound) ) {
        return _inbound;
    }
    return crypto.randomUUID();
};

/**
 * #ERRREF — mint (or validate a caller-supplied) incident ref for error
 * responses.
 *
 * The ref is a short correlation code returned as a top-level `ref` field on
 * every `throwError` JSON error body — in ALL scopes (it is a random
 * correlation key carrying no server detail, unlike `stack`) — and paired
 * server-side with the full error detail in the throwError log line, so a
 * user-relayed ref resolves to the exact failure even where the stack
 * egress gate strips the wire. 6 uppercase hex chars is a deliberate
 * divergence from the base64url token house style (csrf/csp nonces): this
 * is the one token END USERS relay by voice or typing to support, so the
 * charset must be case-insensitively matchable and free of ambiguous
 * symbols. A caller-supplied ref is honoured when relay-safe — same
 * sanitize-inbound discipline as _resolveRequestId's X-Request-Id (bounded
 * length, restricted charset — neutralises log forging); anything else gets
 * a fresh mint. Kept in sync with the controller-side twin
 * (core/controller/controller.js).
 *
 * @private
 * @param {string} [supplied] - caller/producer-provided ref candidate
 * @returns {string} the supplied value when relay-safe (1-32 chars of
 *  word chars, dots or dashes), else 6 fresh uppercase hex chars
 */
var _mintErrorRef = function(supplied) {
    if ( typeof(supplied) == 'string' && /^[\w.\-]{1,32}$/.test(supplied) ) {
        return supplied;
    }
    return crypto.randomBytes(3).toString('hex').toUpperCase();
};

/**
 * #B554 — HTML-escape a value before it is concatenated into an error page.
 *
 * The inline fallback error pages are built by string concatenation, and the
 * values they carry are caller-supplied: `redirect()` hands a request-supplied
 * `?error=<value>` straight to `throwError`, so a crafted link reflected markup
 * into the 500 page and executed it in the application's origin. Escaping at
 * the emission point closes that permanently, wherever the value came from.
 *
 * Three byte-identical local copies exist — one each in
 * `core/controller/controller.js`, `core/server.js` and
 * `core/controller/controller.render-nunjucks.js` — the same deliberate
 * duplication as `_mintErrorRef`: controller.js is evicted from require.cache
 * per request in dev, so a shared home would churn, and the helper is six
 * lines. `test/core/throwerror-html-escape-b554.test.js` pins the three copies
 * identical.
 *
 * @private
 * @param {*} value - the text to escape (null/undefined become '')
 * @returns {string} the value with HTML-significant characters replaced
 *
 * @example
 * _escapeHtml('a<b & "c"'); // 'a&lt;b &amp; &quot;c&quot;'
 */
var _escapeHtml = function(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};


// Lightweight debug logger — gated on LOG_LEVEL so zero cost in production.
// Format mirrors lib/logger template: [date] [debug  ][gina:server] message
// Deliberately retained with no call sites (#B435): the producer half of the
// boot-diagnostic channel. lib/cmd/bundle/start.js's child.stderr filter
// forwards lines matching `[debug  ][gina:` raw to the CLI client — no other
// write from a daemon-spawned bundle reaches the operator (console.error does
// not match the filter; stdout is captured but not forwarded). Writing
// straight to stderr keeps it usable before lib/logger is ready and immune to
// the logger's own failure modes — which also means it bypasses log redaction
// (#B433): keep messages free of URLs and credentials. Format changes must
// preserve `] [debug  ][gina:` — test/core/debug-log.test.js pins the contract.
/**
 * #OW2 — parse a byte-size setting (`"64MB"`, `"512KB"`, `"2048B"`) into bytes.
 *
 * Deliberately SEPARATE from the multipart `parseSize` helper inside the upload
 * branch, which this arc does not touch: that helper sits on the upload path and
 * carries its own source pins, and refactoring a working path as a side-effect of
 * adding a body cap is the "while I'm here" shape that produced the #B446
 * follow-up regression. The two agree by construction on every unit and are pinned
 * against each other in `test/core/body-size-cap.test.js` so they cannot drift;
 * unifying them belongs to a future upload/merge arc (#B457).
 *
 * Bare numbers are MB for back-compat with the multipart convention.
 *
 * @param {string|number} value - e.g. `"64MB"`, `"512KB"`, `2` (= 2MB)
 * @returns {number} bytes, or NaN when unparseable
 * @private
 * @example
 * parseByteSize('64MB');  // 67108864
 * parseByteSize('512KB'); // 524288
 * parseByteSize(2);       // 2097152
 */
/**
 * Own-property count, reached WITHOUT the shadowable `<container>.count()` lookup (#B546).
 *
 * gina installs a `count()` helper on `Object.prototype` (`utils/prototypes.js`), so the
 * shorthand is an ordinary property lookup that an OWN property of the same name shadows.
 * Every container counted through this function is keyed by the CLIENT — a request body, a
 * query bag, route params, uploaded files, caller-supplied query data — so one field named
 * `count` made the framework call a string instead of the helper: a 500 on the guarded body
 * branches, and an uncaughtException that exited the process on the unguarded query ones.
 *
 * `ownCount()` reaches the helper itself, which no own property can
 * shadow, and is the same function body, so every receiver shape counts exactly as before.
 * The null/undefined branch is deliberate rather than defensive: `.call(null)` would bind
 * `this` to the global object and return ITS key count, while the shorthand threw — and the
 * empty-object seeding in the body-parse branches is built on that throw.
 *
 * @param   {*} container - Any value the shorthand would have been called on.
 * @returns {number} Own enumerable property count.
 * @inner
 */
function ownCount(container) {
    if (container === null || typeof container === 'undefined') {
        return container.count(); // preserve the exact TypeError the shorthand raised
    }
    return Object.prototype.count.call(container);
}

/**
 * #B848 / #B847 — the DELETE container (`req.delete`) as a plain object holding the
 * query's own fields.
 *
 * The DELETE branch of `processRequestData` handed the engine's parsed query over by
 * reference. On isaac a field named `__proto__` holding a JSON value re-pointed that
 * object's prototype (#B848): a property read on `req.delete` then saw the injected
 * values while `Object.keys`, `JSON.stringify` and an own-key check did not, and an
 * injected `count`, `hasOwnProperty` or `toString` made the documented calls throw. On
 * Express 4 with a `query parser` built on node's `querystring` the parsed query has no
 * prototype at all, so `req.delete.count()` was not a function (#B847).
 *
 * The copy is a plain object holding each own enumerable key of the query, read with
 * `Object.keys` (which an object without a prototype answers too), except `__proto__`,
 * `constructor` and `prototype`, dropped as the data helper drops them from a query
 * string (#B592); with `__proto__` skipped, the plain assignment below never reaches the
 * `Object.prototype` setter. Values are kept by reference. Any other value is handed over
 * as it is: an array (a whole-query JSON array, which isaac parses as one), a string or a
 * number carries neither defect, and the DELETE branch calls this only for a value whose
 * own-key count is above zero.
 *
 * @param   {*} query - the engine's parsed query (`request.query`)
 * @returns {*} a new plain object with the query's own keys minus the three names, or
 *   `query` itself when it is not an object or is an array
 * @inner
 * @private
 *
 * @example
 * copyOwnQueryKeys({ a: '1', b: '2' });                           // { a: '1', b: '2' }, a new object
 * copyOwnQueryKeys(require('querystring').parse('a=1'));          // { a: '1' }, plain: count() → 1
 * copyOwnQueryKeys(JSON.parse('{"__proto__":{"x":1},"a":"1"}')); // { a: '1' }
 * copyOwnQueryKeys([1, 2]);                                       // the same array
 */
function copyOwnQueryKeys(query) {
    if ( query === null || typeof query !== 'object' || Array.isArray(query) ) {
        return query;
    }
    var copy = {}, keys = Object.keys(query);
    for (var k = 0; k < keys.length; ++k) {
        if ( keys[k] === '__proto__' || keys[k] === 'constructor' || keys[k] === 'prototype' ) {
            continue;
        }
        copy[ keys[k] ] = query[ keys[k] ];
    }
    return copy;
}

/**
 * #B830 (2026-10-09) — render the control characters of a value as visible escapes before
 * it is written into a log or error message, so a client-supplied value cannot forge a
 * physical log line (CWE-117). The escaped set: C0 (U+0000-U+001F), DEL and C1
 * (U+007F-U+009F), and the line separators U+2028 / U+2029 — every character a terminal or
 * a line-based reader can take for a line break or a control sequence. `\n`, `\r`, `\t`
 * become the two-character sequences; any other character of the set becomes `\uXXXX`;
 * every other character is left untouched, so a value holding none comes back unchanged.
 * Deliberately duplicated — in the logger, core/server.js, core/server.isaac.js,
 * core/controller/controller.js, controller.render-swig.js, helpers/context.js, lib/lane,
 * lib/routing and the validator — the way `escapeForJsonString` is (#B600): the logger is
 * server-side only and two of those files are in the browser bundle, so no single
 * requireable home serves them all without adding a public API surface.
 * `test/lib/log-escape-parity-b830.test.js` fails when a copy drifts. The log redaction
 * reads these escapes back (`lib/logger/src/redact.js`, `decodeView`): a change of the set
 * here is a change there.
 *
 * @inner
 * @param   {*} value - Coerced with `String()`.
 * @returns {string} The value with its control characters shown as escapes.
 * @example
 * escapeLogControlChars('a\nb'); // the four characters a \ n b, on one physical line
 */
function escapeLogControlChars(value) {
    return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, function (c) {
        switch (c) {
            case '\n': return '\\n';
            case '\r': return '\\r';
            case '\t': return '\\t';
            default:   return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
        }
    });
}

/**
 * #B830 — render an error detail safe from line-forging while keeping its stack readable:
 * the control characters of every line are escaped, and a REAL line feed is kept only
 * before a line shaped like a V8 stack frame — whitespace, `at`, whitespace, then ANY
 * text — or starting with `caused by:`; any other line feed (the break of a client value)
 * becomes the visible escape. Log-only: the wire copy is shaped separately by the egress
 * gate. Residual, accepted and documented: a value crafted to look like such a line renders
 * as one, since the detail logs a caller-passed stack whole and a crafted frame line cannot
 * be told from a real one.
 *
 * @inner
 * @param   {*} detail - The composed error-detail string.
 * @returns {string} The detail with injected line breaks neutralised, frame lines kept.
 * @example
 * escapeLogDetailKeepFrames('Error: a\nb\n    at f (x.js:1:1)');
 * // 'Error: a\\nb' + a real line feed + '    at f (x.js:1:1)'
 */
function escapeLogDetailKeepFrames(detail) {
    if (detail === null || typeof detail === 'undefined') { return ''; }
    var lines = String(detail).split('\n');
    var out = escapeLogControlChars(lines[0]);
    for (var i = 1; i < lines.length; i++) {
        var keep = /^\s+at\s/.test(lines[i]) || /^caused by:/.test(lines[i]);
        out += (keep ? '\n' : '\\n') + escapeLogControlChars(lines[i]);
    }
    return out;
}

/**
 * #B662 — may a `GET` be served by a routing rule that declares `DELETE`?
 *
 * The popin and link plugins send an anchor click as a `GET` XHR, and a rule declared
 * `DELETE` has served such a request since 2021 by rewriting the request method before
 * the action runs. Granted to ANY `GET`, that rewrite let a cross-site navigation that
 * carries a `SameSite=Lax` session cookie run a `DELETE` action, and on the Express
 * engine it also slipped past the Csrf plugin, which runs before dispatch and sees a
 * safe `GET`. The override is now granted only to a request that:
 *
 *  1. is an XHR (`X-Requested-With: XMLHttpRequest`, read into `req.isXMLRequest`) — a
 *     navigation, an `<img>` or a `<form>` cannot send that header, and a cross-origin
 *     page can send it only through a CORS preflight; and
 *  2. is not a browser cross-origin request (`lib.admin.isCrossOriginWrite`):
 *     `Sec-Fetch-Site` `same-origin` or `none` passes, `same-site` and `cross-site` are
 *     refused, an `Origin` that differs from the host is refused, and a request with no
 *     browser signal at all (curl, a server-side `self.query()`) passes.
 *
 * The second condition is needed because a bundle whose `access-control-allow-origin` is
 * empty answers a preflight by reflecting the request's origin with credentials, which
 * lets a cross-site XHR carry the header. `Sec-Fetch-Site` is a forbidden header name,
 * so page script cannot forge it.
 *
 * @inner
 * @param {object} req - The request being dispatched (`isXMLRequest`, `headers`).
 * @returns {boolean} `true` when the `GET` may be served as a `DELETE`.
 * @example
 * isGetToDeleteOverrideAllowed({ isXMLRequest: true,  headers: { 'sec-fetch-site': 'same-origin' } }); // true
 * isGetToDeleteOverrideAllowed({ isXMLRequest: true,  headers: { 'sec-fetch-site': 'cross-site' } });  // false
 * isGetToDeleteOverrideAllowed({ isXMLRequest: false, headers: {} });                                  // false
 */
var isGetToDeleteOverrideAllowed = function(req) {
    return req.isXMLRequest === true && !lib.admin.isCrossOriginWrite(req);
};

/**
 * Does a routing rule's `method` declaration list a given method?
 *
 * A rule's `method` is one method or a comma-separated list (`"GET,POST"`); the match is
 * exact per item and case-insensitive, so `"POST,DELETE"` lists `DELETE` but `"GET"`
 * does not list `HEAD`.
 *
 * @inner
 * @param {string} ruleMethod - The rule's `method` value.
 * @param {string} method - The method to look for.
 * @returns {boolean} `true` when the list names `method`.
 * @example
 * ruleListsMethod('POST,DELETE', 'delete'); // true
 * ruleListsMethod('GET', 'HEAD');           // false
 */
var ruleListsMethod = function(ruleMethod, method) {
    if ( typeof(ruleMethod) != 'string' ) {
        return false;
    }
    var wanted = String(method).toUpperCase();
    var listed = ruleMethod.toUpperCase().split(',');
    for (var i = 0; i < listed.length; ++i) {
        if ( listed[i].trim() === wanted ) {
            return true;
        }
    }
    return false;
};

/**
 * #B659 — the value of the `Allow` field a `405` carries (RFC 9110 §15.5.6: a `405` MUST
 * list the methods the resource supports).
 *
 * Built from the method lists of the rules whose URL matched but refused the request,
 * in declaration order, deduplicated and upper-cased. `HEAD` follows `GET` wherever `GET`
 * appears, since every rule that serves `GET` serves `HEAD` (#B667).
 *
 * @inner
 * @param {string[]} ruleMethods - The `method` values of the refusing rules.
 * @returns {string} The field value, e.g. `"GET, HEAD, POST"`.
 * @example
 * buildAllowHeader(['GET,POST']);              // 'GET, HEAD, POST'
 * buildAllowHeader(['POST,DELETE', 'delete']); // 'POST, DELETE'
 */
var buildAllowHeader = function(ruleMethods) {
    var out = [];
    var add = function(m) {
        if ( m && out.indexOf(m) < 0 ) {
            out.push(m);
        }
    };
    for (var i = 0; i < ruleMethods.length; ++i) {
        if ( typeof(ruleMethods[i]) != 'string' ) {
            continue;
        }
        var listed = ruleMethods[i].toUpperCase().split(',');
        for (var j = 0; j < listed.length; ++j) {
            var m = listed[j].trim();
            add(m);
            if ( m === 'GET' ) {
                add('HEAD');
            }
        }
    }
    return out.join(', ');
};

/**
 * #B1168 — the request methods Node's HTTP parser accepts, upper case: `http.METHODS`, or, on a
 * runtime whose `http` module does not list them, the HTTP/1 methods llhttp defines (the
 * parser Node builds `http.METHODS` from).
 *
 * @constant
 * @inner
 * @type {string[]}
 */
var KNOWN_HTTP_METHODS = (function() {
    var listed = require('http').METHODS;
    if ( Array.isArray(listed) && listed.length > 0 ) {
        return listed.slice();
    }
    return [
        'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD', 'LINK', 'LOCK',
        'M-SEARCH', 'MERGE', 'MKACTIVITY', 'MKCALENDAR', 'MKCOL', 'MOVE', 'NOTIFY', 'OPTIONS',
        'PATCH', 'POST', 'PROPFIND', 'PROPPATCH', 'PURGE', 'PUT', 'QUERY', 'REBIND', 'REPORT',
        'SEARCH', 'SOURCE', 'SUBSCRIBE', 'TRACE', 'UNBIND', 'UNLINK', 'UNLOCK', 'UNSUBSCRIBE'
    ];
})();

/**
 * #B1168 — whether a request's method is one Node's HTTP parser accepts. The comparison is
 * upper case, as the routing loop matches methods without regard to case. Over HTTP/1.1 Node
 * refuses any other method with 400 before the request reaches gina; over HTTP/2 a client can
 * send any token as `:method`.
 *
 * @inner
 * @param {*} method - The request's method.
 * @returns {boolean} `true` for a string that `KNOWN_HTTP_METHODS` names.
 * @example
 * isKnownHttpMethod('GET');  // true
 * isKnownHttpMethod('get');  // true
 * isKnownHttpMethod('P.ST'); // false
 * isKnownHttpMethod('*');    // false
 */
var isKnownHttpMethod = function(method) {
    return typeof(method) == 'string' && KNOWN_HTTP_METHODS.indexOf(method.toUpperCase()) > -1;
};

/**
 * #B1168 — a text as a regular-expression source that matches its characters literally (the
 * escape lib/routing applies to URL values).
 *
 * @inner
 * @param {*} str - The text; converted to a string.
 * @returns {string} The escaped source.
 * @example
 * escapeRegExpSource('P.ST'); // 'P\\.ST'
 * escapeRegExpSource('GET');  // 'GET'
 */
var escapeRegExpSource = function(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

/**
 * #B1071 — closes the HTTP/2 stream of a request whose body is no longer read, once its answer has gone
 * out.
 *
 * Some answers go out while the client may still be sending its body: the 431 past
 * `upload.maxFieldsSize`, the 413 past `server.maxBodySize`, the 400 of a multipart body that fails to
 * parse. Over HTTP/2 the answer goes out on the request's own stream. Node closes a server stream by
 * itself only when its body was never read, and `destroy()` on the compatibility request resets
 * nothing, so once gina has read part of the body, the client may push one more stream window into a
 * request nobody reads and is then left stalled; Bun 1.2 / 1.3, which apply no flow control to it,
 * take everything the client sends.
 *
 * RFC 9113 § 8.1 lets a server that has sent a complete response ask the client to stop sending the
 * request with RST_STREAM(NO_ERROR). The stream is closed once its writable side has finished, on the
 * stream's own 'finish' (the compatibility response emits its 'finish' only from the stream's
 * 'close'), because a close requested earlier ends the stream at once and loses an answer still being
 * produced, such as a custom error page rendered after throwError has returned.
 *
 * Not for an answer that waits for trailers (Node's compatibility response always does, and the render
 * delegates do once an action has registered trailers): its 'finish' comes before the trailers, and a
 * close there drops them and leaves the client with no reset. The callers answer through throwError,
 * whose HTTP/2 sends carry no trailers, during the body parse, before any action runs.
 *
 * #B1076 — a client that never reads the answer (a zero receive window) never lets it finish, so the close
 * never runs; on Bun 1.2 / 1.3 the stream would meanwhile keep everything the client sends. On a request
 * the Isaac listener armed (Bun, see server.isaac.early-answer.js), what the client still sends is
 * therefore also discarded here, through the stream itself: the 431 counted on a request with no
 * content-length and the 413 call request.destroy() right after this, which would undo a discard made
 * through the compatibility request.
 *
 * @inner
 * @param {object} request - The request just answered; `request.stream` is set over HTTP/2.
 * @returns {boolean} `true` when the request has an HTTP/2 stream, which closes once its answer has
 *   gone out (and, when armed on Bun, whose body is discarded from now on); `false` otherwise
 *   (HTTP/1.1), and nothing is done.
 * @example
 * // the 431 past upload.maxFieldsSize, over HTTP/2:
 * closeStreamAfterAnswer(req); // true: req.stream closes with NO_ERROR once the answer has gone out
 * // the same over HTTP/1.1:
 * closeStreamAfterAnswer(req); // false: there is no stream to close
 */
var closeStreamAfterAnswer = function(request) {
    var stream = ( request && request.stream && typeof(request.stream.close) == 'function' ) ? request.stream : null;
    if ( !stream ) { return false; }
    var close = function() {
        if ( !stream.closed && !stream.destroyed ) { stream.close(require('http2').constants.NGHTTP2_NO_ERROR); }
    };
    if ( stream.writableFinished ) { close(); } else { stream.once('finish', close); }
    // #B1076 — the armed flag is read directly: a request that was never armed (Node.js, a request whose
    // body ended with its headers) never reaches the early-answer module from here
    if ( request._ginaStreamCloseArmed === true ) { earlyAnswer.discard(request); }
    return true;
};

// #B1208 / #B1200 — the bounds of drainAfterAnswer(): how long after the answer, and at least how much of the
// body, is read and dropped before the connection is closed; and how long an answer still being produced is waited for
var DRAIN_AFTER_ANSWER_MS    = 2000;
var DRAIN_AFTER_ANSWER_BYTES = 8 * 1024 * 1024;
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
 * @inner
 * @param {object} request - The request just refused, no longer piped anywhere.
 * @param {object} response - Its response, answered or being answered.
 * @param {number} [cap] - The request's own size cap in bytes; the byte bound is never under it. The bound counts what
 *   the request emits: with an encoding set (every body but a multipart one), the decoded text.
 * @returns {boolean} `true` when the rest of the body is taken care of, here or by an earlier call, or has ended
 *   already; `false` over HTTP/2, or when the socket is gone, and nothing is done.
 * @example
 * // a refusal given while a multipart body is parsed:
 * throwError(response, 400, 'too many upload fields');
 * drainAfterAnswer(request, response, maxSize); // true over HTTP/1.1; false over HTTP/2, see closeStreamAfterAnswer()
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

var parseByteSize = function(value) {
    if ( typeof(value) == 'number' ) { return value * 1024 * 1024; } // bare number = MB
    if ( typeof(value) != 'string' ) { return NaN; }
    var m = value.trim().match(/^([0-9]*\.?[0-9]+)\s*(b|kb|k|mb|m|gb|g)?$/i);
    if ( !m ) { return NaN; }
    var n = parseFloat(m[1]);
    switch ( (m[2] || 'mb').toLowerCase() ) {
        case 'b':
            return n;
        case 'k':
        case 'kb':
            return n * 1024;
        case 'g':
        case 'gb':
            return n * 1024 * 1024 * 1024;
        case 'm':
        case 'mb':
        default:
            return n * 1024 * 1024;
    }
};

/**
 * #B469 — reclaim staged multipart parts a PREVIOUS process stranded.
 *
 * A staged upload part has exactly two reclaim paths: the `movefiles()` unlink
 * when `self.store()` publishes it, and the per-upload `autoTmpCleanupTimeout`
 * timer — which is in-process, so every part it was holding outlives a restart.
 * This sweep runs the same policy across process lifetimes: at boot, remove
 * from each configured staging directory the parts old enough that an armed
 * timer would already have taken them, had its process survived.
 *
 * Deliberately conservative:
 * - name-gated on the exact staged shape (32 lowercase hex + `.part`, the
 *   server-generated name) — a client-named orphan predating that naming is
 *   indistinguishable from an application file and is left alone;
 * - regular files only (`lstat`, never follows a symlink), non-recursive;
 * - age-gated on mtime, so a part a SIBLING live process is still streaming
 *   into a shared staging dir (fresh mtime while chunks land) is never touched;
 * - every step tolerates a concurrent removal (`ENOENT` is not an error — a
 *   sibling bundle sweeping the same dir, or the app unlinking its own part).
 *
 * @private
 * @function sweepStagedUploadOrphans
 * @param {array} dirs - Absolute staging directories (already resolved, deduped by the caller)
 * @param {number} olderThanMs - Only parts whose mtime is older than this many ms are removed; a non-positive/NaN value makes the sweep a no-op
 * @param {function} done - Completion callback
 * @param {object} done.report - `{ scanned, removed, errors }` counters (`scanned` = name-matching entries considered)
 * @returns {void}
 * @example
 *   sweepStagedUploadOrphans([ '/var/data/uploads' ], 3600000, function(report) {
 *       console.debug('removed ' + report.removed + ' orphaned staged part(s)');
 *   });
 */
var sweepStagedUploadOrphans = function(dirs, olderThanMs, done) {
    var report = { scanned: 0, removed: 0, errors: 0 };
    if ( !(olderThanMs > 0) ) { // NaN/0/negative — refuse to sweep on a broken threshold
        return done(report);
    }
    var d = 0;
    var nextDir = function() {
        if (d >= dirs.length) {
            return done(report);
        }
        var dir = dirs[d]; d++;
        fs.readdir(dir, function(readdirErr, names) {
            if (readdirErr) {
                // a staging dir that does not exist yet has nothing to reclaim
                if (readdirErr.code != 'ENOENT') report.errors++;
                return nextDir();
            }
            var cutoff = Date.now() - olderThanMs;
            var n = 0;
            var nextName = function() {
                if (n >= names.length) {
                    return nextDir();
                }
                var name = names[n]; n++;
                if ( !/^[0-9a-f]{32}\.part$/.test(name) ) {
                    return nextName();
                }
                report.scanned++;
                var full = dir + '/' + name;
                fs.lstat(full, function(lstatErr, stats) {
                    if (lstatErr) {
                        if (lstatErr.code != 'ENOENT') report.errors++;
                        return nextName();
                    }
                    if ( !stats.isFile() || stats.mtimeMs > cutoff ) {
                        return nextName();
                    }
                    fs.unlink(full, function(unlinkErr) {
                        if (unlinkErr) {
                            if (unlinkErr.code != 'ENOENT') report.errors++;
                        } else {
                            report.removed++;
                        }
                        nextName();
                    });
                });
            };
            nextName();
        });
    };
    nextDir();
};

var _isDebugLog = function() {
    return process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace';
};
var _debugLog = function(msg) {
    if (!_isDebugLog()) return;
    var _m = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    var p2 = function(n) { return (n < 10 ? '0' : '') + n; };
    var d = new Date();
    var ts = d.getFullYear() + ' ' + _m[d.getMonth()] + ' ' + p2(d.getDate())
        + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
    process.stderr.write('\u001b[90m[' + ts + '] [debug  ][gina:server] ' + msg + '\u001b[39m\n');
};

/**
 * Installs a base `writeHead`/`write`/`end` on an HTTP/2 compat response BEFORE the
 * bundle middleware chain runs, so middleware that installs itself by wrapping those
 * two methods wraps OURS. The render delegates terminate on the raw HTTP/2 stream and
 * call neither, which is why such middleware is inert on a rendered response (#B562).
 *
 * The shim is TRANSPARENT: unless a delegate has registered `res._ginaRawSend`, every
 * call forwards to the original method, so redirects, statics, error pages and the
 * `/_gina/*` handlers keep their current behaviour untouched. When a delegate HAS
 * registered one, the body is buffered and the raw send runs inside the base `end()`
 * — which a session middleware invokes only after its store write has completed, so
 * the response cannot reach the client ahead of the record it depends on.
 *
 * @inner
 * @private
 * @param {object} res - HTTP/2 compat response (`Http2ServerResponse`)
 * @returns {void}
 * @example
 * installH2SendShim(response); // immediately before middleware index 0 is dispatched
 */
var installH2SendShim = function(res) {
    if ( !res || typeof(res.stream) == 'undefined' || res._ginaSendShim ) {
        return;
    }
    res._ginaSendShim = true;
    res._ginaRawSend  = null;
    res._ginaBuf      = [];
    // ExpressJS modules + HTTP2 fix — the same forcing `core/router.js` applies before it
    // dispatches. An express plugin written against HTTP/1 calls `res._implicitHeader()`, which
    // `Http2ServerResponse` does not implement. The router installs it on the ROUTED path only,
    // and the middleware chain terminates in EITHER `router.route` OR `handleStatics`, so a
    // statics-terminated request reached a middleware-wrapped `end()` without it and took the
    // process down with an uncaughtException. Forcing it here covers both termini, since this
    // shim is what makes such middleware wrap our methods in the first place.
    if (!res._implicitHeader) {
        res._implicitHeader = function(){ return; }; // we need to force it
    }
    var _oWriteHead = res.writeHead, _oWrite = res.write, _oEnd = res.end;
    res.writeHead = function() {
        if (res._ginaRawSend) return res;
        return _oWriteHead.apply(res, arguments);
    };
    res.write = function(chunk) {
        if (!res._ginaRawSend) return _oWrite.apply(res, arguments);
        if (chunk) res._ginaBuf.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
    };
    res.end = function(chunk) {
        if (!res._ginaRawSend) return _oEnd.apply(res, arguments);
        if (chunk) res._ginaBuf.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        var send = res._ginaRawSend;
        res._ginaRawSend = null;
        send(Buffer.concat(res._ginaBuf));
        return res;
    };
};

var Config          = require('./config');
var Router          = require('./router');
var lib             = require('./../lib');
var routingLib      = lib.routing;
// #P46 — the cold routing loop's candidate index: which rules could match a request
// (server-only; kept out of lib/routing/src/, which the pre-commit gate treats as bundled).
var routeCandidates = require('./server.route-candidates');
// #B1076 — the early-answer hooks of an HTTP/2 request on Bun (armed by server.isaac.js's request
// listener): this file calls keepOpen() where its body read starts, discards at its parse-time stops
// and sends an armed binary static buffered.
var earlyAnswer     = require('./server.isaac.early-answer');
// #RC4 — the engine-agnostic render/output-cache read path (design f). One gen-0
// instance (plain-required RenderCache survives refreshCore), pointed at the shared
// Map per request via `from()`. Mirrors server.isaac.js's module-scope renderCache.
var renderCache     = new lib.RenderCache();
var inherits        = lib.inherits;
var merge           = lib.merge;
var Proc            = lib.Proc;
var console         = lib.logger;
var SwigFilters     = lib.SwigFilters;
var swigResolver    = lib.swigResolver;
var nunjucksResolver = lib.nunjucksResolver;
var Domain          = lib.Domain;
var domainLib       = new Domain();

/**
 * Writes the entry line of an application request, `METHOD [>] /path [ req <id> ]`, at the
 * info level. Called before the request's body is read, when `settings.json >
 * server.logRequestStart` is the boolean `true`.
 *
 * gina logs a request when it completes (`GET [200] /path`). A request that blocks the
 * bundle's main thread (a synchronous body parse, middleware, action or render) never writes
 * that line, so it appeared nowhere in the bundle's own output; its entry line is written
 * before it blocks.
 *
 * The path is the request's own, which holds no query string at this point on either
 * engine, with its control characters written as visible escapes. The id is the request's
 * correlation id: a sanitised inbound `X-Request-Id`, else the generated one the answer
 * echoes. In JSON log mode the call runs inside a request store that holds that id, so the
 * JSON line also carries `requestId` and `durationMs`; the store covers this one synchronous
 * call only.
 *
 * @inner
 * @private
 * @param {object} request - The incoming request (HTTP/1.x, or the HTTP/2 compatibility request)
 * @returns {void}
 * @example
 * // server.logRequestStart: true, text log mode
 * logRequestEntry(request);
 * // [2026 Nov 05 11:40:02] [info   ][api@myproject] GET [>] /orders/42 [ req 7f3c2b18-… ]
 */
function logRequestEntry(request) {
    var line = request.method + ' [>] ' + escapeLogControlChars(request.url) + ' [ req ' + ( request._ginaReqId || '-' ) + ' ]';
    if ( !_reqCtxLogging ) {
        console.info(line);
        return;
    }
    if ( !process.gina ) { process.gina = {}; }
    if ( !process.gina._reqALS ) {
        var { AsyncLocalStorage } = require('async_hooks');
        process.gina._reqALS = new AsyncLocalStorage();
    }
    process.gina._reqALS.run({
        requestId : request._ginaReqId,
        startMs   : ( typeof(request._ginaReqStartMs) == 'number' ) ? request._ginaReqStartMs : Date.now()
    }, function() {
        console.info(line);
    });
}

/**
 * #A11Y3 — BCP-47 language tag for a framework-generated document.
 *
 * The negotiated culture is stored underscore-separated (`en_CM`), and a raw
 * `accept-language` value can still carry its q-value (`fr;q=0.9`). Neither form
 * is a valid `lang` attribute: assistive technology that cannot parse the tag
 * falls back to the wrong voice, which is worse than no tag at all. Normalises
 * to a hyphen-separated subtag sequence and falls back to `en` rather than
 * emitting something unparseable.
 *
 * @param {object} [req] - request whose negotiated `culture` should be used
 * @returns {string} a BCP-47-shaped language tag, never empty
 *
 * @example
 * a11yLangTag({ culture: 'en_CM' });    // 'en-CM'
 * a11yLangTag({ culture: 'fr;q=0.9' }); // 'fr'
 * a11yLangTag(null);                    // 'en'
 *
 * @inner
 */
var a11yLangTag = function(req) {
    var culture = ( req && typeof(req.culture) == 'string' && req.culture )
        ? req.culture
        : ( getEnvVar('GINA_CULTURE') || '' );
    culture = String(culture).split(',')[0].split(';')[0].trim().replace(/_/g, '-');
    return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(culture) ? culture : 'en';
};

/**
 * #A11Y3 — wraps a framework-generated error body in a conforming HTML document.
 *
 * The built-in fallback previously emitted no doctype (so browsers rendered it in
 * quirks mode), no `<head>`, no `<title>` (WCAG 2.4.2) and no `lang` (WCAG 3.1.1);
 * the HTTP/1 branch additionally closed `<body>` with an *opening* `<html>` tag.
 * The caller's body is embedded verbatim, so the status and incident ref that the
 * error-pages guide promises the fallback shows are preserved unchanged.
 *
 * @param {number|string} code - HTTP status code, used for the document title
 * @param {string} bodyHtml - the already-built error body markup
 * @param {object} [req] - request, for language negotiation
 * @returns {string} a complete, conforming HTML document
 *
 * @example
 * a11yErrorDocument(500, '<h1>Error 500.</h1><pre>ref A1B2C3</pre>', local.request);
 *
 * @inner
 */
var a11yErrorDocument = function(code, bodyHtml, req) {
    return '<!doctype html><html lang="'+ a11yLangTag(req) +'">'
        + '<head><title>Error '+ code +'</title></head>'
        + '<body><main>'+ bodyHtml +'</main></body></html>';
};

/**
 * #MAINT1 — answer a request refused by the maintenance gate.
 *
 * Always 503 + `Retry-After` + `Cache-Control: no-store`. The `no-store` is
 * load-bearing rather than tidy: a 503 cached by an intermediary would outlive
 * the maintenance window and keep serving the closed page after the site
 * reopened — the one failure mode that turns a 10-minute window into an
 * open-ended outage.
 *
 * Content negotiation is header-only, because this runs BEFORE routing: nothing
 * has parsed the request yet, so `req.isXMLRequest` does not exist at this point.
 * The HTML branch reuses the #A11Y3 conforming-document wrapper (doctype, `lang`,
 * `<title>`) and is entirely self-contained — no stylesheet, no image, no script —
 * precisely because the gate above it also refuses static assets.
 *
 * Engine-agnostic: uses the express idiom (setHeader/statusCode/end) and is
 * mirrored by the isaac twin in core/server.isaac.js.
 *
 * @inner
 * @param {object} req - the request
 * @param {object} res - the response
 * @param {object} conf - the effective conf from lib.maintenance.effectiveConf()
 * @returns {*} the result of `res.end()`
 *
 * @example
 * _serveMaintenance(request, response, { retryAfter: 300, message: 'Back at 14:00 UTC' });
 */
var _serveMaintenance = function(req, res, conf) {
    var kind    = lib.maintenance.negotiate(req);
    var built   = lib.maintenance.buildBody(conf, kind, a11yLangTag(req));
    var headers = lib.maintenance.responseHeaders(conf, built.contentType);

    res.statusCode = 503;
    for (var h in headers) {
        res.setHeader(h, headers[h]);
    }
    return res.end(built.body);
};

/**
 * Constant-time API-key check for the /_gina/agent SSE endpoint when it is
 * exposed outside dev mode (#INS9b). Engine-agnostic mirror of the helper in
 * server.isaac.js. The configured key lives on `process.gina._inspectorAgentKey`
 * (set by gna.js from settings.json `inspector.agent.key`). The request
 * presents the key via the `x-gina-inspector-key` header or a `?key=` query
 * param — browsers using EventSource cannot set request headers, so the query
 * param is the browser path; programmatic callers should prefer the header.
 *
 * Fail-closed: when no key is configured this returns false, so the endpoint
 * stays closed even if `inspector.agent.enabled` is true. Uses
 * `crypto.timingSafeEqual` with a length guard so a length mismatch can't
 * throw and the compare does not early-exit on the first differing byte.
 *
 * @inner
 * @param {http.IncomingMessage|http2.Http2ServerRequest} req
 * @returns {boolean} true when the presented key matches the configured key
 */
function _agentKeyValid(req) {
    var configured = (typeof process.gina === 'object' && process.gina && typeof process.gina._inspectorAgentKey === 'string')
        ? process.gina._inspectorAgentKey
        : '';
    if (!configured) return false;
    var presented = (req.headers && req.headers['x-gina-inspector-key']) || '';
    if (!presented && typeof req.url === 'string') {
        var _qi = req.url.indexOf('?');
        if (_qi >= 0) {
            try {
                presented = new URLSearchParams(req.url.slice(_qi + 1)).get('key') || '';
            } catch (e) { presented = ''; }
        }
    }
    if (!presented) return false;
    var a = Buffer.from(String(presented));
    var b = Buffer.from(configured);
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

/**
 * Validate the inspector instrumentation control key (#INS10). Mirrors
 * {@link _agentKeyValid} but reads the SEPARATE `process.gina._inspectorInstrumentKey`
 * — turning on raw query/flow capture is more sensitive than agent log-streaming,
 * so it carries its own opt-in + key and is required EVEN in dev. Reads the
 * `x-gina-inspector-key` header or a `?key=` query param; constant-time compare
 * with a length guard; fail-closed when no key is configured.
 *
 * @inner
 * @param {http.IncomingMessage|http2.Http2ServerRequest} req
 * @returns {boolean} true when the presented key matches the configured instrument key
 */
function _instrumentKeyValid(req) {
    var configured = (typeof process.gina === 'object' && process.gina && typeof process.gina._inspectorInstrumentKey === 'string')
        ? process.gina._inspectorInstrumentKey
        : '';
    if (!configured) return false;
    var presented = (req.headers && req.headers['x-gina-inspector-key']) || '';
    if (!presented && typeof req.url === 'string') {
        var _qi = req.url.indexOf('?');
        if (_qi >= 0) {
            try {
                presented = new URLSearchParams(req.url.slice(_qi + 1)).get('key') || '';
            } catch (e) { presented = ''; }
        }
    }
    if (!presented) return false;
    var a = Buffer.from(String(presented));
    var b = Buffer.from(configured);
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

/**
 * #B851 — Ends the boot when the server cannot bind its port.
 *
 * `listen()` reports a failed bind (`EADDRINUSE`, `EACCES`, `EADDRNOTAVAIL`) on
 * a later tick, through the server's `'error'` event. The isaac engine only
 * logged it (its own `'error'` listener, server.isaac.js) and the boot went on:
 * `Bundle started !` was printed on its timer (core/gna.js) and, with nothing
 * listening, the process then exited 0, so `bundle:start` and `gina-container`
 * took a bundle that never listened for a started one (measured on isaac). On
 * the express engine nothing listened for the event, so it became an uncaught
 * exception (code-read).
 *
 * Until the server listens, a bind error now ends the boot: an emerg line, then
 * `[ FRAMEWORK ] abort: could not listen on port <port>: <code> (<message>)`
 * written synchronously to stderr (an asynchronous write is lost on a pipe at
 * exit), then exit 1 — the shape of core/gna.js `abort()`. The handler is
 * removed on `'listening'`, so an error the server emits once it listens is
 * handled as before. A server object without `once` and `removeListener` is
 * left alone.
 *
 * @inner
 * @private
 * @param {object} rawServer - The server `self.instance.listen()` returned (or the instance)
 * @param {(number|string)} port - The port passed to `listen()`
 * @returns {boolean} `true` when the watch is attached
 * @example
 * var _rawServer = self.instance.listen(port);
 * watchBindOutcome(_rawServer, port);
 */
function watchBindOutcome(rawServer, port) {
    if ( !rawServer || typeof(rawServer.once) != 'function' || typeof(rawServer.removeListener) != 'function' ) {
        return false;
    }
    var onBindError = function onBindError(err) {
        var code    = ( err && err.code ) ? err.code : 'ERROR';
        var reason  = 'could not listen on port '+ port +': '+ code +' ('+ ( ( err && err.message ) ? err.message : String(err) ) +')';
        console.emerg('[ SERVER ] '+ reason);
        try { fs.writeSync(2, '[ FRAMEWORK ] abort: '+ reason +'\n'); } catch (_e) { /* best-effort */ }
        process.exit(1);
    };
    rawServer.once('error', onBindError);
    rawServer.once('listening', function onBound() {
        rawServer.removeListener('error', onBindError);
    });
    return true;
}

/**
 * #B1147 — Gives a raw server the `shouldUpgradeCallback` that Node.js 22.21.0's
 * `http2` secure server lacks. That release's HTTP layer calls
 * `server.shouldUpgradeCallback(req)` for every HTTP/1.1 request carrying upgrade
 * headers, but its `http2` secure server with `allowHTTP1` (the HTTP/1.1 fallback
 * of an `https` HTTP/2 bundle, on Isaac and on Express) never defines it, so such
 * a request threw `TypeError: server.shouldUpgradeCallback is not a function`
 * inside Node's parser, an error lib/proc.js's `uncaughtException` handler
 * answers by stopping the bundle (nodejs/node#60336, fixed in Node.js 22.21.1).
 * Where the property is missing, this assigns Node.js 22.21.1's own default: the
 * request becomes an upgrade only when an `upgrade` listener exists.
 * `attachInspectorAgentWs`, called right after it, then wraps it as on every
 * other release.
 *
 * A callback already there (the runtime's own from Node.js 22.21.1 and 24.9, or
 * one the application set) is left as it is. Where Node.js never reads the
 * property (releases before the callback existed, `http2` servers without the
 * HTTP/1.1 fallback) the assignment changes nothing. On Bun it assigns nothing:
 * Bun's `http2` fallback consults an assigned property, and Bun keeps its own
 * behaviour.
 *
 * @inner
 * @private
 * @param {http.Server|https.Server|http2.Http2Server} rawServer - the raw server returned by listen()
 * @returns {boolean} true when the default was assigned
 * @example
 * // At listen(), before the agent's attach:
 * ensureUpgradeCallback(process.server);
 * attachInspectorAgentWs(process.server, self);
 */
function ensureUpgradeCallback(rawServer) {
    if (!rawServer || typeof rawServer.listenerCount !== 'function') { return false; }
    if (process.versions && process.versions.bun) { return false; }
    if (typeof rawServer.shouldUpgradeCallback === 'function') { return false; }
    rawServer.shouldUpgradeCallback = function() {
        return this.listenerCount('upgrade') > 0;
    };
    return true;
}

/**
 * #INS8 — Attach the authenticated WebSocket transport for `/_gina/agent` to
 * the raw HTTP server. The standalone Inspector (services/src/inspector on
 * :4101) can connect over a WebSocket as an alternative to the SSE channel —
 * same data + log frames, same #INS9b auth — but over a single bidirectional
 * socket, the substrate for future bidirectional commands (#INS11 multi-bundle
 * dashboard, #INS12 browser extension).
 *
 * Engine-agnostic by design: `rawServer` is the value returned by
 * `self.instance.listen()`, and server.js owns the single `listen()` call for
 * BOTH engines (the isaac instance IS the raw server; express's `app.listen()`
 * returns it), so one `upgrade` listener here covers both. There is deliberately
 * NO isaac-specific mirror — the isaac engine.io upgrade handler defers to this
 * one via a `/_gina/agent` skip-guard (see server.isaac.js). Both match
 * `/_gina/agent` on the url's PATH, never its query string (#B712): an upgrade to
 * a page url whose query ends in the agent path is not the agent's.
 *
 * Auth parity with the SSE endpoint: dev stays open + keyless; outside dev the
 * upgrade requires a valid key (`x-gina-inspector-key` header or `?key=` query
 * param) via the shared {@link _agentKeyValid}, fail-closed. When an Origin
 * allowlist is configured (`process.gina._inspectorAgentAllowedOrigins`), the
 * upgrade `Origin` must be in it; unconfigured ⇒ allow (parity with the SSE
 * endpoint's `access-control-allow-origin: *`; cross-origin is the norm here,
 * Inspector on :4101 → target on another port). Denials are written as a raw
 * HTTP status line on the upgrade socket (no `ServerResponse` exists yet), then
 * the socket is destroyed. A socket that another upgrade listener has already
 * upgraded makes `ws` throw on the second handshake: that socket is destroyed
 * too, so the throw never reaches the process (#B1140; the `handleUpgrade` call
 * used to run outside a try).
 *
 * Upgrades on other paths (#B1141): once an `upgrade` listener exists, Node.js
 * accepts every upgrade request, and the agent's listener takes only
 * `/_gina/agent`. A second listener, registered after it, closes an upgrade on
 * any other path after 1 s: always when these two are the server's only
 * upgrade listeners, and otherwise when nothing has been written on its socket
 * (the rule and delay engine.io applies to an upgrade it does not own), and it
 * gives that socket a no-op `error` listener as soon as the upgrade arrives. On
 * Bun a socket reads `bytesWritten` 0 after another listener has answered on
 * it, so there an upgrade on a server with another upgrade listener is left to
 * that listener. Where the server has `shouldUpgradeCallback` (Node.js 22.21
 * and later, 24.9 and later), such an upgrade is served as a plain request when
 * these two are the server's only upgrade listeners; otherwise the previous
 * callback decides. Both read nothing but `rawServer`, `process.versions` and
 * their own locals.
 *
 * Snapshot replay + capture egress mirror the SSE handler: the last snapshot is
 * only sent in dev OR during an active instrumentation window (#INS10), never a
 * post-window snapshot to a late authenticated client.
 *
 * Fail-graceful: if the `ws` module cannot be loaded the attach is skipped with
 * a warning and SSE remains the transport — the WebSocket is an enhancement,
 * not a hard dependency of the inspector channel.
 *
 * @inner
 * @param {http.Server|https.Server|http2.Http2Server} rawServer - the raw server returned by listen()
 * @param {object} ctx - the Server instance (provides `ctx.instance._lastGinaData`, `ctx.appName`, `ctx.env`)
 * @returns {void}
 * @example
 * // Browser (standalone Inspector), non-dev target with a configured key:
 * //   new WebSocket('ws://host:port/_gina/agent?key=' + encodeURIComponent(key))
 * // Frames: {"event":"data","data":{...}} and {"event":"log","data":{t,l,b,s,src}}
 */
function attachInspectorAgentWs(rawServer, ctx) {
    if (!rawServer || typeof rawServer.on !== 'function') { return; }
    var WebSocketServer;
    try {
        var _wsMod = require('ws');
        WebSocketServer = _wsMod.WebSocketServer || _wsMod.Server;
    } catch (wsErr) {
        console.warn('[inspector-agent] WebSocket transport disabled — ws module unavailable: ' + (wsErr.message || wsErr));
        return;
    }
    if (typeof WebSocketServer !== 'function') { return; }

    var _wss     = new WebSocketServer({ noServer: true });
    var _agAnsiRe = /\x1B\[\d+m/g;

    rawServer.on('upgrade', function(req, socket, head) {
        // Only handle the agent WS path; leave every other upgrade (e.g.
        // engine.io in ioServer-attach mode) for its own listener.
        if (!/\/_gina\/agent(?:\?|$)/.test(req.url ? req.url.split('?')[0] : '')) { return; }

        var _agIsDev = (process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true');

        // Gate: dev OR explicitly enabled outside dev — otherwise the endpoint
        // does not exist (404), matching the SSE handler's opt-in invisibility.
        if (!_agIsDev && !(process.gina && process.gina._inspectorAgentEnabled)) {
            try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch (e) {}
            try { socket.destroy(); } catch (e) {}
            return;
        }

        // #INS9b auth — outside dev a valid key is required (header or ?key=).
        if (!_agIsDev && !_agentKeyValid(req)) {
            try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); } catch (e) {}
            try { socket.destroy(); } catch (e) {}
            return;
        }

        // Optional Origin allowlist — enforced only when configured (parity with
        // the SSE endpoint, open by default). The operator lists the Inspector
        // origin(s) for production use.
        var _allowed = (process.gina && Array.isArray(process.gina._inspectorAgentAllowedOrigins))
            ? process.gina._inspectorAgentAllowedOrigins : [];
        if (_allowed.length > 0) {
            var _origin = (req.headers && req.headers.origin) || '';
            if (_allowed.indexOf(_origin) < 0) {
                try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch (e) {}
                try { socket.destroy(); } catch (e) {}
                return;
            }
        }

        try { _wss.handleUpgrade(req, socket, head, function(ws) {
            if (!process.gina._inspectorActive) { process.gina._inspectorActive = true; }

            // Initial snapshot — dev OR an active instrumentation window only,
            // never a post-window snapshot to a late authenticated client (#INS10).
            try {
                if ((_agIsDev || (lib.instrument && lib.instrument.isActive())) && ctx.instance && ctx.instance._lastGinaData) {
                    ws.send(JSON.stringify({ event: 'data', data: ctx.instance._lastGinaData }));
                } else {
                    var _initEnv = { bundle: ctx.appName || '', env: ctx.env || '' };
                    ws.send(JSON.stringify({ event: 'data', data: { gina: { environment: _initEnv }, user: { environment: _initEnv } } }));
                }
            } catch (e) {}

            // Data updates — emitted by the render delegates on every render.
            var _wsDataListener = function(payload) {
                try { ws.send(JSON.stringify({ event: 'data', data: payload })); } catch (e) {}
            };
            // Log entries — same source + frame shape as the SSE endpoint.
            var _wsLogListener = function(payload) {
                try {
                    var entry = JSON.parse(payload);
                    var level = entry.level === 'catch' ? 'log' : (entry.level || 'log');
                    var msg   = (entry.content || '').replace(_agAnsiRe, '').replace(/\n$/, '');
                    if (!msg) { return; }
                    ws.send(JSON.stringify({ event: 'log', data: { t: Date.now(), l: level, b: entry.group || '', s: msg, src: 'server' } }));
                } catch (e) {}
            };
            // #AISTREAM — live AI token-stream frames (distinct event, same envelope).
            var _wsTokenListener = function(payload) {
                try { ws.send(JSON.stringify({ event: 'token', data: payload })); } catch (e) {}
            };
            // #EVTBUS — live application-event frames (distinct event, same envelope).
            var _wsEventListener = function(payload) {
                try { ws.send(JSON.stringify({ event: 'event', data: payload })); } catch (e) {}
            };

            process.on('inspector#data', _wsDataListener);
            process.on('logger#default', _wsLogListener);
            process.on('inspector#token', _wsTokenListener);
            process.on('inspector#event', _wsEventListener);

            // Graceful-shutdown drain: proc.js's SIGTERM path invokes every
            // registered closer before _httpServer.close(), so a live agent
            // WebSocket ends with a clean `1001 going away` close handshake
            // instead of blocking shutdown until the hard timeout. ws emits
            // 'close' once the handshake completes, so _cleanup deregisters.
            if (!process.gina._sseConnections) process.gina._sseConnections = new Set();
            var _wsShutdownCloser = function() {
                try { ws.close(1001, 'server shutting down'); } catch (e) {}
            };
            process.gina._sseConnections.add(_wsShutdownCloser);

            var _cleanup = function() {
                process.removeListener('inspector#data', _wsDataListener);
                process.removeListener('logger#default', _wsLogListener);
                process.removeListener('inspector#token', _wsTokenListener);
                process.removeListener('inspector#event', _wsEventListener);
                if (process.gina._sseConnections) {
                    process.gina._sseConnections.delete(_wsShutdownCloser);
                }
            };
            ws.on('close', _cleanup);
            ws.on('error', _cleanup);

            // Inbound frames are reserved for future bidirectional commands
            // (#INS11/#INS12). For now, answer only a lightweight heartbeat.
            ws.on('message', function(raw) {
                try {
                    var m = JSON.parse(raw.toString());
                    if (m && m.type === 'ping') { ws.send(JSON.stringify({ event: 'pong', data: Date.now() })); }
                } catch (e) {}
            });

            try { console.info((req.method || 'GET') + ' [101] ' + req.url + ' (WS agent)'); } catch (e) {}
        }); } catch (agErr) {
            // #B1140 — a socket another upgrade listener has already upgraded makes `ws`
            // throw on this second handshake: drop that socket, never the bundle.
            try { socket.destroy(); } catch (e) {}
        }
    });

    // #B1141 — upgrades on other paths. Once an `upgrade` listener exists,
    // Node.js accepts every upgrade request and hands its socket to the
    // listeners; the listener above takes only /_gina/agent, so an upgrade on
    // any other path that no listener took was left open. Now:
    //   - a second listener closes it after 1 s: always when gina's two
    //     listeners are the server's only upgrade listeners (nobody else can
    //     take it); with another listener attached, only when nothing has been
    //     written on its socket, engine.io's rule and delay for an upgrade it
    //     does not own (`destroyUpgradeTimeout`), which bundles in ioServer
    //     attach mode already live under. On Bun a socket reads `bytesWritten`
    //     0 after another listener has answered on it, so there, with another
    //     listener attached, the socket is left to that listener. It also gives
    //     the socket a no-op `error` listener as soon as the upgrade arrives
    //     (Node.js's HTTP layer removes its listeners from the socket before
    //     the `upgrade` event), as engine.io does before it destroys one;
    //   - where the server has `shouldUpgradeCallback` (Node.js 22.21 and later,
    //     24.9 and later), such an upgrade is served as a plain request when
    //     gina's two listeners are the server's only upgrade listeners;
    //     otherwise the previous callback decides.
    // Both are registered after the agent's listener, whose bytes stay as they
    // are. The agent path's pattern is held once here (`_agentPathRe`), so the
    // agent listener's own test of the url stays the only one in this file.
    var _agentUpgradeListener = rawServer.listeners('upgrade').slice(-1)[0];
    var _agentPathRe = /\/_gina\/agent(?:\?|$)/;
    var _isBun = !!(process.versions && process.versions.bun);
    var _ignoreUpgradeSocketError = function() {};
    var _isAgentUpgrade = function(req) {
        return _agentPathRe.test(req.url ? req.url.split('?')[0] : '');
    };
    var _otherUpgradeListeners = function() {
        return rawServer.listeners('upgrade').filter(function(listener) {
            return listener !== _agentUpgradeListener && listener !== _unclaimedUpgradeListener;
        });
    };
    var _unclaimedUpgradeListener = function(req, socket) {
        if (_isAgentUpgrade(req)) { return; }
        socket.on('error', _ignoreUpgradeSocketError);
        var _alone = _otherUpgradeListeners().length === 0;
        var _unclaimedTimer = setTimeout(function() {
            if (socket.writable && (_alone || (!_isBun && socket.bytesWritten <= 0))) {
                socket.destroy();
            }
        }, 1000);
        socket.once('close', function() { clearTimeout(_unclaimedTimer); });
    };
    rawServer.on('upgrade', _unclaimedUpgradeListener);

    if (typeof rawServer.shouldUpgradeCallback === 'function') {
        var _prevShouldUpgrade = rawServer.shouldUpgradeCallback;
        rawServer.shouldUpgradeCallback = function(req) {
            if (!_isAgentUpgrade(req) && _otherUpgradeListeners().length === 0) { return false; }
            return _prevShouldUpgrade.call(rawServer, req);
        };
    }
}

/**
 * Read a small JSON request body for the POST /_gina/instrument control
 * endpoint (#INS10). Bounded at 4 KB — the control body is tiny
 * (`{enable, ttlSeconds}`). Uses `req.body` when an upstream parser already
 * populated it; otherwise drains the request stream (works for HTTP/1.1
 * IncomingMessage and HTTP/2 Http2ServerRequest). A 2s timeout guards against
 * an already-consumed stream that never re-fires `end`. Calls back exactly once.
 * Accepts Buffer and string chunks: a request whose encoding was set emits strings
 * (core/server.js calls `request.setEncoding` for every non-multipart request), which
 * are turned back into bytes so the cap counts bytes and the read cannot throw (#B714).
 *
 * @inner
 * @param {http.IncomingMessage|http2.Http2ServerRequest} req
 * @param {function(Error|null, object=):void} cb - `(err, parsedBody)`
 * @returns {void}
 */
function _readInstrumentBody(req, cb) {
    if (req.body && typeof req.body === 'object') {
        return cb(null, req.body);
    }
    var _chunks = [];
    var _size   = 0;
    var _done   = false;
    var _MAX    = 4096;
    var _timer  = null;
    var _finish = function(err, val) {
        if (_done) return;
        _done = true;
        if (_timer) { clearTimeout(_timer); _timer = null; }
        cb(err, val);
    };
    _timer = setTimeout(function() { _finish(new Error('body read timeout')); }, 2000);
    if (_timer && typeof _timer.unref === 'function') { _timer.unref(); }
    req.on('data', function(chunk) {
        // #B714 — a request whose encoding was set emits strings (core/server.js onInstance
        // calls request.setEncoding for every non-multipart request): turn a string back into
        // bytes, so the cap counts bytes and Buffer.concat below accepts every chunk.
        if ( typeof(chunk) == 'string' ) {
            chunk = Buffer.from(chunk, req.readableEncoding || 'utf8');
        }
        _size += chunk.length;
        if (_size > _MAX) {
            _finish(new Error('body too large'));
            try { req.destroy(); } catch (e) {}
            return;
        }
        _chunks.push(chunk);
    });
    req.on('end', function() {
        // #B714 — a throw here escapes as an uncaughtException and stops the bundle:
        // answer it through the callback.
        var _raw;
        try {
            _raw = Buffer.concat(_chunks).toString('utf8').trim();
        } catch (e) {
            return _finish(e);
        }
        if (!_raw) return _finish(null, {});
        try { _finish(null, JSON.parse(_raw)); }
        catch (e) { _finish(new Error('invalid JSON body')); }
    });
    req.on('error', function(e) { _finish(e); });
}

/**
 * Builds the client-served routing maps from the boot-time global route
 * table: the full map, and the #B66 host-stripped variant served to proxied
 * clients.
 *
 * #B212 — this is the ONE engine-agnostic builder. It moved here verbatim
 * from the isaac engine constructor (`server.isaac.js`), where it lived
 * isaac-only — leaving `/_gina/assets/routing.json` a 404 under any other
 * engine, in violation of the `/_gina/*` endpoint-sync rule (and the client,
 * lacking a `response.ok` check — #B213 — then installed the 404 JSON body AS
 * its routing table). Two consumers, one source of truth: `init()` hands the
 * maps to the engine via `serverOpt.clientRoutingAssets` (isaac writes them to
 * disk and serves the precompressed files as its fast-path) and keeps
 * pre-stringified copies on `self._clientRoutingAssets` for the engine-
 * agnostic `onRequest` handler (the express path). Rebuilding per engine
 * would re-create the writer/reader drift the #C3 lesson warns about.
 *
 * Runs once at boot over a bounded route table — not a hot path.
 *
 * Slice 3 (#SPA1) rebuilt the cut as an ALLOWLIST. The previous shape was a
 * destructuring-rest DENYLIST (strip `_comment`/`middleware`, then the
 * #COMPLY1 `requireAuth`/`roles`/`policy` + #COMPLY10 `public` authorization
 * keys) — but `schema/routing.json` is `additionalProperties: true` at both
 * the route and `param` levels, so under a denylist every FUTURE key shipped
 * to any anonymous browser by default; that is exactly how `csrfExempt`,
 * `param.dto` and `queryTimeout` reached the wire. Under the allowlist the
 * authorization strip is structural: a key that is not named simply never
 * ships. The client contract kept here is the MEASURED reader set — client
 * `getRoute`/`toUrl` read `url`/`webroot`/`bundle`/`hostname` (+ `host` on
 * raw deployments), iterate `param` for URL-placeholder bindings, test
 * `requirements` key-presence, and branch on the route being a redirect;
 * `negotiate` is the content-negotiation capability flag the navigation
 * layer needs. Everything else — dispatch keys (`param.control`/`file`/
 * `path`/`title`/…), `cache`, `csrfExempt`, `scopes`, `namespace`,
 * `middlewareIgnored`, `validator::` requirement bodies — is a server-side
 * contract and stays home.
 *
 * @private
 * @param {object} allRoutes - The boot-time global (all-bundles) route table (`options.conf.routing`)
 * @returns {{full: object, stripped: object}} The client-safe full map and the #B66 host-stripped variant (both fresh clones — the live config is never touched)
 */
function buildClientRoutingAssets(allRoutes) {
    var _all = JSON.clone(allRoutes);
    var _routing = {};
    // Route-level allowlist — the measured client contract (see the JSDoc above).
    var _clientRouteKeys = ['url', 'method', 'webroot', 'bundle', 'hostname', 'host', 'negotiate'];
    var _routingKeys = Object.keys(_all);
    for (var ri = 0; ri < _routingKeys.length; ++ri) {
        var _src   = _all[_routingKeys[ri]];
        var _clean = {};
        if ( !_src || typeof(_src) != 'object' ) {
            _routing[_routingKeys[ri]] = _src;
            continue;
        }
        for (var ki = 0; ki < _clientRouteKeys.length; ++ki) {
            if ( typeof(_src[_clientRouteKeys[ki]]) != 'undefined' ) {
                _clean[_clientRouteKeys[ki]] = _src[_clientRouteKeys[ki]];
            }
        }
        // `requirements` — plain-regex entries only: the client toUrl reads KEY
        // PRESENCE (to keep a declared URL variable out of the query string);
        // a `validator::{...}` body is a server-side validation spec and a
        // disclosure of the bundle's validation model.
        if ( _src.requirements && typeof(_src.requirements) == 'object' ) {
            var _cleanReq = {};
            var _reqKeys = Object.keys(_src.requirements);
            for (var qi = 0; qi < _reqKeys.length; ++qi) {
                if ( !/^validator\:\:/i.test(String(_src.requirements[_reqKeys[qi]])) ) {
                    _cleanReq[_reqKeys[qi]] = _src.requirements[_reqKeys[qi]];
                }
            }
            _clean.requirements = _cleanReq;
        }
        // `param` — URL-placeholder BINDINGS only. A param entry is a binding
        // iff the route's own url declares `:key` (the client getRoute uses the
        // binding regex to split URL variables from appended query params);
        // every other param key is dispatch/authorization vocabulary
        // (`control`, `file`, `path`, `title`, the #COMPLY1/#COMPLY10 keys, …)
        // and is a server-side contract. The one dispatch FACT the client
        // toUrl branches on — "is this a redirect route" — ships as the
        // derived boolean `isRedirect` instead of the `control` value.
        if ( _src.param && typeof(_src.param) == 'object' ) {
            var _bindings = {};
            var _urlVars  = String(_src.url || '').match(/\:[-_a-zA-Z0-9]+/g) || [];
            for (var vi = 0; vi < _urlVars.length; ++vi) {
                var _varName = _urlVars[vi].substr(1);
                if ( typeof(_src.param[_varName]) != 'undefined' ) {
                    _bindings[_varName] = _src.param[_varName];
                }
            }
            _clean.param = _bindings;
            if ( typeof(_src.param.control) == 'string' && /^redirect$/i.test(_src.param.control) ) {
                _clean.isRedirect = true;
            }
        }
        _routing[_routingKeys[ri]] = _clean;

        // reverseRouting is done on the frontend side

    }// EO for routing keys

    // #B66 — a host-stripped variant of the routing map, served to PROXIED clients
    // so the browser never receives any bundle's INTERNAL scheme://host:port (an
    // information disclosure) and cross-bundle client toUrl resolves same-origin.
    // Drop each route's `host` + `hostname`; KEEP `webroot` (the client toUrl path
    // relies on it). Proxy-host-agnostic + boot-static like the full map above; the
    // serve-time handlers pick stripped-vs-full per request (isaac on the #B65
    // request stamp, the engine-agnostic onRequest handler on its #B65-twin).
    var _routingStripped = JSON.clone(_routing);
    var _routingStrippedKeys = Object.keys(_routingStripped);
    for (var si = 0; si < _routingStrippedKeys.length; ++si) {
        const { host, hostname, ...cleanStripped } = _routingStripped[_routingStrippedKeys[si]];
        _routingStripped[_routingStrippedKeys[si]] = cleanStripped;
    }// EO for stripped routing keys

    return { full: _routing, stripped: _routingStripped };
}

function Server(options) {

    // switching logger flow
    //console.switchFlow('server');

    var e       = new EventEmitter();
    var self    = this;
    var local   = {
        router : null,
        hasViews: {}
    };
    var Engine = null;

    this.conf = {
        core: {}
    };

    this.routing = {};
    //this.activeChild = 0;

    /**
     * Configures the Swig template engine for the given bundle config: sets
     * loader root, cache mode, and registers all custom Swig filters.
     *
     * @inner
     * @private
     * @param {object} conf - Bundle/env configuration object
     */
    /**
     * Preloads the nunjucks module for this bundle when render.engine is
     * "nunjucks". Called once per bundle startup, before any HTTP request
     * can reach controller.render-nunjucks.js. A missing nunjucks package
     * throws NUNJUCKS_NOT_INSTALLED here, terminating bundle startup with
     * a clear error — rendering with a stub would mask the misconfig.
     *
     * No-op when render.engine is unset or "swig" AND no templates.json
     * section declares a `.njk` extension — the existing swig engine init
     * handles that case via initSwigEngine below. A bundle whose
     * settings-level engine is swig can still mix in nunjucks-rendered
     * sections via per-section templates.json `ext` declarations (#M11:
     * `.njk` routes through the nunjucks delegate at dispatch time), so
     * nunjucks is initialised for those bundles too and a missing project
     * nunjucks install fails at startup instead of 500-ing the first
     * `.njk` render.
     *
     * @inner
     * @private
     * @param {object} conf - Bundle/env configuration object
     */
    var initNunjucksEngine = function(conf) {
        var _settings = (conf && conf.content && conf.content.settings) || {};
        var _engine = (_settings.render && _settings.render.engine) || 'swig';
        // #M11 — extension-keyed mixing: any templates.json section whose
        // `ext` is `.njk` (or `njk`) dispatches through nunjucks even when
        // the settings-level engine is swig, so those bundles need the
        // same fail-fast startup init.
        var _hasNjkSection = false;
        try {
            var _tpls = (conf && conf.content && conf.content.templates) || {};
            for (var _section in _tpls) {
                var _sectionExt = _tpls[_section] && _tpls[_section].ext;
                if ( _sectionExt && /^\.?njk$/i.test(String(_sectionExt)) ) {
                    _hasNjkSection = true;
                    break;
                }
            }
        } catch (e) { /* fall through — the settings-level engine decides */ }
        if (_engine !== 'nunjucks' && !_hasNjkSection) { return; }
        var _nunjucksSettings = _settings.nunjucks || {};
        // load() throws NUNJUCKS_NOT_INSTALLED if the project does not have
        // nunjucks in its node_modules — we intentionally let that propagate
        // so bundle startup fails with a clear message rather than
        // deferring the failure to the first render attempt.
        nunjucksResolver.load(self.executionPath, _nunjucksSettings);

        // #TPL1 — async template-loader extension point. When the bundle
        // configures settings.template.nunjucks.loader, build + validate the
        // loader at startup (fail-fast on bad config, same as the nunjucks
        // load above) and stash it per-bundle keyed by the template root.
        // controller.js routes such bundles to the async delegate
        // (controller.render-nunjucks-async.js), which builds a PER-REQUEST
        // nunjucks Environment over this loader. The default (no-loader) path
        // is untouched — render-nunjucks.js's cached-Environment filesystem path.
        var _loaderCfg = (
            conf.content && conf.content.settings && conf.content.settings.template
            && conf.content.settings.template.nunjucks && conf.content.settings.template.nunjucks.loader
        ) || null;
        if (_loaderCfg) {
            // build() throws on a bad config; let it propagate so bundle startup
            // fails with a clear message rather than 500-ing the first render.
            // It does NOT reach the backend (no network probe at boot).
            var _builtLoader = lib.templateLoaders.build(_loaderCfg, { bundle: self.appName });
            if (_builtLoader && _builtLoader.async === true) {
                if (!process.gina._nunjucksLoaders) { process.gina._nunjucksLoaders = Object.create(null); }
                process.gina._nunjucksLoaders[conf.content.templates._common.html] = {
                    loader:     _builtLoader,
                    autoescape: (_nunjucksSettings.autoescape !== false),
                    cache:      (_loaderCfg.cache === true)   // #TPL1 Tier-2 opt-in compiled-template cache
                };
            }
        }
    };

    /**
     * #B359 prep — whether the "autoescape is not set" boot warning was already emitted for
     * this bundle (once per bundle process, whatever calls initSwigEngine).
     *
     * @type {boolean}
     * @private
     */
    var _swigAutoescapeUnsetWarned = false;

    /**
     * #B359 prep — whether a bundle renders pages through swig, read from its config: the
     * settings-level engine (`settings.render.engine`, `swig` when absent) or any
     * templates.json section whose `ext` is `.swig` (the #M11 extension-keyed dispatch;
     * the `.njk` twin of this scan is in initNunjucksEngine). A nunjucks-only bundle still
     * reaches initSwigEngine (the framework error template is swig) but renders none of its
     * own pages through swig. Self-contained: it reads only its argument.
     *
     * @inner
     * @private
     * @param {object} conf - Bundle/env configuration object
     * @returns {boolean} true when the bundle's own pages can render through swig
     *
     * @example
     *   rendersSwig({ content: { settings: {} } });                               // true (default engine)
     *   rendersSwig({ content: { settings: { render: { engine: 'nunjucks' } } } }); // false
     */
    var rendersSwig = function(conf) {
        var _content  = (conf && conf.content) || {};
        var _settings = _content.settings || {};
        var _engine   = (_settings.render && _settings.render.engine) || 'swig';
        if (_engine === 'swig') {
            return true;
        }
        var _tpls = _content.templates || {};
        for (var _section in _tpls) {
            var _ext = _tpls[_section] && _tpls[_section].ext;
            if ( _ext && /^\.?swig$/i.test(String(_ext)) ) {
                return true;
            }
        }
        return false;
    };

    var initSwigEngine = function(conf) {
        // Resolve the swig module for this bundle. First call per process
        // honours the opt-in in conf.content.settings.swig (useProject,
        // package, min) and caches on process.gina._swig; subsequent calls
        // return the cached reference. The resolver falls back to the
        // framework copy on any safety-gate mismatch — same behaviour as
        // the previous top-level require('@rhinostone/swig').
        var _swigSettings = (conf && conf.content && conf.content.settings && conf.content.settings.swig) || {};
        swigResolver.load(self.executionPath, _swigSettings);
        var swig = swigResolver.get();

        // swig options
        var dir = conf.content.templates._common.html;
        // Output auto-escaping — resolve from the bundle's swig settings,
        // mirroring nunjucks (initNunjucksEngine reads _nunjucksSettings.autoescape
        // from settings.nunjucks). `_swigSettings` is conf.content.settings.swig,
        // already resolved above for the swig-package opt-in. ABSENT ⇒ false
        // (unchanged behaviour; the previous read of `conf.autoescape` was never
        // populated by config.js — measured dead). A non-boolean value refuses the
        // boot: a security toggle must never be silently mis-typed (the
        // audit.enabled strictly-boolean rule).
        if ( typeof(_swigSettings.autoescape) != 'undefined'
            && typeof(_swigSettings.autoescape) != 'boolean' ) {
            throw new Error('[ SWIG ] settings.swig.autoescape must be a boolean (got: '+ JSON.stringify(_swigSettings.autoescape) +')');
        }
        // #B359 prep — the default becomes `true` in 0.8.0, which escapes every `{{ x }}` a
        // template does not mark `| safe`. A bundle that renders swig and leaves the key
        // unset is told once at boot; setting it either way (true or false) silences it.
        if ( typeof(_swigSettings.autoescape) == 'undefined' && !_swigAutoescapeUnsetWarned && rendersSwig(conf) ) {
            _swigAutoescapeUnsetWarned = true;
            console.warn(
                '[ SWIG ] settings.swig.autoescape is not set for [ '+ self.appName +' ]: Swig output ({{ x }}) is not HTML-escaped. '
                + 'The default becomes true in 0.8.0. Set it explicitly to keep this bundle\'s behaviour and silence this warning: '
                + 'true escapes output (a variable that carries HTML on purpose then needs | safe, e.g. {{ gina.csrfInput | safe }}); '
                + 'false keeps output unescaped. See https://gina.io/docs/reference/settings#swig'
            );
        }
        var swigOptions = {
            // was: autoescape: ( typeof(conf.autoescape) != 'undefined') ? conf.autoescape: false,
            autoescape: (_swigSettings.autoescape === true),
            // #TPL2 — confined loader (swig-core basepath confinement, CVE-2023-25345).
            // gina no longer resolves any template OUTSIDE the bundle templates root:
            // the processed layout cache lives in-root (controller.render-swig.js
            // .gina-layout-cache) and the dev inspector statusbar is inlined rather
            // than {% include %}-d from the framework core dir. So the loader keeps
            // swig-core's confinement (allowOutsideRoot defaults false) for every
            // resolution, including untrusted nested {% include %} / {% import %}.
            loader: swig.loaders.fs(dir),
            cache: (conf.isCacheless) ? false : 'memory'
        };

        swig.setDefaults(swigOptions);

        var filters = SwigFilters({
            options     : conf,
            isProxyHost : getContext('isProxyHost')
        });

        try {
            // Allows you to get a bundle web root
            // e.g.: swig.setFilter('getWebroot', filters.getWebroot);
            // e.g.: swig.setFilter('nl2br', filters.nl2br);
            for (let filter in filters) {
                if ( typeof(filters[filter]) == 'function' && !/^getConfig$/.test(filter) ) {
                    swig.setFilter(filter, filters[filter]);
                }
            }

        } catch (err) {
            throw err;
        }

        // #TPL1 — async template-loader extension point. When the bundle
        // configures settings.template.swig.loader, build + validate the loader
        // at startup (fail-fast on bad config, mirroring initNunjucksEngine) and
        // stash it per-bundle keyed by the template root. controller.js routes
        // such bundles to the async delegate (controller.render-swig-async.js),
        // which builds an ISOLATED per-bundle swig engine from this loader — the
        // shared singleton's setDefaults loader above is unused for them. The
        // default (no-loader) path is untouched: byte-identical to pre-#TPL1.
        var _loaderCfg = (
            conf.content && conf.content.settings && conf.content.settings.template
            && conf.content.settings.template.swig && conf.content.settings.template.swig.loader
        ) || null;
        if (_loaderCfg) {
            // build() throws on a bad config; we let it propagate so bundle
            // startup fails with a clear message rather than 500-ing the first
            // render. It does NOT reach the backend (no network probe at boot).
            var _builtLoader = lib.templateLoaders.build(_loaderCfg, { bundle: self.appName });
            if (_builtLoader && _builtLoader.async === true) {
                if (!process.gina._swigLoaders) { process.gina._swigLoaders = Object.create(null); }
                process.gina._swigLoaders[dir] = {
                    loader:     _builtLoader,
                    autoescape: swigOptions.autoescape,
                    cache:      (_loaderCfg.cache === true)   // #TPL1 Tier-2 opt-in compiled-fn cache
                };
            }
        }
    }

    /**
     * Applies the server configuration options, builds the Config/Router
     * instances, selects the server engine, and emits `'configured'` with
     * `(err, instance, middleware, conf)` once the engine is ready.
     *
     * @inner
     * @private
     * @param {object} options - Same options passed to the outer `Server` constructor
     */
    var init = function(options) {

        self.projectName    = options.projectName;
        //Starting app.
        self.appName        = options.bundle;
        self.env            = options.env;
        self.scope          = options.scope;
        self.version        = options.version;
        local.router        = new Router(self.env, self.scope);

        //True => multiple bundles sharing the same server (port).
        self.isStandalone   = options.isStandalone;
        self.bundles        = options.bundles;
        self.executionPath  = options.executionPath;


        if (!self.isStandalone) {
            //Only load the related conf / env.
            self.conf[self.appName] = {};
            self.conf[self.appName][self.env] = options.conf[self.appName][self.env];
            self.conf[self.appName][self.env].bundlesPath = options.conf[self.appName][self.env].bundlesPath;
            self.conf[self.appName][self.env].modelsPath =  options.conf[self.appName][self.env].modelsPath;
            self.conf[self.appName][self.env].executionPath = options.conf[self.appName][self.env].executionPath = self.executionPath;
        } else {

            //console.debug("Running mode not handled yet..", self.appName, " VS ", self.bundles);
            //Load all conf for the related apps & env.
            var apps = self.bundles;
            for (let i=0; i<apps.length; ++i) {
                self.conf[apps[i]] = {};
                self.conf[apps[i]][self.env] = options.conf[apps[i]][self.env];
                self.conf[apps[i]][self.env].bundlesPath = options.conf[apps[i]][self.env].bundlesPath;
                self.conf[apps[i]][self.env].modelsPath = options.conf[apps[i]][self.env].modelsPath;
            }
        }


        try {

            // updating server protocol
            var serverOpt = {};
            var ioServerOpt = null;
            if ( typeof(options.conf[self.appName][self.env].content.settings.ioServer) != 'undefined' ) {
                ioServerOpt = JSON.clone(options.conf[self.appName][self.env].content.settings.ioServer);
            }


            if (
                typeof(options.conf[self.appName][self.env].content.settings.server) != 'undefined'
                && options.conf[self.appName][self.env].content.settings.server != ''
                && options.conf[self.appName][self.env].content.settings.server != null
            ) {
                serverOpt = options.conf[self.appName][self.env].content.settings.server;
            }

            serverOpt = merge({
                        bundle  : self.appName,
                        env     : self.env,
                        scope   : self.scope
                    },
                    serverOpt,
                    {
                        engine              : options.conf[self.appName][self.env].server.engine,
                        protocol            : options.conf[self.appName][self.env].server.protocol,
                        scheme              : options.conf[self.appName][self.env].server.scheme,
                        coreConfiguration   : options.conf[self.appName][self.env].server.coreConfiguration,
                        isCacheless         : options.conf[self.appName][self.env].isCacheless,
                        routing             : options.conf[self.appName][self.env].routing,
                        allRoutes           : options.conf.routing,
                        cachePath           : options.conf[self.appName][self.env].cachePath,
                        // #COMPLY9 — the transport-posture knobs resolve exactly like
                        // `scheme` itself: the bundle's settings (already seeded into
                        // serverOpt above) win, and these fills give env.json's
                        // per-env `server` block a voice when settings are silent.
                        requireHttps        : options.conf[self.appName][self.env].server.requireHttps,
                        allowInsecure       : options.conf[self.appName][self.env].server.allowInsecure
                    }
            );

            self.engine = serverOpt.engine;
            console.debug('[ BUNDLE ][ server ][ init ] Initializing [ '+ self.appName +' ] server with `'+ serverOpt.engine +'`engine');

            // controlling one last time protocol & ports
            var ctx             = getContext('gina')
                , projectConf   = ctx.project
                // TODO - check if the user prefered protocol is register in projectConf
                , protocols       = projectConf.protocols
                , portsReverse    = ctx.portsReverse
            ;

            // locking port & protocol so it can't be changed by the user's settings
            self.conf[self.appName][self.env].server.protocol   = serverOpt.protocol;
            self.conf[self.appName][self.env].server.scheme     = serverOpt.scheme;
            self.conf[self.appName][self.env].server.engine     = serverOpt.engine;
            self.conf[self.appName][self.env].server.cachePath  = serverOpt.cachePath;

            serverOpt.port      = self.conf[self.appName][self.env].server.port = portsReverse[ self.appName +'@'+ self.projectName ][self.env][serverOpt.protocol][serverOpt.scheme];
            self.conf[self.appName][self.env].server.debugPort = getContext().debugPort;
            // #B709 — isaac matches its admin-gated /_gina/* handlers on the control
            // path (lib.admin.controlPath), which accepts the bundle's OWN webroot
            // form: hand it the normalised webroot (`/x/`), not the raw settings value.
            serverOpt.webroot = options.conf[self.appName][self.env].server.webroot;

            // engine.io options
            if ( ioServerOpt ) {
                serverOpt.ioServer = ioServerOpt
            }

            // #B212 — build the client-served routing maps ONCE here, engine-
            // agnostically, so /_gina/assets/routing.json serves identically under
            // every engine: isaac consumes these via serverOpt for its
            // precompressed-file fast-path, and the engine-agnostic onRequest
            // handler below serves the pre-stringified copies from memory (the
            // express path, which used to fall through to routing and 404).
            // Built BEFORE `new Engine(serverOpt)` — isaac reads them in its
            // constructor.
            // TODO - Use the per-bundle `routing` instead of `allRoutes` after having
            // filtered `allRoutes` vs `formsRules` to use only external routes exposed
            // by `"query"` validation
            var _clientRoutingAssets = buildClientRoutingAssets(serverOpt.allRoutes);
            serverOpt.clientRoutingAssets = _clientRoutingAssets;
            self._clientRoutingAssets = {
                full     : JSON.stringify(_clientRoutingAssets.full),
                stripped : JSON.stringify(_clientRoutingAssets.stripped)
            };
            // Slice 3 (#SPA1) — weak per-variant ETags, computed once: the maps are
            // boot-static, and the serve paths answer If-None-Match with a 304 under
            // `no-cache` (revalidate) semantics. This closes the staleness window the
            // old `max-age=86400` left open — a returning browser could dispatch on a
            // day-old table for up to 24h after a restart. Weak tags (`W/"…"`) so ONE
            // tag per variant covers isaac's content-encoded file representations too.
            self._clientRoutingAssets.fullEtag =
                'W/"' + crypto.createHash('sha1').update(self._clientRoutingAssets.full).digest('hex').substr(0, 16) + '"';
            self._clientRoutingAssets.strippedEtag =
                'W/"' + crypto.createHash('sha1').update(self._clientRoutingAssets.stripped).digest('hex').substr(0, 16) + '"';
            serverOpt.clientRoutingAssets.fullEtag     = self._clientRoutingAssets.fullEtag;
            serverOpt.clientRoutingAssets.strippedEtag = self._clientRoutingAssets.strippedEtag;
            // #P48 — per-variant routing-table tokens, the head of the same sha1 as
            // the ETags: a routing change mints a new one, a restart with the same
            // routes keeps it. The page names its variant's token on gina's own
            // script tag; both engines' handlers answer `immutable` only to the
            // token of the variant they serve (a mis-classified request fails the
            // check and revalidates).
            self._clientRoutingAssets.fullVersion =
                crypto.createHash('sha1').update(self._clientRoutingAssets.full).digest('hex').substring(0, 10);
            self._clientRoutingAssets.strippedVersion =
                crypto.createHash('sha1').update(self._clientRoutingAssets.stripped).digest('hex').substring(0, 10);
            serverOpt.clientRoutingAssets.fullVersion     = self._clientRoutingAssets.fullVersion;
            serverOpt.clientRoutingAssets.strippedVersion = self._clientRoutingAssets.strippedVersion;

            Engine = require('./server.' + ((typeof (serverOpt.engine) != 'undefined' && serverOpt.engine != '') ? serverOpt.engine : 'express'));
            var engine = new Engine(serverOpt);

            // Swig engine is always initialised when the bundle has views —
            // it handles both swig-rendered pages and any thrown HTML error
            // pages (the framework error template is currently swig-only).
            // Nunjucks is loaded in parallel when the bundle explicitly
            // opts in via render.engine === 'nunjucks'; a missing nunjucks
            // package throws NUNJUCKS_NOT_INSTALLED here, terminating
            // bundle startup.
            if ( hasViews(self.appName) ) {
                initSwigEngine(self.conf[self.appName][self.env]);
                initNunjucksEngine(self.conf[self.appName][self.env]);
            }


            // setting timezone
            if (
                typeof(options.conf[self.appName][self.env].content.settings.region) != 'undefined'
                && typeof(options.conf[self.appName][self.env].content.settings.region.timeZone) != 'undefined'
            ) {
                process.env.TZ = options.conf[self.appName][self.env].content.settings.region.timeZone;
            }

            // #H13 — register routing.json-declared WebSocket routes (`"method": "ws"`).
            // Each such route names a connection-handler module via `param.wsHandler`,
            // resolved under the bundle's `channels/` dir. We register through the
            // engine's own `onWebSocket(path, handler)` (set up during `new Engine()`
            // above): on an http/2 isaac bundle with `enableConnectProtocol` it wires
            // the real dispatcher; otherwise it hits the warn-noop stub, so we never
            // write a registry nothing reads. This runs BEFORE the `configured` emit
            // (hence before the bundle's onInitialize), so a programmatic
            // `app.onWebSocket()` in onInitialize overrides a declaration here.
            // WS dispatch happens in the engine's extended-CONNECT handler — these
            // routes never reach handle()/router.route (the `:4816` method filter +
            // the method-keyed route cache keep a `ws` route from matching an HTTP
            // request, and a route-index candidate is still method-filtered in the loop).
            var _wsRouting           = serverOpt.routing || {};
            var _wsRegistered        = {};
            var _wsUnsupportedWarned = false;
            for (var _wsRule in _wsRouting) {
                var _wsRoute = _wsRouting[_wsRule];
                if ( typeof(_wsRoute) != 'object' || _wsRoute === null || !/^ws$/i.test(_wsRoute.method || '') ) {
                    continue;
                }
                if ( typeof(engine.instance.onWebSocket) != 'function' ) {
                    if ( !_wsUnsupportedWarned ) {
                        console.warn('[ SERVER ] WebSocket route(s) declared but the `'+ serverOpt.engine +'` engine has no WebSocket support (requires the isaac engine with http2Options.enableConnectProtocol = true)');
                        _wsUnsupportedWarned = true;
                    }
                    continue;
                }
                var _wsName = ( _wsRoute.param && typeof(_wsRoute.param.wsHandler) == 'string' && _wsRoute.param.wsHandler != '' )
                    ? _wsRoute.param.wsHandler
                    : null;
                if ( !_wsName ) {
                    throw new Error('[ SERVER ] WebSocket route `'+ _wsRule +'` must declare `param.wsHandler` (the channels/<name> module to handle it).');
                }
                // #H13 slice 3a — optional per-route session options (maxPayload /
                // protocol / closeTimeout), threaded to lib.wsSession.accept via
                // onWebSocket. Present-but-not-an-object fails loudly at boot (mirrors
                // the wsHandler fail-fast); absent → null (accept defaults apply).
                if ( _wsRoute.param && typeof(_wsRoute.param.wsOptions) != 'undefined'
                        && ( typeof(_wsRoute.param.wsOptions) != 'object' || _wsRoute.param.wsOptions === null ) ) {
                    throw new Error('[ SERVER ] WebSocket route `'+ _wsRule +'`: `param.wsOptions` must be an object');
                }
                var _wsOptions = ( _wsRoute.param && typeof(_wsRoute.param.wsOptions) == 'object' && _wsRoute.param.wsOptions !== null )
                    ? _wsRoute.param.wsOptions
                    : null;
                var _wsFile = _(self.conf[self.appName][self.env].bundlesPath + '/' + self.appName + '/channels/' + _wsName + '.js', true);
                var _wsHandlerFn = null;
                try {
                    _wsHandlerFn = require(_wsFile);
                } catch (_wsErr) {
                    throw new Error('[ SERVER ] WebSocket route `'+ _wsRule +'`: channel module `channels/'+ _wsName +'.js` could not be loaded ('+ _wsFile +'):\n'+ _wsErr.message);
                }
                if ( typeof(_wsHandlerFn) != 'function' ) {
                    throw new Error('[ SERVER ] WebSocket route `'+ _wsRule +'`: channel module `channels/'+ _wsName +'.js` must export a function (session, request).');
                }
                // A route URL may be comma-separated (multi-url) — register each.
                var _wsUrls = String(_wsRoute.url || '').split(',');
                for (var _wsi = 0, _wsLen = _wsUrls.length; _wsi < _wsLen; ++_wsi) {
                    var _wsUrl = _wsUrls[_wsi].trim();
                    if ( !_wsUrl ) { continue; }
                    if ( _wsRegistered[_wsUrl] ) {
                        console.warn('[ SERVER ] WebSocket path `'+ _wsUrl +'` is declared by more than one `method:"ws"` route — last wins (`'+ _wsRule +'`)');
                    }
                    _wsRegistered[_wsUrl] = true;
                    // #H13 slice 3b — record the bundle/env this server serves (a server
                    // serves one bundle) so the dispatcher can build session.query. Set
                    // explicitly here (self.appName/self.env are guaranteed correct at
                    // boot) before onWebSocket, so its getContext fallback is skipped.
                    engine.instance._wsBundle = self.appName;
                    engine.instance._wsEnv    = self.env;
                    engine.instance.onWebSocket(_wsUrl, _wsHandlerFn, _wsOptions);
                }
            }

            // #DTO2 — resolve + register every routing.json-declared DTO at BOOT.
            // A route opts its payload into default-on validation with `param.dto`, and
            // shapes its JSON response with `param.responseDto`; both name a
            // `<bundle>/dtos/<name>.js` FACTORY module
            // (`module.exports = function (dto) { return dto.object({...}, 'X'); };`) —
            // the same convention `bundle:openapi` / `bundle:mcp` already read offline.
            //
            // Resolving HERE rather than lazily on the first request buys three things:
            //   * `dto.load()` re-runs the factory on EVERY call, so a per-request resolve
            //     would rebuild the DTO each time; registering once makes the request path
            //     an O(1) `dto.get()` off `process.gina._dtos` (no fs, no factory re-run).
            //   * a missing / broken DTO refuses to BOOT instead of silently disabling
            //     validation on that route in production (the #B57 "a failure must
            //     surface, never be swallowed into a success path" rule).
            //   * the `.toRules()` dry-run compiles a request DTO through the guard that
            //     rejects a `$` (server-fatal in the validator engine) — so it fails at
            //     deploy, not on a live request.
            // A DTO file edit therefore needs a bundle restart, exactly like routing.json,
            // forms and connectors.json.
            var _dtoRouting = serverOpt.routing || {};
            var _dtoSrcPath = self.conf[self.appName][self.env].bundlesPath + '/' + self.appName;
            var _dtoCount   = 0;
            for (var _dtoRule in _dtoRouting) {
                var _dtoRoute = _dtoRouting[_dtoRule];
                if ( typeof(_dtoRoute) != 'object' || _dtoRoute === null || !_dtoRoute.param ) {
                    continue;
                }
                var _dtoRefs = [
                    { key: 'dto',         name: _dtoRoute.param.dto,         isRequestDto: true  },
                    { key: 'responseDto', name: _dtoRoute.param.responseDto, isRequestDto: false }
                ];
                for (var _dtoI = 0; _dtoI < _dtoRefs.length; ++_dtoI) {
                    var _dtoRef = _dtoRefs[_dtoI];
                    if ( typeof(_dtoRef.name) == 'undefined' || _dtoRef.name === null || _dtoRef.name === '' ) {
                        continue;
                    }
                    if ( typeof(_dtoRef.name) != 'string' ) {
                        throw new Error('[ SERVER ] Route `'+ _dtoRule +'`: `param.'+ _dtoRef.key +'` must be a string (the `dtos/<name>.js` module to load).');
                    }
                    var _dtoObj = null;
                    try {
                        _dtoObj = lib.dto.load(_dtoSrcPath, _dtoRef.name);
                    } catch (_dtoErr) {
                        throw new Error('[ SERVER ] Route `'+ _dtoRule +'`: DTO module `dtos/'+ _dtoRef.name +'.js` could not be loaded from `'+ _dtoSrcPath +'`:\n'+ _dtoErr.message);
                    }
                    if ( !_dtoObj ) {
                        throw new Error('[ SERVER ] Route `'+ _dtoRule +'` declares `param.'+ _dtoRef.key +'` `'+ _dtoRef.name +'` but `'+ _dtoSrcPath +'/dtos/'+ _dtoRef.name +'.js` is missing (or exports neither a `dto.object(...)` nor a factory returning one).');
                    }
                    if ( _dtoRef.isRequestDto ) {
                        try {
                            _dtoObj.toRules();
                        } catch (_dtoRulesErr) {
                            throw new Error('[ SERVER ] Route `'+ _dtoRule +'`: `param.dto` `'+ _dtoRef.name +'` cannot drive the validator — '+ _dtoRulesErr.message);
                        }
                    }
                    ++_dtoCount;
                }
            }
            if ( _dtoCount > 0 ) {
                console.debug('[ BUNDLE ][ server ][ init ] Registered '+ _dtoCount +' route DTO reference(s) for [ '+ self.appName +' ]');
            }

            // #FIN3 — resolve + register every routing.json-declared message
            // validator at BOOT. A route opts its raw request body into
            // application-supplied schema validation with `param.messageValidator`,
            // naming a `<bundle>/message-validators/<name>.js` FACTORY module
            // (`module.exports = function (ctx) { return function validate(document, req) { ... }; };`).
            // The factory runs HERE, synchronously, once per name — an expensive
            // schema compile happens at deploy time, and a missing / broken
            // validator module refuses to BOOT instead of silently disabling
            // validation on that route in production (the #B57 rule, mirroring
            // the DTO registrar above). A validator file edit therefore needs a
            // bundle restart, exactly like DTOs, routing.json, forms and
            // connectors.json.
            var _msvRouting = serverOpt.routing || {};
            var _msvSrcPath = self.conf[self.appName][self.env].bundlesPath + '/' + self.appName;
            var _msvCount   = 0;
            for (var _msvRule in _msvRouting) {
                var _msvRoute = _msvRouting[_msvRule];
                if ( typeof(_msvRoute) != 'object' || _msvRoute === null || !_msvRoute.param ) {
                    continue;
                }
                var _msvName = _msvRoute.param.messageValidator;
                if ( typeof(_msvName) == 'undefined' || _msvName === null || _msvName === '' ) {
                    continue;
                }
                if ( typeof(_msvName) != 'string' ) {
                    throw new Error('[ SERVER ] Route `'+ _msvRule +'`: `param.messageValidator` must be a string (the `message-validators/<name>.js` module to load).');
                }
                var _msvFn = null;
                try {
                    _msvFn = lib.messageValidator.register(_msvSrcPath, _msvName, { bundle: self.appName, env: self.env });
                } catch (_msvErr) {
                    throw new Error('[ SERVER ] Route `'+ _msvRule +'`: message validator `message-validators/'+ _msvName +'.js` could not be registered from `'+ _msvSrcPath +'`:\n'+ _msvErr.message);
                }
                if ( !_msvFn ) {
                    throw new Error('[ SERVER ] Route `'+ _msvRule +'` declares `param.messageValidator` `'+ _msvName +'` but `'+ _msvSrcPath +'/message-validators/'+ _msvName +'.js` is missing, does not export a factory function, or its factory did not return a validate function (the contract is `module.exports = function (ctx) { return function validate(document, req) { ... }; };`).');
                }
                ++_msvCount;
            }
            if ( _msvCount > 0 ) {
                console.debug('[ BUNDLE ][ server ][ init ] Registered '+ _msvCount +' route message validator(s) for [ '+ self.appName +' ]');
            }

            // #P49 — register every routing.json-declared fast-lane route at BOOT.
            // A route opts into controller-free dispatch with `param.lane`, naming a
            // `<bundle>/lanes/<name>.js` module whose `param.control` export answers it
            // (`module.exports.list = function (ctx) { ... };`). lib/lane lints each
            // route and requires its module HERE, so the request path is an O(1)
            // registry read, and a route the lane cannot serve faithfully (route
            // middleware, `cache`, or a gate the lane does not run yet) refuses to
            // BOOT instead of silently losing that behaviour (the #B57 rule, as for the
            // registrars above). A lane module edit hot-reloads in dev mode (core/gna.js
            // watches the lane directories); a routing change needs a bundle restart.
            var _laneConf  = self.conf[self.appName][self.env];
            var _laneCount = lib.lane.registerRoutes(serverOpt.routing || {}, {
                bundle      : self.appName,
                bundlesPath : _laneConf.bundlesPath,
                settings    : ( _laneConf.content ) ? _laneConf.content.settings : null,
                server      : _laneConf.server
            });
            if ( _laneCount > 0 ) {
                console.debug('[ BUNDLE ][ server ][ init ] Registered '+ _laneCount +' lane route(s) for [ '+ self.appName +' ]');
            }

            // #COMPLY1 — lint every declared authorization flag and resolve the login
            // bounce target at BOOT. A route gates its access with `param.requireAuth`;
            // `lib/authz-gate` enforces it at both core/router.js dispatch sites.
            //
            // Resolving HERE rather than per request buys the same three things the DTO
            // registrar above does:
            //   * the request path costs an O(1) read off `process.gina._authConf` — never
            //     a config clone per unauthenticated hit (which an unauthenticated caller
            //     would otherwise be free to amplify). The `_adminAllowList` precedent.
            //   * an author error — a non-boolean flag, a login route this bundle does not
            //     declare — refuses to BOOT instead of silently leaving a route ungated in
            //     production (the #B57 "a failure must surface, never be swallowed into a
            //     success path" rule). A truthy STRING is the motivating case: the gate
            //     tests `=== true`, so `"requireAuth": "true"` would silently NOT gate.
            //   * `settings.json` is boot config (never hot-reloaded), so there is nothing
            //     to re-read: an `auth` change needs a bundle restart, exactly like
            //     routing.json, forms and connectors.json.
            var _authzRouting  = serverOpt.routing || {};
            var _authzSettings = (
                self.conf[self.appName][self.env].content
                && self.conf[self.appName][self.env].content.settings
                && self.conf[self.appName][self.env].content.settings.auth
            ) ? self.conf[self.appName][self.env].content.settings.auth : {};
            if ( typeof(_authzSettings) != 'object' || _authzSettings === null || Array.isArray(_authzSettings) ) {
                throw new Error('[ SERVER ] `settings.json > auth` must be an object.');
            }

            // #COMPLY10 — deny-by-default authorization: an un-annotated route is GATED
            // rather than open, and opts back out with `param.public: true`. Read HERE,
            // before the per-route loop, because two of that loop's refusals only apply
            // while the mode is on. Strict boolean for the same reason as every sibling
            // flag in this block: a truthy string would leave every un-annotated route
            // silently UNGATED while the operator believes the bundle is deny-by-default
            // — the quietly-OFF class this whole block exists to refuse.
            var _authzDefaultDeny = false;
            if ( typeof(_authzSettings.requireAuthByDefault) != 'undefined' ) {
                if ( typeof(_authzSettings.requireAuthByDefault) != 'boolean' ) {
                    throw new Error('[ SERVER ] `settings.json > auth.requireAuthByDefault` must be a boolean — got '+ JSON.stringify(_authzSettings.requireAuthByDefault) +'. A truthy string would leave every un-annotated route silently UNGATED, so the boot refuses instead.');
                }
                _authzDefaultDeny = _authzSettings.requireAuthByDefault;
            }

            var _authzSrcPath     = self.conf[self.appName][self.env].bundlesPath + '/' + self.appName;
            var _authzCount       = 0;
            var _authzRolesCount  = 0;
            var _authzPolicyCount = 0;
            var _authzPublicCount = 0;
            var _authzDefaultGatedCount = 0;
            var _authzWsUngated   = [];   // #B159 — ws routes the mode would otherwise count as gated
            for (var _authzRule in _authzRouting) {
                var _authzRoute = _authzRouting[_authzRule];
                if ( typeof(_authzRoute) != 'object' || _authzRoute === null || !_authzRoute.param ) {
                    continue;
                }
                var _authzGated = false;
                if ( typeof(_authzRoute.param.requireAuth) != 'undefined' ) {
                    if ( typeof(_authzRoute.param.requireAuth) != 'boolean' ) {
                        throw new Error('[ SERVER ] Route `'+ _authzRule +'`: `param.requireAuth` must be a boolean (got `'+ typeof(_authzRoute.param.requireAuth) +'`). A truthy string would NOT gate the route.');
                    }
                    if ( _authzRoute.param.requireAuth === true ) {
                        _authzGated = true;
                    }
                }
                // `param.roles` — a non-empty array of non-empty strings; IMPLIES
                // `requireAuth` at the gate (an unauthenticated caller can hold no
                // role). Any OTHER declared shape refuses to boot: the gate only
                // enforces a non-empty string array, so `"roles": null`, a bare
                // string or an empty array would be silently ungated — the same
                // quietly-OFF class as a truthy-string `requireAuth`.
                if ( typeof(_authzRoute.param.roles) != 'undefined' ) {
                    var _authzRoles = _authzRoute.param.roles;
                    if ( !Array.isArray(_authzRoles) || _authzRoles.length === 0 ) {
                        throw new Error('[ SERVER ] Route `'+ _authzRule +'`: `param.roles` must be a non-empty array of role names (got '+ ( Array.isArray(_authzRoles) ? 'an empty array' : '`'+ typeof(_authzRoles) +'`' ) +'). Any other shape would NOT gate the route.');
                    }
                    for (var _authzRi = 0; _authzRi < _authzRoles.length; ++_authzRi) {
                        if ( typeof(_authzRoles[_authzRi]) != 'string' || _authzRoles[_authzRi] === '' ) {
                            throw new Error('[ SERVER ] Route `'+ _authzRule +'`: `param.roles` must contain only non-empty strings (index '+ _authzRi +' is '+ ( _authzRoles[_authzRi] === '' ? 'an empty string' : 'a `'+ typeof(_authzRoles[_authzRi]) +'`' ) +').');
                        }
                    }
                    _authzGated = true;
                    ++_authzRolesCount;
                }
                // `param.policy` — a `<bundle>/policies/<name>.js` module exporting a
                // plain `function (user, req) { return boolean; }`, registered HERE at
                // boot (the DTO registrar above is the mould). Registering once makes the
                // request path an O(1) lookup off `process.gina._policies` — no fs, no
                // re-require per request (which would also feed the dev-mode
                // `module.children` leak class, #B32). It also means a missing, broken or
                // ASYNC policy refuses to BOOT rather than denying its route on every
                // request in production: an async policy's promise return is truthy but
                // never `=== true`, so the gate's strict allow would leave the route
                // permanently, silently 403ing. A policy file edit therefore needs a
                // bundle restart, exactly like routing.json, forms and connectors.json.
                if ( typeof(_authzRoute.param.policy) != 'undefined' ) {
                    var _authzPolicy = _authzRoute.param.policy;
                    if ( typeof(_authzPolicy) != 'string' || _authzPolicy === '' ) {
                        throw new Error('[ SERVER ] Route `'+ _authzRule +'`: `param.policy` must be a non-empty string (the `policies/<name>.js` module to load). Any other shape would NOT gate the route.');
                    }
                    var _authzPolicyFn = null;
                    try {
                        _authzPolicyFn = lib.authzGate.registerPolicy(_authzSrcPath, _authzPolicy);
                    } catch (_authzPolicyErr) {
                        throw new Error('[ SERVER ] Route `'+ _authzRule +'`: policy module `policies/'+ _authzPolicy +'.js` could not be registered from `'+ _authzSrcPath +'`:\n'+ _authzPolicyErr.message);
                    }
                    if ( !_authzPolicyFn ) {
                        throw new Error('[ SERVER ] Route `'+ _authzRule +'` declares `param.policy` `'+ _authzPolicy +'` but `'+ _authzSrcPath +'/policies/'+ _authzPolicy +'.js` is missing (or does not export a function).');
                    }
                    _authzGated = true;
                    ++_authzPolicyCount;
                }
                // #B159 — a WebSocket route can declare an authorization key, but nothing
                // can ever enforce it. A `method: "ws"` route is registered on the engine's
                // extended-CONNECT handler and never reaches `handle()` / `router.route`,
                // which is where `lib/authz-gate` runs — so the gate is not merely skipped,
                // it is unreachable by construction. Left accepted, the route would lint
                // clean, boot, AND be counted in the "Registered N authorization-gated
                // route(s)" line below: the framework would actively confirm an illusion.
                // That is precisely the quietly-OFF class the rest of this block refuses
                // (a truthy-string `requireAuth` already refuses to boot), so a
                // structurally unenforceable one must refuse too. `/^ws$/i` is the SAME
                // predicate the ws registration uses, so the two can never disagree about
                // what a ws route is. Placed after the requireAuth/roles/policy blocks so
                // `_authzGated` is already final and one check covers all three keys.
                if ( _authzGated && /^ws$/i.test(_authzRoute.method || '') ) {
                    throw new Error('[ SERVER ] Route `'+ _authzRule +'`: it is a `method: "ws"` route, so `param.requireAuth` / `param.roles` / `param.policy` can never be enforced on it — a WebSocket handshake is answered by the engine\'s extended-CONNECT handler and never reaches the authorization gate. Authenticate inside the `wsHandler` instead: it receives the full request, so it can inspect headers and cookies and close the socket itself. Remove the authorization key to make that explicit.');
                }
                // #COMPLY10 — `param.public`: the explicit exemption from
                // `auth.requireAuthByDefault`. Linted UNCONDITIONALLY, mode on or off:
                // a malformed exemption is an author error worth surfacing at the
                // deploy that INTRODUCES it, not at the later one that enables the mode
                // (the audit block's rationale below, applied here). Placed after the
                // requireAuth/roles/policy blocks so `_authzGated` is already final.
                if ( typeof(_authzRoute.param.public) != 'undefined' ) {
                    if ( typeof(_authzRoute.param.public) != 'boolean' ) {
                        throw new Error('[ SERVER ] Route `'+ _authzRule +'`: `param.public` must be a boolean (got `'+ typeof(_authzRoute.param.public) +'`). A truthy string would NOT exempt the route from `auth.requireAuthByDefault`.');
                    }
                    if ( _authzRoute.param.public === true ) {
                        // Same axis, opposite answers. Neither reading is safe: honouring
                        // `public` silently un-gates an explicitly gated route (fail-open),
                        // and honouring the gate silently discards what the author wrote.
                        // `roles` and `policy` both IMPLY `requireAuth`, so they collapse
                        // into the same contradiction.
                        if ( _authzGated ) {
                            throw new Error('[ SERVER ] Route `'+ _authzRule +'`: `param.public: true` contradicts `param.requireAuth` / `param.roles` / `param.policy` on the same route — it cannot be both exempt from authentication and gated by it. Drop one.');
                        }
                        ++_authzPublicCount;
                    }
                }
                // #B158 — a GATED route must not also be cached, however it is gated.
                // Both render-cache serve points run BEFORE the authorization gate: the
                // engine-agnostic read serves and RETURNS ahead of `router.route` (inside
                // which the gate runs), and isaac's runs pre-routing, before `req.routing`
                // even exists — so neither can consult authorization even in principle.
                // The key is `<release>:<kind>:<bundle>:<url>` with no principal component,
                // so a cached gated route replays the first authenticated caller's rendered
                // body to every later anonymous one. Measured live on an isolated boot: a
                // Bearer-authenticated render was served verbatim, same body and same
                // render nonce, to the next unauthenticated caller, while the identical
                // route WITHOUT `cache` correctly answered 401.
                //
                // #COMPLY10 shipped this refusal scoped to MODE-gated routes only, so that
                // enabling the mode could not break a working bundle; the explicitly
                // annotated case it deliberately left open is the pre-existing hole, and
                // closing it here is what #B158 is. Explicitly gated + cached is therefore
                // now refused in BOTH modes.
                var _authzRouteGated = _authzGated || ( _authzDefaultDeny && _authzRoute.param.public !== true );
                if (
                    _authzRouteGated
                    && typeof(_authzRoute.cache) != 'undefined'
                    && _authzRoute.cache
                ) {
                    throw new Error('[ SERVER ] Route `'+ _authzRule +'`: '+ ( _authzGated ? '`param.requireAuth` / `param.roles` / `param.policy` gate this route' : '`auth.requireAuthByDefault` gates this route' ) +', but it also declares `cache`. The render cache is read BEFORE authorization runs and its key carries no user identity, so the first authenticated response would be replayed to unauthenticated callers. Drop `cache`'+ ( _authzGated ? ', or remove the authorization keys if the route is meant to be open to everyone.' : ', or mark the route `"public": true` if it is meant to be cacheable and open.' ));
                }
                if ( _authzDefaultDeny && !_authzGated && _authzRoute.param.public !== true ) {
                    // #B159 — the mode cannot gate a ws route either (same unreachable
                    // gate). Counting one would repeat the illusion the explicit refusal
                    // above exists to stop, so ws routes are excluded from the tally and
                    // named once instead. A WARN rather than a refusal on purpose: an
                    // explicit key is an author asserting something false, whereas the
                    // mode sweeps up every un-annotated route, so refusing here would
                    // break a working ws bundle the moment the mode is switched on — the
                    // exact regression #COMPLY10 was scoped to avoid.
                    if ( /^ws$/i.test(_authzRoute.method || '') ) {
                        _authzWsUngated.push(_authzRule);
                    } else {
                        ++_authzDefaultGatedCount;
                    }
                }
                if ( _authzGated ) {
                    ++_authzCount;
                }
            }

            // The login bounce target: a routing.json RULE NAME (recommended — config.js
            // has already composed the bundle's webroot into `routing[rule].url`, so the
            // resolved path is correct by construction) or an absolute path, used verbatim.
            // Either way the emitted Location stays root-relative — same-origin by
            // construction, which keeps the bounce clear of the proxy-host composition
            // family (#B65/#B66/#B67) entirely.
            var _authzLoginRoute = null;
            if (
                typeof(_authzSettings.loginRoute) != 'undefined'
                && _authzSettings.loginRoute !== null
                && _authzSettings.loginRoute !== ''
            ) {
                if ( typeof(_authzSettings.loginRoute) != 'string' ) {
                    throw new Error('[ SERVER ] `settings.json > auth.loginRoute` must be a string (a routing.json rule name, or an absolute path like `/login`) or null.');
                }
                var _authzPath = _authzSettings.loginRoute;
                if ( _authzPath.charAt(0) !== '/' ) {
                    // core/config.js re-keys every rule to `<rule.toLowerCase()>@<bundle>`
                    // at normalisation, so accept the name as the author declared it in
                    // routing.json — and an explicit `<rule>@<bundle>` too, for a login
                    // route this bundle inherits from another one.
                    var _authzTarget = _authzRouting[_authzPath]
                        || _authzRouting[ _authzPath.toLowerCase() +'@'+ self.appName ];
                    if ( !_authzTarget ) {
                        throw new Error('[ SERVER ] `settings.json > auth.loginRoute` names route `'+ _authzPath +'`, which this bundle does not declare. Use an existing routing.json rule name, or an absolute path like `/login`.');
                    }
                    if ( typeof(_authzTarget.url) != 'string' ) {
                        throw new Error('[ SERVER ] `settings.json > auth.loginRoute` names route `'+ _authzPath +'`, which does not resolve to a single url. Point it at a route declaring one url, or use an absolute path.');
                    }
                    _authzPath = _authzTarget.url;
                }
                if ( /\:/.test(_authzPath) ) {
                    throw new Error('[ SERVER ] `settings.json > auth.loginRoute` resolves to `'+ _authzPath +'`, which is parameterized. The login bounce target must be a fixed url.');
                }
                _authzLoginRoute = _authzPath;
            }

            // #COMPLY10 — the lockout check. Under deny-by-default a login route that
            // is not itself exempt bounces to ITSELF: the gate 302s an unauthenticated
            // caller to the login page, which is gated, which 302s again — the browser
            // gives up with ERR_TOO_MANY_REDIRECTS and the bundle has locked out every
            // visitor. It is statically detectable, so it refuses at boot rather than
            // at the first visitor — the same trade this block already makes for a
            // non-boolean `requireAuth` (one deploy-time error instead of a production
            // incident).
            if ( _authzDefaultDeny ) {
                if ( !_authzLoginRoute ) {
                    // Legal and coherent for a pure API / machine-caller bundle (#MS3):
                    // with no bounce target every unauthenticated request simply gets a
                    // 401, which is the correct answer for a service. Warn, never refuse
                    // — the `auth.machine.enabled`-with-no-callers precedent below:
                    // legal, but worth seeing at boot.
                    console.warn('[ SERVER ] `auth.requireAuthByDefault` is true and no `auth.loginRoute` is configured — every unauthenticated request to an un-annotated route gets a 401. Correct for an API bundle; a browser-facing bundle almost certainly wants a login route.');
                } else {
                    var _authzLoginTarget = null;
                    for (var _authzLr in _authzRouting) {
                        var _authzLrRoute = _authzRouting[_authzLr];
                        if ( typeof(_authzLrRoute) != 'object' || _authzLrRoute === null || typeof(_authzLrRoute.url) != 'string' ) {
                            continue;
                        }
                        // `url` may carry the `,`-separated multi-url form (config.js
                        // writes it for the webroot auto-redirect), so a match on any
                        // member counts.
                        if ( _authzLrRoute.url.split(',').indexOf(_authzLoginRoute) > -1 ) {
                            _authzLoginTarget = _authzLrRoute;
                            break;
                        }
                    }
                    if ( !_authzLoginTarget ) {
                        throw new Error('[ SERVER ] `auth.requireAuthByDefault` is true, but `auth.loginRoute` (`'+ _authzLoginRoute +'`) does not resolve to a route this bundle declares, so the boot cannot verify the login page is reachable without authenticating. Under deny-by-default an unverifiable login target is exactly the config that locks every visitor out — point `auth.loginRoute` at a routing.json rule name.');
                    }
                    if ( !_authzLoginTarget.param || _authzLoginTarget.param.public !== true ) {
                        throw new Error('[ SERVER ] `auth.requireAuthByDefault` is true, but the login route (`'+ _authzLoginRoute +'`) is not marked `"public": true`. The mode would gate it, so an unauthenticated visitor is bounced to the login page, which bounces again — an infinite redirect that locks out every visitor. Add `"public": true` to that route\'s `param`.');
                    }
                }
            }

            // #MS3 — machine-caller authentication: lint + precompute at BOOT.
            // `settings.json > auth.machine` declares named machine callers
            // (services, job runners, external systems) whose
            // `Authorization: Bearer <key>` admits them through the authz gate
            // without a session. Same three boot-resolution buys as the
            // requireAuth/roles/policy lint above: an O(1) request-path read
            // off `process.gina._authConf.machine`, fail-fast on author error
            // (the quietly-OFF class — a truthy-string `enabled` or a
            // malformed caller must never leave the control silently off or a
            // caller silently locked out), and boot-config semantics (an
            // `auth.machine` change needs a bundle restart). Keys support
            // `${secret:KEY}` — resolved by config-load (lib/secrets) before
            // this block runs, so it sees the real value. Only the sha256 hash
            // of each key is RETAINED: the gate compares fixed-length digests
            // (`crypto.timingSafeEqual`, no length oracle) and the raw key
            // does not linger in process memory past this loop.
            var _authzMachine = { enabled: false, callers: {} };
            if ( typeof(_authzSettings.machine) != 'undefined' && _authzSettings.machine !== null ) {
                if ( typeof(_authzSettings.machine) != 'object' || Array.isArray(_authzSettings.machine) ) {
                    throw new Error('[ SERVER ] `settings.json > auth.machine` must be an object.');
                }
                var _authzMachineConf = _authzSettings.machine;
                if ( typeof(_authzMachineConf.enabled) != 'undefined' && typeof(_authzMachineConf.enabled) != 'boolean' ) {
                    throw new Error('[ SERVER ] `settings.json > auth.machine.enabled` must be a boolean (got `'+ typeof(_authzMachineConf.enabled) +'`). A truthy string would silently NOT enable machine authentication.');
                }
                _authzMachine.enabled = ( _authzMachineConf.enabled === true );
                if ( typeof(_authzMachineConf.callers) != 'undefined' && _authzMachineConf.callers !== null ) {
                    if ( typeof(_authzMachineConf.callers) != 'object' || Array.isArray(_authzMachineConf.callers) ) {
                        throw new Error('[ SERVER ] `settings.json > auth.machine.callers` must be an object map (callerName -> { key, roles }).');
                    }
                    for (var _authzCn in _authzMachineConf.callers) {
                        var _authzCaller = _authzMachineConf.callers[_authzCn];
                        if ( typeof(_authzCaller) != 'object' || _authzCaller === null || Array.isArray(_authzCaller) ) {
                            throw new Error('[ SERVER ] `auth.machine.callers > '+ _authzCn +'` must be an object ({ key, roles }).');
                        }
                        if ( typeof(_authzCaller.key) != 'string' || _authzCaller.key === '' ) {
                            throw new Error('[ SERVER ] `auth.machine.callers > '+ _authzCn +'`: `key` must be a non-empty string. Use a `${secret:KEY}` placeholder to keep the value out of the config file.');
                        }
                        // `roles` — OPTIONAL, but when declared: the same lint as route
                        // `param.roles` (a non-empty-strings array). Absent means the
                        // caller holds NO roles: it can pass `requireAuth`-only routes,
                        // never role-gated ones.
                        var _authzCallerRoles = [];
                        if ( typeof(_authzCaller.roles) != 'undefined' && _authzCaller.roles !== null ) {
                            if ( !Array.isArray(_authzCaller.roles) ) {
                                throw new Error('[ SERVER ] `auth.machine.callers > '+ _authzCn +'`: `roles` must be an array of role names.');
                            }
                            for (var _authzCri = 0; _authzCri < _authzCaller.roles.length; ++_authzCri) {
                                if ( typeof(_authzCaller.roles[_authzCri]) != 'string' || _authzCaller.roles[_authzCri] === '' ) {
                                    throw new Error('[ SERVER ] `auth.machine.callers > '+ _authzCn +'`: `roles` must contain only non-empty strings (index '+ _authzCri +' is '+ ( _authzCaller.roles[_authzCri] === '' ? 'an empty string' : 'a `'+ typeof(_authzCaller.roles[_authzCri]) +'`' ) +').');
                                }
                            }
                            _authzCallerRoles = _authzCaller.roles.slice();
                        }
                        _authzMachine.callers[_authzCn] = {
                            keyHash : crypto.createHash('sha256').update(_authzCaller.key, 'utf8').digest(),
                            roles   : _authzCallerRoles
                        };
                    }
                }
                // `authenticator` — OPTIONAL: names a `<bundle>/authenticators/<name>.js`
                // module (the `policies/<name>.js` shape, applied to authN — the gate
                // runs it AFTER the built-in caller map, for any sync-checkable
                // credential). Registered HERE at boot, the registerPolicy mould: a
                // missing, broken or ASYNC module refuses to BOOT rather than silently
                // never admitting. Linted + registered even while `enabled` is false,
                // so a broken file surfaces at deploy time, not at the later enable.
                if ( typeof(_authzMachineConf.authenticator) != 'undefined' && _authzMachineConf.authenticator !== null ) {
                    if ( typeof(_authzMachineConf.authenticator) != 'string' || _authzMachineConf.authenticator === '' ) {
                        throw new Error('[ SERVER ] `settings.json > auth.machine.authenticator` must be a non-empty string (the `authenticators/<name>.js` module to load) or null.');
                    }
                    var _authzAuthFn = null;
                    try {
                        _authzAuthFn = lib.authzGate.registerAuthenticator(_authzSrcPath, _authzMachineConf.authenticator);
                    } catch (_authzAuthErr) {
                        throw new Error('[ SERVER ] `auth.machine.authenticator`: module `authenticators/'+ _authzMachineConf.authenticator +'.js` could not be registered from `'+ _authzSrcPath +'`:\n'+ _authzAuthErr.message);
                    }
                    if ( !_authzAuthFn ) {
                        throw new Error('[ SERVER ] `auth.machine.authenticator` names `'+ _authzMachineConf.authenticator +'` but `'+ _authzSrcPath +'/authenticators/'+ _authzMachineConf.authenticator +'.js` is missing (or does not export a function).');
                    }
                    _authzMachine.authenticator = _authzMachineConf.authenticator;
                }
                if ( _authzMachine.enabled === true && Object.keys(_authzMachine.callers).length === 0 && !_authzMachine.authenticator ) {
                    // Legal (fail-closed — nothing can authenticate), but a mis-pasted
                    // config should be visible at boot rather than debugged per request.
                    console.warn('[ SERVER ] `auth.machine.enabled` is true but `auth.machine.callers` declares no caller and no `authenticator` is named — machine authentication is ON but can admit nobody.');
                }
            }
            // #COMPLY10 — the per-bundle posture map. MERGED mode runs every bundle of a
            // project in ONE process and this write happens once per init(), so a FLAT
            // mode flag would be decided by whichever bundle booted LAST: a bundle that
            // opted into deny-by-default would silently un-gate every one of its routes
            // the moment a sibling booted without the key. That is a fail-OPEN, and an
            // invisible one — the single failure direction this control must not have.
            // Reading the existing map first preserves what earlier bundles wrote.
            // (`loginRoute` / `machine` stay flat — pre-existing behaviour, untouched.)
            var _authzByBundle = (
                process.gina._authConf
                && process.gina._authConf.byBundle
                && typeof(process.gina._authConf.byBundle) == 'object'
            ) ? process.gina._authConf.byBundle : {};
            _authzByBundle[self.appName] = { requireAuthByDefault: _authzDefaultDeny };
            process.gina._authConf = { loginRoute: _authzLoginRoute, machine: _authzMachine };
            process.gina._authConf.byBundle = _authzByBundle;
            if ( _authzMachine.enabled === true ) {
                console.debug('[ BUNDLE ][ server ][ init ] Machine-caller authentication ENABLED — '+ Object.keys(_authzMachine.callers).length +' caller(s)'
                    + ( _authzMachine.authenticator ? ' + authenticator `'+ _authzMachine.authenticator +'`' : '' )
                    +' for [ '+ self.appName +' ]');
            }
            if ( _authzCount > 0 ) {
                var _authzParts = [];
                if ( _authzRolesCount > 0 )  { _authzParts.push(_authzRolesCount +' role-gated'); }
                if ( _authzPolicyCount > 0 ) { _authzParts.push(_authzPolicyCount +' policy-gated'); }
                console.debug('[ BUNDLE ][ server ][ init ] Registered '+ _authzCount +' authorization-gated route(s)'
                    + ( _authzParts.length > 0 ? ' ('+ _authzParts.join(', ') +')' : '' )
                    +' for [ '+ self.appName +' ]'
                    + ( _authzLoginRoute ? ' — login bounce: '+ _authzLoginRoute : ' — no `auth.loginRoute`: unauthenticated requests get a 401' ));
            }
            if ( _authzDefaultDeny ) {
                // console.info, NOT console.debug — the shipped default log_level filters
                // debug, and under a mode that can lock a bundle out, the count of newly
                // gated routes is the single number an operator needs confirmed at deploy.
                console.info('[ BUNDLE ][ server ][ init ] Deny-by-default authorization ENABLED for [ '+ self.appName +' ] — '+ _authzDefaultGatedCount +' un-annotated route(s) now require authentication, '+ _authzPublicCount +' marked `public`');
                // #B159 — say plainly which routes the mode does NOT reach. Silence here
                // would read as "everything is gated now", which is the whole failure mode.
                if ( _authzWsUngated.length > 0 ) {
                    console.warn('[ BUNDLE ][ server ][ init ] `auth.requireAuthByDefault` does NOT cover '+ _authzWsUngated.length +' WebSocket route(s) — '+ _authzWsUngated.join(', ') +'. A ws handshake never reaches the authorization gate, so these stay open unless their `wsHandler` authenticates. Mark them `"public": true` once you have confirmed that is intended.');
                }
            }

            // ── #COMPLY2 — audit trail: boot resolve + fail-fast lint ──
            // Sibling of the #COMPLY1 registrar above and the #DTO2 registrar before
            // it, and FATAL like both (unlike #RWATCH below): every `throw` here
            // lands in init()'s enclosing catch, which produces the #B57 shape
            // (emerg + synchronous stderr flush + exit(1)) — an audit trail that
            // cannot write is a compliance control that is quietly OFF, so the boot
            // refuses instead. Shapes are linted UNCONDITIONALLY (a malformed block
            // with `enabled: false` is still an author error better surfaced now);
            // the store is built + adopted only when enabled.
            var _auditSettings = (
                self.conf[self.appName][self.env].content
                && self.conf[self.appName][self.env].content.settings
                && self.conf[self.appName][self.env].content.settings.audit
            ) ? self.conf[self.appName][self.env].content.settings.audit : {};
            if ( typeof(_auditSettings) != 'object' || _auditSettings === null || Array.isArray(_auditSettings) ) {
                throw new Error('[ SERVER ] `settings.json > audit` must be an object.');
            }
            var _auditEnabled = false;
            if ( typeof(_auditSettings.enabled) != 'undefined' ) {
                if ( typeof(_auditSettings.enabled) != 'boolean' ) {
                    throw new Error('[ SERVER ] `settings.json > audit.enabled` must be a boolean — got '+ JSON.stringify(_auditSettings.enabled) +'. A truthy string would leave the audit trail silently OFF, so the boot refuses instead.');
                }
                _auditEnabled = _auditSettings.enabled;
            }
            if ( _auditSettings.file != null && ( typeof(_auditSettings.file) != 'string' || _auditSettings.file === '' ) ) {
                throw new Error('[ SERVER ] `settings.json > audit.file` must be a non-empty string (or null for the default `<project>/logs` destination).');
            }
            if ( typeof(_auditSettings.store) != 'undefined' && _auditSettings.store !== null && ( typeof(_auditSettings.store) != 'string' || _auditSettings.store === '' ) ) {
                throw new Error('[ SERVER ] `settings.json > audit.store` must be a non-empty connectors.json entry name.');
            }
            if ( typeof(_auditSettings.actorKey) != 'undefined' && ( typeof(_auditSettings.actorKey) != 'string' || _auditSettings.actorKey === '' ) ) {
                throw new Error('[ SERVER ] `settings.json > audit.actorKey` must be a non-empty string.');
            }
            if ( typeof(_auditSettings.events) != 'undefined' ) {
                if ( typeof(_auditSettings.events) != 'object' || _auditSettings.events === null || Array.isArray(_auditSettings.events) ) {
                    throw new Error('[ SERVER ] `settings.json > audit.events` must be an object.');
                }
                if ( typeof(_auditSettings.events.authz) != 'undefined' && typeof(_auditSettings.events.authz) != 'boolean' ) {
                    throw new Error('[ SERVER ] `settings.json > audit.events.authz` must be a boolean — any other type would not opt out.');
                }
            }
            if ( _auditSettings.store && _auditSettings.file ) {
                throw new Error('[ SERVER ] `settings.json > audit`: `store` and `file` are mutually exclusive — pick one backend.');
            }
            // ── #COMPLY2 slice 3 — tamper-evidence chain: shape lint (unconditional,
            // like the rest of the audit lint family: a malformed block with the
            // chain OFF is still an author error better surfaced now).
            if ( typeof(_auditSettings.chain) != 'undefined' ) {
                if ( typeof(_auditSettings.chain) != 'object' || _auditSettings.chain === null || Array.isArray(_auditSettings.chain) ) {
                    throw new Error('[ SERVER ] `settings.json > audit.chain` must be an object.');
                }
                if ( typeof(_auditSettings.chain.enabled) != 'undefined' && typeof(_auditSettings.chain.enabled) != 'boolean' ) {
                    throw new Error('[ SERVER ] `settings.json > audit.chain.enabled` must be a boolean — got '+ JSON.stringify(_auditSettings.chain.enabled) +'. A truthy string would leave tamper-evidence silently OFF, so the boot refuses instead.');
                }
                if ( typeof(_auditSettings.chain.secret) != 'undefined' && ( typeof(_auditSettings.chain.secret) != 'string' || _auditSettings.chain.secret === '' ) ) {
                    throw new Error('[ SERVER ] `settings.json > audit.chain.secret` must be a non-empty string.');
                }
                if ( typeof(_auditSettings.chain.secret) == 'string' && /\$\{/.test(_auditSettings.chain.secret) ) {
                    throw new Error('[ SERVER ] `settings.json > audit.chain.secret` carries an unresolved `${...}` placeholder — only the anchored `${secret:KEY}` form is substituted at config load; bare `${VAR}` and mixed strings pass through as literals. Use `${secret:KEY}` with the variable exported in the environment the bundle starts from, or set GINA_AUDIT_SECRET.');
                }
            }
            var _auditChainEnabled = !!( _auditSettings.chain && _auditSettings.chain.enabled === true );
            if ( _auditChainEnabled && !_auditEnabled ) {
                console.warn('[ SERVER ] `audit.chain.enabled` is true but `audit.enabled` is false — the audit trail (and with it the chain) is OFF for [ '+ self.appName +' ].');
            }
            // Merged mode (shared port ⇒ one process) starts ONE trail — the
            // starting bundle's. A sibling that declares `audit.enabled: true`
            // is silently ignored otherwise (its block parses into envConf and
            // nothing ever reads it — runtime-measured 2026-07-26), which is
            // the quietly-OFF class this lint family exists to prevent: say so.
            if ( self.isStandalone && Array.isArray(self.bundles) && self.bundles.length > 1 ) {
                for (let _mb = 0; _mb < self.bundles.length; ++_mb) {
                    if (self.bundles[_mb] === self.appName) continue;
                    var _mbConf  = options.conf[self.bundles[_mb]] && options.conf[self.bundles[_mb]][self.env];
                    var _mbAudit = ( _mbConf && _mbConf.content && _mbConf.content.settings && _mbConf.content.settings.audit ) ? _mbConf.content.settings.audit : null;
                    if ( _mbAudit && _mbAudit.enabled === true ) {
                        console.warn('[ SERVER ] [ audit ] bundle `'+ self.bundles[_mb] +'` declares `audit.enabled: true`, but in merged mode (shared port) only the starting bundle\'s audit settings apply — its audit configuration is IGNORED. The process-wide trail is governed by [ '+ self.appName +' ].');
                    }
                }
            }
            if ( _auditEnabled ) {
                var _auditStartOpts = {
                    bundle      : self.appName,
                    env         : self.env,
                    actorKey    : _auditSettings.actorKey || 'id',
                    eventsAuthz : !( _auditSettings.events && _auditSettings.events.authz === false )
                };
                var _auditDestLabel = null;
                if ( _auditSettings.store ) {
                    // Connector-backed store — the lib/audit-store dispatcher throws
                    // (⇒ boot refusal) when the entry or the implementation is missing.
                    _auditStartOpts.store = lib.AuditStore(_auditSettings.store);
                    _auditDestLabel = 'store: '+ _auditSettings.store;
                } else {
                    // Default file backend — `<project>/logs/audit-<bundle>-<env>.jsonl`.
                    // `logsPath` is a never-propagated env.json key (dead placeholder —
                    // declared at the file root, outside the `${bundle}`/`${env}` subtree
                    // config.js copies), so the log dir is derived from `projectPath`:
                    // the exact value env.json declares for it (`${projectPath}/logs`).
                    // Per-env filename: two envs of one bundle running concurrently must
                    // never interleave writers into one file (harmless for JSONL, fatal
                    // for the slice-3 hash chain).
                    var _auditFile = _auditSettings.file || null;
                    if ( !_auditFile || !/^\//.test(_auditFile) ) {
                        var _auditProjectPath = self.conf[self.appName][self.env].projectPath;
                        if ( typeof(_auditProjectPath) != 'string' || _auditProjectPath === '' || /\$\{/.test(_auditProjectPath) ) {
                            throw new Error('[ SERVER ] audit: could not derive the log dir — `projectPath` is unresolved ('+ JSON.stringify(_auditProjectPath) +'). Set an absolute `settings.json > audit.file` explicitly.');
                        }
                        // A relative `audit.file` resolves against the project root —
                        // never against the process cwd (which depends on how the
                        // bundle was launched).
                        _auditFile = _auditFile
                            ? _auditProjectPath + '/' + _auditFile
                            : _auditProjectPath + '/logs/audit-'+ self.appName +'-'+ self.env +'.jsonl';
                    }
                    _auditStartOpts.file = _(_auditFile, true);
                    _auditDestLabel = _auditStartOpts.file;
                }
                if ( _auditChainEnabled ) {
                    if ( _auditSettings.store ) {
                        // The store seam carries NO ordering obligation — a
                        // connector backend may persist out of emit order, and
                        // a chain over reordered records forks silently.
                        throw new Error('[ SERVER ] `audit.chain` requires the file backend — a connector `store` cannot guarantee the ordered append a hash chain needs. Remove `audit.store` or disable the chain.');
                    }
                    // Key resolution mirrors the CSRF secret chain, with the
                    // GINA_* read through the framework env reader (the
                    // GINA_MCP_AUTH_TOKEN precedent — the CLI sweeps GINA_*
                    // out of process.env, so a direct read is empty there).
                    var _auditChainSecret = ( typeof(_auditSettings.chain.secret) == 'string' && _auditSettings.chain.secret ) ? _auditSettings.chain.secret : null;
                    if ( !_auditChainSecret ) {
                        _auditChainSecret = ( typeof(getEnvVar) == 'function' && getEnvVar('GINA_AUDIT_SECRET') ) || process.env.GINA_AUDIT_SECRET || null;
                    }
                    if ( !_auditChainSecret || typeof(_auditChainSecret) != 'string' ) {
                        throw new Error('[ SERVER ] `audit.chain.enabled` is true but no signing key is configured — set `settings.json > audit.chain.secret` (e.g. "${secret:MY_AUDIT_KEY}", a non-GINA variable name) or the GINA_AUDIT_SECRET environment variable. Tamper-evidence without a key would be silently OFF, so the boot refuses instead.');
                    }
                    if ( _auditChainSecret.length < 32 ) {
                        console.warn('[ SERVER ] `audit.chain` signing key is shorter than 32 characters — a longer random key (>= 32 bytes) is recommended.');
                    }
                    _auditStartOpts.chain = { secret: _auditChainSecret };
                }
                // Cross-PROCESS shared-file refusal: two bundles resolving the
                // SAME audit file run as separate writers in per-process mode,
                // and two writers fork a linear hash chain. Boot-detectable in
                // both modes — options.conf carries every bundle's parsed
                // settings (runtime-measured 2026-07-26) — so the boot refuses
                // when EITHER party chains. Without a chain the shared file
                // stays legal (interleaved JSONL, pre-existing behaviour).
                // Replicas and cross-project collisions are NOT detectable
                // from config; the docs state that boundary.
                if ( _auditStartOpts.file ) {
                    for (var _ab in options.conf) {
                        if (_ab === self.appName) continue;
                        var _sibConf  = options.conf[_ab] && options.conf[_ab][self.env];
                        var _sibAudit = ( _sibConf && _sibConf.content && _sibConf.content.settings && _sibConf.content.settings.audit ) ? _sibConf.content.settings.audit : null;
                        if ( !_sibAudit || _sibAudit.enabled !== true || _sibAudit.store ) continue;
                        var _sibChain = !!( _sibAudit.chain && _sibAudit.chain.enabled === true );
                        if ( !_auditChainEnabled && !_sibChain ) continue;
                        // replay the sibling's file derivation
                        var _sibFile = ( typeof(_sibAudit.file) == 'string' && _sibAudit.file ) ? _sibAudit.file : null;
                        if ( !_sibFile || !/^\//.test(_sibFile) ) {
                            var _sibProjectPath = _sibConf.projectPath;
                            if ( typeof(_sibProjectPath) != 'string' || _sibProjectPath === '' || /\$\{/.test(_sibProjectPath) ) continue; // unresolvable — its own boot lints it
                            _sibFile = _sibFile
                                ? _sibProjectPath + '/' + _sibFile
                                : _sibProjectPath + '/logs/audit-'+ _ab +'-'+ self.env +'.jsonl';
                        }
                        if ( _( _sibFile, true) === _auditStartOpts.file ) {
                            throw new Error('[ SERVER ] `audit.chain`: bundle `'+ _ab +'` resolves the SAME audit file ('+ _auditStartOpts.file +') and '+ ( _auditChainEnabled ? 'this bundle chains its trail' : 'that bundle chains its trail' ) +' — two writers fork a linear hash chain, so the boot refuses. Give each bundle its own `audit.file` (the default per-bundle path never collides), or disable the chain on both.');
                        }
                    }
                }
                // start() mkdirs + opens the O_APPEND fd — an unwritable destination
                // throws HERE, i.e. refuses the boot rather than dropping records later.
                lib.audit.start(_auditStartOpts);
                // console.info, NOT console.debug — the shipped default log_level
                // ("info") filters debug, which would silently defeat the
                // "path logged at boot" contract.
                console.info('[ BUNDLE ][ server ][ init ] Audit trail enabled for [ '+ self.appName +' ] → '+ _auditDestLabel + ( _auditChainEnabled ? ' (tamper-evident chain: ON)' : '' ));
            }

            // ── #B144 — upload write-error probe (`simulateWriteError`) boot warn ──
            // A group with `simulateWriteError: true` makes every upload tagging it
            // fail with a guarded 500 (the #B143 write-error path) so a consumer can
            // re-confirm the crash-guard on their own surface. It is INERT in
            // production scope (the 'file' handler gates on self.isProductionScope()),
            // but a flag shipped to production by accident is a smell — surface it at
            // boot either way so it can never hide.
            var _uploadSettings = ( self.conf[self.appName]
                && self.conf[self.appName][self.env]
                && self.conf[self.appName][self.env].content
                && self.conf[self.appName][self.env].content.settings
                && self.conf[self.appName][self.env].content.settings.upload
            ) ? self.conf[self.appName][self.env].content.settings.upload : null;
            if ( _uploadSettings && _uploadSettings.groups && typeof(_uploadSettings.groups) == 'object' ) {
                var _probeGroups = Object.keys(_uploadSettings.groups).filter(function(g) {
                    return _uploadSettings.groups[g] && _uploadSettings.groups[g].simulateWriteError;
                });
                if ( _probeGroups.length ) {
                    if ( self.isProductionScope() ) {
                        console.warn('[ BUNDLE ][ server ][ init ] `upload.groups` has `simulateWriteError` set on [ '+ _probeGroups.join(', ') +' ] — IGNORED in production scope, but remove it before shipping (it is a test-only fault injector).');
                    } else {
                        console.warn('[ BUNDLE ][ server ][ init ] upload write-error PROBE active — group(s) [ '+ _probeGroups.join(', ') +' ] will fail every upload with a guarded 500 (`simulateWriteError`). Test-only; inert in production scope.');
                    }
                }
            }

            // ── #B469 — staged-upload orphan sweep (boot-time) ──
            // The `autoTmpCleanupTimeout` deletion timer is per-upload and
            // in-process: a restart strands every part it was holding, and a
            // part that never reaches `self.store()` (the request failed after
            // the multipart parse, or the app consumed the staged file some
            // other way) has NO other reclaim path. So when the operator HAS
            // armed the timer, honour that same policy across process
            // lifetimes: sweep the configured staging dirs at boot for staged
            // parts old enough that a surviving timer would already have taken
            // them. The threshold is the timeout plus one hour (#B472): an
            // in-flight upload from a sibling live process on a SHARED staging
            // dir keeps a fresh mtime while its chunks land, the hour keeps even
            // a stalled one safe, and the sweep acts an hour after the owner's
            // own timer would, so a sweeping node whose clock runs ahead of the
            // file's (or an attribute cache serving an older mtime) by less than
            // an hour cannot take a part its owner still holds. (It was
            // max(timeout, 1h), which for a timeout of an hour or more acted at
            // the owner's own moment, by the sweeping node's clock.) A disabled
            // timer (the shipped default) arms NO sweep — the
            // docs say tmp cleanup is then the operator's own job, and this
            // keeps that contract intact. Runs in every scope (production is
            // where restarts strand parts); duplicate sweeps of a dir shared
            // across merged-process bundles are harmless (idempotent,
            // ENOENT-tolerant).
            if ( _uploadSettings && _uploadSettings.groups && typeof(_uploadSettings.groups) == 'object' ) {
                // mirrors the request path's arming gate for the timer itself
                var _hasSweepTimeout = (
                    typeof(_uploadSettings.autoTmpCleanupTimeout) != 'undefined'
                    &&  _uploadSettings.autoTmpCleanupTimeout != ''
                    &&  _uploadSettings.autoTmpCleanupTimeout != 0
                    &&  !/false/i.test(_uploadSettings.autoTmpCleanupTimeout)
                ) ? true : false;
                var _sweepTimeoutMs = (!_hasSweepTimeout) ? null : parseTimeout(_uploadSettings.autoTmpCleanupTimeout);
                if (_sweepTimeoutMs) {
                    // staging-dir set = the resolved global landing dir + every
                    // group override — the same resolution the write site uses
                    var _sweepDirs = [ ( _uploadSettings.uploadDir || _uploadSettings.tmpPath || os.tmpdir() ) ];
                    var _sweepGroupNames = Object.keys(_uploadSettings.groups);
                    for (var _sg = 0; _sg < _sweepGroupNames.length; _sg++) {
                        var _sgPath = _uploadSettings.groups[_sweepGroupNames[_sg]] && _uploadSettings.groups[_sweepGroupNames[_sg]].path;
                        if ( _sgPath && _sweepDirs.indexOf(_sgPath) < 0 ) {
                            _sweepDirs.push(_sgPath);
                        }
                    }
                    var _sweepAppName = self.appName;
                    setImmediate(function() {
                        // was: sweepStagedUploadOrphans(_sweepDirs, Math.max(_sweepTimeoutMs, 3600000), function(report) {
                        sweepStagedUploadOrphans(_sweepDirs, _sweepTimeoutMs + 3600000, function(report) {
                            if (report.removed || report.errors) {
                                console.info('[ BUNDLE ][ '+ _sweepAppName +' ][ server ][ init ] upload orphan sweep: removed '+ report.removed +' staged part(s)'+ ( report.errors ? ' ('+ report.errors +' error(s))' : '' ) +' across '+ _sweepDirs.length +' staging dir(s)');
                            } else {
                                console.debug('[ BUNDLE ][ '+ _sweepAppName +' ][ server ][ init ] upload orphan sweep: no orphaned staged parts ('+ _sweepDirs.length +' staging dir(s))');
                            }
                        });
                    });
                }
            }

            // ── #B152 — opt-in deterministic proxied-request classification ──
            // server.proxy.requireForwardedHeaders === true -> a request is
            // classified proxied ONLY on an explicit X-Forwarded-Host; the
            // port-less-Host heuristic is disabled, so an internal call addressed
            // by service/DNS name (container health probe on an app route, mesh
            // hop, sibling-bundle request) can no longer rewrite the worker's
            // PROXY_* host context (the source req-less renders fall back to).
            // Enable only behind a front proxy that ALWAYS sends X-Forwarded-Host.
            // Boot-resolved ONCE onto the worker-global (standalone workers take
            // the started bundle's setting); read by the two classification twins:
            // core/server.isaac.js (#B65 block) + core/router.js (#B67 block).
            try {
                var _proxyClassifyConf = self.conf[self.appName][self.env].server.proxy;
                process.gina._proxyRequireForwarded = ( _proxyClassifyConf && _proxyClassifyConf.requireForwardedHeaders === true ) ? true : false;
                if (process.gina._proxyRequireForwarded) {
                    console.info('[ BUNDLE ][ server ][ init ] proxied-request classification: X-Forwarded-Host REQUIRED (server.proxy.requireForwardedHeaders) — the port-less-Host heuristic is disabled.');
                }
            } catch (_proxyClassifyErr) {
                process.gina._proxyRequireForwarded = false;
            }

            // ── #MAINT1 — maintenance mode: boot-resolve the per-bundle state ──
            // A server serves exactly ONE bundle (#H13 slice 3b), so the state
            // lives on the ENGINE INSTANCE rather than a bundle-keyed map: in
            // merged-process mode each bundle has its own instance, so per-bundle
            // scope falls out for free and `gina bundle:x` maintenance can never
            // leak onto a sibling bundle sharing the process.
            //
            // Resolved ONCE here (not per request) so the gate costs one property
            // read plus a boolean when the feature is off — the #P39-sensitive
            // render path must not pay for an opt-in it is not using. Same
            // boot-resolve precedent as `instance._cacheName` (#B238) and
            // `process.gina._proxyRequireForwarded` above.
            //
            // `_maintenance.runtime` is the POST /_gina/maintenance override
            // (null = follow config). It is deliberately NOT persisted: a restart
            // returns the bundle to its configured state, which is the safe
            // direction — a forgotten runtime toggle can never outlive the process
            // that set it. Config `enabled: true` is the durable form.
            //
            // Read by the gate in onRequest() below AND by the isaac twin
            // (core/server.isaac.js reads the same object as `server._maintenance`).
            // `_maintenance.envForced` records a `GINA_MAINTENANCE` boot closure (the
            // block right after) — it only feeds the status payload's `source: 'env'`.
            try {
                var _mtBlock = self.conf[self.appName][self.env].server.maintenance;
                engine.instance._maintenance = {
                    conf      : lib.maintenance.resolveConf(_mtBlock),
                    runtime   : null,
                    envForced : false
                };
            } catch (_mtErr) {
                engine.instance._maintenance = {
                    conf      : lib.maintenance.resolveConf(null),
                    runtime   : null,
                    envForced : false
                };
            }
            // `GINA_MAINTENANCE` — boot CLOSED without a settings edit (a replacement pod
            // created during a window). Folded into the CONFIG layer, so the runtime
            // toggle still reopens this process; `envForced` only feeds the status
            // payload's `source: 'env'`. Close-only: `0`/`false` never override a
            // configured `enabled: true` (lib.maintenance.resolveBootEnv states why).
            //
            // DUAL READ, deliberately, against the house rule "read via getEnvVar,
            // never process.env" — the `GINA_AUDIT_SECRET` read above is the in-file
            // precedent. Measured 2026-09-20: the two launchers deliver the same
            // variable on DIFFERENT transports. `bin/cli` sweeps every GINA_* key OUT
            // of process.env into process.gina (utils/helper.js importEnvVars) and a
            // daemon-spawned bundle gets it back through the imported context — so
            // getEnvVar sees it there and process.env does not. `bin/gina-container`
            // never runs that sweep: its context carries only its own setEnvVar
            // writes, the child inherits the launcher's UNSWEPT process.env, and
            // nothing imports it — so process.env sees it there and getEnvVar does not
            // (#B570). Honouring both is the only reader that works under both
            // launchers. Its own try: a failure here must never cost a boot.
            try {
                var _mtEnvRaw = ( typeof(getEnvVar) == 'function' ) ? getEnvVar('GINA_MAINTENANCE') : undefined;
                if ( typeof(_mtEnvRaw) == 'undefined' ) {
                    _mtEnvRaw = process.env.GINA_MAINTENANCE;
                }
                var _mtEnv = lib.maintenance.resolveBootEnv(_mtEnvRaw);
                if ( _mtEnv.warning ) {
                    console.warn('[ BUNDLE ][ server ][ init ] [maintenance] ' + _mtEnv.warning);
                }
                if ( _mtEnv.forced ) {
                    engine.instance._maintenance.conf.enabled = true;
                    engine.instance._maintenance.envForced    = true;
                } else if ( _mtEnv.explicitOff && engine.instance._maintenance.conf.enabled ) {
                    console.warn('[ BUNDLE ][ server ][ init ] [maintenance] `GINA_MAINTENANCE` = ' + JSON.stringify(String(_mtEnvRaw).trim()) + ' does not override settings.json > server.maintenance.enabled: true — the variable can only CLOSE a bundle, never open one; the site stays closed.');
                }
            } catch (_mtEnvErr) {
                console.warn('[ BUNDLE ][ server ][ init ] [maintenance] `GINA_MAINTENANCE` could not be read: ' + (_mtEnvErr.message || _mtEnvErr));
            }
            if ( engine.instance._maintenance.conf.enabled ) {
                console.warn('[ BUNDLE ][ server ][ init ] MAINTENANCE MODE IS ON for `'+ self.appName +'` ('+ ( engine.instance._maintenance.envForced ? 'GINA_MAINTENANCE' : 'settings.json > server.maintenance.enabled' ) +') — every request outside /_gina/* answers 503 until it is turned off.');
            }
            // Replica sync (`server.maintenance.store`, C3 slice c) is armed in core/gna.js's
            // `server.on('started')` band — AFTER lib.kv.start(), which runs THERE, so this
            // init is too early to hand out a namespace (measured 2026-09-20: a resolve here
            // refused a bundle whose settings.json declared the block, with "[kv] not
            // configured"). The band attaches `store` + `syncer` to this same state object;
            // the gate above keeps reading it synchronously (#B383) and pays nothing when
            // `store` is unset (#P39).

            // ── #RWATCH — stale built-release watch (local production rehearsals) ──
            // Hard gates: local scope + non-dev env + explicit opt-in
            // (server.releaseWatch.enabled === true — fail-closed default). Inert
            // otherwise: CLI processes, dev-env bundles and real clusters never pay
            // for it. NON-FATAL by design (unlike the DTO registrar above): an
            // opt-in observability aid must never break a boot — and
            // lib.releaseWatch.init() already warns loudly on every refusal path
            // (missing src root, double-arm, watcher failure).
            try {
                var _rwConf = self.conf[self.appName][self.env].server.releaseWatch;
                if (
                    /^true$/i.test(process.env.NODE_SCOPE_IS_LOCAL)
                    && !/^true$/i.test(process.env.NODE_ENV_IS_DEV)
                    && _rwConf
                ) {
                  if ( _rwConf.enabled === true ) {
                    var _rwProjectRoot  = getContext('gina').project.path;
                    var _rwManifestPath = _(_rwProjectRoot + '/manifest.json', true);
                    var _rwManifest     = requireJSON(_rwManifestPath);
                    var _rwSrcRel       = _rwManifest.bundles
                        && _rwManifest.bundles[self.appName]
                        && _rwManifest.bundles[self.appName].src
                        || null;
                    // The build verbs stamp the fingerprint of bundlesPath + '/' + bundle
                    // (the exact tree buildEnv() copies). The manifest `src` is the same
                    // tree by scaffold construction — warn on divergence so a hand-edited
                    // manifest surfaces as a visible config problem instead of a
                    // mysterious never-converging staleness compare.
                    var _rwBuildSrc = _(self.conf[self.appName][self.env].bundlesPath + '/' + self.appName, true);
                    var _rwSrcRoot  = _rwSrcRel ? _(_rwProjectRoot + '/' + _rwSrcRel, true) : _rwBuildSrc;
                    if (_rwSrcRoot !== _rwBuildSrc) {
                        console.warn('[releaseWatch] manifest `src` ('+ _rwSrcRoot +') differs from the build source tree ('+ _rwBuildSrc +') — the build stamps the latter; the staleness compare may never converge');
                    }
                    lib.releaseWatch.init({
                        bundle              : self.appName,
                        project             : self.projectName,
                        env                 : self.env,
                        scope               : self.scope,
                        srcRoot             : _rwSrcRoot,
                        manifestPath        : _rwManifestPath,
                        mode                : _rwConf.mode,
                        restartMode         : _rwConf.restartMode,
                        debounceMs          : _rwConf.debounceMs,
                        reconcileIntervalMs : _rwConf.reconcileIntervalMs,
                        httpServer          : engine.instance,
                        // the /_gina/cache/clear flush idiom — resolved lazily at
                        // rebuild time, when self.instance._cached provably exists
                        flushRenderCache    : function _rwFlushRenderCache(bundle) {
                            var _rwFlushView = new lib.RenderCache();
                            _rwFlushView.from(self.instance._cached);
                            _rwFlushView.clear(bundle);
                        }
                    });
                  } else if ( _rwConf.enabled ) {
                    // a truthy-but-not-boolean-true `enabled` (e.g. the string
                    // "true" from a hand-edited settings.json) fails the strict
                    // gate and would otherwise arm NOTHING silently — surface the
                    // likely config typo (fail-closed is intentional; a silent
                    // no-op on a plausible typo is not).
                    console.warn('[releaseWatch] server.releaseWatch.enabled is `'
                        + JSON.stringify(_rwConf.enabled) + '` (a ' + typeof _rwConf.enabled
                        + ') — expected the boolean true; the watch stays DISABLED (fail-closed)');
                  }
                }
            } catch (rwInitErr) {
                console.warn('[releaseWatch] init skipped: '+ (rwInitErr.stack || rwInitErr.message || rwInitErr));
            }

            // ── Stall watchdog — `settings.json > server.stallWatchdog` ──
            // Resolved and validated here, before any listen(): a wrong key or value on an
            // enabled block throws into this init() try, whose catch emergs and exits before
            // a port is bound (the requireHttps / #MS5 shape). The thread itself starts in
            // core/gna.js's `server.on('started')` band, once the listener is up, so module
            // loading at boot never reads as a stall; onRequest() reads the stamp below to
            // feed the in-flight ring.
            var _swConf = lib.stallWatchdog.resolveConfig(self.conf[self.appName][self.env].server.stallWatchdog);
            if ( _swConf.warning ) {
                console.warn(_swConf.warning);
            }
            self._stallWatchdogConf = _swConf;

            // ── #COMPLY9 — production transport posture (ZT2) ──────────────────
            // Outside the `local` scope a bundle resolving a cleartext scheme is
            // served exactly as configured — both engines' scheme switches default
            // to cleartext — so the posture is surfaced at boot instead of staying
            // invisible: warn by default, refuse when the operator asked for
            // enforcement, acknowledge when the operator asserted the boundary.
            //
            //   server.requireHttps  === true  → REFUSE to boot a cleartext bundle
            //       outside the local scope. The throw lands in this init() try,
            //       whose catch emergs + flushes + exits BEFORE any listen() — the
            //       same pre-listen principle as the MCP transport's fail-closed
            //       start(): the cleartext port is never reachable at all.
            //   server.allowInsecure === true  → the operator's assertion that TLS
            //       terminates upstream (mesh sidecar, ingress/LB, reverse proxy —
            //       the documented h2c topology); the warn becomes one info line.
            //       Same vocabulary and polarity as `mcp.json > server >
            //       allowInsecure`.
            //
            // Both are strict booleans resolved like `scheme` itself (bundle
            // settings win, env.json's `server` block fills — the picked-keys
            // merge above). A non-boolean throws: a truthy string on
            // `requireHttps` would leave the transport silently UNENFORCED while
            // the operator believes otherwise — the quietly-OFF class the authz
            // lints above refuse (`auth.requireAuthByDefault` precedent). The
            // scope gate is NOT-local, never is-production: custom scopes (e.g. a
            // `beta`) are neither local nor production, and a production-keyed
            // gate would silently skip them — the same reasoning as the
            // stack-trace egress gate. `conf.server.scopeIsLocal` is deliberately
            // not used (it derives from projects.json `def_scope`, not the live
            // scope). The scheme test is `!== 'https'`, fail-closed: anything the
            // engines cannot positively recognise as https is served cleartext
            // (their scheme switches `default:` to the plain server).
            var _tpRequireHttps  = serverOpt.requireHttps;
            var _tpAllowInsecure = serverOpt.allowInsecure;
            // Type lint first, scope-independent: settings.json boots every
            // scope, so the dev machine catches the typo before it ships.
            if ( typeof(_tpRequireHttps) != 'undefined' && typeof(_tpRequireHttps) != 'boolean' ) {
                throw new Error('[ SERVER ] `settings.json > server.requireHttps` must be a boolean — got '+ JSON.stringify(_tpRequireHttps) +'. A truthy string would leave the transport silently UNENFORCED, so the boot refuses instead.');
            }
            if ( typeof(_tpAllowInsecure) != 'undefined' && typeof(_tpAllowInsecure) != 'boolean' ) {
                throw new Error('[ SERVER ] `settings.json > server.allowInsecure` must be a boolean — got '+ JSON.stringify(_tpAllowInsecure) +'.');
            }
            if ( _tpRequireHttps === true && _tpAllowInsecure === true ) {
                throw new Error('[ SERVER ] `server.requireHttps` and `server.allowInsecure` are both true — they assert opposite postures (enforce https at this bundle vs TLS terminates upstream). Keep exactly one.');
            }
            if ( serverOpt.scheme !== 'https' && !self.isLocalScope() ) {
                if ( _tpRequireHttps === true ) {
                    throw new Error('[ SERVER ] `server.requireHttps` is true, but bundle `'+ self.appName +'` resolves scheme `'+ serverOpt.scheme +'` in scope `'+ self.scope +'` — the listener would serve cleartext outside the local scope, which is exactly what this knob refuses (the refusal is pre-listen: nothing binds). Switch the bundle to https (`settings.json > server.scheme: "https"` + `server.credentials`), or — if TLS terminates upstream (mesh, ingress, reverse proxy) — replace `requireHttps` with `server.allowInsecure: true`.');
                }
                if ( _tpAllowInsecure === true ) {
                    console.info('[ BUNDLE ][ server ][ init ] transport posture: scheme `'+ serverOpt.scheme +'` in scope `'+ self.scope +'` — allowInsecure asserted (TLS terminates upstream).');
                } else {
                    // proxy.json is advisory only — an https:// upstream hostname
                    // for this scope+env strongly suggests TLS terminates there,
                    // but only the explicit `allowInsecure` assertion silences
                    // the warn (a reviewer can tell an audited acknowledgment
                    // from a leftover; the #COMPLY10 `public`-marker rationale).
                    var _tpProxyNote = ( typeof(process.gina.PROXY_HOSTNAME) != 'undefined' && /^https:\/\//i.test(process.gina.PROXY_HOSTNAME) )
                        ? ' proxy.json declares `'+ process.gina.PROXY_HOSTNAME +'` for this scope+env, so TLS likely terminates there.'
                        : '';
                    console.warn('[ BUNDLE ][ server ][ init ] transport posture: bundle `'+ self.appName +'` serves plain `'+ serverOpt.scheme +'` in scope `'+ self.scope +'` — the transport at this listener is cleartext.'+ _tpProxyNote +' If TLS terminates upstream (mesh, ingress/LB, reverse proxy — the documented h2c topology), acknowledge with `server.allowInsecure: true`; to enforce https at this bundle, set `server.requireHttps: true`.');
                }
            } else if ( _tpRequireHttps === true && serverOpt.scheme === 'https' && !self.isLocalScope() ) {
                console.info('[ BUNDLE ][ server ][ init ] transport posture: server.requireHttps satisfied — scheme is https.');
            }

            self.emit('configured', false, engine.instance, engine.middleware, self.conf[self.appName][self.env]);

        } catch (err) {
            var _engineMsg = '[ BUNDLE ] [ '+ self.appName +' ] ServerEngine ' + err.stack;
            console.emerg(_engineMsg)
            // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
            try { fs.writeSync(2, _engineMsg + '\n'); } catch (_e) { /* best-effort */ }
            process.exit(1)
        }
    }
    /**
     * Returns `true` when running in dev mode (`NODE_ENV_IS_DEV=true`).
     *
     * @memberof module:gina/core/server
     * @returns {boolean}
     */
    this.isCacheless = function() {
        return (/^true$/i.test(process.env.NODE_ENV_IS_DEV)) ? true : false
    }
    /**
     * Returns `true` when the active scope is `local` (`NODE_SCOPE_IS_LOCAL=true`).
     *
     * @memberof module:gina/core/server
     * @returns {boolean}
     */
    this.isLocalScope = function() {
        return (/^true$/i.test(process.env.NODE_SCOPE_IS_LOCAL)) ? true : false;
    }
    /**
     * Returns `true` when the active scope is `production` (`NODE_SCOPE_IS_PRODUCTION=true`).
     *
     * @memberof module:gina/core/server
     * @returns {boolean}
     */
    this.isProductionScope = function() {
        return (/^true$/i.test(process.env.NODE_SCOPE_IS_PRODUCTION)) ? true : false;
    }

    /**
     * Registers a one-time listener for the `'configured'` event, then kicks
     * off `init()`. The callback receives `(err, instance, middleware, conf)`.
     *
     * @memberof module:gina/core/server
     * @param {function} callback - `function(err, instance, middleware, conf)`
     */
    this.onConfigured = function(callback) {
        self.once('configured', function(err, instance, middleware, conf) {
            callback(err, instance, middleware, conf)
        });

        init(options);
    }

    /**
     * Checks TLS certificate validity for an HTTPS endpoint.
     *
     * Replaces the `ssl-checker` npm package with a direct `https.request` +
     * `res.socket.getPeerCertificate()` call. Returns the same result shape:
     * `{ daysRemaining, valid, validFrom, validTo, validFor }`.
     *
     * @memberof module:gina/core/server
     * @param {string} endpoint - Hostname to verify (e.g. `'myapp.dev'`)
     * @param {number} [port=443] - HTTPS port
     * @returns {Promise<void>} Resolves when valid; throws if DNS/cert check fails
     */
    this.verifyCertificate = async function(endpoint, port) {
        let sslDetails = null;
        console.debug('Checking certificate validity...');
        try {
            console.debug('[ssl] endpoint: ', endpoint);
            sslDetails = await new Promise(function(resolve, reject) {
                var _port = port || 443;
                var reqOptions = {
                    host: endpoint,
                    port: _port,
                    method: 'GET',
                    path: '/_gina/health/check',
                    rejectUnauthorized: false,
                    // replaced: fs.readFileSync(credentials.ca) — credentials paths use ~/ which fs.readFileSync does not expand; _() expands $HOME via execSync('echo $HOME')
                    ca: fs.readFileSync(_(self.conf[self.appName][self.env].content.settings.server.credentials.ca, true)),
                    agent: new https.Agent({ maxCachedSessions: 0 })
                };

                var timeoutId = setTimeout(function() {
                    req.destroy();
                    reject(new Error('Timed Out'));
                }, 5000);

                var req = https.request(reqOptions, function(res) {
                    clearTimeout(timeoutId);
                    var cert = res.socket.getPeerCertificate();
                    res.socket.destroy();

                    if (!cert || !cert.valid_from || !cert.valid_to) {
                        return reject(new Error('No certificate'));
                    }

                    var validFrom = new Date(cert.valid_from).toISOString();
                    var validTo   = new Date(cert.valid_to).toISOString();
                    var now       = Date.now();
                    var expiry    = new Date(cert.valid_to).getTime();
                    var daysRemaining = Math.floor((expiry - now) / 86400000);

                    var result = {
                        daysRemaining: daysRemaining,
                        valid: res.socket.authorized || false,
                        validFrom: validFrom,
                        validTo: validTo
                    };

                    // Extract Subject Alternative Names (DNS entries)
                    if (cert.subjectaltname) {
                        result.validFor = cert.subjectaltname
                            .split(',')
                            .map(function(s) { return s.trim().replace(/^DNS:/, ''); })
                            .filter(function(s) { return s.length > 0; });
                    }

                    resolve(result);
                });

                req.on('error', function(err) {
                    clearTimeout(timeoutId);
                    reject(err);
                });

                req.end();
            });
        } catch (err) {
            if (!sslDetails) {
                throw new Error('DNS issue ? Did you check your `/etc/hosts` or your DNS configuration ?\n'+ err.stack);
            }
            throw new Error(sslDetails +'\n'+ err.stack);
        }


        const failed  = !sslDetails.valid;
        const humanView = JSON.stringify(sslDetails, null, '  ');

        // Wildcard exception - See https://github.com/dyaa/ssl-checker/issues/381
        // Date of the test: 2022-12-18T00:00:00.000Z
        // container-87546.dev.sample.app -> not valid when it should return true.
        // {
        //     "daysRemaining": 290,
        //     "valid": false,
        //     "validFrom": "2022-10-03T00:00:00.000Z",
        //     "validTo": "2023-10-03T23:59:59.000Z",
        //     "validFor": [
        //         "*.sample.app",
        //         "sample.app"
        //     ]
        // }

        const isHandleByWildcardCert = function(endpoint, hv) {
            var isAllowed = false;
            const start = new Date(hv.validFrom).format('longIsoDateTime');
            const end = new Date(hv.validTo).format('longIsoDateTime');
            const today = new Date().format('longIsoDateTime');
            const allowed = hv.validFor;

            for (let i=0, len=allowed.length; i<len; ++i ) {
                // skip if not a wildcard
                if ( ! /^[*]\./.test(allowed[i]) ) continue;

                let re = new RegExp( allowed[i].replace(/^[*]/, '')+'$' );
                if ( ! re.test(endpoint) ) continue;

                if ( today >= start && today < end) {
                    isAllowed = true;
                    break
                }
            }
            return isAllowed;
        }
        if ( failed && Array.isArray(sslDetails.validFor) && isHandleByWildcardCert(endpoint, sslDetails) ) {
            return;
        }


        if (failed) {
            if (sslDetails.daysRemaining > -1) {
                var isProxyHost = getContext('isProxyHost');
                if ( /^true$/i.test(isProxyHost) ) {
                    console.warn("Host is behind a reverse proxy, skipping server.verifyCertificate(...) ");
                    return;
                }
                var rootDomain = domainLib.getRootDomain(endpoint).value;
                hasMatchedEntry = false;
                for (let i in sslDetails.validFor) {
                    if ( new RegExp(sslDetails.validFor[i].replace(/^\*\./, '') + '$').test(rootDomain) ) {
                        hasMatchedEntry = true;
                        break;
                    }
                }
                if (!hasMatchedEntry) {
                    console.warn(`[Certificate] "${endpoint}" : Root domain not matching your certificate. If you plan to run your service behind a revese proxy, please do not forget to add "proxy.json" at the root of your project while going to production.${'\n'} ${humanView}`);
                    return;
                }
                // sslDetails.validFor
                console.emerg(`[Certificate] ${endpoint} : It is like there is a problem with your CA certificate${'\n'} ${humanView}`);
                return;
            }
            console.emerg(`[Certificate] ${endpoint} has no valid certificate: ${'\n'} ${humanView}`);
            return;
        }
    }

    /**
     * #MS5 — resolve and validate the `server.query.circuitBreaker` block ONCE at
     * engine start, for the stamp below that `controller.query()` reads (the same
     * boot-resolved-once pattern as `_cacheName` / #B238). Dormant contract: an
     * absent block, or `enabled` not strictly `true`, resolves to
     * `{ enabled: false }` and the breaker path in `query()` is never entered.
     * Structurally invalid values on an ENABLED block are a boot refusal (throw),
     * not a warn-and-disable: silently running without the protection the operator
     * asked for is exactly the fail-open shape the storage/kv boot bands refuse.
     *
     * @inner
     * @param {object} [serverConf] - Post-fold `server` block (env.json keys win, settings.json fills — see the config.js #MS5 fold)
     * @returns {object} `{ enabled: false }` or `{ enabled: true, failureThreshold, cooldownMs }`
     */
    var resolveQueryCircuitBreakerConf = function(serverConf) {
        var block = serverConf && serverConf.query && serverConf.query.circuitBreaker;
        if ( !block || block.enabled !== true ) {
            return { enabled: false };
        }
        var threshold = ( typeof(block.failureThreshold) == 'undefined' ) ? 5 : block.failureThreshold;
        if ( typeof(threshold) != 'number' || threshold !== ~~threshold || threshold < 1 ) {
            throw new Error('[SERVER][#MS5] `server.query.circuitBreaker.failureThreshold` must be an integer >= 1 — got `'+ threshold +'`');
        }
        var cooldownMs = parseTimeout( ( typeof(block.cooldown) == 'undefined' ) ? '30s' : block.cooldown );
        if ( typeof(cooldownMs) != 'number' || cooldownMs < 1 ) {
            throw new Error('[SERVER][#MS5] `server.query.circuitBreaker.cooldown` must be a positive timeout (e.g. "30s", 500) — got `'+ block.cooldown +'`');
        }
        return { enabled: true, failureThreshold: threshold, cooldownMs: cooldownMs };
    };

    /**
     * #P43 — resolve `server.query.http2SessionPool` ONCE at engine start, for the
     * stamp below that `controller.query()`'s HTTP/2 client reads. The pool is the
     * number of HTTP/2 sessions one bundle keeps per upstream authority; calls are
     * spread over them round-robin. Default 1 — the single cached session per
     * authority that every earlier release used, byte-identical behaviour. Raise it
     * when the upstream is several replicas behind a per-CONNECTION (L4) balancer
     * such as a Kubernetes Service: one session pins every call to one replica.
     * A structurally invalid value refuses the boot (the #MS5 shape): running with a
     * pool the operator did not ask for is a silent capacity change. The ceiling is
     * the HTTP/2 client's per-process session cap (`HTTP2_SESSION_MAX` = 50 in
     * controller.js, all authorities together): a larger pool would make that cap
     * evict a live session on every new connection.
     *
     * @inner
     * @param {object} [serverConf] - Post-fold `server` block (env.json keys win, settings.json fills — the config.js #MS5 fold)
     * @returns {number} Integer >= 1
     * @throws {Error} When the key is set to anything but an integer from 1 to 50
     * @example
     * resolveQueryHttp2SessionPool({ query: { http2SessionPool: 3 } }); // 3
     * resolveQueryHttp2SessionPool({});                                  // 1
     */
    var resolveQueryHttp2SessionPool = function(serverConf) {
        var raw = serverConf && serverConf.query && serverConf.query.http2SessionPool;
        if ( typeof(raw) == 'undefined' ) {
            return 1;
        }
        if ( typeof(raw) != 'number' || raw !== ~~raw || raw < 1 || raw > 50 ) {
            throw new Error('[SERVER][#P43] `server.query.http2SessionPool` must be an integer from 1 to 50 (the per-process HTTP/2 session cap) — got `'+ raw +'`');
        }
        return raw;
    };

    /**
     * #B1132 — the culture-negotiation options of a bundle: the cultures its loaded catalogs
     * offer (constrained by `settings.i18n.cultures`, #B102), its culture-cookie name
     * (`settings.i18n.cookieName`, #B99) and its default culture (`settings.region.culture`).
     * ONE derivation, two readers: `_negotiateReqCulture` (the request's own culture, after
     * routing) and the output cache's request variant (`instance._renderCacheVariant`, before
     * routing), so a cached page is keyed on the culture it was rendered with whenever the
     * request's headers decided it. Moved verbatim from `_negotiateReqCulture` (#B84). May
     * throw on a malformed config: both readers catch it.
     *
     * @inner
     * @private
     * @param {string} bundle - The bundle whose catalogs and settings decide.
     * @returns {{ availableCultures: string[], cookieName: (string|null), defaultCulture: (string|null) }}
     * @example
     * var options = resolveCultureNegotiation('demo');
     * // → { availableCultures: ['en', 'fr'], cookieName: 'gina_culture', defaultCulture: 'en_US' }
     */
    var resolveCultureNegotiation = function(bundle) {
        var _i18nBundle = bundle || null;
        var _i18nAvail  = ( _i18nBundle
            && process.gina._i18nCatalogs
            && process.gina._i18nCatalogs[_i18nBundle] )
            ? Object.keys(process.gina._i18nCatalogs[_i18nBundle])
            : [];
        // #B102 — `settings.i18n.cultures`, honoured since 0.5.22: a
        // non-empty array constrains which cultures the USER-SIGNAL
        // steps (URL prefix / cookie / Accept-Language) may match —
        // e.g. a staged rollout keeps a shipped-but-unlaunched catalog
        // out of negotiation. The bundle-default step
        // (settings.region.culture) is deliberately NOT constrained —
        // the operator's fallback needs no catalog match. `null`, `[]`
        // or a non-array keep the historical derive-from-loaded-
        // catalogs behavior.
        if ( _i18nAvail.length > 0
            && _i18nBundle
            && self.conf[_i18nBundle]
            && self.conf[_i18nBundle][self.env]
            && self.conf[_i18nBundle][self.env].content
            && self.conf[_i18nBundle][self.env].content.settings
            && self.conf[_i18nBundle][self.env].content.settings.i18n
        ) {
            var _i18nCulturesConf = self.conf[_i18nBundle][self.env].content.settings.i18n.cultures;
            if ( Array.isArray(_i18nCulturesConf) && _i18nCulturesConf.length > 0 ) {
                _i18nAvail = _i18nAvail.filter(function(c) {
                    return _i18nCulturesConf.indexOf(c) > -1;
                });
            }
        }
        // #I18N — bundle-level default culture: settings.region.culture
        // (full underscore culture, e.g. `xx_XX`, resolved at bundle:add).
        // Ranks below URL/cookie/Accept-Language (which need loaded catalogs
        // to match) and above the GINA_CULTURE env fallback (negotiateCulture
        // step 5). Format-guarded so an unresolved `${culture}` placeholder
        // never leaks through as the culture.
        var _i18nDefault = null;
        if ( _i18nBundle
            && self.conf[_i18nBundle]
            && self.conf[_i18nBundle][self.env]
            && self.conf[_i18nBundle][self.env].content
            && self.conf[_i18nBundle][self.env].content.settings
            && self.conf[_i18nBundle][self.env].content.settings.region
            && typeof(self.conf[_i18nBundle][self.env].content.settings.region.culture) == 'string'
            && /^[a-z]{2,3}([_-][A-Za-z]{2,4})?$/.test(self.conf[_i18nBundle][self.env].content.settings.region.culture)
        ) {
            _i18nDefault = self.conf[_i18nBundle][self.env].content.settings.region.culture;
        }
        // #B99 — `settings.i18n.cookieName`, honoured since 0.5.16: a
        // bundle may rename the locale-persistence cookie; an explicit
        // `null` disables cookie-based negotiation (negotiateCulture
        // skips its cookie step on a falsy name). Absent, empty or
        // non-string values keep the historical `gina_culture` default.
        var _i18nCookieName = 'gina_culture';
        if ( _i18nBundle
            && self.conf[_i18nBundle]
            && self.conf[_i18nBundle][self.env]
            && self.conf[_i18nBundle][self.env].content
            && self.conf[_i18nBundle][self.env].content.settings
            && self.conf[_i18nBundle][self.env].content.settings.i18n
        ) {
            var _i18nCookieConf = self.conf[_i18nBundle][self.env].content.settings.i18n.cookieName;
            if ( _i18nCookieConf === null ) {
                _i18nCookieName = null;
            } else if ( typeof(_i18nCookieConf) == 'string' && _i18nCookieConf.length > 0 ) {
                _i18nCookieName = _i18nCookieConf;
            }
        }
        return {
            availableCultures : _i18nAvail,
            cookieName        : _i18nCookieName,
            defaultCulture    : _i18nDefault
        };
    };

    /**
     * Attaches the server engine instance, injects helper references
     * (`throwError`, `getAssets`, `completeHeaders`) onto it, and returns
     * `onRequest()` to begin serving HTTP traffic.
     *
     * @memberof module:gina/core/server
     * @param {object} instance - Server engine instance (Express app or Isaac server)
     * @returns {*} Return value of `onRequest()`
     */
    this.start = function(instance) {
        if (instance) {
            self.instance       = instance;
            //Router configuration.
            var router = local.router;

            instance.throwError         = throwError;
            instance.getAssets          = getAssets;
            instance.completeHeaders    = completeHeaders;

            // If you change here, you will also have to refrect changes in the form-validator
            if ( typeof(instance._cached) == 'undefined' ) {
                instance._cached = new Map();
                // Tag with LRU cap so all Cache instances pointing at this Map share the same limit.
                // Reads server.cache.maxEntries from env.json; defaults to 1000. A value of 0 or less is
                // ignored and the default applies: the cap cannot be turned off (#B787).
                var _cacheConf = self.conf[self.appName][self.env].server.cache;
                instance._cached._maxEntries = ( _cacheConf.maxEntries > 0 ) ? ~~(_cacheConf.maxEntries) : 1000;
            }
            // #B785 — the writer's cache root (`server.cache.path`), read by isaac's fs
            // read-back. Guarded on the property it stamps: the guard used to test a
            // misspelt key, so the stamp ran on every call and nothing read it. The
            // validator's copy of this block (form-validator.js `queryFromBackend`) still
            // tests the misspelt key, which only re-stamps the same value (#B790).
            if ( typeof(instance._cachePath) == 'undefined' ) {
                instance._cachePath = self.conf[self.appName][self.env].server.cache.path;
            }
            if ( typeof(instance._cacheIsEnabled) == 'undefined' ) {
                instance._cacheIsEnabled = self.conf[self.appName][self.env].server.cache.enable;
            }
            // #B238 — the Cache-Status identifier, resolved ONCE from the post-fold
            // server.cache (`name` when valid, else `gina-cache`) and stamped on the
            // engine instance both engines read (isaac: `server._cacheName`; the
            // engine-agnostic hit/miss mints: `self.instance._cacheName`). One
            // resolution, three readers — the identifier cannot disagree across
            // engines or hit/miss outcomes. Unconditional beside the sibling
            // scalars above, so the mint sites read it unguarded (same trust as
            // `_cacheIsEnabled`).
            if ( typeof(instance._cacheName) == 'undefined' ) {
                instance._cacheName = lib.RenderCache.resolveCacheName(self.conf[self.appName][self.env].server.cache);
            }
            // #B1132 — the output cache's request variant (lib/render-cache variantFor), ONE
            // function both engines call: isaac before its pre-routing read (core/server.isaac.js),
            // a slot-less engine (Express) in handle() before the shared read. The culture
            // options are resolveCultureNegotiation's and the negotiator is the request
            // negotiation's own; the bundle's scheme is the slot-less host's last fallback.
            if ( typeof(instance._renderCacheVariant) == 'undefined' ) {
                instance._renderCacheVariant = function(req, bundle) {
                    var _vBundle = bundle || self.appName, _vOptions = null, _vScheme = null;
                    try { _vOptions = resolveCultureNegotiation(_vBundle); } catch (_vErr) { _vOptions = null; }
                    try { _vScheme = self.conf[_vBundle][self.env].server.scheme; } catch (_vErr) { _vScheme = null; }
                    return lib.RenderCache.variantFor(req, { negotiate: lib.i18n.negotiateCulture, i18n: _vOptions, scheme: _vScheme });
                };
            }
            // #B1104 — THIS request's Access-Control-Allow-Origin for isaac's pre-routing
            // render-cache hit, which runs no completeHeaders(): the same rule (allowOriginFor),
            // set under each configured `access-control-allow-origin` name, as completeHeaders()
            // sets it. The hit never replays a stored value (lib/render-cache RECOMPUTED_HEADERS).
            // A rule that throws (a malformed origin or host) sets none.
            if ( typeof(instance._renderCacheAllowOrigin) == 'undefined' ) {
                instance._renderCacheAllowOrigin = function(req, res) {
                    var _aoHeaders = self.conf[self.appName][self.env].server.response.header;
                    if ( !_aoHeaders || typeof(_aoHeaders) != 'object' || Object.keys(_aoHeaders).length == 0 || res.headersSent ) {
                        return;
                    }
                    var _ao = null;
                    try { _ao = allowOriginFor(req); } catch (_aoErr) { _ao = null; }
                    if ( !_ao ) {
                        return;
                    }
                    for (var _aoName in _aoHeaders) {
                        if ( /access\-control\-allow\-origin/i.test(_aoName) ) {
                            try {
                                res.setHeader(_aoName, _ao);
                            } catch (headerError) {
                                console.error(headerError)
                            }
                        }
                    }
                };
            }

            // #P48 — the routing table's per-variant tokens (built with the maps in
            // init, before the engine), stamped where the controller reads them to
            // render `data-gina-routing-v` on gina's own script tag. Absent maps
            // leave it unset: the page then fetches the table unversioned.
            if ( typeof(instance._routingVersion) == 'undefined' && self._clientRoutingAssets ) {
                instance._routingVersion = {
                    full     : self._clientRoutingAssets.fullVersion,
                    stripped : self._clientRoutingAssets.strippedVersion
                };
            }

            // #MS5 — per-authority query circuit-breaker policy, resolved ONCE
            // from the post-fold `server.query.circuitBreaker` and stamped where
            // `controller.query()` reads it (mirrors the `_cache*` scalars above;
            // breaker STATE lives separately on `instance._queryCircuitBreakers`,
            // minted lazily by the controller).
            if ( typeof(instance._queryCircuitBreaker) == 'undefined' ) {
                instance._queryCircuitBreaker = resolveQueryCircuitBreakerConf(self.conf[self.appName][self.env].server);
            }

            // #P43 — HTTP/2 client session pool size per upstream authority, resolved
            // ONCE from the post-fold `server.query.http2SessionPool` (default 1) and
            // stamped where the HTTP/2 client reads it; the per-authority round-robin
            // cursor (`_h2PoolCursor`) is minted lazily by the controller.
            if ( typeof(instance._h2SessionPool) == 'undefined' ) {
                instance._h2SessionPool = resolveQueryHttp2SessionPool(self.conf[self.appName][self.env].server);
            }

            // #MS6 — identified-caller quota policy, resolved ONCE from the
            // post-fold `server.rateLimit` and stamped where the router reads it
            // (the same instance-scalars family as the breaker above: survives
            // dev-mode hot reloads, dies on restart). The resolver is fail-closed
            // on an enabled block (a bad value refuses the boot) and verifies the
            // named kv namespace is DECLARED — the kv boot band installed the
            // namespaces before the first request, upstream of this engine start
            // (gna.js, at the top of the 'complete' handler: #B1165 moved it there
            // from the started band, where it ran too late and this resolve refused
            // every boot).
            if ( typeof(instance._rateLimit) == 'undefined' ) {
                var _rlContent = self.conf[self.appName][self.env].content;
                instance._rateLimit = lib.rateLimit.resolveConf(self.conf[self.appName][self.env].server, {
                    kv         : lib.kv,
                    kvSettings : _rlContent && _rlContent.settings && _rlContent.settings.kv,
                    connectors : _rlContent && _rlContent.connectors,
                    routing    : _rlContent && _rlContent.routing,
                    warn       : function(rlWarnMsg) { console.warn('[rate-limit] ' + rlWarnMsg); }
                });
            }

            // #FIN6 — Idempotency-Key dedup policy, resolved ONCE from the
            // post-fold `server.idempotency` and stamped where the router reads
            // it (the same instance-scalars family as the rate-limit stamp
            // above). Fail-closed on an enabled block; verifies the named kv
            // namespace is DECLARED.
            if ( typeof(instance._idempotency) == 'undefined' ) {
                var _idemContent = self.conf[self.appName][self.env].content;
                instance._idempotency = lib.idempotency.resolveConf(self.conf[self.appName][self.env].server, {
                    kv         : lib.kv,
                    kvSettings : _idemContent && _idemContent.settings && _idemContent.settings.kv,
                    connectors : _idemContent && _idemContent.connectors,
                    routing    : _idemContent && _idemContent.routing,
                    warn       : function(idemWarnMsg) { console.warn('[idempotency] ' + idemWarnMsg); }
                });
            }

            // #B115 — publish the engine so the form-validator's server-side `query`
            // rule can hand its hand-built controller the LIVE instance (one engine
            // per process). Without this, queryFromBackend mints a second `_cached`
            // Map on the bundle's config dict, and controller.query()'s
            // cache.from(serverInstance._cached) leaves the process-wide lib/cache
            // pointer on that wrong Map after every validator query.
            if (!process.gina) { process.gina = {}; }
            process.gina._serverInstance = instance;

            router.setServerInstance(instance);
        }

        return onRequest()
    }

    /**
     * Returns `true` if the bundle has a templates directory defined in its
     * env config (result cached per bundle for the lifetime of the server).
     *
     * @inner
     * @private
     * @param {string} bundle - Bundle name
     * @returns {boolean}
     */
    var hasViews = function(bundle) {
        // memo first: the Config is resolved only to fill the memo, once per bundle
        // (it was constructed before the check, on every call — phase-2 per-request
        // trims, slice E)
        if (typeof(local.hasViews[bundle]) != 'undefined') {
            return local.hasViews[bundle];
        }
        var conf        = new Config().getInstance(bundle)
            , _hasViews = ( typeof(conf.envConf[bundle][self.env].content['templates']) != 'undefined' ) ? true : false
        ;
        local.hasViews[bundle] = _hasViews;

        return _hasViews
    }


    /**
     * Confines a resolved static-asset filename to its intended base directory,
     * rejecting path-traversal escapes (`../`, and their `%2e%2e` / `%2F` encoded
     * variants once decoded) that would otherwise canonicalise to a sibling under
     * the shared root. Both paths are normalised with `path.resolve`, then a
     * separator-aware containment check is applied so a base of `/srv/app/lib`
     * cannot be bypassed by a sibling such as `/srv/app/lib-secrets`. Callers must
     * settle percent-decoding on `filename` BEFORE calling — both static resolvers
     * `safeDecodeURIComponent()` first, so `%2e%2e` / `%2F` are already `..` / `/`
     * here. Purely lexical (no symlink following) — matches the existing
     * CVE-2023-25345 boundary-check idiom in `controller.render-swig.js`.
     *
     * @inner
     * @private
     * @param {string} filename - The concatenated candidate filesystem path (decoded)
     * @param {string} base     - The intended base directory (mapping target or publicPath)
     * @returns {string|null} The canonical in-base path, or `null` when it escapes `base`
     * @example
     * confineToBase('/srv/app/js/lib/../../../config/secret.json', '/srv/app/js/lib'); // → null
     * confineToBase('/srv/app/js/lib/app.js', '/srv/app/js/lib');                      // → '/srv/app/js/lib/app.js'
     */
    var confineToBase = function(filename, base) {
        if ( typeof(filename) != 'string' || typeof(base) != 'string' || base.length === 0 ) {
            return null;
        }
        var _resolvedBase = path.resolve(base);
        var _resolvedFile = path.resolve(filename);
        // separator-aware containment: identical to base, or a proper child of it
        if ( _resolvedFile === _resolvedBase || _resolvedFile.indexOf(_resolvedBase + path.sep) === 0 ) {
            return _resolvedFile;
        }
        return null;
    }

    /**
     * Resolves a request URL to an absolute asset filename by consulting
     * `publicResources`, `staticResources`, reverse-routing aliases, and
     * the bundle's `content.statics` map. Returns `'404.html'` when not found.
     *
     * @inner
     * @private
     * @param {object} bundleConf - Bundle/env configuration slice
     * @param {string} url - Decoded request URL
     * @returns {string} Absolute filename path, or `'404.html'`
     */
    var getAssetFilenameFromUrl = function(bundleConf, url) {

        var staticsArr  = bundleConf.publicResources;
        // #B30: reachable with an attacker-controlled URL (the HTTP/2 static path
        // passes request-derived `pathname` here — server.js ~2500), so a malformed
        // % escape would otherwise throw URIError, uncaught, and crash the bundle.
        // was: url = decodeURIComponent( url );
        url = safeDecodeURIComponent( url );
        var staticProps = {
            firstLevel  : '/'+ url.split(/\//g)[1] + '/',
            isFile      :  /^\/[A-Za-z0-9_-]+\.(.*)$/.test(url)
        };
        var notFound = '404.html'

        var filename        = null
            , path          = null
            , altConf       = ( typeof(staticProps.firstLevel) != 'undefined' && typeof(self.conf.reverseRouting) != 'undefined' ) ? self.conf.reverseRouting[staticProps.firstLevel] : false
            , backedupPath  = null
            , _base         = null // #B64 — intended base dir to confine `filename` against
        ;
        if (
            staticProps.isFile && staticsArr.indexOf(url) > -1
            || staticsArr.indexOf(staticProps.firstLevel) > -1
            || typeof(altConf) != 'undefined' && altConf
        ) {

            // by default
            path = url.replace(url.substring(url.lastIndexOf('/')+1), '');
            if ( typeof(altConf) != 'undefined' && altConf ) {
                bundleConf = self.conf[altConf.split(/\@/)[1]][bundleConf.env];
                backedupPath = path;
                path = path.replace(staticProps.firstLevel, '/');
            }


            // catch `statics.json` defined paths || bundleConf.staticResources.indexOf(url.replace(url.substring(url.lastIndexOf('/')+1), '')) > -1
            if (  bundleConf.staticResources.indexOf(path) > -1 || bundleConf.staticResources.indexOf(staticProps.firstLevel) > -1 ) {
                if ( typeof(altConf) != 'undefined' && altConf && backedupPath ) {
                    filename = (bundleConf.staticResources.indexOf(path) > -1) ? bundleConf.content.statics[path] + url.replace(backedupPath, '/') : bundleConf.content.statics[staticProps.firstLevel] + url.replace(staticProps.firstLevel, '/');
                } else {
                    filename = (bundleConf.staticResources.indexOf(path) > -1) ? bundleConf.content.statics[path] + url.replace(path, '/') : bundleConf.content.statics[staticProps.firstLevel] + url.replace(staticProps.firstLevel, '/');
                }
                // #B64 path-traversal guard — the mapped filename above is
                // `<mapping target> + <url remainder>` by raw concatenation, so a
                // decoded `../` in the remainder escapes the target dir. Capture the
                // matched mapping target as the base to confine against (below).
                _base = (bundleConf.staticResources.indexOf(path) > -1) ? bundleConf.content.statics[path] : bundleConf.content.statics[staticProps.firstLevel];
            } else {
                filename = ( bundleConf.staticResources.indexOf(url) > -1 ) ? bundleConf.content.statics[url] : bundleConf.publicPath + url;
                // #B64 path-traversal guard — exact-match mapping target, else the
                // bundle `publicPath` (for the `publicPath + url` fallback).
                _base    = ( bundleConf.staticResources.indexOf(url) > -1 ) ? bundleConf.content.statics[url] : bundleConf.publicPath;
            }


            // #B64 — reject any path that canonicalises outside its base dir
            // (traversal). Returns notFound (`404.html`) — identical to a missing
            // file, no distinct signal. Guards every caller (HTTP/2 push, asset
            // catalog) at this single resolver chokepoint.
            if ( confineToBase(filename, _base) === null )
                return notFound;

            if ( !fs.existsSync(filename) )
                return notFound;

            return filename

        } else {
            return notFound
        }
    }

    /**
     * Synchronously fetches the body of a URL via HTTP GET using `httpclient`.
     *
     * @inner
     * @private
     * @param {string} url - Fully-qualified URL to fetch
     * @param {string} [encoding] - Character encoding for decoding the body
     * @returns {string} Decoded response body
     */
    var readFromUrl = function(url, encoding) {
        return new (require('httpclient').HttpClient)({
            method: 'GET',
              url: url
            }).finish().body.read().decodeToString();
    }

    /**
     * #B766 — whether a stylesheet `<link>` or a `<script src>` written in a
     * layout may be preloaded through the `link` header (`as=style` /
     * `as=script`). A preload the browser cannot match to the tag's own request
     * costs a second download, so the tag is left out when it carries
     * `integrity` or `crossorigin` (the preload would carry neither), is a
     * module or `nomodule` script, or is a stylesheet not applied to the screen
     * (a `media` other than `all` / `screen`, an `alternate` one). The tests
     * read the tag's own text: up to its first `>` outside a quoted attribute
     * value, since a value may hold one (`media="(width > 600px)"`).
     *
     * One more condition, a guard for a caller that passes more than one tag:
     * until #B768, getAssets()' layout scan matched up to the end of a source
     * line and kept the LAST `src` / `href` it found there, so when several tags
     * shared a line the URL could be another tag's; it now passes one start tag.
     * The tag only qualifies when nothing after its `>` carries a `src`, `href`
     * or `srcset`.
     *
     * @inner
     * @private
     * @param {string} match - One match of getAssets()' layout scan
     * @param {string|null} rel - The `rel` value of a `<link>`, `null` for a `<script>`
     * @returns {boolean}
     *
     * @example
     * isPreloadableLayoutTag('<link rel="stylesheet" href="/css/app.css">', 'stylesheet');                // true
     * isPreloadableLayoutTag('<link rel="stylesheet" href="/css/print.css" media="print">', 'stylesheet'); // false
     */
    var isPreloadableLayoutTag = function(match, rel) {
        var tagEnd = match.match(/^<[^>"']*(?:(?:"[^"]*"|'[^']*')[^>"']*)*>/);
        if ( !tagEnd ) {
            return false;
        }
        var tag = tagEnd[0];
        if ( /(src|href|srcset)\=/.test(match.substring(tag.length)) ) {
            return false;
        }
        if ( /\s(integrity|crossorigin|nomodule)(\s|=|>|\/)/i.test(tag) || /\stype\s*=\s*["']?module\b/i.test(tag) ) {
            return false;
        }
        if ( rel && /\balternate\b/i.test(rel) ) {
            return false;
        }
        var media = tag.match(/\smedia\s*=\s*["']([^"']*)["']/i);
        if ( media && !/^\s*(all|screen)\s*$/i.test(media[1]) ) {
            return false;
        }
        return true;
    };

    /**
     * Parses a rendered layout string for `<link>`, `<script>`, `<source>`,
     * and `<img>` tags, resolves each asset URL to an absolute file path, and
     * returns a structured assets map used by the rendering pipeline.
     * When `swig` and `data` are provided the function was called from a
     * controller action (in-request asset resolution).
     *
     * @inner
     * @private
     * @param {object} bundleConf - Bundle/env configuration slice
     * @param {string} layoutStr - Rendered HTML layout string to scan for asset tags
     * @param {object} [swig] - Swig instance when called from the controller
     * @param {object} [data] - Template data when called from the controller; its
     *   `page.environment.webroot` (the public webroot) is stripped, like
     *   `bundleConf.server.webroot`, from a URL before it is resolved (#B769)
     * @returns {object} Assets map keyed by URL
     */
    var getAssets = function (bundleConf, layoutStr, swig, data) {

        // layout search for <link|source|script|img>; this is an asset-tag scan over the bundle's own
        // layout template, not an HTML sanitizer.
        // #B768 — one match per TAG. Each alternative used to run to the end of its source line,
        // and the URL loop below kept the last `src` / `href` it met, so tags sharing a line were
        // read as one: `<img><script>` preloaded the script `as=image`, a <picture>'s <img> was
        // swallowed by its <source>, a minified layout got no hint. A start tag now ends at its
        // first `>` outside a quoted attribute value (isPreloadableLayoutTag's rule); a <script>
        // element is consumed whole and only its start tag kept, so the text of an inline script
        // is never read as markup; `</picture>` is kept as the marker that ends the srcset a
        // picture's <source> tags collected. Which tags count is unchanged (filtered below): a
        // <link> whose rel starts with stylesheet, icon or manifest or ends in -icon, a <source>
        // whose type is an image type, every <script> and <img>.
        var layoutAssets        = []
            , layoutTagRe       = /(<script\b(?:[^>"']|"[^"]*"|'[^']*')*>)[\s\S]*?<\/script\s*>|<(?:link|source|img)\b(?:[^>"']|"[^"]*"|'[^']*')*>|<\/picture\s*>/g
            , layoutTag         = null
        ;
        while ( (layoutTag = layoutTagRe.exec(layoutStr)) !== null ) {
            layoutAssets.push( layoutTag[1] || layoutTag[0] );
        }

        /**
         * #B769 — the path to hand getAssetFilenameFromUrl() for a URL written in the layout
         * or in a stylesheet's url(). The resolver takes a path WITHOUT the webroot
         * (handleStatics strips it from a request first), while a layout writes its URLs with
         * it: `{{ page.environment.webroot }}img/x.png` reaches this scan as `/web/img/x.png`,
         * or as `/proxy/web/img/x.png` behind a path-prefixing proxy, and resolved to
         * '404.html', so the asset got no hint. Strips the public webroot, else the bundle's
         * own, once, when the URL starts with it, ending `/` included (`/webx/` is never
         * stripped by `/web/`). The entry keeps the URL as written.
         *
         * @inner
         * @private
         * @param {string} u - An asset URL as written
         * @returns {string} The URL without its webroot, or `u` unchanged
         *
         * @example
         * // server.webroot '/web/', no proxy prefix
         * withoutWebroot('/web/img/x.png');  // '/img/x.png'
         * withoutWebroot('/webx/img/x.png'); // '/webx/img/x.png'
         */
        var withoutWebroot = function (u) {
            var roots = [
                ( data && data.page && data.page.environment ) ? data.page.environment.webroot : null,
                bundleConf.server.webroot
            ];
            for (var r = 0; r < roots.length; ++r) {
                if ( typeof(roots[r]) != 'string' || roots[r].length < 2 ) {
                    continue;
                }
                var root = roots[r].replace(/\/*$/, '/');
                if ( u.indexOf(root) === 0 ) {
                    return '/' + u.substring(root.length);
                }
            }
            return u;
        };

        var assets      = {}
            , cssFiles  = []
            , aCount    = 0
            , i         = 0
            , len       = 0
            , domain    = null
            , key       = null // [ code ] url
            , ext       = null
            , url       = null
            , filename  = null
        ;

        // user's defineds assets
        var layoutClasses     = [];

        // layout assets
        i   = 0;
        len = layoutAssets.length;
        var type                    = null
            , isAvailable           = null
            , tag                   = null
            , properties            = null
            , p                     = 0
            , pArr                  = []
            , sourceTagSrcSetStr    = ''
        ;
        for (; i < len; ++i) {

            // #B768 — a picture ends here: the srcset its <source> tags collected no longer
            // waits for an <img>
            if ( /^<\/picture/.test(layoutAssets[i]) ) {
                sourceTagSrcSetStr = '';
                continue;
            }

            if (
                !/(\<img|\<link|\<source|\<script)/g.test(layoutAssets[i])
                // ||
                // not able to handle srcset case for now
                /**
                /\<img/.test(layoutAssets[i])
                    &&  /srcset/.test(layoutAssets[i])*/
            ) {
                continue;
            }

            // #B768 — the tag's kind, from its own name: the kind tests used to run on the whole
            // match, so with several tags in it the last test that matched won
            let tagName = layoutAssets[i].match(/^<([a-z]+)/)[1];
            // only the tags the former alternatives took
            if (
                tagName == 'link' && !/rel\=\"(stylesheet|icon|manifest|[^"]*\-icon)/.test(layoutAssets[i])
                || tagName == 'source' && !/type\=\"image/.test(layoutAssets[i])
            ) {
                continue;
            }
            // #B775 — nothing carried over from the previous tag: `url` and `ext` were kept, so a
            // tag with no src / href reused the previous URL (the first such tag threw, and the
            // page answered 500) and a missing asset showed the previous asset's extension
            url = null;
            ext = null;

            // https://developer.mozilla.org/en-US/docs/Web/HTML/Attributes/rel/preload
            let asType = null;

            if ( tagName == 'img' ) {
                type    = 'image';
                tag     = 'img';
                asType  = type;
            }



            if ( tagName == 'link' ) {
                // if ( /rel\=\"stylesheet/.test(layoutAssets[i]) ) {
                //     type    = 'stylesheet';
                // } else if ( /rel\=\"(icon|(.*)\-icon)/.test(layoutAssets[i]) ) {
                //     type    = 'image';
                // } else {
                //     type = 'file';
                // }
                type = layoutAssets[i].match(/rel=\"[-a-z 0-9]+\"/)[0] || null;
                if (type) {
                    type = type.replace(/^rel\=\"|"$/g, '');
                }


                // #B766 — this switch used to test `type`, the rel STRING, against the
                // BOOLEAN results of its case tests, so no case ever matched and a
                // layout stylesheet never got an `as`
                switch (true) {
                    case /stylesheet/.test(type):
                        asType  = 'style';
                        break;

                    case /javascript/.test(type):
                        asType  = 'script';
                        break;

                    default:
                        asType  = null;
                        if ( /icon/.test(type) ) {
                            asType  = 'image';
                            // ignoring all (fav)icons type: rel="*icon*" case
                            continue;
                        }
                        if ( /font/.test(type) ) {
                            asType  = 'font';
                        }
                        // if ( /manifest/.test(type) ) {
                        //     asType  = 'webmanifest';
                        // }
                        break;
                }
                // #B766 — no preload the browser could not match to the tag
                if ( ( asType == 'style' || asType == 'script' ) && !isPreloadableLayoutTag(layoutAssets[i], type) ) {
                    asType  = null;
                }

                tag     = 'link';
            }

            if ( tagName == 'source' ) {
                if ( /type\=\"image/.test(layoutAssets[i]) ) {
                    type    = 'image';
                }

                tag     = 'source';
            }

            if ( tagName == 'script' ) {
                type    = 'javascript';
                tag     = 'script';
                // Skip inline scripts (no src attribute) — not external assets
                if ( !/\ssrc\s*=/.test(layoutAssets[i]) ) {
                    continue;
                }
                // #B766 — a layout script is preloaded too (it never got an `as`)
                if ( isPreloadableLayoutTag(layoutAssets[i], null) ) {
                    asType  = 'script';
                }
            }

            domain  = null;
            let isEncodedContent = false;
            // repsonsive images
            // https://html.spec.whatwg.org/multipage/semantics.html#attr-link-imagesrcset
            let srcset  = null;
            // https://html.spec.whatwg.org/multipage/semantics.html#attr-link-imagesizes
            let sizes   = null;
            let urlArr  = null;
            try {
                urlArr  = layoutAssets[i].match(/(src|href|srcset)\=(\".*?\"|\'.*?\')/g);
                for (let u=0, uLen=urlArr.length; u<uLen; u++) {
                    if ( /data\:/.test(urlArr[u]) ) {
                        isEncodedContent = true;
                        break;
                    }
                    if ( /^srcset\=/.test(urlArr[u]) ) {
                        srcset = urlArr[u]
                                    .replace(/((src|href|srcset)\=\"|(src|href|srcset)\=\')/g, '')
                                    .replace(/\"/g, '');
                        if ( /source/i.test(tag) ) {
                            sourceTagSrcSetStr += srcset + ','
                        }
                    }
                    if ( /^(src|href)\=/.test(urlArr[u]) ) {
                        url = urlArr[u]
                                    .replace(/((src|href|srcset)\=\"|(src|href|srcset)\=\')/g, '')
                                    .replace(/\"/g, '');
                    }
                }
                if ( isEncodedContent ) { // ignoring "data:..."
                    continue
                }
                // url = urlArr[0];
            } catch (err) {
                console.warn('Problem with this asset ('+ i +'/'+ len +'): '+ layoutAssets[i].substring(0, 80) +'...');
                continue;
            }

            if ( /source/i.test(tag) ) {
                continue;
            }

            // #B775 — a tag with no `src` / `href` (an <img> with only a srcset) names no file
            // to preload; first in a layout, it threw at the quote strip below
            if ( !url ) {
                continue;
            }


            // if ( /data\:/.test(url) ) { // ignoring "data:..."
            //     continue
            // }
            //url = url.replace(/((src|href)\=\"|(src|href)\=\'|\"|\')/g, '');
            // url = url
            //         .replace(/((src|href|srcset)\=\"|(src|href|srcset)\=\')/g, '')
            //         .replace(/\"/g, '')
            // ;
            // Drop the `^` anchor so the
            // decorative-quote strip is also skipped when `{{ }}` is embedded
            // mid-string (e.g. `css/main.css?cache={{ ''|formatDate('HH:MM:ss') }}`).
            // Without this, inner Swig string-literal quotes get stripped, the
            // expression becomes `{{ |formatDate(HH:MM:ss) }}`, and the cached
            // layout's runtime Swig pass throws "Unexpected colon on line N".
            // Reproduces in v0.3.9-alpha.2 (last touched 2026-04-26).
            if ( !/\{\{/.test(url) ) {
                url = url.replace(/(\"|\')/g, '');
            }
            if (swig && /^\{\{/.test(url) ) {
                url = swig.compile(url, swig.getOptions())(data);
            }

            if (!/(\:\/\/|^\/\/)/.test(url) ) {
                filename = getAssetFilenameFromUrl(bundleConf, withoutWebroot(url));
            } else {
                domain      = url.match(/^.*:\/\/[a-z0-9._-]+\/?/);
                //url         = ( new RegExp('/'+ bundleConf.host +'/' ).test(domain) ) ? url.replace(domain, '/') : url;

                if ( ! new RegExp('/'+ bundleConf.host +'/' ).test(domain) ) {
                    continue;
                }

                url         = url.replace(domain, '/');
                filename    = url
            }
            //key =  (( /404/.test(filename) ) ? '[404]' : '[200]') +' '+ url;
            key         = url;
            // #B777 — a miss is the resolver's own '404.html'; `/404/` anywhere in the path also
            // took a bundle under a directory holding `404`, or a file like `error-404.png`, for one
            isAvailable =  ( filename == '404.html' ) ? false : true;
            if ( isAvailable ) {
                try {
                    ext         = url.substring(url.lastIndexOf('.')).match(/(\.[A-Za-z0-9]+)/)[0];
                } catch(err) {

                    console.warn('No extension found for `'+ filename +'`\n'+ err.stack );
                    ext = null
                }
            }


            assets[key] = {
                type        : type,
                as          : asType,
                url         : url,
                ext         : ext,
                mime        : (!ext) ? 'NA' : (bundleConf.server.coreConfiguration.mime[ext.substring(1)] || 'NA'),
                filename    : ( filename == '404.html' ) ? 'not found' : filename,
                isAvailable : isAvailable
            };

            //sourceTagSrcSetStr — #B768: for the picture's <img> only, never another asset
            if ( sourceTagSrcSetStr.length > 0 && tagName == 'img' ) {
                assets[key]['imagesrcset'] = sourceTagSrcSetStr.substring(0, sourceTagSrcSetStr.length-1);
                // reset
                sourceTagSrcSetStr = '';
            }

            if (srcset) {
                if ( typeof(assets[key]['imagesrcset']) != 'undefined' ) {
                    assets[key]['imagesrcset'] += ', '+ srcset;
                } else {
                    assets[key]['imagesrcset'] = srcset;
                }

            }

            if (sizes) {
                if ( typeof(assets[key]['imagesizes']) != 'undefined' ) {
                    assets[key]['imagesizes'] += ', '+ sizes;
                } else {
                    assets[key]['imagesizes'] = sizes;
                }
            }

            if (domain) {
                assets[key].domain = domain;
            }

            if ( type == 'stylesheet' && !/not found/.test(assets[key].filename) ) {
                cssFiles.push(assets[key].filename)
            }

            properties = layoutAssets[i].replace( new RegExp('(\<'+ tag +'\\s+|\>|\/\>|\<\/'+ tag +'\>)', 'g'), '').replace(/[A-Za-z]+\s+/, '$&="true" ').split(/\"\s+/g);
            p = 0;

            for (; p < properties.length; ++p ) {

                pArr = properties[p].split(/\=/g);
                if ( /(src|href)/.test(pArr[0]) )
                    continue;

                assets[key][pArr[0]] = (pArr[1]) ? pArr[1].replace(/\"/g, '') : pArr[1];
            }
            //++aCount
        }

        // getting layout css classes in order to retrieve active css assets from <asset>.css
        var classesArr = layoutStr.match(/class=\"([A-Za-z0-9_-\s+]+)\"?/g);

        if ( classesArr ) {
            var cCount      = 0
                , cArr      = null
                , cArrI     = null
                , cArrLen   = null
            ;
            i = 0;
            len = classesArr.length;
            for (; i < len; ++i) {
                classesArr[i] = classesArr[i].replace(/(\"|class\=)/g, '').trim();

                if ( /\s+/g.test(classesArr[i]) ) {
                    cArrI   = 0;
                    cArr    = classesArr[i].replace(/\s+/g, ',').split(/\,/g);
                    //cArr    = classesArr[i].split(/\s+/g);
                    cArrLen = cArr.length;

                    for (; cArrI < cArrLen; ++cArrI) {

                        if ( layoutClasses.indexOf( cArr[cArrI] ) < 0) {
                            layoutClasses[cCount] = cArr[cArrI];

                            ++cCount
                        }
                    }
                    continue;
                }

                if ( layoutClasses.indexOf( classesArr[i] ) < 0) {
                    layoutClasses[cCount] = classesArr[i];
                    ++cCount
                }
            }
            assets._classes = {
                total: layoutClasses.length,
                list: layoutClasses.join(', ')
            };

            // parsing css files
            i = 0, len = cssFiles.length;
            var cssContent      = null
                , hasUrls       = null
                , definition    = null
                , defName       = null
                , d             = null
                , dLen          = null
                , cssMatched    = null
            ;
            var cssArr = null, classNames = null, assetsInClassFound = {};
            for (; i < len; ++i) {
                //if ( /^(http|https)\:/.test(cssFiles[i]) ) {
                //    cssContent = readFromUrl(cssFiles[i], bundleConf.encoding);
                //} else {
                    cssContent = fs.readFileSync(cssFiles[i], bundleConf.encoding).toString();
                //}

                hasUrls = ( /(url\(|url\s+\()/.test(cssContent) ) ? true : false;
                if (!hasUrls) continue;

                cssArr = cssContent.split(/}/g);
                for (let c = 0; c < cssArr.length; ++c) {

                    if ( /(\@media|\@font-face)/.test(cssArr[c]) ) { // one day maybe !
                        continue
                    }

                    if ( /(url\(|url\s+\()/.test(cssArr[c]) && !/data\:|\@font-face/.test(cssArr[c]) ) {

                        // #B774 — a `url()` this pattern cannot read (an SVG reference such as
                        // `url(#grad)`), or one naming a fragment, is not a file: skip the block. The
                        // unguarded `[0]` threw, and render-swig answered 500 for the page.
                        let urlMatched = cssArr[c].match(/((background\:url|url)+\()([A-Za-z0-9->~_.,:"'%/\s+]+).*?\)+/g);
                        if ( !urlMatched ) continue;
                        url = urlMatched[0].replace(/((background\:url|url)+\(|\))/g, '').trim();
                        if ( /^["']?#/.test(url) ) continue;
                        if ( typeof(assetsInClassFound[url]) != 'undefined') continue; // already defined

                        //cssMatched = cssArr[c].match(/((\.[A-Za-z0-9-_.,;:"'%\s+]+)(\s+\{|{))/);
                        cssMatched = cssArr[c].match(/((\.[A-Za-z0-9->~_.,;:"'%\s+]+)(\s+\{|{))/);
                        if ( !cssMatched ) { // might be a symbol problem : not supported by the regex
                            console.warn('[ HTTP2 ][ ASSETS ][ cssMatchedException ] `'+ cssFiles[i] +'`: unable to match definition for url : '+ url +'\n'+ cssArr[c]);
                            continue;
                        }
                        definition = cssMatched[0].replace(/\{/g, '');

                        classNames = definition.replace(/\./g, '').split(/\s+/);


                        for( let clss = 0; clss < classNames.length; ++clss) {
                            // this asset is in use
                            if ( layoutClasses.indexOf(classNames[clss] < 0 && typeof(assetsInClassFound[url]) == 'undefined') ) {
                                //console.debug(' found -> (' +  url +')');
                                assetsInClassFound[url] = true;
                                // assetsInClassFound[url] = {
                                //     cssFile: cssFiles[i],
                                //     definition: definition,
                                //     url: url
                                // }
                                if (!/(\:\/\/|^\/\/)/.test(url) ) {
                                    filename = getAssetFilenameFromUrl(bundleConf, withoutWebroot(url));
                                } else {
                                    domain      = url.match(/^.*:\/\/[a-z0-9._-]+\/?/);
                                    url         = url.replace(domain, '/');
                                    filename    = url
                                }

                                //key =  (( /404/.test(filename) ) ? '[404]' : '[200]') +' '+ url;
                                key         = url;
                                // #B776 — the layout scan's entry for the same URL stays: it carries the
                                // `as` the 200's link header needs, a CSS entry carries none (the
                                // layout image lost its hint)
                                if ( typeof(assets[key]) != 'undefined' ) {
                                    break;
                                }
                                isAvailable =  ( filename == '404.html' ) ? false : true; // #B777
                                // #B774 — a `url()` with no extension (`url(/img/sprite)`) threw here;
                                // the layout scan reads its own `ext` inside a try
                                let extMatched = url.substring(url.lastIndexOf('.')).match(/(\.[A-Za-z0-9]+)/);
                                ext         = ( extMatched ) ? extMatched[0] : null;
                                assets[key] = {
                                    referrer    : cssFiles[i],
                                    definition  : definition,
                                    type        : type,
                                    url         : url,
                                    ext         : ext,
                                    mime        : ( ext ) ? ( bundleConf.server.coreConfiguration.mime[ext.substring(1)] || 'NA' ) : 'NA',
                                    filename    : ( filename == '404.html' ) ? 'not found' : filename
                                };

                                if (domain)
                                    assets[key].domain = domain;

                                break;
                            }
                        }
                    }
                    //font-family: source-sans-pro, sans-serif;


                }

                // match all definitions .xxx {}
                //definitions = cssContent.match(/((\.[A-Za-z0-9-_.\s+]+)+(\s+\{|{))([A-Za-z0-9-@'"/._:;()\s+]+)\}/g);
                //definitions = cssContent.match(/((\.[A-Za-z0-9-_.\s+]+)+(\s+\{|{))?/g);
                // d = 0, dLen = definitions.length;
                // for (; d < dLen; ++d) {
                //     if ( definitions[d] )
                // }

                // fonts, images, background - attention required to relative paths !!
                //var inSourceAssets = cssContent.match(/((background\:url|url)+\()([A-Za-z0-9-_."']+).*?\)+/g);
            }

            assets._cssassets = assetsInClassFound.count();
        } // EO if (classesArr) {



        // TODO - report
        /**
         * assets._report = {
         *      total   : ${int: aCount}, // assets count
         *      warning : [
         *          {
         *              message: "too many requests",
         *              hint: "you should lower this"
         *          },
         *          {...}
         *      ],
         *      error: [
         *          {
         *              message: "${int: eCount} asset(s) not found",
         *              hint: "check your assets location"
         *          },
         *          {
         *
         *          }
         *      ]
         * }
         */


        if (swig) { // Deprecated
            var assetsStr = JSON.stringify(assets);
            assets = swig.compile( assetsStr.substring(1, assetsStr.length-1), swig.getOptions() )(data);

            return '{'+ assets +'}';
        } else {
            return JSON.stringify(assets)
        }
    }

    // var getHeaderFromPseudoHeader = function(header) {

    //     var htt2Headers = {
    //         ':status'   : 'status',
    //         ':method'   : 'method',
    //         ':authority': 'host',
    //         ':scheme'   : 'scheme', // not sure
    //         ':path'     : 'path', // not sure
    //         ':protocol' : 'protocol' // not sure
    //     };

    //     if ( typeof(htt2Headers[header]) != 'undefined' ) {
    //         return htt2Headers[header]
    //     }

    //     return header
    // }

    /**
     * The `Access-Control-Allow-Origin` value THIS request gets from the bundle's
     * `server.response.header` (#B1104): the request's own origin when it is the bundle's
     * own hostname; else, with a comma-separated list configured, the request's origin when
     * the list holds it and none when it does not; else the configured value (a
     * `{bundle@project}` token resolved to that bundle's hostname), or the request's origin
     * when the configured value is empty. The request's origin is its `Origin` header, else
     * its scheme and authority.
     *
     * The one rule, with two callers: completeHeaders(), and isaac's pre-routing
     * render-cache hit (`instance._renderCacheAllowOrigin`), which runs no completeHeaders —
     * so a cached page never answers with the value of the request that filled it. Lifted
     * verbatim from completeHeaders(), which calls it where that code picked the value: for a
     * configured `access-control-allow-origin` name, before the headers are sent. It builds no
     * regular expression from the request's origin or host (#B1166: one did, and a malformed
     * `Origin` or `Host` threw), and it resolves `{bundle@project}` tokens in a configured value
     * only, never in the request's own origin (#B1167). A configured value that is not a string
     * still throws; both callers guard the call and send none.
     *
     * @inner
     * @private
     * @param {object} request - Incoming request object
     * @returns {string|null} The value to send, or null to send none
     *
     * @example
     * // server.response.header['access-control-allow-origin'] = 'https://a.example, https://b.example'
     * allowOriginFor({ headers: { origin: 'https://b.example' } }); // → 'https://b.example'
     * allowOriginFor({ headers: { origin: 'https://c.example' } }); // → null
     */
    var allowOriginFor = function(request) {

        var referer         = null
            , authority     = null
            , scheme        = null
            , re            = null
            , allowedOrigin = null
            , sameOrigin    = false
            , found         = null
            , origin        = null
            , origins       = null
            , conf          = self.conf[self.appName][self.env]
        ;

        if ( typeof(request.headers.origin) != 'undefined' ) {
            authority = request.headers.origin;
        } else if (request.headers.referer) {
            referer = request.headers.referer.match(/^[https://|http://][a-z0-9-_.:/]+\//);
            if (Array.isArray(referer) && referer.length > 0) {
                referer = referer[0].substring(0, referer.length-1);
            }
        }

        // authority by default if no Access Control Allow Origin set
        if (!authority) {
            if (!referer) {
                if ( /http\/2/.test(conf.server.protocol) ) {
                    authority   = request.headers[':authority'] || request.headers.host;
                    scheme      = request.headers[':scheme'] || request.headers['x-forwarded-proto'] || conf.server.scheme;
                } else {
                    authority   = request.headers.host;
                    // #B1166 — the scheme came from a regular expression built from the request's
                    // Host and tested against `referer`, which is always '' or null here (a matched
                    // Referer is cut to '' above, and this branch runs only without one). So it
                    // either fell back to the bundle's scheme or threw: a SyntaxError for a Host
                    // that is not a valid pattern (`a(`), a TypeError when the Host's pattern
                    // matched (`n`, or no Host at all: an HTTP/1.0 request). The fallback was the
                    // only value it ever returned.
                    // was: scheme = ( <a pattern built from the Host> ).test(referer) ? <the referer's scheme> : conf.server.scheme;
                    scheme      = conf.server.scheme;
                }
                authority = scheme +'://'+ authority;
            } else {
                authority   = referer;
                sameOrigin  = authority;
            }
        }

        if (!sameOrigin && conf.hostname == authority || !sameOrigin && conf.hostname.replace(/\:\d+$/, '') == authority.replace(/\:\d+$/, '') ) {
            sameOrigin = authority
        }

        // #B1166 — a dead store (`re` is reassigned below, before any use) built a regular
        // expression from the request's origin or host, so an origin that is not a valid
        // pattern (`Origin: http://a(`) threw; on a static file the throw stopped the bundle.
        // was: re = <a pattern built from authority>;
        // #B1167 — whether a value is configured: only a configured value names other bundles.
        var isConfigured = ( typeof(conf.server.response.header['access-control-allow-origin']) != 'undefined' && conf.server.response.header['access-control-allow-origin'] != '' );
        allowedOrigin = ( isConfigured ) ? conf.server.response.header['access-control-allow-origin'] : authority;
        // was: allowedOrigin = ( <the same test, inline> ) ? conf.server.response.header['access-control-allow-origin'] : authority;
        // console.debug('[ server ][access-control-allow-origin] ', allowedOrigin);

        var originHostReplacement = function(name) {
            // #B1167 — with no configured value, `allowedOrigin` is the request's own origin:
            // keep it as received. Resolving its tokens answered `Origin: {api@proj}` with that
            // bundle's configured hostname.
            if ( !isConfigured ) {
                return name
            }
            var matched = name.match(/{([-_A-z]+?@[-_A-z]+?)}/g);
            if (!matched || !Array.isArray(matched) || Array.isArray(matched) && matched.length == 0 ) {
                return name
            }

            var env     = self.conf.env || self.env
                , scope = self.conf.scope || self.scope
            ;

            for (let i=0, len=matched.length; i<len; ++i) {
                let oldHost = matched[i];
                let newHost = matched[i].replace(/\{|\}|\s+/g, '');
                newHost = newHost.split(/\@/);
                let bundle      = newHost[0]
                    , project   = newHost[1]
                    , arr       = null
                    , hostname  = null
                    , scheme    = null
                ;
                if ( /\//.test(newHost[1]) ) {
                    arr     = newHost[1].split(/\//);
                    project = arr[0];
                    env     = (arr[1]) ? arr[1] : env;
                }
                // #B1166 — a name with no bundle configuration behind it is left as written,
                // as an unknown name was: an `Object.prototype` member (`{constructor@y}`,
                // `{__proto__@y}`) or another own key of `self.conf` passed the old undefined
                // test and threw a TypeError on its `.server`.
                // was: if ( typeof(self.conf[bundle]) == 'undefined' ) {
                if (
                    !self.conf[bundle]
                    || typeof(self.conf[bundle]) != 'object'
                    || !self.conf[bundle][env]
                    || typeof(self.conf[bundle][env]) != 'object'
                    || !self.conf[bundle][env].server
                ) {
                    continue;
                }
                scheme  = self.conf[bundle][env].server.scheme;
                hostname  = ( !self.conf[bundle][env].hostname ) ? self.conf[bundle][env].server.scheme + '://' + self.conf[bundle][env].host + ':' + self.conf[bundle][env].server.port : self.conf[bundle][env].hostname;
                name    = name.replace(oldHost, hostname);
            }
            matched = null;
            env = null;

            return name;
        }

        // handles multiple origins
        re = new RegExp('\{\s*(.*)\s*\}', 'g');
        if (sameOrigin) {
            origin = sameOrigin
        } else {
            if ( /\,/.test(allowedOrigin) ) {
                origins = allowedOrigin.replace(/\s+/g, '').replace(re, originHostReplacement).split(/\,/g);

                found = ( origins.indexOf(authority) > -1 ) ? origins[origins.indexOf(authority)] : false;
                if ( found != false ) {
                    origin = found
                }
            } else {
                origin = allowedOrigin.replace(/\s+/g, '').replace(re, originHostReplacement);
            }
        }

        return origin || sameOrigin || null;
    }

    /**
     * Merges configured response headers (CORS, cache-control, etc.) into the
     * response. Resolves `Access-Control-Allow-Origin` against the bundle's
     * allowed origins list (allowOriginFor, the rule isaac's pre-routing
     * render-cache hit applies too, #B1104; a rule that throws sends none, #B1166)
     * and normalises HTTP/1.1 vs HTTP/2 header names.
     * When `server.http3Advertisement` is enabled, also emits the opt-in
     * `Alt-Svc: h3=":443"; ma=86400` HTTP/3-advertisement header (#H11).
     *
     * @inner
     * @private
     * @param {object|null} responseHeaders - Extra headers to merge, or null to use conf defaults
     * @param {object} request - Incoming request object
     * @param {object} response - Server response object
     * @returns {object} The merged response headers object
     */
    var completeHeaders = function(responseHeaders, request, response) {

        var resHeaders      = null
            , method        = null
            , allowOrigin   = null
            , conf          = self.conf[self.appName][self.env]
        ;

        if ( typeof(responseHeaders) == 'undefined' || !responseHeaders) {
            responseHeaders = {};
        }

        // #H11 — opt-in Alt-Svc HTTP/3-advertisement header on every routed
        // (user-facing) response. When server.http3Advertisement is true,
        // advertise an HTTP/3 (QUIC) alternative on :443 so QUIC-capable
        // clients upgrade via a QUIC-capable edge proxy (Caddy / nginx-QUIC /
        // Cloudflare). Gina does NOT implement QUIC — advertise only; the edge
        // terminates HTTP/3 on :443 (NOT the bundle's own listen port). Set via
        // response.setHeader so it is carried onto both engines: completeHeaders
        // runs for Isaac routed requests through the composeHeadersMiddleware
        // drain and for the Express engine alike, and the render delegates fold
        // response.getHeaders() into the HTTP/2 stream.respond. First-writer-
        // wins: an upstream-set Alt-Svc is never clobbered. Off by default.
        if (
            conf.server.http3Advertisement
            && typeof(response.getHeader) == 'function'
            && !response.getHeader('alt-svc')
        ) {
            response.setHeader('alt-svc', 'h3=":443"; ma=86400');
        }

        // Copy to avoid override
        resHeaders  = JSON.clone(conf.server.response.header);
        // #B121 — falsy-aware guard: a failed route resolution can leave
        // `request.routing` holding the boolean `false` (a sentinel, not undefined),
        // and this file is strict-mode — writing `.bundle` onto a primitive throws
        // from inside the error-response path itself (a double-fault: the throw
        // escapes the router's catch through throwError's own call back into this
        // function, and the second identical throw is uncaught → process kill).
        // was: if ( typeof(request.routing) == 'undefined' ) {
        if ( !request.routing ) {
            request.routing = {
                'url'   : request.url,
                'method': request.method
            }
        }
        if ( typeof(request.routing.bundle) == 'undefined' ) {
            request.routing.bundle = self.appName
        }
        // Should not override main server.response.header.methods
        resHeaders['access-control-allow-methods'] = request.routing.method.replace(/(\,\s+|\,)/g, ', ').toUpperCase();

        // access-control-allow-origin settings
        if ( resHeaders.count() > 0 ) {

            var headerValue = null;
            for (let h in resHeaders) {
                if (
                    !response.headersSent
                ) {
                    // handles multiple origins
                    if ( /access\-control\-allow\-origin/i.test(h) ) { // re.test(resHeaders[h]
                        // #B1104 — THIS request's value, by the one rule allowOriginFor() holds
                        // (isaac's pre-routing render-cache hit, which runs no completeHeaders(),
                        // applies it too: instance._renderCacheAllowOrigin). Picked here, for a
                        // configured access-control-allow-origin name and before the headers are
                        // sent, where the lifted code picked it: a bundle that configures no such
                        // name never runs the rule.
                        // #B1166 — a rule that throws (a configured value that is not a string)
                        // sends no Access-Control-Allow-Origin, as isaac's render-cache stamp does:
                        // thrown here, on a static file, it reached uncaughtException and stopped
                        // the bundle.
                        try {
                            allowOrigin = allowOriginFor(request);
                        } catch (allowOriginErr) {
                            console.error(allowOriginErr);
                            allowOrigin = null;
                        }
                        if (allowOrigin) {
                            try {
                                response.setHeader(h, allowOrigin);
                            } catch (headerError) {
                                console.error(headerError)
                            }
                        }
                    } else {
                        // #B13 — preserve preflight echo of access-control-allow-headers.
                        // checkPreflightRequest() echoes back the browser's
                        // access-control-request-headers list so the preflight passes even
                        // when the bundle's static ACAH config does not list every header
                        // the client sends (e.g. Content-Type). Without this guard, the
                        // static value below would overwrite that echo and break CORS.
                        if (
                            /^access\-control\-allow\-headers$/i.test(h)
                            && request.isPreflightRequest
                            && response.getHeader('access-control-allow-headers')
                        ) {
                            continue;
                        }
                        headerValue = resHeaders[h];
                        try {
                            response.setHeader(h, headerValue);
                        } catch (headerError) {
                            console.error(headerError)
                        }
                    }
                }
            }
        }

        // update response
        try {
            if ( responseHeaders && Object.keys(responseHeaders).length > 0 ) {
                return merge(responseHeaders, response.getHeaders());
            }
            return response.getHeaders();
        } catch(err) {
            return responseHeaders
        }
    }

    /**
     * Appends field names to a response's `Vary` header (RFC 9110 § 12.5.5).
     * `Vary` is a list, so a value already set (by a middleware, by the
     * configured `server.response.header`, or by the caller) is kept: a name
     * already listed, in any case, is not added again, and nothing is added
     * after a `*`, which already varies on everything. Takes one name, a
     * comma-separated list, or an array of either, so a value read back with
     * `getHeader('vary')` can be passed straight in to restore it. Does nothing
     * once the headers are sent. Keep in sync with the twin in
     * core/server.isaac.js (#B743).
     *
     * @inner
     * @private
     * @param {object} response - Server response object (HTTP/1.x, or the HTTP/2 compatibility API)
     * @param {string|string[]|null|undefined} names - Field name(s) to add; an empty value adds nothing
     * @returns {void}
     *
     * @example
     * // Vary: Origin  →  Vary: Origin, Accept-Encoding
     * appendVary(response, 'Accept-Encoding');
     *
     * @example
     * // restore what a later setHeader('vary', …) replaced
     * var before = response.getHeader('vary');   // 'Origin, Accept-Encoding'
     * response.setHeader('vary', 'Origin');
     * appendVary(response, before);              // Vary: Origin, Accept-Encoding
     */
    var appendVary = function(response, names) {
        if (
            !response
            || typeof(response.getHeader) != 'function'
            || typeof(response.setHeader) != 'function'
            || response.headersSent
        ) {
            return;
        }
        var list = ( Array.isArray(names) ) ? names.join(',') : names;
        if ( typeof(list) == 'undefined' || list === null || String(list).trim() === '' ) {
            return;
        }
        var current = response.getHeader('vary');
        if ( Array.isArray(current) ) {
            current = current.join(', ');
        }
        current = ( typeof(current) == 'undefined' || current === null ) ? '' : String(current).trim();
        var present = ( current === '' ) ? [] : current.toLowerCase().split(',').map(function(n) { return n.trim(); });
        var added = [];
        String(list).split(',').forEach(function(n) {
            n = n.trim();
            if ( n === '' || present.indexOf('*') > -1 || present.indexOf(n.toLowerCase()) > -1 ) {
                return;
            }
            present.push(n.toLowerCase());
            added.push(n);
        });
        if ( added.length == 0 ) {
            return;
        }
        response.setHeader('vary', ( current === '' ) ? added.join(', ') : current +', '+ added.join(', '));
    }

    /**
     * Returns the negotiated response protocol string (e.g. `'http/1.1'` or
     * `'http/2'`). Upgrades to `'http/2'` when the bundle is configured for
     * HTTP/2 and the response has an open stream.
     *
     * @inner
     * @private
     * @param {object} response - Server response object
     * @returns {string} Protocol string
     */
    var getResponseProtocol = function (response) {

        // #B806 — the response's own request, not the Server-wide request slot (stale after an
        // async gap); falls back to the slot for a req-less / non-native response.
        var _req        = ( response && response.req ) ? response.req : local.request;
        var protocol    = 'http/'+ _req.httpVersion; // inheriting request protocol version by default
        var bundleConf  = self.conf[self.appName][self.env];
        // Switching protocol to h2 when possible
        if ( /http\/2/.test(bundleConf.server.protocol) && response.stream ) {
            protocol    = bundleConf.server.protocol;
        }

        return protocol;
    }

    /**
     * Static file handler for BOTH protocols. Resolves the filename from the URL
     * (`statics.json` mappings first, then the bundle's public path), confines it
     * to its base directory (#B64), answers a directory URL with a 301 to its
     * index, honours conditional GETs outside dev (ETag / Last-Modified → 304),
     * and sends the file: over HTTP/1.x by piping (binaries) or writing (text);
     * over HTTP/2 on the request's OWN stream (`response.stream`) via
     * `respondWithFile` (binaries) or `respond` + `end` (text). The per-request
     * `response` is the only response object this path ever touches — the former
     * once-per-instance `'stream'` listener that served later HTTP/2 statics with
     * the FIRST static request's captured response was removed (#B566). Calls
     * `next` when the file is not found or falls through to routing.
     *
     * @inner
     * @private
     * @param {object} staticProps - Object with `.isStaticFilename` and `.firstLevel` URL segment
     * @param {object} request - Incoming request object
     * @param {object} response - Server response object
     * @param {function} next - Next middleware callback
     */
    var handleStatics = function(staticProps, request, response, next) {


        var conf            = self.conf
            , bundleConf    = conf[self.appName][self.env]
            , webroot       = bundleConf.server.webroot
            , re            = new RegExp('^'+ webroot)
            , publicPathRe  = new RegExp('^'+ bundleConf.publicPath)
            , pathname      = ( webroot.length > 1 && re.test(request.url) ) ? request.url.replace(re, '/') : request.url
            , contentType   = null
            , stream        = null
            , header        = null
            , protocol      = getResponseProtocol(response)
        ;


        // h2 protocol response option
        if ( /http\/2/.test(protocol) ) {

            stream = response.stream;
            // #B1076 — on an armed request (Bun, a body may still come), discard the body through the
            // compatibility request before any answer below: see server.isaac.early-answer.js
            earlyAnswer.discardThroughRequest(request);
        }

        var isCacheless       = bundleConf.isCacheless;
        // by default
        var filename        = bundleConf.publicPath + pathname;
        // #B64 path-traversal guard — the intended base dir for `filename`. Starts
        // at publicPath (the default build above) and is re-pointed to the matched
        // statics mapping target in each branch below, then confined post-decode.
        var _staticBase     = bundleConf.publicPath;
        var isFilenameDir   = null
            , stat          = null
            , dirname       = null
            , isBinary      = null
            , isHandler     = null
            , hanlersPath   = null
            , preferedEncoding = bundleConf.server.preferedCompressionEncodingOrder
            , acceptEncodingArr = (request.headers['accept-encoding']) ? request.headers['accept-encoding'].replace(/\s+/g, '').split(/\,/) : []
            , acceptEncoding = null
            // #P48 — the content token a request asks for (`?v=`) and whether it
            // names the bytes served (production only, set below)
            , versionRequested = null
            , versionMatched = false
        ;

        // catch `statics.json` defined paths
        var staticIndex     = bundleConf.staticResources.indexOf(pathname);
        if ( staticProps.isStaticFilename && staticIndex > -1 ) {
            filename =  bundleConf.content.statics[ bundleConf.staticResources[staticIndex] ]
            _staticBase = filename; // #B64 — exact single-file mapping; base = the file itself
        } else {
            var s = 0, sLen = bundleConf.staticResources.length;
            for ( ; s < sLen; ++s ) {
                // #SCS1 (2026-04-23) — swap `eval` for `new RegExp` so Socket no longer flags the
                //                       server-side `Uses eval` risk here. Semantics unchanged: both
                //                       forms build the same regex from the (already slash-escaped)
                //                       `staticResources` path.
                // if ( eval('/^' + bundleConf.staticResources[s].replace(/\//g,'\\/') +'/').test(pathname) ) {
                if ( new RegExp('^' + bundleConf.staticResources[s].replace(/\//g,'\\/')).test(pathname) ) {
                    // #B64 — capture the matched mapping target as the confinement base
                    _staticBase = bundleConf.content.statics[ bundleConf.staticResources[s] ];
                    filename = bundleConf.content.statics[ bundleConf.staticResources[s] ] +'/'+ pathname.replace(bundleConf.staticResources[s], '');
                    break;
                }
            }

            // try local
            if ( !fs.existsSync(filename) ) {
                var key = pathname.replace(pathname.split('/').splice(-1), '');
                for ( ; s < sLen; ++s ) {
                    if ( bundleConf.staticResources[s] == key ) {
                        // #B64 — capture the matched mapping target as the confinement base
                        _staticBase = bundleConf.content.statics[ bundleConf.staticResources[s] ];
                        filename = bundleConf.content.statics[ bundleConf.staticResources[s] ] +'/'+ pathname.replace(bundleConf.staticResources[s], '');
                        break;
                    }
                }
                key = null;
            }
            s       = null;
            sLen    = null;

        }


        // #B30: a static-asset request URL with a malformed % escape (e.g.
        // GET /assets/%E0%.css) would otherwise throw URIError here, uncaught,
        // and crash the bundle. Fall back to the raw filename on a bad escape.
        // was: filename = decodeURIComponent(filename);
        filename = safeDecodeURIComponent(filename);
        // #B64 path-traversal guard — `filename` above is `<base> + '/' + <url
        // remainder>` (or `publicPath + pathname`) by raw concatenation, so a
        // decoded `../` (incl. %2F / %2e%2e, now settled by the line above)
        // escapes the base dir. Reject anything resolving outside `_staticBase`
        // with a plain 404 — identical to a missing file, no distinct signal.
        // Guards BOTH the fs.readFile and fs.createReadStream sinks below.
        if ( confineToBase(filename, _staticBase) === null ) {
            return throwError(response, 404, 'Page not found: \n' + pathname, next);
        }
        let filenameObj = new _(filename, true);
        filenameObj.exists(function onStaticExists(exists) {
        // fs.exists(filename, function onStaticExists(exists) {

            if (!exists) {
                return throwError(response, 404, 'Page not found: \n' + pathname, next);
            }

            stat = fs.statSync(filename);
            isFilenameDir = stat.isDirectory();
            if ( isFilenameDir ) {
                dirname = request.url;
                filename += 'index.html';
                request.url += 'index.html';

                if ( !fs.existsSync(filename) ) {
                    throwError(response, 403, 'Forbidden: \n' + pathname, next);
                    return;
                }

                var ext = 'html';
                if ( /http\/2/.test(protocol) ) {
                    header = {
                        ':status': 301,
                        'location': request.url,
                        'content-type': bundleConf.server.coreConfiguration.mime[ext]+'; charset='+ bundleConf.encoding
                    };

                    if (isCacheless) {
                        header['cache-control'] = 'no-cache, no-store, must-revalidate';
                        header['pragma'] = 'no-cache';
                        header['expires'] = '0';
                    }
                    request = checkPreflightRequest(request, response);
                    header  = completeHeaders(header, request, response);

                    if (!stream.destroyed) {
                        stream.respond(header);
                        stream.end();
                    }

                } else {
                    response.setHeader('location', request.url);
                    request = checkPreflightRequest(request, response);
                    completeHeaders(null, request, response);
                    // The redirect status is unconditional — mirroring the HTTP/2
                    // sibling above; only the no-cache set is dev-gated. Without
                    // it, a non-dev directory hit answered 200 with a Location
                    // header browsers ignore (a blank page instead of the index).
                    var _dirHeaders = {
                        'content-type': bundleConf.server.coreConfiguration.mime[ext]
                    };
                    if (isCacheless) {
                        _dirHeaders['cache-control'] = 'no-cache, no-store, must-revalidate'; // preventing browsers from using cache
                        _dirHeaders['pragma'] = 'no-cache';
                        _dirHeaders['expires'] = '0';
                    }
                    response.writeHead(301, _dirHeaders);
                    response.end()
                }

                return;
            }


            if (isCacheless) {
                delete require.cache[require.resolve(filename)];
            }

            if (response.headersSent) {
                // already answered upstream (a gate or a middleware) — never double-send
                return
            }
            fs.readFile(filename, bundleConf.encoding, function onStaticFileRead(err, file) {
                if (err) {
                    throwError(response, 404, 'Page not found: \n' + pathname, next);
                    return;
                }

                if (!response.headersSent) {

                    // ETag + Last-Modified for conditional GET (#Next)
                    var lastModified = stat.mtime.toUTCString();
                    var etag = '"' + stat.size + '-' + stat.mtime.getTime() + '"';

                    // #B743 — in production, HTTP/1.x serves a precompressed copy
                    // (`.br`, `.gz`) in place of the file when the request accepts its
                    // coding (below), so the response varies on Accept-Encoding; HTTP/2
                    // always sends the file itself. Set before the conditional-GET
                    // decision so the 304 carries the Vary its 200 would (RFC 9110
                    // § 15.4.5): that includes a configured `vary`, which
                    // completeHeaders() sets on the 200 only, read from the same block.
                    // Appended to any Vary already set.
                    if ( !isCacheless && !/http\/2/.test(protocol) ) {
                        var _varyConfHeader = ( bundleConf.server.response && bundleConf.server.response.header ) ? bundleConf.server.response.header : {};
                        for (let h in _varyConfHeader) {
                            if ( /^vary$/i.test(h) ) {
                                appendVary(response, _varyConfHeader[h]);
                            }
                        }
                        appendVary(response, 'Accept-Encoding');
                    }

                    // 304 Not Modified — only in production (dev always re-serves for live reload)
                    if (!isCacheless) {
                        // #P48 — a gina content token (10 hex: an author's own `v=` is
                        // left alone) is honoured only when it names THIS file's bytes:
                        // `immutable` then, `no-cache` for any other token, today's
                        // headers without one. Read off the original URL (request.url
                        // is query-free here on both engines); over 8 MiB no token
                        // matches (the lib/sri cap).
                        versionRequested = lib.sri.getRequestedVersion(request.originalUrl || request.url);
                        if ( versionRequested !== null && !/^[0-9a-f]{10}$/.test(versionRequested) ) {
                            versionRequested = null;
                        }
                        versionMatched = ( versionRequested !== null && versionRequested === lib.sri.computeVersion(filename) ) ? true : false;
                        var ifNoneMatch     = request.headers['if-none-match'];
                        var ifModifiedSince = request.headers['if-modified-since'];
                        var isNotModified   = (ifNoneMatch && ifNoneMatch === etag)
                                            || (!ifNoneMatch && ifModifiedSince && new Date(ifModifiedSince) >= stat.mtime);
                        if (isNotModified) {
                            if ( /http\/2/.test(protocol) && versionMatched ) {
                                // #P48 — the Cache-Control its 200 carries (RFC 9110
                                // § 15.4.5): HTTP/2 serves the source file itself. The
                                // other 304s carry no Cache-Control: the HTTP/1.x one is
                                // decided before a precompressed sibling is picked, and a
                                // 304 without it keeps what the browser stored with its
                                // copy. (The HTTP/1.x 304 does carry the Vary set above,
                                // #B743.)
                                stream.respond({ ':status': 304, 'cache-control': 'public, max-age=31536000, immutable' });
                                stream.end();
                            } else if ( /http\/2/.test(protocol) ) {
                                stream.respond({ ':status': 304 });
                                stream.end();
                            } else {
                                response.writeHead(304);
                                response.end();
                            }
                            console.info(request.method +' [304] '+ pathname);
                            return;
                        }
                    }

                    isBinary    = true;
                    isHandler   = false;

                    try {
                        contentType = getContentTypeByFilename(filename);

                        // adding gina loader
                        if ( /text\/html/i.test(contentType) && self.isCacheless() ) {
                            isBinary = false;
                            // #B567 — a bundle that never ran `view:add` (any API-only bundle) has no
                            // `content.templates`, so there is no loader to inject: serve the page as it
                            // is on disk instead of throwing on the read (which answered 500).
                            var _tplCommon = ( bundleConf.content && bundleConf.content.templates && typeof(bundleConf.content.templates._common) == 'object' ) ? bundleConf.content.templates._common : null;
                            if ( _tplCommon && _tplCommon.ginaLoader ) {
                                // javascriptsDeferEnabled
                                if  (_tplCommon.javascriptsDeferEnabled ) {
                                    file = file.replace(/\<\/head\>/i, '\t'+ _tplCommon.ginaLoader +'\n</head>');
                                } else {
                                    file = file.replace(/\<\/body\>/i, '\t'+ _tplCommon.ginaLoader +'\n</body>');
                                }
                            }

                        } else {
                            // adding handler `gina.ready(...)` wrapper
                            hanlersPath = bundleConf.handlersPath;

                            if ( new RegExp('^'+ hanlersPath).test(filename) ) {
                                isBinary    = false;
                                isHandler   = true;
                                file = '(gina.ready(function onGinaReady($){\n'+ file + '\n},window["originalContext"]));'

                                // acceptEncodingArr = request.headers['accept-encoding'].replace(/\s+/g, '').split(/\,/);
                                // acceptEncoding = null;
                                for (let e=0, eLen=preferedEncoding.length; e<eLen; e++) {
                                    if ( acceptEncodingArr && acceptEncodingArr.indexOf(preferedEncoding[e]) > -1 ) {
                                        acceptEncoding = bundleConf.server.coreConfiguration.encoding[ preferedEncoding[e] ] ;
                                        break;
                                    }
                                }
                                // Compressed content
                                if (
                                    !isCacheless
                                    && acceptEncoding
                                    && fs.existsSync(filename + acceptEncoding)
                                ) {
                                    isBinary = true;
                                }
                            }
                        }

                        if ( /http\/2/.test(protocol) ) {
                            header = {
                                ':status': 200,
                                'content-type': contentType + '; charset='+ bundleConf.encoding
                            };

                            if (isCacheless) {
                                // source maps integration for javascript & css
                                if ( /(.js|.css)$/.test(filename) && fs.existsSync(filename +'.map') && !/sourceMappingURL/.test(file) ) {
                                    //pathname = pathname +'.map';
                                    pathname = webroot + pathname.substring(1) +'.map';
                                    header['X-SourceMap'] = pathname;
                                }
                                // replaced: cache-control was only set for source-mapped .js/.css —
                                // all other static types (HTML, fonts, images) got no cache headers
                                // in HTTP/2 dev mode, causing heuristic freshness. Now applied to
                                // all statics, matching the HTTP/1.x dev path behaviour.
                                header['cache-control'] = 'no-cache, no-store, must-revalidate';
                                header['pragma'] = 'no-cache';
                                header['expires'] = '0';
                            } else {
                                // production: ETag + Last-Modified enable conditional GET (304) (#Next)
                                header['last-modified'] = lastModified;
                                header['etag'] = etag;
                                // #P48 — a token request: a year when the token names
                                // these bytes, revalidate-before-use otherwise
                                if ( versionRequested !== null ) {
                                    header['cache-control'] = ( versionMatched ) ? 'public, max-age=31536000, immutable' : 'no-cache';
                                }
                            }

                            header  = completeHeaders(header, request, response);
                            if ( isBinary && earlyAnswer.isArmed(request) ) {
                                // #B1076 — an armed request (Bun, a body may still come) closes at its answer's
                                // 'finish', and respondWithFile() finishes before the file is sent: send the
                                // file buffered, so that 'finish' follows the bytes
                                fs.readFile(filename, function onArmedStaticRead(readErr, buf) {
                                    if (readErr) { return throwError(response, 404, 'Page not found: \n' + pathname, next); }
                                    if ( stream.destroyed || stream.closed ) { return; }
                                    header['content-length'] = buf.length;
                                    stream.respond(header);
                                    stream.end(buf);
                                });
                            } else if (isBinary) {
                                stream.respondWithFile(filename, header)
                            } else {
                                stream.respond(header);
                                stream.end(file);
                            }
                        } else {

                            // #B743 — completeHeaders() re-applies the configured response
                            // headers with setHeader, so a configured `vary` replaces the
                            // Vary set above: restore it (the 304 above carried all of it).
                            var _varyBeforeComplete = response.getHeader('vary');
                            completeHeaders(null, request, response);
                            if ( !isCacheless ) {
                                appendVary(response, _varyBeforeComplete);
                            }
                            response.setHeader('content-type', contentType +'; charset='+ bundleConf.encoding);
                            // if (/\.(woff|woff2)$/i.test(filename) )  {
                            //     response.setHeader("transfer-encoding", 'Identity')
                            // }


                            if (isBinary) {
                                response.setHeader('content-length', fs.statSync(filename).size);

                                // acceptEncodingArr = request.headers['accept-encoding'].replace(/\s+/g, '').split(/\,/);
                                // acceptEncoding = null;
                                // #B742 — the coding's NAME (`gzip`), kept beside its file
                                // extension (`acceptEncoding`, `.gz`): Content-Encoding takes the name.
                                var acceptEncodingName = null;
                                for (let e=0, eLen=preferedEncoding.length; e<eLen; e++) {
                                    if ( acceptEncodingArr && acceptEncodingArr.indexOf(preferedEncoding[e]) > -1 ) {
                                        acceptEncoding = bundleConf.server.coreConfiguration.encoding[ preferedEncoding[e] ] ;
                                        acceptEncodingName = preferedEncoding[e];
                                        break;
                                    }
                                }
                                // Compressed content
                                if (
                                    !isCacheless
                                    && acceptEncoding
                                    && fs.existsSync(filename + acceptEncoding)
                                ) {
                                    filename += acceptEncoding;
                                    // https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Encoding
                                    // was: response.setHeader('content-encoding', acceptEncoding.replace(/^\./, ''));
                                    // #B742 — the extension without its dot is not a coding name for
                                    // gzip (`gz`), deflate (`zip`), compress (`z`) or zstd (`zst`), and
                                    // a browser does not decode such a response.
                                    response.setHeader('content-encoding', acceptEncodingName);
                                    // override content length
                                    var siblingStat = fs.statSync(filename);
                                    response.setHeader('content-length', siblingStat.size);
                                    // #P48 — the token names the SOURCE's bytes: a sibling
                                    // older than its source may be stale, so it is never
                                    // served `immutable` (it revalidates instead). Compared in
                                    // whole seconds, the resolution of Last-Modified: a
                                    // compressor that keeps its source's timestamp truncates
                                    // it (brotli to the second, gzip to the microsecond), so a
                                    // sibling of the same build lands inside its source's second.
                                    if ( versionMatched && Math.floor(siblingStat.mtimeMs / 1000) < Math.floor(stat.mtimeMs / 1000) ) {
                                        versionMatched = false;
                                    }
                                }
                            }

                            if (isCacheless) {
                                // source maps integration for javascript & css
                                if ( /(.js|.css)$/.test(filename) && fs.existsSync(filename +'.map') && !/sourceMappingURL/.test(file) ) {
                                    //pathname = pathname +'.map'
                                    pathname = webroot + pathname.substring(1) +'.map';
                                    response.setHeader("X-SourceMap", pathname)
                                }

                                // serve without cache
                                response.writeHead(200, {
                                    'cache-control': 'no-cache, no-store, must-revalidate', // preventing browsers from caching it
                                    'pragma': 'no-cache',
                                    'expires': '0'
                                });

                            } else {
                                // production: ETag + Last-Modified enable conditional GET (304) (#Next)
                                // #P48 — as the HTTP/2 branch (a stale sibling was downgraded above)
                                if ( versionRequested !== null ) {
                                    response.setHeader('cache-control', ( versionMatched ) ? 'public, max-age=31536000, immutable' : 'no-cache');
                                }
                                response.writeHead(200, {
                                    'last-modified': lastModified,
                                    'etag': etag
                                });
                            }


                            if (isBinary) { // images, javascript, pdf ....

                                fs.createReadStream(filename)
                                    .on('end', function onResponse(){
                                        console.info(request.method +' [200] '+ pathname);
                                    })
                                    .pipe(response);
                            } else {
                                response.write(file, bundleConf.encoding);
                                response.end();
                                console.info(request.method +' [200] '+ pathname);
                            }

                            return;
                        }

                    } catch(err) {
                        throwError(response, 500, err.stack);
                        return;
                    }
                }

                return
            });


        });
        filenameObj = null;
    }


    /**
     * Attaches the catch-all route handler to the server instance.
     * Handles statics, preflight (CORS OPTIONS), body parsing, Express
     * middleware chain, and final routing delegation to the Router.
     *
     * The catch-all pattern is ENGINE-CONDITIONAL (#B211): Express mounts a
     * RegExp — Express 5 routes through path-to-regexp v8, which rejects a
     * bare `'*'` path string at mount time (`TypeError: Missing parameter
     * name`), while a RegExp path bypasses string parsing on Express 4 AND 5,
     * measured live-dispatching `/`, `/web/` and deep paths on both majors.
     * Isaac KEEPS the string `'*'`: its request listener's dispatch gate is
     * `path === '*' || path == request.url` in server.isaac.js, so a
     * RegExp there matches NOTHING and every request hangs without a
     * response — measured, a deterministic container-boot timeout.
     *
     * With `settings.json > server.logRequestStart: true`, an application request writes its
     * entry line (logRequestEntry()) as the first step of the non-static branch, before its
     * body is read; the health route, the other /_gina/* endpoints, static files and
     * maintenance answers are given before that branch and write none.
     *
     * @inner
     * @private
     * @returns {void}
     */
    var onRequest = function() {

        var apps = self.bundles;
        var webrootLen = self.conf[self.appName][self.env].server.webroot.length;
        // Stall observability: `settings.json > server.logRequestStart`, read once here, so a
        // change needs a bundle restart. Only the boolean `true` turns the request-entry line on
        // (logRequestEntry()), as for `server.earlyHintsOverHTTP1`.
        var logRequestStart = ( self.conf[self.appName][self.env].server.logRequestStart === true );
        // Stall watchdog: whether application requests join its in-flight ring, read once
        // here from the conf init() resolved (`server.stallWatchdog`). The thread starts after
        // listen() (core/gna.js); lib.stallWatchdog.enter() does nothing until it runs.
        var stallWatchdog = ( self._stallWatchdogConf && self._stallWatchdogConf.enabled === true );

        // catch all (request urls)
        // #B211 — was: self.instance.all('*', ...) unconditionally. Express 5's
        // router rejects the bare-string wildcard at mount (boot abort before
        // listen()); isaac's dispatch gate REQUIRES it (see the JSDoc above).
        var catchAllPattern = ( /^express/.test(self.engine) ) ? /(.*)/ : '*';
        self.instance.all(catchAllPattern, function onInstance(request, response, next) {

            // #M12b / #COMPLY2 — stamp the request id + entry time at request entry.
            //
            // The ID is ALWAYS-ON (#COMPLY2 slice 1): the audit trail correlates every
            // record to its originating request, and audit is not a logging feature — an
            // audit record's correlation key must never depend on GINA_LOG_FORMAT. One id
            // serves both consumers, so an audit record and a JSON log line correlate by
            // construction. First-seer-guarded: a re-entered dispatch (isaac routes a
            // request through this catch-all as its listener's cb) must not regenerate the
            // id and split one request's records across two keys. Text-mode cost: one
            // crypto.randomUUID(). NOTE the id honours a sanitised inbound X-Request-Id, so
            // it is client-influenceable BY DESIGN — it is a correlation key, never
            // attribution (attribution is the audit record's session-derived actor).
            if ( !request._ginaReqId ) {
                request._ginaReqId = _resolveRequestId(request);
            }

            // The entry TIME stays JSON-log-gated — its only consumer is the logger's
            // durationMs (an audit record stamps its own `ts` at write time). The
            // per-request .run() happens at handle(): the request.on('end') boundary
            // between here and handle() loses async context, so the store must be
            // established where the dispatch runs.
            if ( _reqCtxLogging ) {
                request._ginaReqStartMs = Date.now();
            }

            // #FI — dev-mode request timeline for Inspector Flow tab
            // Only initialized when the Inspector has been opened (process.gina._inspectorActive)
            // #INS10 — or during a prod instrumentation window (process.gina._inspectorWindowUntil).
            // #OBS1 first-seer (!request._devTimeline): under isaac this onInstance runs as the
            // engine listener's cb, AFTER the isaac listener already ran this same init — an
            // unguarded overwrite would reset requestStart to this LATER time, dropping the
            // isaac-listener setup interval. The isaac listener claims first; this skips. On the
            // Express engine there is no isaac listener, so this claims. Keep the two tops in sync.
            if (((process.gina && process.gina._inspectorWindowUntil > Date.now()) || (self.isCacheless() && process.gina._inspectorActive)) && !request._devTimeline) {
                request._devTimeline = { requestStart: Date.now(), entries: [] };
            }
            // #H12 — RFC 9218 request priority. Parsed ONCE per request into
            // request.priority ({urgency 0-7, incremental, present} — RFC defaults
            // when the header is absent or malformed) by lib/priority, which never
            // throws. Parsed at the top of BOTH engine tops so every traffic class
            // carries it: isaac's statics, /_gina/* and render-cache hits answer
            // inside the isaac listener and never reach onInstance, while on Express
            // all of those run inside onInstance — a parse in onInstance alone would
            // leave the two engines asymmetric on exactly the traffic RFC 9218
            // targets (measured). Fill-when-absent (the #B65 typeof shape): under
            // isaac this same init runs again in onInstance (the listener's cb) and
            // must not re-parse. Client-supplied and ADVISORY — a consumer reads it
            // to yield, never to grant more. Keep the two tops in sync.
            if ( typeof(request.priority) == 'undefined' ) {
                request.priority = lib.priority.parse(request.headers['priority']);
            }
            // #B709 — the proxy classification of a /_gina/* request, taken ONCE from
            // its pristine headers. Under isaac the listener top has already taken it
            // (before its h1 Host rewrite, which runs before this) and this skips; on
            // Express this claims. The admin and metrics allowlists read it. Keep the
            // two tops in sync.
            if ( (request.originalUrl || request.url).indexOf('/_gina/') > -1 ) {
                lib.admin.stampProxied(request);
            }
            // #OBS1 slice 3 — HTTP request lifecycle hook for Prometheus metrics.
            // Engine-agnostic mirror of the server.isaac.js hook. Gated on
            // lib.metrics.isEnabled() so the listener is only wired when
            // app.json metrics.enabled is true.
            // #OBS1 first-seer (!request._metricsRecorded): under isaac this onInstance runs as the
            // engine listener's cb, AFTER the isaac listener already wired this same finish-hook — an
            // unguarded second wiring double-registers the listener and recordRequest fires twice per
            // routed request. The isaac listener claims first; this skips. On the Express engine there
            // is no isaac listener, so this claims. Mirrors the RW-F8 _rwTracked claim below.
            if (lib.metrics.isEnabled() && !request._metricsRecorded) {
                request._metricsRecorded = true;
                request._metricsStartTime = Date.now();
                response.on('finish', function _gina_metrics_record() {
                    try {
                        var _route = (request.routing && request.routing.rule) || undefined;
                        lib.metrics.recordRequest({
                            method:   request.method,
                            route:    _route,
                            status:   response.statusCode,
                            duration: Date.now() - request._metricsStartTime
                        });
                    } catch (_e) { /* metrics never crashes a request */ }
                });
            }

            // #RWATCH — in-flight request gauge for the release-watch idle gate.
            // Sibling of the metrics hook above; wired only when the service armed
            // at boot (local scope + built release + opt-in). trackRequest() returns
            // an IDEMPOTENT finisher, so wiring both `finish` and `close` can never
            // double-decrement; /_gina/* control paths are excluded inside the lib
            // (an open SSE stream never fires `finish` — counting the release-watch
            // stream itself would deadlock the idle gate).
            // RW-F8 first-seer claim (request._rwTracked): under the isaac engine a
            // routed request runs BOTH the engine's server.on('request') listener AND
            // this onInstance (its cb) — both carry this gauge, so an unguarded hook
            // counts the request twice (self-balancing but inflating the reported
            // inFlight). The claim flag makes the count exactly-once on either engine.
            if (lib.releaseWatch.isActive() && !request._rwTracked) {
                request._rwTracked = true;
                var _rwDone = lib.releaseWatch.trackRequest(request.url);
                response.on('finish', _rwDone);
                response.on('close',  _rwDone);
            }

            // Caching = [...]
            // TODO - handle this through a middleware
            /**
            * var cacheIndex = ['/api/document/get/b47c4dd3-f7c4-44b2-b1fb-401948be1ca4'].indexOf(request.url)
            * if ( cacheIndex > -1) {
            *     // return caching[cacheIndex].content
            * }
            */

            // Retrieving cached route
            // var cachedUrls = ['/'];
            // if (cachedUrls.indexOf(request.url) > -1) {
            //     request.routing = JSON.parse('{"method":"GET","namespace":"home","url":"/","rule":"home@public","param":{"control":"home","file":"../home"},"middleware":["middlewares.maintenance.check"],"bundle":"public","isXMLRequest":false,"isWithCredentials":false}');
            //     var headers = JSON.parse('{"X-Powered-By":"Gina I/O - v0.1.6-alpha.94","access-control-allow-headers":"X-Requested-With, Content-Type","access-control-allow-methods":"GET","access-control-allow-credentials":true,"vary":"Origin","accept-language":"en-US,en;q=0.8,fr;q=0.6"}');
            //     for (let h in headers) {
            //         response.setHeader(h, headers[h]);
            //     }

            //     return local.router.route(request, response, next, request.routing);
            // }



            // #B103 (2026-07-20) — a multipart body must reach busboy RAW (Buffers):
            // decoding the request stream to strings mangles every byte sequence that
            // is not valid UTF-8 (→ U+FFFD) BEFORE busboy even parses, so binary file
            // payloads arrived pre-corrupted (and re-encoded ~1.5-2x larger). The
            // decode stays for every other content-type — the non-multipart branches
            // accumulate request.body as text. Same flag is reused by the multipart
            // branch below so the two sites cannot drift.
            // was:
            // request.setEncoding(self.conf[self.appName][self.env].encoding);
            request.isMultipart = /multipart\/form-data;/.test(request.headers['content-type'] || '');
            if ( !request.isMultipart ) {
                request.setEncoding(self.conf[self.appName][self.env].encoding);
            }
            // #FIN1 — XML request bodies reach the application verbatim. The flag is computed
            // here, beside the multipart one, so the content-type regex exists at exactly ONE
            // site: the three body branches (POST/PUT/PATCH) read the flag. That is the #B103
            // lesson applied — those same three sites had drifted apart before the multipart
            // test was collapsed to a single flag.
            //
            // The matched set is the one three independent implementations converge on:
            // ASP.NET Core registers `application/xml`, `text/xml` and `application/*+xml`
            // (MediaTypeHeaderValues.cs — ApplicationXml / TextXml / ApplicationAnyXmlSyntax,
            // all three added by XmlSerializerInputFormatter); Spring's MimeType.includes()
            // documents `application/*+xml` as including `application/soap+xml`; type-is
            // (Express/body-parser) matches structured suffixes generically. Note the wildcard
            // is scoped to `application/` in all of them — none registers `image/*+xml` or
            // `text/*+xml` — so `image/svg+xml` is deliberately NOT matched here.
            //
            // RFC 7303 §9.6.1 registers the `+xml` suffix, but RFC 6838 §4.2.8 makes it a
            // naming convention only and does NOT mandate generic processing: this set is
            // convergent implementation practice, not a normative requirement. The anchoring
            // correctly excludes the three RFC 7303 types that are not XML *documents* —
            // `application/xml-dtd` (§9.5) and both `xml-external-parsed-entity` (§9.3/§9.4).
            request.isXmlBody = /^\s*(application\/([\w.-]+\+)?xml|text\/xml)\s*(;|$)/i.test(request.headers['content-type'] || '');
            // be carfull, if you are using jQuery + cross domain, you have to set the header manually in your $.ajax query -> headers: {'X-Requested-With': 'XMLHttpRequest'}
            request.isXMLRequest       = ( request.headers['x-requested-with'] && request.headers['x-requested-with'] == 'XMLHttpRequest' ) ? true : false;

            // Passing credentials :
            //      - if you are using jQuery + cross domain, you have to set the `xhrFields` in your $.ajax query -> xhrFields: { withCredentials: true }
            //      - if you are using another solution or doing it by hand, make sure to properly set the header: headers: {'access-control-allow-credentials': true }
            /**
             * NB.: jQuery
             * The `withCredentials` property will include any cookies from the remote domain in the request,
             * and it will also set any cookies from the remote domain.
             * Note that these cookies still honor same-origin policies, so your JavaScript code can’t access the cookies
             * from document.cookie or the response headers.
             * They can only be controlled/produced by the remote domain.
             * */
            request.isWithCredentials  = ( request.headers['access-control-allow-credentials'] && request.headers['access-control-allow-credentials'] == true ) ? true : false;
            /**
             * Intercept gina headers for:
             *  - form valdiation
             *  - form security
             */
            var ginaHeaders = {
                form: {},
                popin: {}
            };
            // if (/x\-gina\-form\-id/i.test(request.headers['access-control-request-headers']) ) {
            if ( typeof(request.headers['x-gina-form-rule']) != 'undefined' ) {
                ginaHeaders.form.id = request.headers['x-gina-form-id'];
            }
            if ( typeof(request.headers['x-gina-popin-id']) != 'undefined' ) {
                ginaHeaders.popin.id = request.headers['x-gina-popin-id'];
            }
            if ( typeof(request.headers['x-gina-popin-name']) != 'undefined' ) {
                ginaHeaders.popin.name = request.headers['x-gina-popin-name'];
            }
            // #SPA1 — content-negotiation signal. `X-Gina-Navigate: fragment` asks a
            // NEGOTIABLE route (routing.json `negotiate: true`) for its layoutless body
            // instead of the full page. Parked here with the other gina headers rather
            // than overloading `X-Requested-With`, which popin / link / validator all
            // already send and which the render + error paths already fork on.
            // Unknown values are deliberately NOT rejected — they fall through to the
            // full page, so extending the vocabulary later is backward-compatible.
            if ( typeof(request.headers['x-gina-navigate']) != 'undefined' ) {
                ginaHeaders.navigate = String(request.headers['x-gina-navigate']).trim().toLowerCase();
            }
            if ( typeof(request.headers['x-gina-form-rule']) != 'undefined' ) {
                var rule = request.headers['x-gina-form-rule'].split(/\@/);
                ginaHeaders.form.rule = rule[0];
                ginaHeaders.form.bundle = rule[1];
                rule = null;
            }
            request.ginaHeaders = ginaHeaders;

            local.request = request;

            // #HDR8 — engine-agnostic gate: `settings.json > server.hidePoweredBy`
            // must also cover responses that never traverse the express middleware
            // chain (static-asset serves, static/traversal 404s, framework error
            // pages) — the HidePoweredBy middleware's removeHeader and the env.json
            // `server.response.header` override only reach routed responses.
            if ( !self.conf[self.appName][self.env].server.hidePoweredBy ) {
                response.setHeader('X-Powered-By', 'Gina/'+ GINA_VERSION );
            }

            // #OW1 — engine-agnostic security headers (OWASP A02). Placed beside
            // the hidePoweredBy gate because it needs the SAME coverage: routed
            // responses, static-asset serves, static/traversal 404s and framework
            // error pages, none of which traverse the express middleware chain —
            // and on the default isaac engine NOTHING traverses it (measured: the
            // only consumer of server._expressMiddlewares is the WS session
            // binder, name-filtered, against an inert response). The isaac
            // writeHead sites are covered by the twin call inside
            // _setPoweredByHeader(). First-writer-wins inside the emitter, so an
            // explicitly mounted #HDR plugin or an env.json
            // `server.response.header` entry always wins.
            lib.securityHeadersEmitter.applyToResponse(
                self.conf[self.appName][self.env].server.securityHeaders,
                request,
                response
            );

            // MS1 — echo the always-on correlation id on every response so a
            // caller / LB / APM can read it back (the read-side of X-Request-Id
            // propagation). Ungated (independent of log format) and guarded
            // against an already-sent response.
            if ( request._ginaReqId && !response.headersSent ) {
                response.setHeader('X-Request-Id', request._ginaReqId);
            }

            // ── #B384 — cross-origin WRITE guard for the /_gina/* control family ────────
            // PLACEMENT IS THE FEATURE, exactly as with the #MAINT1 gate below.
            //
            // It sits ABOVE every /_gina/* handler so that each one — and every
            // FUTURE one — inherits the refusal without having to remember it.
            // The alternative seams were both measured worse: the shared body
            // reader `_readInstrumentBody` fronts only 2 of the family (the
            // query-param endpoints never read a body at all), and folding the
            // check into lib.admin.isClientAllowed would silently widen a
            // function whose name promises an IP check, catching six admin GETs
            // that were never the problem.
            //
            // WHY it is needed: these endpoints authenticate with an AMBIENT
            // credential (the client IP), so a lured operator browsing from an
            // allowlisted address — loopback by DEFAULT, i.e. the machine
            // running the bundle — silently carries that credential into any
            // request an attacker's page makes. /_gina/storage/gc,
            // /_gina/cache/clear and /_gina/release/rebuild read their whole
            // input from the QUERY STRING and no body, so this needs no fetch
            // and no CORS reasoning: an auto-submitting <form> is enough.
            //
            // SAFE methods are deliberately untouched — the Inspector's
            // cross-origin GET/SSE channels (/_gina/agent, /_gina/logs,
            // /_gina/indexes) are a documented design, and a cross-origin GET
            // is not a CSRF vector. MEASURED before shipping: the plugin source
            // issues ZERO POSTs to /_gina/*, with a firing control (23 hits on
            // /_gina/agent), so no shipped caller is broken by this.
            //
            // #B708 — the URL test must match WHEREVER a write handler matches, or
            // that handler escapes the guard. Several handlers test the FULL url
            // unanchored (cache/clear, maintenance, instrument), so a path prefix
            // (`/web/_gina/…`, `//_gina/…`) and the endpoint path at the END of the
            // query string (`/?next=/_gina/maintenance`) both reached them, and
            // cache/clear, storage/* and release/* match in any case
            // (`/_GINA/storage/gc`). An anchored, case-sensitive test missed all of
            // those. So the guard looks for `/_gina/` anywhere in the full url, in
            // any case — a superset of every write handler on both engines, locked
            // by test/core/admin-write-guard-b708.test.js. Cost: a cross-origin,
            // non-safe BROWSER request to an app URL that merely contains `/_gina/`
            // (in its query, say) is refused too; same-origin and non-browser
            // clients are unaffected.
            //
            // Keep in sync with the core/server.isaac.js twin.
            if (
                /\/_gina\//i.test(request.url)
                && !lib.admin.isSafeMethod(request.method)
                && lib.admin.isCrossOriginWrite(request)
            ) {
                console.warn('[admin] refused a cross-origin write to `' + request.url.split('?')[0] + '` — `' + self.appName + '`');
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.statusCode = 403;
                return response.end(JSON.stringify({ error: 'forbidden', message: 'cross-origin write to a /_gina/* control endpoint is refused' }));
            }

            // #B709 — the admin-gated handlers below (metrics, info, cache/*,
            // maintenance) match this query-free path EXACTLY — the root form, or the
            // bundle's own webroot form — never the raw url: a nested endpoint path,
            // the endpoint path in a query string, another letter case or an empty
            // leading segment reaches none of them. storage/* and release/* stay
            // anchored on the url, case-sensitive, with no webroot form. Keep in sync
            // with the core/server.isaac.js twin.
            var _ginaCtlPath = lib.admin.controlPath(request.originalUrl || request.url, self.conf[self.appName][self.env].server.webroot);

            // ── /_gina/health/check — liveness probe (always-on, UNGATED) ───────────────
            // (MS2) Engine-agnostic mirror of the Isaac handler (server.isaac.js, the
            // `_healthMethod` block). GET or HEAD, returns {status:"healthy", timestamp}.
            // Deliberately UNGATED — no dev gate and no admin/metrics IP allowlist: it
            // exposes no process state, and liveness probes (kubelet, Docker HEALTHCHECK,
            // LB) originate off-loopback, so an allowlist would defeat the endpoint's
            // purpose. Uses the express idiom (setHeader/statusCode/end), NOT the Isaac
            // stream / _setPoweredByHeader. Kept in sync with the isaac fast-path per the
            // /_gina/* built-in endpoint rule.
            // #B717 — a query string no longer misses the handler (`(?:\?|$)`, the idiom of the
            // instrument and agent handlers): on express request.url still carries it here.
            // #B718 — HEAD is answered too (a load balancer may probe with HEAD): the same
            // status and headers plus content-length, no body.
            // #B712 — `^[^?]*`: the endpoint path must end the url's PATH, so a page whose query
            // string ends in it (`/web/?next=/_gina/health/check`) is answered by the page. Any
            // prefix still reaches it (a probe under the webroot). jobs, instrument and the dev
            // endpoints carry the same anchor; the agent upgrade listener tests the query-free path.
            var _healthMethod = request.method.toUpperCase();
            if (
                ( _healthMethod === 'GET' || _healthMethod === 'HEAD' )
                && /^[^?]*\/_gina\/health\/check(?:\?|$)/i.test(request.url)
            ) {
                var _healthBody = JSON.stringify({ status: 'healthy', timestamp: new Date().toISOString() });
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('pragma',        'no-cache');
                response.setHeader('expires',       '0');
                response.statusCode = 200;
                if ( _healthMethod === 'HEAD' ) {
                    response.setHeader('content-length', Buffer.byteLength(_healthBody));
                    return response.end();
                }
                return response.end(_healthBody);
            }

            // ── /_gina/assets/routing.json — client routing map (always-on, public) ─────
            // (#B212) Engine-agnostic mirror of the Isaac fast-path (server.isaac.js
            // ~:2079). Under isaac the fast-path answers first with the precompressed
            // file variants, so this handler is what serves the map under any other
            // engine (express) — where the asset previously fell through to routing
            // and 404'd, and the client (no response.ok check — #B213) then installed
            // the 404 JSON body AS its routing table. Serves the maps built once at
            // init by buildClientRoutingAssets(). GET only + the isaac header set;
            // X-Powered-By / X-Request-Id are already emitted above for every
            // onInstance response, so they are inherited, not re-set.
            if (
                request.method.toUpperCase() === 'GET'
                // #P48 — the path alone: a versioned fetch carries `?v=<token>`
                && /\/_gina\/assets\/routing\.json$/i.test(request.url.split('?')[0])
                && self._clientRoutingAssets
            ) {
                // #B65-twin — per-request proxied classification (keep in sync with
                // the core/server.isaac.js #B65 block + the core/router.js #B67 twin):
                // proxied iff the inbound Host is port-less (heuristic, disabled by
                // process.gina._proxyRequireForwarded — #B152) OR an explicit
                // X-Forwarded-Host is present. Computed inline because the #B65 stamp
                // (request._ginaIsProxyHost) is isaac-request-path-only and the #B67
                // twin runs at routing time — after this handler.
                var _croutHost    = request.headers.host || request.headers[':authority'];
                var _croutProxied = (
                    ( _croutHost && !/\:[0-9]+$/.test(_croutHost)
                        && process.gina._proxyRequireForwarded !== true )
                    || request.headers['x-forwarded-host']
                ) ? true : false;
                var _croutEtag = ( _croutProxied === true )
                    ? self._clientRoutingAssets.strippedEtag
                    : self._clientRoutingAssets.fullEtag;
                response.setHeader('content-type', 'application/json; charset=utf8');
                response.setHeader('vary', 'Origin');
                // #B66 — a shared cache must not cross-serve the stripped (proxied) and
                // full (raw) variants under the same URL; mark the proxied variant
                // private. Slice 3 (#SPA1): `no-cache` = revalidate-before-use — the
                // per-variant weak ETag turns each page boot into one conditional GET
                // (usually a 304), so a restart's new route table reaches returning
                // browsers immediately instead of after a 24h max-age window.
                response.setHeader('cache-control', ( _croutProxied === true ) ? 'private, no-cache' : 'public, no-cache');
                // #P48 — a request naming the token of the variant it is served (the
                // page's `data-gina-routing-v`) may keep the table for a year: a
                // routing change mints a new token, which the next page names. Read
                // off the original URL (Express may have query-stripped request.url).
                var _croutVersion = lib.sri.getRequestedVersion(request.originalUrl || request.url);
                if (
                    _croutVersion
                    && _croutVersion === ( ( _croutProxied === true ) ? self._clientRoutingAssets.strippedVersion : self._clientRoutingAssets.fullVersion )
                ) {
                    response.setHeader('cache-control', ( ( _croutProxied === true ) ? 'private' : 'public' ) + ', max-age=31536000, immutable');
                }
                response.setHeader('x-content-type-options', 'nosniff');
                response.setHeader('x-frame-options', 'DENY');
                response.setHeader('x-xss-protection', '1; mode=block');
                response.setHeader('etag', _croutEtag);
                if ( request.headers['if-none-match'] === _croutEtag ) {
                    response.statusCode = 304;
                    return response.end();
                }
                response.statusCode = 200;
                return response.end( ( _croutProxied === true ) ? self._clientRoutingAssets.stripped : self._clientRoutingAssets.full );
            }

            // ── /_gina/metrics — Prometheus exposition (always-on, opt-in via app.json) ──
            // (#OBS1 slice 2) Engine-agnostic mirror of the Isaac handler. Method gate
            // is GET only; IP allowlist comes from app.json `metrics.allowFrom` (default
            // loopback). 503 when metrics.enabled is false in app.json.
            if (
                request.method.toUpperCase() === 'GET'
                && /^\/_gina\/metrics$/.test(_ginaCtlPath)
            ) {
                if ( !lib.metrics.isClientAllowed(request) ) {
                    response.setHeader('content-type',  'application/json; charset=utf8');
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/metrics: client IP not in app.json metrics.allowFrom' }));
                }
                if ( !lib.metrics.isEnabled() ) {
                    response.setHeader('content-type',  'text/plain; version=0.0.4; charset=utf-8');
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.statusCode = 503;
                    return response.end('# /_gina/metrics — metrics not enabled\n# set app.json metrics.enabled to true and install prom-client (npm install prom-client)\n');
                }
                return lib.metrics.getMetrics().then(function(_metricsText) {
                    response.setHeader('content-type',  'text/plain; version=0.0.4; charset=utf-8');
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    return response.end(_metricsText);
                }).catch(function(_metricsErr) {
                    response.setHeader('content-type',  'application/json; charset=utf8');
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.statusCode = 500;
                    return response.end(JSON.stringify({ error: 'metrics_error', message: _metricsErr.message || String(_metricsErr) }));
                });
            }

            // ── /_gina/info — process/runtime state (always-on, admin-gated) ─────────
            // (#S7) Engine-agnostic mirror of the Isaac handler. GET only. The IP
            // allowlist comes from app.json `admin.allowFrom` (default loopback) via
            // process.gina._adminAllowList; 403 JSON on deny. The `http2` block is
            // Isaac-only (the Express engine has no HTTP/2 session metrics —
            // _h2Metrics is undefined here), so it degrades to omitted under Express.
            if (
                request.method.toUpperCase() === 'GET'
                && /^\/_gina\/info$/.test(_ginaCtlPath)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('pragma',  'no-cache');
                response.setHeader('expires', '0');
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/info: client IP not in app.json admin.allowFrom' }));
                }
                var infoPayload = {
                    "cache-is-enabled": self.instance._cacheIsEnabled,
                    "memory"  : process.memoryUsage(),
                    "uptime"  : process.uptime(),
                    "version" : process.version
                };
                if (self.instance._h2Metrics) {
                    infoPayload["http2"] = {
                        activeSessions    : self.instance._h2Metrics.activeSessions,
                        totalStreams      : self.instance._h2Metrics.totalStreams,
                        goawayCount       : self.instance._h2Metrics.goawayCount,
                        rstCount          : self.instance._h2Metrics.rstCount,
                        rapidResetBlocked : self.instance._h2Metrics.rapidResetBlocked,
                        extendedConnect   : self.instance._h2Metrics.extendedConnect
                    };
                }
                return response.end(JSON.stringify(infoPayload));
            }

            // ── /_gina/cache/stats — cache statistics (always-on, admin-gated) ───────
            // (#S7) Engine-agnostic mirror of the Isaac handler. GET only. Same admin
            // IP allowlist as /_gina/info. Builds a Cache view over the shared
            // self.instance._cached Map and returns its stats(); 403 JSON on deny.
            if (
                request.method.toUpperCase() === 'GET'
                && /^\/_gina\/cache\/stats$/.test(_ginaCtlPath)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('pragma',  'no-cache');
                response.setHeader('expires', '0');
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/cache/stats: client IP not in app.json admin.allowFrom' }));
                }
                var _cacheStatsView = new lib.Cache();
                _cacheStatsView.from(self.instance._cached);
                var _cacheStatsPayload = _cacheStatsView.stats();
                // #RC5 — L2 (redis) health when a render-cache store was wired at boot
                // (gna.js #RC4): an ADDITIVE `l2` field — absent on memory/fs-only
                // bundles, so existing consumers of { size, entries } are untouched.
                // health() is sync (an ioredis status-property read, no network), so
                // the admin endpoint can never hang on a dead redis.
                if ( process.gina && process.gina._renderCacheStore
                        && typeof(process.gina._renderCacheStore.health) === 'function' ) {
                    _cacheStatsPayload.l2 = process.gina._renderCacheStore.health();
                }
                return response.end(JSON.stringify(_cacheStatsPayload));
            }

            // ── /_gina/cache/clear — flush the render/output cache (always-on, admin-gated) ──
            // (#RC) Engine-agnostic mirror of the Isaac handler. POST only — a
            // cache flush is a mutation, never a safe/idempotent GET (a GET could
            // be fired by a prefetch/crawler). Same admin IP allowlist as
            // /_gina/cache/stats. Scoped to the static:/data: output namespaces
            // via lib.RenderCache.clear() — never wipes swig: compiled templates
            // or http2session: entries. Optional ?bundle=<name> restricts the
            // flush to one bundle; optional ?event=<name> evicts only the entries
            // registered to that event (the route's cache.invalidateOnEvents) and
            // takes precedence over ?bundle. Current-namespace fs bodies are removed
            // via the entries' cleanup fns; old-namespace fs orphans are reclaimed by
            // the CLI (gina cache:clear), not in-process.
            if (
                request.method.toUpperCase() === 'POST'
                && /^\/_gina\/cache\/clear$/.test(_ginaCtlPath)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('pragma',  'no-cache');
                response.setHeader('expires', '0');
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/cache/clear: client IP not in app.json admin.allowFrom' }));
                }
                var _cacheClearBundle = null;
                var _cacheClearEvent  = null;
                var _cacheClearQi     = request.url.indexOf('?');
                if ( _cacheClearQi > -1 ) {
                    var _cacheClearQs = new URLSearchParams(request.url.slice(_cacheClearQi + 1));
                    _cacheClearBundle = _cacheClearQs.get('bundle') || null;
                    _cacheClearEvent  = _cacheClearQs.get('event')  || null;
                }
                var _cacheClearView = new lib.RenderCache();
                _cacheClearView.from(self.instance._cached);
                // `event` wins over `bundle`. Load-bearing: `event` used to be an
                // unread param, so ?event=<name> fell through with bundle === null and
                // silently flushed EVERY bundle's output cache — the opposite of the
                // narrow eviction the caller asked for.
                if ( _cacheClearEvent ) {
                    var _cacheEvicted = _cacheClearView.invalidateByEvent(_cacheClearEvent);
                    return response.end(JSON.stringify({ ok: true, event: _cacheClearEvent, cleared: _cacheEvicted }));
                }
                var _cacheCleared = _cacheClearView.clear(_cacheClearBundle);
                return response.end(JSON.stringify({ ok: true, bundle: _cacheClearBundle, cleared: _cacheCleared }));
            }

            // ── /_gina/jobs/:id — async-job status (always-on, state-only) ──────────
            // (#AI6 slice 3) Engine-agnostic mirror of the Isaac handler. GET only.
            // Returns lib.job.toStatusView (id + state + timestamps) — never the
            // result / error payload (authenticated result retrieval goes through a
            // user route via self.jobStatus). 404 for an unknown / malformed id.
            // #B712 — `^[^?]*`: the job path must be the url's path, never its query string.
            var _ginaJobsMatch = (request.method.toUpperCase() === 'GET')
                ? request.url.match(/^[^?]*\/_gina\/jobs\/([A-Za-z0-9_-]+)\/?(\?.*)?$/)
                : null;
            if ( _ginaJobsMatch ) {
                var _ginaJobId = _ginaJobsMatch[1];
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                return lib.job.get(_ginaJobId, function(_jErr, _jRec) {
                    if (_jErr || !_jRec) {
                        response.statusCode = 404;
                        return response.end(JSON.stringify({ error: 'not_found', message: '/_gina/jobs/' + _ginaJobId + ': unknown job id' }));
                    }
                    return response.end(JSON.stringify(lib.job.toStatusView(_jRec)));
                });
            }

            // ── /_gina/storage/* — storage maintenance (#STO1 CLI slice; always-on, admin-gated) ──
            // Engine-agnostic ONLY — no isaac fast-path, per the /_gina/agent
            // precedent (the isaac instance runs this same onRequest chain, so
            // one handler covers both engines). Same admin IP allowlist as
            // /_gina/info & /_gina/cache/* — the surface discloses filesystem
            // ROOTS and gc DELETES, the /_gina/cache/stats class. NO dev gate:
            // operational tooling. Patterns are ^-anchored (the RW-F9 lesson —
            // unanchored, any URL that merely EMBEDS the path would match).
            // No fix-over-HTTP: verify's racy half stays offline where it is
            // safe by construction — the running process serves REPORTS, and
            // the gc sweep is the one sanctioned mutation.
            //
            // #B710 — the query (`?driver=`, `?dryRun=`) is read from
            // `request.originalUrl`, never `request.url`: isaac parses the query
            // into `request.query` and then strips it from `request.url` before
            // it hands the request to this chain (the catch-all dispatch in
            // core/server.isaac.js), so on the default engine these handlers saw
            // no query at all — `gc?dryRun=1` ran a REAL collection over every
            // driver, and all three ignored `?driver=`. `originalUrl` is the full
            // URL on both engines (isaac sets it at its listener top, Express
            // natively); the URL tests below stay on `request.url`. Not
            // `request.query`: isaac coerces `true`/`on` and JSON-looking values
            // while Express parses with qs — one URLSearchParams read keeps one
            // meaning on both. Locked by
            // test/integration/container-boot-storage-query-b710.test.js.
            //
            // GET /_gina/storage/stats?driver=<name>
            //   → { configured, drivers: [ {name, strategy, root, capabilities,
            //     store: {objects, refcounted, zeroRefPending, inline, bytes}|null }
            //     | {name, error} ] } — the driver's own stats() shape, verbatim.
            if (
                request.method.toUpperCase() === 'GET'
                && /^\/_gina\/storage\/stats(\?.*)?$/.test(request.url)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('pragma',  'no-cache');
                response.setHeader('expires', '0');
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/storage/stats: client IP not in app.json admin.allowFrom' }));
                }
                var _stoStatsNames  = lib.storage.list();
                var _stoStatsDriver = null;
                var _stoStatsUrl    = request.originalUrl || request.url; // #B710
                var _stoStatsQi     = _stoStatsUrl.indexOf('?');
                if ( _stoStatsQi > -1 ) {
                    _stoStatsDriver = new URLSearchParams(_stoStatsUrl.slice(_stoStatsQi + 1)).get('driver') || null;
                }
                if ( _stoStatsDriver ) {
                    if ( _stoStatsNames.indexOf(_stoStatsDriver) < 0 ) {
                        response.statusCode = 404;
                        return response.end(JSON.stringify({ error: 'not_found', message: '/_gina/storage/stats: no driver `' + _stoStatsDriver + '` (configured: ' + (_stoStatsNames.join(', ') || 'none') + ')' }));
                    }
                    _stoStatsNames = [ _stoStatsDriver ];
                }
                var _stoStatsOut  = { configured: lib.storage.isStarted(), drivers: [] };
                var _stoStatsNext = function(_stoI) {
                    if ( _stoI >= _stoStatsNames.length ) {
                        return response.end(JSON.stringify(_stoStatsOut));
                    }
                    lib.storage.get(_stoStatsNames[_stoI]).stats(function(_stoErr, _stoView) {
                        _stoStatsOut.drivers.push(_stoErr
                            ? { name: _stoStatsNames[_stoI], error: _stoErr.message || String(_stoErr) }
                            : _stoView);
                        _stoStatsNext(_stoI + 1);
                    });
                };
                return _stoStatsNext(0);
            }

            // POST /_gina/storage/gc?dryRun=1&driver=<name> — POST only: a gc
            // pass is a mutation (a prefetch/crawler must never fire it — the
            // /_gina/cache/clear rationale). `dryRun=1` lists what a real pass
            // would collect and touches NOTHING. A real pass LOOPS sweepNow()
            // until the driver reports `drained` (each pass is batch-capped),
            // bounded so a pathological store cannot pin the request forever.
            // A driver without a sweep (sharded) is named-and-skipped, never
            // an error — the design's "no sweep" is a strategy fact.
            if (
                request.method.toUpperCase() === 'POST'
                && /^\/_gina\/storage\/gc(\?.*)?$/.test(request.url)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('pragma',  'no-cache');
                response.setHeader('expires', '0');
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/storage/gc: client IP not in app.json admin.allowFrom' }));
                }
                var _stoGcNames  = lib.storage.list();
                var _stoGcDriver = null;
                var _stoGcDry    = false;
                var _stoGcUrl    = request.originalUrl || request.url; // #B710
                var _stoGcQi     = _stoGcUrl.indexOf('?');
                if ( _stoGcQi > -1 ) {
                    var _stoGcQs = new URLSearchParams(_stoGcUrl.slice(_stoGcQi + 1));
                    _stoGcDriver = _stoGcQs.get('driver') || null;
                    _stoGcDry    = ( _stoGcQs.get('dryRun') === '1' || _stoGcQs.get('dryRun') === 'true' );
                }
                if ( _stoGcDriver ) {
                    if ( _stoGcNames.indexOf(_stoGcDriver) < 0 ) {
                        response.statusCode = 404;
                        return response.end(JSON.stringify({ error: 'not_found', message: '/_gina/storage/gc: no driver `' + _stoGcDriver + '` (configured: ' + (_stoGcNames.join(', ') || 'none') + ')' }));
                    }
                    _stoGcNames = [ _stoGcDriver ];
                }
                var _stoGcOut  = { configured: lib.storage.isStarted(), dryRun: _stoGcDry, drivers: [] };
                var _stoGcNext = function(_stoI) {
                    if ( _stoI >= _stoGcNames.length ) {
                        return response.end(JSON.stringify(_stoGcOut));
                    }
                    var _stoGcName = _stoGcNames[_stoI];
                    var _stoGcDrv  = lib.storage.get(_stoGcName);
                    if ( typeof _stoGcDrv.sweepNow !== 'function' ) {
                        _stoGcOut.drivers.push({ name: _stoGcName, skipped: true, reason: 'this driver\'s strategy has no sweep (only `cas` collects garbage)' });
                        return _stoGcNext(_stoI + 1);
                    }
                    if ( _stoGcDry ) {
                        return _stoGcDrv.sweepNow({ dryRun: true }, function(_stoErr, _stoRes) {
                            _stoGcOut.drivers.push(_stoErr
                                ? { name: _stoGcName, error: _stoErr.message || String(_stoErr) }
                                : { name: _stoGcName, collectable: _stoRes.collectable, drained: _stoRes.drained });
                            _stoGcNext(_stoI + 1);
                        });
                    }
                    // full drain: loop the batch-capped pass until `drained`,
                    // hard-bounded at 1000 passes (100k blobs per request)
                    var _stoGcTotal  = 0;
                    var _stoGcPasses = 0;
                    var _stoGcLoop   = function() {
                        _stoGcDrv.sweepNow(function(_stoErr, _stoRes) {
                            if (_stoErr) {
                                _stoGcOut.drivers.push({ name: _stoGcName, error: _stoErr.message || String(_stoErr) });
                                return _stoGcNext(_stoI + 1);
                            }
                            _stoGcTotal += _stoRes.collected;
                            _stoGcPasses++;
                            if ( !_stoRes.drained && _stoGcPasses < 1000 ) {
                                return setImmediate(_stoGcLoop);
                            }
                            _stoGcOut.drivers.push({ name: _stoGcName, collected: _stoGcTotal, drained: _stoRes.drained, passes: _stoGcPasses });
                            _stoGcNext(_stoI + 1);
                        });
                    };
                    _stoGcLoop();
                };
                return _stoGcNext(0);
            }

            // GET /_gina/storage/verify?driver=<name> — REPORT-ONLY over HTTP,
            // deliberately: `fix` is not even parsed here (the CLI refuses
            // --fix while the bundle runs, and this handler is what makes that
            // refusal structural rather than advisory). A driver without
            // verify (sharded, v1) is named-and-skipped, never an error.
            if (
                request.method.toUpperCase() === 'GET'
                && /^\/_gina\/storage\/verify(\?.*)?$/.test(request.url)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('pragma',  'no-cache');
                response.setHeader('expires', '0');
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/storage/verify: client IP not in app.json admin.allowFrom' }));
                }
                var _stoVerNames  = lib.storage.list();
                var _stoVerDriver = null;
                var _stoVerUrl    = request.originalUrl || request.url; // #B710
                var _stoVerQi     = _stoVerUrl.indexOf('?');
                if ( _stoVerQi > -1 ) {
                    _stoVerDriver = new URLSearchParams(_stoVerUrl.slice(_stoVerQi + 1)).get('driver') || null;
                }
                if ( _stoVerDriver ) {
                    if ( _stoVerNames.indexOf(_stoVerDriver) < 0 ) {
                        response.statusCode = 404;
                        return response.end(JSON.stringify({ error: 'not_found', message: '/_gina/storage/verify: no driver `' + _stoVerDriver + '` (configured: ' + (_stoVerNames.join(', ') || 'none') + ')' }));
                    }
                    _stoVerNames = [ _stoVerDriver ];
                }
                var _stoVerOut  = { configured: lib.storage.isStarted(), drivers: [] };
                var _stoVerNext = function(_stoI) {
                    if ( _stoI >= _stoVerNames.length ) {
                        return response.end(JSON.stringify(_stoVerOut));
                    }
                    var _stoVerName = _stoVerNames[_stoI];
                    var _stoVerDrv  = lib.storage.get(_stoVerName);
                    if ( typeof _stoVerDrv.verify !== 'function' ) {
                        _stoVerOut.drivers.push({ name: _stoVerName, skipped: true, reason: 'verify is cas-only in v1' });
                        return _stoVerNext(_stoI + 1);
                    }
                    _stoVerDrv.verify(function(_stoErr, _stoRep) {
                        _stoVerOut.drivers.push(_stoErr
                            ? { name: _stoVerName, error: _stoErr.message || String(_stoErr) }
                            : _stoRep);
                        _stoVerNext(_stoI + 1);
                    });
                };
                return _stoVerNext(0);
            }

            // ── /_gina/release/* — stale built-release watch (#RWATCH) ──────────
            // Present ONLY when the service armed at boot (local scope + non-dev +
            // server.releaseWatch.enabled) — when inactive the URLs fall through to
            // routing and 404 naturally (surface invisible). Same admin IP allowlist
            // as /_gina/info & /_gina/cache/* (app.json admin.allowFrom — loopback
            // by default). Engine-agnostic handlers; the Isaac fast-path mirrors
            // these — keep methods + shapes identical across engines.
            if (
                lib.releaseWatch.isActive()
                && request.method.toUpperCase() === 'GET'
                // #B717 — `(?:\?|$)`: a query string no longer misses the handler
                && /^\/_gina\/release\/status(?:\?|$)/.test(request.url)
            ) {
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.setHeader('content-type', 'application/json; charset=utf8');
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/release/status: client IP not in app.json admin.allowFrom' }));
                }
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                return response.end(JSON.stringify(lib.releaseWatch.getStatus()));
            }

            // POST only — a rebuild is a mutation. ?restart=auto|skip|force; `force`
            // against an ALREADY-WAITING idle gate opens the gate instead of
            // starting a new pipeline. 409 when a rebuild is already running.
            if (
                lib.releaseWatch.isActive()
                && request.method.toUpperCase() === 'POST'
                && /^\/_gina\/release\/rebuild(\?.*)?$/.test(request.url)
            ) {
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.setHeader('content-type', 'application/json; charset=utf8');
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/release/rebuild: client IP not in app.json admin.allowFrom' }));
                }
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                var _rwRestartMatch = request.url.match(/[?&]restart=(auto|skip|force)\b/i);
                var _rwRestart      = _rwRestartMatch ? _rwRestartMatch[1].toLowerCase() : 'auto';
                var _rwStatusNow    = lib.releaseWatch.getStatus();
                if ( _rwRestart === 'force' && _rwStatusNow && _rwStatusNow.action && _rwStatusNow.action.state === 'waiting' ) {
                    return response.end(JSON.stringify({ accepted: true, forcedGate: lib.releaseWatch.forceRestartGate() }));
                }
                var _rwResult = lib.releaseWatch.requestRebuild({ restart: _rwRestart, requestedBy: 'operator' });
                if ( !_rwResult.accepted ) {
                    response.statusCode = 409;
                }
                return response.end(JSON.stringify(_rwResult));
            }

            // SSE — mirrors the /_gina/logs stream shape: registers a closer in
            // process.gina._sseConnections so the SIGTERM drain (lib/proc.js) and
            // the release-watch restart executor can end it before server.close().
            if (
                lib.releaseWatch.isActive()
                && request.method.toUpperCase() === 'GET'
                // #B717 — `(?:\?|$)`: a query string no longer misses the handler
                && /^\/_gina\/release\/events(?:\?|$)/.test(request.url)
            ) {
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.setHeader('content-type', 'application/json; charset=utf8');
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/release/events: client IP not in app.json admin.allowFrom' }));
                }
                response.setHeader('content-type', 'text/event-stream; charset=utf-8');
                response.setHeader('cache-control', 'no-cache, no-store');
                response.setHeader('connection', 'keep-alive');
                response.setHeader('x-content-type-options', 'nosniff');
                // Initial SSE comment to establish the connection
                response.write(':ok\n\n');

                var _rwSseSend = function(evt) {
                    try {
                        response.write('data: ' + JSON.stringify(evt) + '\n\n');
                    } catch (e) { /* connection may be closing */ }
                };
                // initial frame: the current status snapshot
                _rwSseSend({ type: 'status', data: lib.releaseWatch.getStatus(), at: Date.now() });
                var _rwUnsubscribe = lib.releaseWatch.subscribe(_rwSseSend);

                if (!process.gina._sseConnections) process.gina._sseConnections = new Set();
                var _rwSseClose = function() {
                    if (_rwUnsubscribe) { try { _rwUnsubscribe(); } catch (e) {} }
                    process.gina._sseConnections.delete(_rwSseClose);
                    try { response.end(); } catch (e) {}
                };
                process.gina._sseConnections.add(_rwSseClose);
                request.on('close', _rwSseClose);

                console.info(request.method + ' [200] ' + request.url + ' (SSE)');
                return; // keep the connection open — do not call response.end()
            }

            // ── /_gina/maintenance — maintenance-mode control (always-on, admin-gated) ──
            // (#MAINT1) GET returns status; POST {enable:bool[,ttlSeconds,retryAfter,
            // message]} flips it. Admin IP-allowlist gated like /_gina/info and the
            // cache/storage families — NOT key-gated like /_gina/instrument, because
            // this is an operational switch rather than a data-capture toggle, and it
            // must stay reachable from the host or the pod (`curl` against the bundle
            // port — there is no maintenance CLI command). A caller relayed by a proxy
            // on the bundle's own host is refused (#B709, lib/admin).
            //
            // Deliberately declared ABOVE the maintenance gate itself, so an operator
            // can always reach their own off switch while the window is open.
            //
            // The runtime override is NOT persisted: a restart returns the bundle to
            // its configured state. `ttlSeconds` is a dead-man switch — when it
            // expires the bundle reverts to CONFIG (not to "off"), so a forgotten
            // timer can never re-open a site settings.json says is closed. A PRESENT
            // `ttlSeconds` must be an integer in 1..86400 or the request is refused 400
            // (#B498) — it is never silently dropped or clamped.
            //
            // Keep in sync with the core/server.isaac.js twin.
            if (
                ( request.method.toUpperCase() === 'GET' || request.method.toUpperCase() === 'POST' )
                && /^\/_gina\/maintenance$/.test(_ginaCtlPath)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                if ( !lib.admin.isClientAllowed(request) ) {
                    response.statusCode = 403;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/maintenance: client IP not in app.json admin.allowFrom' }));
                }

                var _mtCtl = self.instance._maintenance;
                if ( !_mtCtl ) {
                    response.statusCode = 503;
                    return response.end(JSON.stringify({ error: 'unavailable', message: '/_gina/maintenance: state not initialised' }));
                }

                // The status payload NEVER carries bypassKey — only whether one is
                // configured, which is what an operator actually needs to know
                // before closing a site they might then be unable to browse.
                // `source` resolves runtime > env > config: 'env' = closed by
                // GINA_MAINTENANCE at boot (folded into config,
                // so a live toggle still wins — hence the order).
                var _mtStatus = function() {
                    var _now = Date.now();
                    var _eff = lib.maintenance.effectiveConf(_mtCtl, _now);
                    var _rt  = _mtCtl.runtime;
                    var _rtLive = !!( _rt && !( typeof(_rt.until) == 'number' && _rt.until <= _now ) );
                    return {
                        bundle       : self.appName,
                        // Per PROCESS: this payload describes the process that answered, never
                        // a deployment. The runtime override lives in this process's memory —
                        // neither written nor broadcast — so with replicas a POST closes the one
                        // it reached. pid + hostname (the pod name under k8s) let an operator
                        // fanning the POST out read back which processes applied it.
                        pid          : process.pid,
                        hostname     : os.hostname(),
                        active       : lib.maintenance.isActive(_mtCtl, _now),
                        source       : _rtLive ? 'runtime' : ( _mtCtl.envForced === true ? 'env' : 'config' ),
                        retryAfter   : _eff.retryAfter,
                        message      : _eff.message,
                        until        : ( _rtLive && _rt && typeof(_rt.until) == 'number' ) ? new Date(_rt.until).toISOString() : null,
                        hasBypassKey : !!( _eff.bypassKey && _eff.bypassKey.length ),
                        // replica sync (server.maintenance.store): what THIS process last read, or null
                        sync         : _mtCtl.sync ? { store: _mtCtl.sync.store, key: _mtCtl.sync.key, lastSyncAt: ( typeof(_mtCtl.sync.lastSyncAt) == 'number' ) ? new Date(_mtCtl.sync.lastSyncAt).toISOString() : null, lastError: _mtCtl.sync.lastError } : null
                    };
                };

                if ( request.method.toUpperCase() === 'GET' ) {
                    return response.end(JSON.stringify(_mtStatus()));
                }

                return _readInstrumentBody(request, function(_mbErr, _mbBody) {
                    if ( _mbErr ) {
                        response.statusCode = 400;
                        return response.end(JSON.stringify({ error: 'bad_request', message: '/_gina/maintenance: ' + _mbErr.message }));
                    }
                    if ( !_mbBody || ( _mbBody.enable !== true && _mbBody.enable !== false ) ) {
                        response.statusCode = 400;
                        return response.end(JSON.stringify({ error: 'bad_request', message: '/_gina/maintenance: body must be {"enable":true|false[,"ttlSeconds":N,"retryAfter":N,"message":"…"]}' }));
                    }

                    // #B498 — a PRESENT `ttlSeconds` must be an integer in 1..86400. Anything
                    // else used to be silently ignored, which armed an UNBOUNDED window when the
                    // caller had asked for a bounded one: fail-open on the dead-man switch, with
                    // `until: null` in the response as the only tell. Absent (or null) is still
                    // legal — it means "no timer" and is the documented default. Refused rather
                    // than clamped: a shorter-than-asked window reopens a site mid-deploy, so
                    // unlike the instrument window there is no safe direction to round toward.
                    if ( typeof(_mbBody.ttlSeconds) != 'undefined' && _mbBody.ttlSeconds !== null
                            && !( typeof(_mbBody.ttlSeconds) == 'number' && isFinite(_mbBody.ttlSeconds)
                                && Math.floor(_mbBody.ttlSeconds) === _mbBody.ttlSeconds
                                && _mbBody.ttlSeconds >= 1 && _mbBody.ttlSeconds <= 86400 ) ) {
                        response.statusCode = 400;
                        return response.end(JSON.stringify({ error: 'bad_request', message: '/_gina/maintenance: `ttlSeconds` must be an integer from 1 to 86400 (24h) — for a window that must outlive a day or a restart, set settings.json > server.maintenance.enabled: true' }));
                    }

                    var _rtNew = { active: _mbBody.enable === true, until: null };
                    if ( typeof(_mbBody.ttlSeconds) == 'number' && isFinite(_mbBody.ttlSeconds)
                            && Math.floor(_mbBody.ttlSeconds) === _mbBody.ttlSeconds
                            && _mbBody.ttlSeconds >= 1 && _mbBody.ttlSeconds <= 86400 ) {
                        _rtNew.until = Date.now() + (_mbBody.ttlSeconds * 1000);
                    }
                    if ( typeof(_mbBody.retryAfter) == 'number' ) {
                        _rtNew.retryAfter = _mbBody.retryAfter;
                    }
                    if ( typeof(_mbBody.message) == 'string' ) {
                        _rtNew.message = _mbBody.message;
                    }
                    _mtCtl.runtime = _rtNew;

                    console.warn('[maintenance] `' + self.appName + '` maintenance mode turned '
                        + ( _rtNew.active ? 'ON' : 'OFF' ) + ' via POST /_gina/maintenance'
                        + ( _rtNew.until ? (' until ' + new Date(_rtNew.until).toISOString()) : '' )
                        + ( _mtCtl.store ? (' — written to kv namespace `' + _mtCtl.store.name + '` for the other replicas.') : ' — runtime override, NOT persisted across a restart.' ));

                    // Replica sync (server.maintenance.store): the local apply above is
                    // authoritative for THIS process; the write-through is what the other
                    // replicas poll. A failed write still answers 200 — this process DID
                    // change — with `store.written: false` and the error, because a 5xx
                    // would invite a retry of a POST that already applied here. The
                    // store-less path is byte-for-byte the old one. Keep in sync with the
                    // core/server.isaac.js twin.
                    if ( !_mtCtl.store ) {
                        return response.end(JSON.stringify(_mtStatus()));
                    }
                    var _mtRec = lib.maintenance.buildStoreRecord(_rtNew, { pid: process.pid, hostname: os.hostname() });
                    var _mtTtl = lib.maintenance.storeRecordTtl(_mtRec);
                    return _mtCtl.store.ns.set(_mtCtl.store.key, _mtRec, _mtTtl ? { ttl: _mtTtl } : null).then(function () {
                        if ( _mtCtl.sync ) { _mtCtl.sync.lastSyncAt = Date.now(); _mtCtl.sync.lastError = null; }
                        var _mtOut = _mtStatus();
                        _mtOut.store = { written: true, error: null };
                        response.end(JSON.stringify(_mtOut));
                    }, function (_mtWriteErr) {
                        var _mtWriteMsg = (_mtWriteErr && _mtWriteErr.message) || String(_mtWriteErr);
                        console.warn('[maintenance] `' + self.appName + '` the store write FAILED (' + _mtWriteMsg + ') — applied on this process only; the other replicas were NOT reached');
                        if ( _mtCtl.sync ) { _mtCtl.sync.lastError = _mtWriteMsg; }
                        var _mtOut = _mtStatus();
                        _mtOut.store = { written: false, error: _mtWriteMsg };
                        response.end(JSON.stringify(_mtOut));
                    }).catch(function (_mtLateErr) {
                        // own every terminal: a throw while answering must not become an unhandled rejection
                        console.warn('[maintenance] `' + self.appName + '` replying after the store write failed: ' + ((_mtLateErr && _mtLateErr.message) || _mtLateErr));
                    });
                });
            }

            // ── /_gina/instrument — toggleable instrumentation window (#INS10) ──
            // Opt-in (settings.json inspector.instrumentation.enabled) + key-auth
            // (required EVEN in dev — turning on raw query/flow capture outside dev
            // is more sensitive than the dev-open agent stream). GET returns the
            // window status; POST {enable:bool, ttlSeconds?:int} opens/closes it.
            // When the opt-in is off the block does not match → the request 404s
            // through normal routing (endpoint invisible unless explicitly enabled).
            if (
                process.gina && process.gina._inspectorInstrumentEnabled
                && (request.method.toUpperCase() === 'GET' || request.method.toUpperCase() === 'POST')
                // #B712 — `^[^?]*`: in the url's path, not its query string
                && /^[^?]*\/_gina\/instrument(?:\?|$)/.test(request.url)
            ) {
                response.setHeader('content-type',  'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                response.setHeader('access-control-allow-origin', '*');
                if (!_instrumentKeyValid(request)) {
                    response.statusCode = 401;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/instrument: invalid or missing inspector key' }));
                }
                if (request.method.toUpperCase() === 'GET') {
                    return response.end(JSON.stringify(lib.instrument.status()));
                }
                // POST — mutate the window
                return _readInstrumentBody(request, function(_bErr, _body) {
                    if (_bErr) {
                        response.statusCode = 400;
                        return response.end(JSON.stringify({ error: 'bad_request', message: '/_gina/instrument: ' + _bErr.message }));
                    }
                    if (_body && _body.enable === false) {
                        var _stClose = lib.instrument.close();
                        console.warn('[inspector-instrument] window closed via /_gina/instrument');
                        return response.end(JSON.stringify(_stClose));
                    }
                    if (_body && _body.enable === true) {
                        var _stOpen = lib.instrument.open(_body.ttlSeconds);
                        console.warn('[inspector-instrument] window opened via /_gina/instrument for ' + Math.round(_stOpen.remainingMs / 1000) + 's');
                        return response.end(JSON.stringify(_stOpen));
                    }
                    response.statusCode = 400;
                    return response.end(JSON.stringify({ error: 'bad_request', message: '/_gina/instrument: body must be {"enable":true|false[,"ttlSeconds":N]}' }));
                });
            }

            // ── Inspector SPA — served at /_gina/inspector/ in dev mode ──────────
            if (
                process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true'
                && request.method.toUpperCase() === 'GET'
                // #B712 — `^[^?]*…(?:\?|$)`: in the url's path, and a query string no longer misses it
                && /^[^?]*\/_gina\/inspector(\/[^?]*)?(?:\?|$)/.test(request.url)
            ) {
                // Activate profiling on first Inspector access — one-way flag,
                // stays true until bundle restart. QI (controller.js:257) gates
                // on this; it must be true before any request is processed.
                if (!process.gina._inspectorActive) process.gina._inspectorActive = true;
                var _bmBase = __dirname + '/asset/plugin/dist/vendor/gina/inspector';
                // #B712 — read from the url's path, like the matcher above: a query string that
                // names another Inspector path no longer picks the file
                var _bmPath = request.url.split('?')[0].replace(/^.*\/_gina\/inspector\/?/, '');
                if (!_bmPath || _bmPath === '') _bmPath = 'index.html';

                var _bmMime = {
                    'html':  'text/html; charset=utf8',
                    'js':    'application/javascript; charset=utf8',
                    'css':   'text/css; charset=utf8',
                    'svg':   'image/svg+xml',
                    'woff2': 'font/woff2',
                    'woff':  'font/woff'
                };
                var _bmExt = _bmPath.split('.').pop();
                var _bmFile = _(_bmBase + '/' + _bmPath, true);

                // #B179 — reject any path that canonicalises outside the Inspector
                // asset root, BEFORE any fs access. `_bmPath` is taken straight off
                // `request.url` with no `..` handling, and `_()` NORMALISES
                // traversal (helpers/path.js:87) rather than rejecting it — so a
                // request-target carrying a literal `..` otherwise resolves to any
                // absolute path the bundle process can read. Falls through to the
                // same 404 as a missing file — no distinct signal. Same guard as
                // the #B64 static resolvers above.
                if (confineToBase(_bmFile, _bmBase) !== null && fs.existsSync(_bmFile)) {
                    var _bmBinary = /^(woff2?|png|ico|gif|jpe?g)$/.test(_bmExt);
                    response.setHeader('content-type', _bmMime[_bmExt] || 'application/octet-stream');
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.setHeader('x-content-type-options', 'nosniff');
                    response.setHeader('access-control-allow-origin', '*');
                    console.info(request.method + ' [200] ' + request.url);
                    return response.end(fs.readFileSync(_bmFile, _bmBinary ? undefined : 'utf8'));
                }
                // Fall through to 404 if file not found
            }

            // ── Server-side log streaming — SSE at /_gina/logs in dev mode ──
            if (
                process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true'
                && request.method.toUpperCase() === 'GET'
                // #B712 — `^[^?]*…(?:\?|$)`: in the url's path, and a query string no longer misses it
                && /^[^?]*\/_gina\/logs(?:\?|$)/.test(request.url)
            ) {
                if (!process.gina._inspectorActive) process.gina._inspectorActive = true;
                var _ansiRe = /\x1B\[\d+m/g;

                response.setHeader('content-type', 'text/event-stream; charset=utf-8');
                response.setHeader('cache-control', 'no-cache, no-store');
                response.setHeader('connection', 'keep-alive');
                response.setHeader('access-control-allow-origin', '*');
                response.setHeader('x-content-type-options', 'nosniff');
                // Initial SSE comment to establish the connection
                response.write(':ok\n\n');

                var _sseLogListener = function(payload) {
                    try {
                        var entry = JSON.parse(payload);
                        var level = entry.level === 'catch' ? 'log' : (entry.level || 'log');
                        var msg   = (entry.content || '').replace(_ansiRe, '').replace(/\n$/, '');
                        if (!msg) return;
                        var evt = JSON.stringify({
                            t: Date.now(),
                            l: level,
                            b: entry.group || '',
                            s: msg,
                            src: 'server'
                        });
                        response.write('data: ' + evt + '\n\n');
                    } catch (e) { /* connection may be closing */ }
                };

                if (!process.gina._sseConnections) process.gina._sseConnections = new Set();
                var _sseClose = function() {
                    process.removeListener('logger#default', _sseLogListener);
                    process.gina._sseConnections.delete(_sseClose);
                    try { response.end(); } catch (e) {}
                };

                process.on('logger#default', _sseLogListener);
                process.gina._sseConnections.add(_sseClose);
                request.on('close', _sseClose);

                console.info(request.method + ' [200] ' + request.url + ' (SSE)');
                return; // keep the connection open — do not call response.end()
            }

            // ── Inspector agent — combined SSE at /_gina/agent in dev mode ──
            // Streams both __ginaData updates and server-side log entries over
            // a single SSE connection. The standalone Inspector connects here
            // instead of using window.opener polling + separate /_gina/logs.
            if (
                (
                    (process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true')
                    || (process.gina && process.gina._inspectorAgentEnabled)
                )
                && request.method.toUpperCase() === 'GET'
                // #B712 — `^[^?]*`: in the url's path, not its query string
                && /^[^?]*\/_gina\/agent(?:\?|$)/.test(request.url)
            ) {
                // #INS9b — outside dev mode the agent endpoint requires a valid
                // key (x-gina-inspector-key header or ?key= query param). In dev
                // it stays open with no key, preserving #INS9a.
                var _agIsDev = (process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true');
                if (!_agIsDev && !_agentKeyValid(request)) {
                    response.setHeader('content-type',  'application/json; charset=utf8');
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.statusCode = 401;
                    return response.end(JSON.stringify({ error: 'forbidden', message: '/_gina/agent: invalid or missing inspector key' }));
                }
                if (!process.gina._inspectorActive) process.gina._inspectorActive = true;
                var _agAnsiRe = /\x1B\[\d+m/g;

                response.setHeader('content-type', 'text/event-stream; charset=utf-8');
                response.setHeader('cache-control', 'no-cache, no-store');
                response.setHeader('connection', 'keep-alive');
                response.setHeader('access-control-allow-origin', '*');
                response.setHeader('x-content-type-options', 'nosniff');
                response.write(':ok\n\n');

                // Send current snapshot immediately if available; otherwise
                // send a lightweight "connected" frame so the Inspector shows
                // the bundle identity without waiting for the first request.
                // #INS10 — only replay the last snapshot in dev OR during an active window;
                // never leak a post-window snapshot to a late authenticated client.
                if ((_agIsDev || lib.instrument.isActive()) && self.instance && self.instance._lastGinaData) {
                    try {
                        response.write('event: data\ndata: ' + JSON.stringify(self.instance._lastGinaData) + '\n\n');
                    } catch (e) {}
                } else {
                    try {
                        var _initEnv = {
                            bundle : self.appName || '',
                            env    : self.env || ''
                        };
                        var _initPayload = { gina: { environment: _initEnv }, user: { environment: _initEnv } };
                        response.write('event: data\ndata: ' + JSON.stringify(_initPayload) + '\n\n');
                    } catch (e) {}
                }

                // Data updates — emitted by render-swig.js on every HTML render
                var _agDataListener = function(payload) {
                    try {
                        response.write('event: data\ndata: ' + JSON.stringify(payload) + '\n\n');
                    } catch (e) {}
                };

                // Log entries — same source as /_gina/logs
                var _agLogListener = function(payload) {
                    try {
                        var entry = JSON.parse(payload);
                        var level = entry.level === 'catch' ? 'log' : (entry.level || 'log');
                        var msg   = (entry.content || '').replace(_agAnsiRe, '').replace(/\n$/, '');
                        if (!msg) return;
                        var evt = JSON.stringify({
                            t: Date.now(),
                            l: level,
                            b: entry.group || '',
                            s: msg,
                            src: 'server'
                        });
                        response.write('event: log\ndata: ' + evt + '\n\n');
                    } catch (e) {}
                };

                // #AISTREAM — live AI token-stream frames (distinct event so the SPA
                // wires incremental appends without touching the data-snapshot path).
                var _agTokenListener = function(payload) {
                    try {
                        response.write('event: token\ndata: ' + JSON.stringify(payload) + '\n\n');
                    } catch (e) {}
                };

                // #EVTBUS — live application-event frames (distinct event so the SPA
                // wires incremental appends, like token).
                var _agEventListener = function(payload) {
                    try {
                        response.write('event: event\ndata: ' + JSON.stringify(payload) + '\n\n');
                    } catch (e) {}
                };

                if (!process.gina._sseConnections) process.gina._sseConnections = new Set();
                var _agClose = function() {
                    process.removeListener('inspector#data', _agDataListener);
                    process.removeListener('logger#default', _agLogListener);
                    process.removeListener('inspector#token', _agTokenListener);
                    process.removeListener('inspector#event', _agEventListener);
                    process.gina._sseConnections.delete(_agClose);
                    try { response.end(); } catch (e) {}
                };

                process.on('inspector#data', _agDataListener);
                process.on('logger#default', _agLogListener);
                process.on('inspector#token', _agTokenListener);
                process.on('inspector#event', _agEventListener);
                process.gina._sseConnections.add(_agClose);
                request.on('close', _agClose);

                console.info(request.method + ' [200] ' + request.url + ' (SSE agent)');
                return;
            }

            // ── Live index introspection — JSON at /_gina/indexes in dev mode ──
            // #QI2 — triggers inspector#indexes event; each SQL connector responds
            // with its live index data. Collector aggregates responses from all
            // active connectors and returns a single JSON payload.
            if (
                process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true'
                && request.method.toUpperCase() === 'GET'
                // #B712 — `^[^?]*…(?:\?|$)`: in the url's path, and a query string no longer misses it
                && /^[^?]*\/_gina\/indexes(?:\?|$)/.test(request.url)
            ) {
                if (!process.gina._inspectorActive) process.gina._inspectorActive = true;

                var _ixListenerCount = process.listenerCount('inspector#indexes');
                if (_ixListenerCount === 0) {
                    response.setHeader('content-type', 'application/json; charset=utf8');
                    response.setHeader('cache-control', 'no-cache, no-store');
                    response.setHeader('access-control-allow-origin', '*');
                    console.info(request.method + ' [200] ' + request.url);
                    return response.end(JSON.stringify({ connectors: {} }));
                }

                var _ixResults   = {};
                var _ixRemaining = _ixListenerCount;
                var _ixResponded = false;

                var _ixRespond = function() {
                    if (_ixResponded) return;
                    _ixResponded = true;
                    clearTimeout(_ixTimeout);
                    var _ixBody = JSON.stringify({ connectors: _ixResults });
                    response.setHeader('content-type', 'application/json; charset=utf8');
                    response.setHeader('cache-control', 'no-cache, no-store');
                    response.setHeader('access-control-allow-origin', '*');
                    console.info(request.method + ' [200] ' + request.url);
                    response.end(_ixBody);
                };

                var _ixCollector = function(err, type, database, indexMap) {
                    if (_ixResponded) return;
                    if (!err && indexMap) {
                        var key = type + ':' + database;
                        _ixResults[key] = { type: type, database: database, tables: indexMap };
                    }
                    if (--_ixRemaining <= 0) _ixRespond();
                };

                var _ixTimeout = setTimeout(_ixRespond, 2000);
                process.emit('inspector#indexes', _ixCollector);
                return;
            }

            // ── Inspector reveal — JSON at /_gina/reveal in dev mode ──
            // #R7 reveal — returns the unredacted snapshot of the most recent
            // __ginaData payload, but ONLY when the bundle is running in the
            // `local` scope. Production / beta / testing bundles never expose
            // raw secrets through this endpoint, even in dev mode. The
            // unredacted snapshot itself is only stored when scope === 'local'
            // (see render-swig.js / render-json.js #R7 reveal block); other
            // scopes leave _lastGinaDataUnredacted as null.
            if (
                process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true'
                && request.method.toUpperCase() === 'GET'
                // #B712 — `^[^?]*…(?:\?|$)`: in the url's path, and a query string no longer misses it
                && /^[^?]*\/_gina\/reveal(?:\?|$)/.test(request.url)
            ) {
                response.setHeader('content-type', 'application/json; charset=utf8');
                response.setHeader('cache-control', 'no-cache, no-store');
                response.setHeader('access-control-allow-origin', '*');

                if (process.env.NODE_SCOPE !== 'local') {
                    response.statusCode = 403;
                    console.info(request.method + ' [403] ' + request.url);
                    return response.end(JSON.stringify({ error: 'reveal forbidden in non-local scope' }));
                }

                if (!self.instance || !self.instance._lastGinaDataUnredacted) {
                    response.statusCode = 404;
                    console.info(request.method + ' [404] ' + request.url);
                    return response.end(JSON.stringify({ error: 'no snapshot available' }));
                }

                console.info(request.method + ' [200] ' + request.url);
                return response.end(JSON.stringify(self.instance._lastGinaDataUnredacted));
            }

            // ── #MAINT1 — maintenance gate (always-on, opt-in) ───────────────────
            // PLACEMENT IS THE FEATURE. It sits here deliberately:
            //
            //   AFTER every /_gina/* handler above — so liveness keeps answering
            //   200 (an orchestrator must NOT restart pods because the operator
            //   declared maintenance; correct k8s maintenance keeps pods READY and
            //   serves the 503 from the app), and so the admin endpoints, metrics
            //   and the maintenance toggle itself stay reachable while the window
            //   is open. Gating them would strand the operator outside their own
            //   off switch.
            //
            //   BEFORE the webroot filter, the static-asset branch below
            //   (`priority to statics`) and all routing — which is exactly what a
            //   middleware-based maintenance mode structurally CANNOT do, since
            //   route middleware runs only after a route matches (core/router.js
            //   processMiddlewares). Below this line, statics would keep serving
            //   200 and an unmatched URL would 404 instead of 503.
            //
            // It is also above BOTH render-cache serve points: isaac's pre-routing
            // L1 read, and the shared handle() L2 read — handle() runs downstream
            // of onRequest(), so this single placement covers it. A cache serve
            // point sitting above a gate is precisely #B158's shape.
            //
            // Cost when off: one property read + one boolean. The #P39-sensitive
            // render path pays nothing for an opt-in it is not using.
            //
            // ⚠️ #B383 — THIS GATE MUST STAY SYNCHRONOUS. Anything added here that
            // defers its decision (await, a callback, a promise, setImmediate)
            // becomes BYPASSABLE, and silently so: an ASYNC gate returns control to
            // the emitter before it has answered, and whatever else listens on the
            // server serves the request underneath it. MEASURED as a 200 bypass in
            // a 6-arm micro-replica whose synchronous arm held at 503, back when
            // gina's own byte-serving 'stream' listener was that other listener.
            // #B566 removed that listener (registered once per instance from the
            // FIRST h2 static request, it served every later static with that
            // request's response headers), so node's compat 'request' listener is
            // now the only one on the emitter — the constraint is kept regardless:
            // it binds any listener a future change registers, not the one measured.
            //
            // The constraint is GENERAL: it binds any future pre-routing gate
            // placed in onRequest(), not just this one.
            //
            // Keep in sync with the core/server.isaac.js twin.
            var _mtState = self.instance && self.instance._maintenance;
            // #B711 — a request the isaac engine's own gate already admitted is not decided again:
            // isaac rewrites an http/1.1 `Host` without its port before handing the request here,
            // so this gate would read a listed direct client as proxied, close the IP arm and
            // answer 503. The mark is only ever set by isaac's gate, on a request it let through
            // (cookie, header or allowlisted-and-not-proxied); Express never sets it.
            if ( _mtState && request._ginaMaintenanceAdmitted !== true && lib.maintenance.isActive(_mtState) ) {
                var _mtNow     = Date.now();
                var _mtConf    = lib.maintenance.effectiveConf(_mtState, _mtNow);
                var _mtVerdict = lib.maintenance.evaluateBypass(
                    request, _mtConf, _mtNow, process.gina._proxyRequireForwarded
                );

                if ( _mtVerdict.allowed ) {
                    if ( _mtVerdict.grant ) {
                        // The operator presented the key in the URL. Hand back a
                        // cookie so the rest of the session needs no secret, then
                        // redirect to the same URL WITHOUT it so the key leaves the
                        // address bar, the history and the Referer.
                        //
                        // The Location is the stripped PATH ONLY — never rebuilt
                        // from Host or any X-Forwarded-* header. #B367 established
                        // those are attacker-controlled; a redirect target built
                        // from them is an open redirect. A relative Location is
                        // resolved against the origin the client already reached,
                        // which is always the right one here.
                        console.warn('[maintenance] bypass granted to a client presenting a valid key (' + _mtVerdict.reason + ') — `' + self.appName + '`');
                        response.setHeader('set-cookie', lib.maintenance.buildBypassCookieHeader(
                            _mtVerdict.cookie, lib.maintenance.isSecureRequest(request)
                        ));
                        response.setHeader('cache-control', 'no-store');
                        response.setHeader('location', _mtVerdict.redirectTo || '/');
                        response.statusCode = 302;
                        return response.end();
                    }
                    // cookie / header / allowlisted-and-not-proxied: straight through.
                } else {
                    if ( _mtVerdict.reason === 'invalid-key' ) {
                        // Never log the presented value — the #B365 precedent for an
                        // asserting client. One line is enough to spot probing.
                        console.warn('[maintenance] a client presented an INVALID bypass key — `' + self.appName + '`');
                    }
                    return _serveMaintenance(request, response, _mtConf);
                }
            }

            // Fixing an express js bug :(
            // express is trying to force : /path/dir => /path/dir/
            // which causes : /path/dir/path/dir/  <---- by trying to add a slash in the end
            // if (
            //     webrootLen > 1
            //     && request.url === self.conf[self.appName][self.env].server.webroot + '/' + self.conf[self.appName][self.env].server.webroot + '/'
            // ) {
            //     request.url = self.conf[self.appName][self.env].server.webroot
            // }

            // #B668 — the express engine keeps the query string in `request.url`
            // (isaac rewrites it to the bare path before dispatch, server.isaac.js):
            // strip it here — after every `/_gina` handler above, which read
            // `?key=` off the full URL, and before the webroot filter, the statics
            // and the routing loop below, which compare `request.url` against rule
            // and file paths, so a query-carrying URL never matched a rule or a
            // static on this engine. The engine's parse is materialised on
            // `request.query` first: the server.express.js accessor reads the URL
            // lazily (#B666), and reading it inside this layer means a throwing
            // `query parser` is a 500 through Express's own catch, never a process
            // exit. `request.originalUrl` keeps the full URL.
            if ( /^express/.test(self.engine) ) {
                var _exQuery = request.query;
                var _exQi    = request.url.indexOf('?');
                if ( _exQi > -1 ) {
                    request.url = request.url.substring(0, _exQi);
                }
                _exQuery = null; _exQi = null;
            }

            // webroot filter
            var isWebrootHandledByRouting =( self.conf[self.appName][self.env].server.webroot == request.url && !fs.existsSync( _(self.conf[self.appName][self.env].publicPath +'/index.html', true) ) ) ? true : false;
            // webrootAutoredirect case
            if (
                request.url == '/'
                && typeof(self.conf[self.appName][self.env].server.webroot) != 'undefined'
                && /^true$/i.test(self.conf[self.appName][self.env].server.webrootAutoredirect)
            ) {
                var routing = self.conf[self.appName][self.env].content.routing;
                if (
                    typeof(routing['webroot@'+self.appName]) != 'undefined'
                    && self.conf[self.appName][self.env].server.webroot == routing['webroot@'+self.appName].webroot
                ) {
                    var urls = routing['webroot@'+self.appName].url.split(',');
                    if ( urls.indexOf('/') > -1 ) {
                        isWebrootHandledByRouting = true;
                    }
                    urls = null;
                }
                routing = null;
            }

            // priority to statics - this portion of code has been duplicated to SuperController : see `isStaticRoute` method
            var staticsArr  = self.conf[self.appName][self.env].publicResources;
            var staticProps = {
                isStaticFilename: false
            };

            if (!isWebrootHandledByRouting) {

                staticProps.firstLevel          = '/' + request.url.split(/\//g)[1] + '/';

                // to be considered as a stativ content, url must content at least 2 caracters after last `.`: .js, .html are ok
                var ext = request.url.match(/(\.([A-Za-z0-9]+){2}|\/)$/);
                var isImage = false;
                if ( typeof(ext) != 'undefined' &&  ext != null) {
                    ext = ext[0];
                    // if image with `@` found
                    if ( /^image/i.test(self.conf[self.appName][self.env].server.coreConfiguration.mime[ext.substring(1)]) ) {
                        isImage = true
                    }
                }
                if (
                    ext != null
                    // and must not be an email
                    && !/^(([^<>()[\]\\.,;:\s@\"]+(\.[^<>()[\]\\.,;:\s@\"]+)*)|(\".+\"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/.test(request.url)
                    // and must be handled by mime.types
                    &&  typeof(self.conf[self.appName][self.env].server.coreConfiguration.mime[ext.substring(1)]) != 'undefined'
                    ||
                    ext != null
                    && isImage

                ) {
                    staticProps.isStaticFilename = true
                }

                ext = null;
                isImage = null;
            }



            // handle resources from public with webroot in url
            if ( staticProps.isStaticFilename && self.conf[self.appName][self.env].server.webroot != '/' && staticProps.firstLevel == self.conf[self.appName][self.env].server.webroot ) {
                var matchedFirstInUrl = request.url.replace(self.conf[self.appName][self.env].server.webroot, '').match(/[A-Za-z0-9_-]+\/?/);
                if ( matchedFirstInUrl && matchedFirstInUrl.length > 0 ) {
                    staticProps.firstLevel = self.conf[self.appName][self.env].server.webroot + matchedFirstInUrl[0]
                }
                matchedFirstInUrl = null;
            }

            if (
                staticProps.isStaticFilename && staticsArr.indexOf(request.url) > -1
                || staticProps.isStaticFilename && staticsArr.indexOf( request.url.replace(request.url.substring(request.url.lastIndexOf('/')+1), '') ) > -1
                || staticProps.isStaticFilename && new RegExp('^'+ staticProps.firstLevel).test(request.url)
                || /\/$/.test(request.url) && !isWebrootHandledByRouting && !/\/engine\.io\//.test(request.url)
            ) {
                // by default - used in `composeHeadersMiddleware`: see Default Global Middlewares (gna.js)
                request.routing = {
                    'url'       : request.url,
                    'method'    : 'GET',
                    'bundle'    : self.appName
                };
                request = checkPreflightRequest(request, response);
                local.request = request; // update request
                // filtered to handle only html for now
                if ( /text\/html/.test(request.headers['accept'])
                    &&  /^isaac/.test(self.engine)
                    && self.instance._expressMiddlewares.length > 0
                    ||
                    request.isPreflightRequest
                    && /^isaac/.test(self.engine)
                    && self.instance._expressMiddlewares.length > 0
                ) {

                    installH2SendShim(response); // #B562
                    // A per-request dispatcher (createNextMiddleware)
                    var nextMiddleware = createNextMiddleware();
                    nextMiddleware._index        = 0;
                    nextMiddleware._count        = self.instance._expressMiddlewares.length-1;
                    nextMiddleware._request      = request;
                    nextMiddleware._response     = response;
                    nextMiddleware._next         = next;
                    nextMiddleware._nextAction   = 'handleStatics';
                    nextMiddleware._staticProps  = staticProps;


                    nextMiddleware()
                } else {
                    handleStatics(staticProps, request, response, next);
                }

            } else { // not a static request
                // #B1076 — the body is read from here on and the router owns the answer: an armed request's
                // early-answer hooks neither discard nor close it (its parse-time stops discard through
                // closeStreamAfterAnswer)
                earlyAnswer.keepOpen(request);
                // Stall observability: the request-entry line (`server.logRequestStart`), written
                // before the body is read. handle() runs only after the body has been parsed and
                // merged, so a request that blocks in that step would leave no line there. The
                // health route, the other /_gina/* endpoints, static files and maintenance answers
                // were given above and write none.
                if ( logRequestStart ) {
                    logRequestEntry(request);
                }
                // Stall watchdog (`server.stallWatchdog`): the request joins the in-flight ring the
                // watchdog names when the main thread blocks, from here — before the body is read,
                // the same scope as the entry line — until its response's finish or close.
                if ( stallWatchdog ) {
                    lib.stallWatchdog.enter(request, response, escapeLogControlChars(request.url));
                }
                // init content
                request.body    = ( typeof(request.body) != 'undefined' ) ? request.body : {};
                request.get     = {};
                request.post    = {};
                request.put     = {};
                request.delete  = {};
                request.patch   = {};
                request.head    = {};
                request.files   = [];
                //request.cookies = {}; // ???
                //request.copy ???



                // multipart wrapper for uploads
                // files are available from your controller or any middlewares:
                //  @param {object} req.files
                // #B103 — flag computed once at the request prologue (where it also
                // gates request.setEncoding: a multipart body must stay RAW for busboy).
                // was: if ( /multipart\/form-data;/.test(request.headers['content-type']) ) {
                if ( request.isMultipart ) {
                    // TODO - get options from settings.json & settings.{env}.json ...
                    // -> https://github.com/mscdex/busboy
                    var opt = self.conf[self.appName][self.env].content.settings.upload;
                    // checking size
                    // #B51 (2026-06-16) — parse the maxFieldsSize unit suffix into bytes.
                    // was: var maxSize  = parseInt(opt.maxFieldsSize);
                    //      var fileSize = request.headers["content-length"]/1024/1024; //MB
                    // parseInt("512K") => 512, compared against content-length/1024/1024 (MB), so
                    // "512K" silently meant 512 MB. parseSize reads B/KB/MB/GB (case-insensitive)
                    // into bytes; a BARE number is treated as MB for back-compat (the shipped "2MB"
                    // => 2*1024*1024, unchanged). content-length is then compared in bytes directly.
                    var parseSize = function(value) {
                        if ( typeof(value) == 'number' ) { return value * 1024 * 1024; } // bare number = MB
                        if ( typeof(value) != 'string' ) { return NaN; }
                        var m = value.trim().match(/^([0-9]*\.?[0-9]+)\s*(b|kb|k|mb|m|gb|g)?$/i);
                        if ( !m ) { return NaN; }
                        var n = parseFloat(m[1]);
                        switch ( (m[2] || 'mb').toLowerCase() ) {
                            case 'b':
                                return n;
                            case 'k':
                            case 'kb':
                                return n * 1024;
                            case 'g':
                            case 'gb':
                                return n * 1024 * 1024 * 1024;
                            case 'm':
                            case 'mb':
                            default:
                                return n * 1024 * 1024;
                        }
                    };
                    var maxSize     = parseSize(opt.maxFieldsSize);                     // bytes
                    // #B489 — publish the resolved cap so a relay (Controller::forward())
                    // can bound the multipart body it re-encodes from req.files. NaN or 0
                    // means the cap is disabled; the relay falls back to its own default.
                    request.uploadMaxSize = maxSize;
                    var fileSize    = parseInt(request.headers["content-length"], 10);  // bytes
                    var hasAutoTmpCleanupTimeout = (
                        typeof(opt.autoTmpCleanupTimeout) != 'undefined'
                        &&  opt.autoTmpCleanupTimeout != ''
                        &&  opt.autoTmpCleanupTimeout != 0
                        &&  !/false/i.test(opt.autoTmpCleanupTimeout)
                    ) ? true : false;
                    var autoTmpCleanupTimeout = (!hasAutoTmpCleanupTimeout) ? null : parseTimeout(opt.autoTmpCleanupTimeout);

                    // #B51 — guard on maxSize so an unset / 0 / invalid maxFieldsSize disables the
                    // cap (was: `fileSize > maxSize` with maxSize=NaN naturally skipped; maxSize=0
                    // would have rejected everything — 0 now means "no limit", as for maxFields).
                    if (maxSize && fileSize > maxSize) {
                        // #B1071 — over HTTP/2 the stream is closed once the answer has gone out.
                        // was: return throwError(response, 431, 'Attachment exceeded maximum file size [ '+ opt.maxFieldsSize +' ]');
                        // #B1200 — over HTTP/1.1 Node.js drops the body nobody has read, except when the client asked for
                        // the close: it then resets a client still writing, so that body is drained here.
                        if ( response.shouldKeepAlive === false ) { drainAfterAnswer(request, response, maxSize); }
                        var answered = throwError(response, 431, 'Attachment exceeded maximum file size [ '+ opt.maxFieldsSize +' ]');
                        closeStreamAfterAnswer(request);
                        return answered;
                    }

                    // #B49 (2026-06-16) — honour the configured upload directory.
                    // was: var uploadDir = opt.uploadDir || os.tmpdir();
                    // The old line read only `opt.uploadDir`, a key the shipped settings.json
                    // never sets (it defines `upload.tmpPath`, and nothing maps tmpPath→uploadDir),
                    // so every upload fell back to os.tmpdir() and the documented `upload.tmpPath`
                    // / per-group `path` keys were dead. `tmpPath` resolves to an absolute dir at
                    // config-load (via whisper → <project>/tmp, created at boot), so prefer it;
                    // `uploadDir` is kept first for back-compat (any operator who set it). A
                    // per-group `path` overrides this global default at the write site below.
                    var uploadDir = opt.uploadDir || opt.tmpPath || os.tmpdir();

                    /**
                     * str2ab
                     * One common practical question about ArrayBuffer is how to convert a String to an ArrayBuffer and vice-versa.
                     * Since an ArrayBuffer is, in fact, a byte array, this conversion requires that both ends agree on how
                     * to represent the characters in the String as bytes.
                     * You probably have seen this "agreement" before: it is the
                     * String's character encoding (and the usual "agreement terms" are, for example, Unicode UTF-16 and iso8859-1).
                     * Thus, supposing you and the other party have agreed on the UTF-16 encoding
                     *
                     * ref.:
                     *  - https://developers.google.com/web/updates/2012/06/How-to-convert-ArrayBuffer-to-and-from-String
                     *
                     * TODO - Test with audio content
                     *
                     * @param {string} str
                     *
                     * @returns {array} buffer
                     * */
                    var str2ab = function(str, bits) {

                        var bytesLength = str.length
                            //, bits         = 8 // default bytesLength
                            , bits      = ( typeof (bits) != 'undefined' ) ? (bits/8) : 1
                            , buffer    = new ArrayBuffer(bytesLength * bits) // `bits`  bytes for each char
                            , bufView   = null;

                        switch (bytesLength) {
                            case 8:
                                bufView = new Uint8Array(buffer);
                                break;

                            case 16:
                                bufView = new Uint16Array(buffer);
                                break;

                            case 32:
                                bufView = new Uint32Array(buffer);
                                break;

                            default:
                                bufView = new Uint8Array(buffer);
                                break;
                        }
                        //var buf = new ArrayBuffer(str.length * 2); // 2 bytes for each char when using Uint16Array(buf)
                        //var buf = new ArrayBuffer(str.length); // Uint8Array
                        //var bufView = new Uint8Array(buf);
                        for (let i = 0, strLen = str.length; i < strLen; i++) {
                            bufView[i] = str.charCodeAt(i);
                        }

                        return buffer;
                    };

                    /**
                     * str2ab
                     *
                     * With TypedArray now available, the Buffer class implements the Uint8Array API
                     * in a manner that is more optimized and suitable for Node.js.
                     * ref.:
                     *  - https://nodejs.org/api/buffer.html#buffer_buffer_from_buffer_alloc_and_buffer_allocunsafe
                     *
                     * @param {string} str
                     *
                     * @returns {array} buffer
                     */
                    // var str2ab = function(str, encoding) {

                    //     const buffer = Buffer.allocUnsafe(str.length);

                    //     for (let i = 0, len = str.len; i < len; i++) {
                    //         buffer[i] = str.charCodeAt(i);
                    //     }

                    //     return buffer;
                    // }


                    var fileObj         = null
                        , fileCount     = 0
                        , tmpFilename   = null
                        , writeStreams  = []
                        , index         = 0
                        // #B143 — write streams created but not yet closed. Incremented at
                        // stream creation in the 'file' handler, decremented by each
                        // stream's close callback (armed at creation, see below).
                        , pending       = 0
                        // #B143 — set once busboy has parsed the whole body. Resume fires
                        // only when busboyDone && pending === 0, whichever event lands last.
                        , busboyDone    = false;

                    request.files = [];
                    request.routing = {
                        'url': request.url,
                        'method': 'POST',
                        'bundle' : self.appName
                    };
                    // #B92-adjacent (2026-07-12) — multipart TEXT-field caps. The 'field'
                    // listener below makes busboy buffer non-file parts in memory, so both
                    // busboy limits are wired: `fields` (count — the excess emits
                    // 'fieldsLimit' once and is then silently skipped, answered 400 below)
                    // and `fieldSize` (bytes per field — busboy truncates at the cap and
                    // flags `valueTruncated`, answered 400 below). Absent / invalid settings
                    // fall back to safe defaults; an explicit 0 means "no limit", as for
                    // maxFields above.
                    var maxTextFields = ( typeof(opt.maxTextFields) != 'undefined' && opt.maxTextFields !== '' )
                        ? parseInt(opt.maxTextFields, 10)
                        : 1000;
                    if ( isNaN(maxTextFields) ) {
                        maxTextFields = 1000;
                    } else if ( maxTextFields <= 0 ) {
                        maxTextFields = Infinity;
                    }
                    var maxTextFieldSize = parseSize(opt.maxTextFieldSize); // bytes; bare number = MB
                    if ( isNaN(maxTextFieldSize) ) {
                        maxTextFieldSize = 1024 * 1024; // 1MB — busboy's own fieldSize default
                    } else if ( maxTextFieldSize <= 0 ) {
                        maxTextFieldSize = Infinity;
                    }
                    // defParamCharset:'utf8' — decode the Content-Disposition `filename=`
                    // param as UTF-8 rather than busboy's latin1 default; otherwise a UTF-8
                    // filename ("Accusé de réception.pdf") is mojibaked ("AccusÃ© de rÃ©ception.pdf").
                    // The RFC 5987 `filename*` form is self-describing and unaffected; the
                    // field `name` param is ASCII, so this only corrects the plain filename path.
                    var busboy = Busboy({
                        headers: request.headers,
                        defParamCharset: 'utf8',
                        limits: { fields: maxTextFields, fieldSize: maxTextFieldSize }
                    });

                    // #B92-adjacent (2026-07-12) — capture multipart TEXT fields into the
                    // request body. The framework historically attached NO 'field' listener,
                    // and the vendored busboy SKIPS every non-file part when no listener is
                    // registered — so text fields sent alongside files (or alone, #B93)
                    // silently vanished: request.post / request.body stayed {}. Captured
                    // fields follow the application/json body contract (#B28/#B92): values
                    // VERBATIM (a multipart part body is not url-encoded — no decode, no
                    // "true"/"false"/"on"/"null" coercion) and bracket-notation names are
                    // nested through the data helper's own nesting layer
                    // (nestBracketNotationKey, the parseLocalObj alias), so `item[0][id]`
                    // arrives as `item: [ { id } ]` exactly as from a JSON body. Duplicate
                    // plain names: last one wins.
                    var multipartFields = null;
                    // #B843 (2026-10-11) — guard the busboy listeners so a throw inside the
                    // 'field', 'file' or 'finish' listener is ANSWERED, the same net #B793
                    // placed under the non-multipart parse (processRequestData). Unguarded,
                    // such a throw reached uncaughtException -> proc.js SIGTERM and the bundle
                    // exited (code 143) on Node 22 (engines floor >= 22); on Node 24+ the outcome
                    // depended on the listener (measured, #B843 review): in 'field' the stream
                    // machinery forwarded the throw to busboy's 'error' -> onBusboyError, which
                    // answered a misleading 400 "Malformed multipart/form-data request" (the body
                    // is not malformed; a framework function threw); in 'file' it answered that 400
                    // and the bundle then exited; in 'finish' the request got no answer and the
                    // bundle exited. Now a listener throw answers 500
                    // "Could not evaluate <METHOD> request data." uniformly across Node versions
                    // (identical wording to #B793, so one log grep catches both parse surfaces),
                    // with the stack on the pairing line; a genuinely malformed body still
                    // answers 400 via onBusboyError below. The catch SWALLOWS (no rethrow), so on
                    // Node 24+ the stream forwards nothing and onBusboyError cannot double-answer;
                    // the !response.headersSent && !request.handled guard is belt-and-suspenders.
                    // No known input throws here today (#B546/#B591/#B792 fixed the known ones) --
                    // this is a net, logged at error level so the cause gets fixed. Rule kept
                    // (#B793): fix the throw site, never widen the uncaughtException net.
                    //
                    // #B844 (2026-10-11) — the same wrapper also runs the callbacks NESTED in a file
                    // part, which the 'file' listener only registers: the write stream's 'error' and
                    // 'finish' handlers, the close callback (the hand-off of a request that carries a
                    // file runs from it), the file stream's 'end' handler and the cleanup timer's
                    // callback. Each is wrapped where it is registered, and the registration text is
                    // kept (#B143 source pins). Unwrapped, an exception raised in one of them ended
                    // the bundle, answered or not (driven on Node 22, 24, 25 and 26). The line Transform's
                    // _transform / _flush are left as they are: the #B103 / #B142 suites slice their
                    // text.
                    /**
                     * Wraps a multipart callback so that an exception raised in it is answered
                     * instead of reaching the process (#B843, #B844).
                     *
                     * Used for the three Busboy listeners (text field, file part, end of body), for
                     * the callbacks nested in a file part (the part's stream included) and for the
                     * request's 'close' and 'data' listeners. When nothing has answered or taken
                     * the request yet, the catch answers a 500 through `throwError`; otherwise it
                     * logs the stack. It never rethrows. `this`, the arguments and the return value
                     * pass through.
                     *
                     * @inner
                     * @param   {Function} fn - The listener or callback to run.
                     * @returns {Function} The guarded function.
                     * @example
                     * stream.on('close', guardMultipartListener(function onClose() { cleanUp(); }));
                     */
                    var guardMultipartListener = function (fn) {
                        return function () {
                            try {
                                return fn.apply(this, arguments);
                            } catch (listenerErr) {
                                // #B844 — an exception message can quote a value taken from the request (the
                                // engine quotes a property name as written), so it is logged with its control
                                // characters as visible escapes (#B830).
                                console.error('[ busboy ] [ onListenerThrow ] ' + escapeLogControlChars((listenerErr && listenerErr.message) ? listenerErr.message : listenerErr));
                                if (!response.headersSent && !request.handled) {
                                    request.handled = true;
                                    throwError(response, 500, 'Could not evaluate ' + request.method + ' request data.\n' + ((listenerErr && listenerErr.stack) ? listenerErr.stack : listenerErr), next);
                                    // #B1086 — stop the upload too: a throw in 'file' leaves its part unread, a throw in 'field' lets the parser go on
                                    stopRefusedMultipart();
                                } else {
                                    // #B844 (review F4) — nothing answers here: the request is already answered
                                    // or handed off, or this is the cleanup timer's callback. No pairing line will
                                    // carry the stack, so it is logged here, or the cause could not be located.
                                    console.error('[ busboy ] [ onListenerThrow ] not answered: ' + escapeLogDetailKeepFrames((listenerErr && listenerErr.stack) ? listenerErr.stack : listenerErr));
                                }
                            }
                        };
                    };
                    // The wrap is applied by overriding busboy.on IN PLACE, so the literal
                    // busboy.on('field'|'file'|'finish') registrations below stay verbatim —
                    // the #B92-adjacent and #B143 source pins assert on that exact text.
                    var _realBusboyOn = busboy.on.bind(busboy);
                    busboy.on = function (ev, fn) {
                        if (ev === 'field' || ev === 'file' || ev === 'finish') { fn = guardMultipartListener(fn); }
                        return _realBusboyOn(ev, fn);
                    };
                    busboy.on('field', function onMultipartField(name, value, info) {
                        // A truncated value hit the fieldSize cap — busboy truncates
                        // silently, which would hand the app corrupted data; reject instead.
                        if ( info && info.valueTruncated ) {
                            if ( !response.headersSent && !request.handled ) {
                                request.handled = true;
                                throwError(response, 400, 'multipart text field `'+ escapeLogControlChars(name) +'` exceeds the allowed size. See the `upload.maxTextFieldSize` definition in settings.json.', next);
                                // #B1086 — stop the upload: the parser would go on and stage later file parts that nobody owns
                                stopRefusedMultipart();
                            }
                            return;
                        }
                        if ( multipartFields == null ) {
                            multipartFields = {};
                        }
                        if ( /^(.*)\[(.*)\]/.test(name) ) {
                            multipartFields = nestBracketNotationKey(multipartFields, name.replace(/\]/g, '').split(/\[/g), 0, value);
                        } else {
                            multipartFields[name] = value;
                        }
                    });
                    // Text fields past the `fields` limit are silently skipped by busboy
                    // after a single 'fieldsLimit' emit; skipping means silent data loss,
                    // so answer 400 (the maxFields file-count cap's shape).
                    busboy.on('fieldsLimit', function onFieldsLimit() {
                        if ( !response.headersSent && !request.handled ) {
                            request.handled = true;
                            throwError(response, 400, 'too many multipart text fields (max '+ maxTextFields +'). See the `upload.maxTextFields` definition in settings.json.', next);
                            // #B1086 — stop the upload: the parser would go on and stage later file parts that nobody owns
                            stopRefusedMultipart();
                        }
                    });

                    // @rhinostone/busboy emits upstream's object-style `info`
                    // ({ filename, encoding, mimeType }) plus the fork's additive
                    // `info.dispositionParams` — the part's parsed Content-Disposition
                    // params. The former vendored copy instead threaded `group` as a 6th
                    // POSITIONAL arg via a local patch to lib/types/multipart.js, which had
                    // to be re-applied on every upstream upgrade; reading it off `info` here
                    // is what retires that patch. A part carrying no `group` param yields
                    // undefined, which the #B50 gate below resolves to `untagged`.
                    // was: busboy.on('file', function(fieldname, file, filename, encoding, mimetype, group) {
                    busboy.on('file', function(fieldname, file, info) {

                        // #B1062 — the part's stream listens first, ahead of the refusals below: the
                        // parser destroys it with an error when it fails on this part, and the error
                        // needs a listener wherever the part goes. The client's answer comes from
                        // onBusboyError; here the request's upload stops.
                        file.on('error', guardMultipartListener(function onPartStreamError() {
                            abortMultipart();
                        }));
                        // #B1062 — nothing is staged once the upload has stopped: the parser still
                        // walks what it was given before the request stopped feeding it.
                        if ( multipartAborted ) {
                            return false;
                        }

                        // Keep these as locals — do NOT inline `info.filename` /
                        // `info.dispositionParams.group` at the use sites below. The #B49
                        // and #B50 source pins in upload-config.test.js and
                        // upload-groups.test.js assert on the identifiers `filename` and
                        // `group` inside this body; neither file mentions busboy, so
                        // inlining would break two suites for a non-obvious reason.
                        var filename = info.filename;
                        var encoding = info.encoding;
                        var mimetype = info.mimeType;
                        var group    = ( info.dispositionParams ) ? info.dispositionParams.group : undefined;

                        file._dataLen = 0;
                        // #B142 — this part's request.files record, captured at the
                        // source's 'end' and size-finalized in liner._flush (below the
                        // pipe): at 'end' time the liner can still hold queued chunks
                        // the byte counter has not seen.
                        var fileRecord;
                        ++fileCount;

                        // #B51 (2026-06-16) — enforce the global maxFields file-count cap. It was
                        // declared in settings.json (default 1000) but read NOWHERE — the only count
                        // limit was the binary per-group isMultipleAllowed, so an isMultipleAllowed:true
                        // group (the shipped untagged default) accepted UNBOUNDED files. parseInt reads
                        // the number or a string; an unset / 0 / NaN value disables the cap. Global only
                        // (per-group maxFields is not wired, like per-group maxFieldsSize).
                        var maxFields = parseInt(opt.maxFields, 10);
                        if ( maxFields && fileCount > maxFields ) {
                            throwError(response, 400, 'too many upload fields (max '+ maxFields +'). See the `upload.maxFields` definition in settings.json.');
                            // #B1086 — the refused part is never read: stop the upload, and close the stream once the answer is out
                            stopRefusedMultipart();
                            return false;
                        }

                        // #B50 (2026-06-16) — every uploaded file must map to a CONFIGURED upload group.
                        // The old gate (commented below) ran the ext + count checks ONLY for a group that was
                        // defined, NOT `untagged`, AND present in opt.groups; every other case — no group,
                        // `untagged`, or an unknown group name — streamed through UNCHECKED, so a client could
                        // bypass a group's allow-list simply by tagging a file with any unconfigured group.
                        // Now: a file with no group falls back to the default `untagged`; a group not declared
                        // in settings.json `upload.groups` is rejected (400); and `untagged` is no longer
                        // hardcode-exempt — it obeys its own allowedExtensions / isMultipleAllowed like any
                        // other group (the shipped default is `*` + isMultipleAllowed:true, so single- and
                        // multi-file untagged uploads are unaffected).
                        //
                        // if (
                        //     typeof(group) != 'undefined'
                        //     && group != 'untagged'
                        //     && typeof(opt.groups[group]) != 'undefined'
                        // ) {
                        //     // allowed extensions
                        //     if ( typeof(opt.groups[group].allowedExtensions) != 'undefined'
                        //         && opt.groups[group].allowedExtensions != '*'
                        //     ) {
                        //         var ext     = opt.groups[group].allowedExtensions;
                        //         var fileExt = filename.substring(filename.lastIndexOf('.')+1)
                        //         if ( !Array.isArray(ext) ) { ext = [ext] }
                        //         if ( ext.indexOf(fileExt) < 0 ) {
                        //             throwError(response, 400, '`'+ fileExt +'` is not an allowed extension. See `'+ group +'` upload group definition.');
                        //             return false;
                        //         }
                        //     }
                        //     // multiple or single
                        //     if ( typeof(opt.groups[group].isMultipleAllowed) != 'undefined'
                        //         && !opt.groups[group].isMultipleAllowed
                        //         && fileCount > 1
                        //     ) {
                        //         throwError(response, 400, 'multiple uploads not allowed. See `'+ group +'` upload group definition.');
                        //         return false;
                        //     }
                        // }
                        var fileGroup = ( typeof(group) != 'undefined' && group ) ? group : 'untagged';

                        // deny an unconfigured upload group (was: silently streamed through)
                        // #B1089 (2026-11-05) — an OWN key of `opt.groups`, not any name that resolves on it:
                        // `opt.groups` is a plain object, so `opt.groups['__proto__']` is `Object.prototype`,
                        // `['constructor']` is `Object`, and every own name of `Object.prototype`
                        // (`hasOwnProperty`, `toString`, …) is a function — none reads `'undefined'`. A part
                        // tagged with such a group passed this gate, and the rules read on it below
                        // (`allowedExtensions`, `isMultipleAllowed`, `path`) read `undefined` and were
                        // skipped: any extension, several files in a single-file group, staged to the
                        // global upload directory — around a restricted `untagged` group. Was:
                        // if ( typeof(opt.groups) == 'undefined' || typeof(opt.groups[fileGroup]) == 'undefined' ) {
                        if ( typeof(opt.groups) == 'undefined' || !Object.prototype.hasOwnProperty.call(opt.groups, fileGroup) ) {
                            throwError(response, 400, '`'+ escapeLogControlChars(fileGroup) +'` is not a configured upload group. See the `upload.groups` definition in settings.json.');
                            // #B1086 — the refused part is never read: stop the upload, and close the stream once the answer is out
                            stopRefusedMultipart();
                            return false;
                        }

                        // allowed extensions
                        if ( typeof(opt.groups[fileGroup].allowedExtensions) != 'undefined'
                            && opt.groups[fileGroup].allowedExtensions != '*'
                        ) {
                            var ext     = opt.groups[fileGroup].allowedExtensions;
                            var fileExt = filename.substring(filename.lastIndexOf('.')+1)
                            if ( !Array.isArray(ext) ) {
                                ext = [ext]
                            }

                            if ( ext.indexOf(fileExt) < 0 ) {
                                throwError(response, 400, '`'+ escapeLogControlChars(fileExt) +'` is not an allowed extension. See `'+ escapeLogControlChars(fileGroup) +'` upload group definition.');
                                // #B1086 — the refused part is never read: stop the upload, and close the stream once the answer is out
                                stopRefusedMultipart();
                                return false;
                            }
                        }

                        // multiple or single
                        if ( typeof(opt.groups[fileGroup].isMultipleAllowed) != 'undefined'
                            && !opt.groups[fileGroup].isMultipleAllowed
                            && fileCount > 1
                        ) {
                            throwError(response, 400, 'multiple uploads not allowed. See `'+ fileGroup +'` upload group definition.');
                            // #B1086 — the refused part is never read: stop the upload, and close the stream once the answer is out
                            stopRefusedMultipart();
                            return false;
                        }


                        // TODO - https://github.com/TooTallNate/node-wav
                        //file._mimetype = mimetype;

                        // #B49 (2026-06-16) — per-group `path` overrides the global uploadDir;
                        // fall back to the global dir when the group declares no path. The
                        // configured defaults resolve to dirs that exist (os.tmpdir() always;
                        // <project>/tmp is created at boot), but a CUSTOM dir may not exist yet.
                        // mkdir-if-missing prevents the write error entirely; since #B143 the
                        // writeStream 'error' handler is also armed at stream creation (below),
                        // so a missing dir would now get a guarded 500 instead of the historical
                        // unhandled-ENOENT crash (the handler used to attach only in the busboy
                        // 'finish' loop, after the whole body was parsed).
                        var fileUploadDir = ( opt.groups[fileGroup] && opt.groups[fileGroup].path )
                            ? opt.groups[fileGroup].path
                            : uploadDir;
                        // #B419 (2026-08-25) — the staging destination is server-generated and
                        // OPAQUE: never the client-supplied basename. Both the write site below
                        // and the record's `path` used `<fileUploadDir>/<info.filename>` verbatim
                        // with no per-part component — so two parts sharing a name (within ONE
                        // request, or across concurrent requests) opened two write streams on ONE
                        // path with independent file offsets and INTERLEAVED their bytes into a
                        // single hybrid matching neither source, reported to the app as a success
                        // (`storeErr:false` / 200). Measured pre-fix on a live boot: one request
                        // with two same-named parts -> one 500000-byte file of {B:417353,A:82647};
                        // 12 concurrent same-named requests -> 0/12 clean. The parse precedes
                        // routing and all middleware (the #B30/#B97/#B145 family), so an
                        // UNAUTHENTICATED POST to ANY url reaches this path — an unrouted one
                        // answers 404 to the client and still writes the file.
                        //
                        // A random name, NOT `filename + <suffix>`: this is what multer ("a random
                        // name that doesn't include any file extension") and formidable
                        // (`newFilename` hexoid, client name kept as `originalFilename`) both do.
                        // Appending would keep attacker-controlled bytes on disk (RTL-override
                        // display spoofing, control chars, reserved device names) and could push a
                        // long-but-legal filename past NAME_MAX (255) into an ENAMETOOLONG 500,
                        // turning a working upload into a failure. A CSPRNG, NOT the `Math.random()`
                        // movefiles uses (`controller.js:3198`): V8's is xorshift128+, so staging
                        // paths would be predictable, and a group `path` is operator-configurable
                        // into a served root. No extension, so a misconfigured static-serve of that
                        // directory cannot hand back an interpretable type.
                        //
                        // The client's name is NOT lost — it stays on the record as
                        // `originalFilename` below, which is what `self.store()` publishes under
                        // (`controller.js:4061`) and what a storage driver receives as
                        // `originalName`. The documented "keeping each file's original name"
                        // contract is unchanged; only `req.files[].path`'s basename differs, and
                        // that is documented as "the absolute path of the temporary file on disk".
                        var stagedName = crypto.randomBytes(16).toString('hex') + '.part';
                        // #B145 (2026-07-22) — guard the dir creation. mkdirSync throws
                        // SYNCHRONOUSLY inside this busboy 'file' callback when the configured
                        // group `path` is non-creatable (parent read-only / EROFS / EACCES).
                        // Unguarded, that propagates up the parser call stack →
                        // uncaughtException → proc.js SIGTERM: an UNAUTHENTICATED single-request
                        // bundle-kill (the #B30/#B97 family — the multipart parse precedes
                        // routing + middleware). #B49's "mkdir-if-missing prevents the write
                        // error" only covered the missing-dir STREAM error (handled by the
                        // writeStream 'error' listener below), not mkdirSync itself failing. A
                        // non-creatable destination is a SERVER config problem, not client input
                        // → answer a guarded 500 (not the 400 used for client-side violations).
                        try {
                            if ( !fs.existsSync(fileUploadDir) ) {
                                fs.mkdirSync(fileUploadDir, { recursive: true });
                            }
                        } catch (mkdirErr) {
                            console.error('[ busboy ] [ onUploadDirError ]', mkdirErr);
                            throwError(response, 500, 'upload destination for group `'+ escapeLogControlChars(fileGroup) +'` is not creatable ('+ fileUploadDir +')\n' + mkdirErr, next);
                            // #B1086 — the refused part is never read: stop the upload, and close the stream once the answer is out
                            stopRefusedMultipart();
                            return false;
                        }

                        // creating file
                        writeStreams[index] = fs.createWriteStream( _(fileUploadDir + '/' + stagedName) );
                        // #B143 (2026-07-21) — arm the write stream's terminal listeners AT
                        // CREATION, not in a busboy 'finish' loop. The historical late attach
                        // lost a race: an early small part's write stream emits 'finish' in
                        // ~ms while a later large part is still streaming, and Node never
                        // replays 'finish' for a late listener — that stream's decrement
                        // never ran, the count never reached 0, and the request hung forever
                        // (no log line; only a client/front-proxy timeout severed it).
                        // Attaching here closes the race for every ordering, and gives a
                        // write error DURING streaming (ENOENT/EIO/disk-full) a handler —
                        // previously an unhandled 'error' → uncaughtException → SIGTERM.
                        // An errored stream never emits 'finish', so it never decrements:
                        // the request stays terminal at the 500 (the pre-#B143 semantics).
                        ++pending;
                        writeStreams[index].on('error', guardMultipartListener(function(err) {
                            // #B1075 — abortMultipart() destroys a write stream with its write in flight,
                            // which errors here: the upload has stopped, and its caller answers (the 400
                            // of a failed parse, the 431 past maxFieldsSize) or the client has gone. A 500
                            // now would replace an HTML answer still being rendered.
                            if ( multipartAborted ) { return; }
                            console.error('[ busboy ] [ onWriteError ]', err);
                            throwError(response, 500, 'Internal server error\n' + err, next);
                            this.close();
                            // #B1086 — the part is no longer written: stop the upload, and close the stream once the answer is out
                            stopRefusedMultipart();
                            return;
                        }));
                        writeStreams[index].on('finish', guardMultipartListener(function() {
                            this.close( guardMultipartListener(function onUploaded(){
                                --pending;
                                console.debug('closing writestreams : ' + pending);

                                // #B143 — exactly-once by arithmetic: busboy emits no
                                // 'file' after 'finish', so once busboyDone is set the
                                // counter can only drain; the LAST close callback resumes.
                                if (busboyDone && pending === 0) {
                                    resumeAfterMultipart();
                                }
                            }))
                        }));

                        // #B144 (2026-07-22) — consumer-probeable write-error path. A group
                        // with `simulateWriteError: true` (honoured OUTSIDE production scope
                        // only) creates the REAL write stream + arms the REAL #B143 terminal
                        // listeners above, then synthetically destroys the stream so the
                        // production 'error' listener fires the production throwError(500) with
                        // the EXACT terminal semantics of a real mid-stream ENOSPC/EIO: an
                        // errored stream never emits 'finish' → never decrements `pending` → the
                        // request stays terminal at the 500 (a second errored part's throwError
                        // is a no-op behind throwError's !res.headersSent guard). Lets a consumer
                        // re-confirm the #B143 crash-guard on their own upload surface after a
                        // pickup WITHOUT any filesystem / global-config change that touches real
                        // uploads — the failure scopes to requests tagging this one group. INERT
                        // in production (self.isProductionScope()); a flag shipped there by
                        // accident is surfaced by the boot warn (init) but never fires. Faithful
                        // to the real error path: the source part is NOT drained (matching a real
                        // mid-stream error), and createWriteStream may leave a 0-byte tmp file —
                        // point the probe group's `path` at a tmp dir.
                        if ( opt.groups[fileGroup].simulateWriteError && !self.isProductionScope() ) {
                            writeStreams[index].destroy(new Error('simulated write error — upload group `'+ fileGroup +'` has `simulateWriteError` enabled (test-only fault injector)'));
                            ++index;
                            return false;
                        }

                        var liner = require('stream').Transform({objectMode: true});

                        liner._transform = function (chunk, encoding, done) {
                            // #B103 (2026-07-20) — pass the Buffer through VERBATIM. The historical
                            // toString()/str2ab round-trip utf8-decoded every chunk (invalid sequences
                            // → U+FFFD) and then truncated each UTF-16 code unit mod 256, so any byte
                            // sequence that is not valid UTF-8 was mangled — binary uploads corrupted,
                            // while pure-ASCII payloads survived byte-identical, which is what hid it.
                            // Counting chunk.length (bytes, not post-decode UTF-16 chars) also makes
                            // req.files[].size the real on-disk size.
                            // was:
                            // var str = chunk.toString();
                            // file._dataLen += str.length;
                            //
                            // var ab = Buffer.from(str2ab(str));
                            // this.push(ab)
                            file._dataLen += chunk.length;
                            this.push(chunk);

                            done()
                        }

                        file.pipe(liner).pipe(writeStreams[index]);
                        ++index;

                        // #B142 (2026-07-21) — finalize req.files[].size once the LAST
                        // _transform has counted its chunk. Ordering guarantees (probe-
                        // measured): _flush completes strictly BEFORE the write stream can
                        // emit 'finish', and the request only resumes (resumeAfterMultipart)
                        // after every write stream finished — so the patched size is final
                        // before any consumer (incl. the controller's store()) reads
                        // request.files. On a settled pipeline _flush can run BEFORE the
                        // source's 'end' listener; fileRecord is then still undefined here,
                        // and the push at 'end' reads the already-complete count — both
                        // interleavings yield the exact byte size. Assigned AFTER the pipe
                        // on purpose: the Transform only consults _flush at end-of-input,
                        // and the sibling suite slices the _transform block up to the pipe
                        // call. (Supersedes the long-commented _flush stub that sat above
                        // the pipe since the original implementation.)
                        liner._flush = function (done) {
                            if ( fileRecord ) {
                                fileRecord.size = file._dataLen;
                            }
                            done()
                        };


                        file.on('end', guardMultipartListener(function() {

                            //fileObj = Buffer.from(str2ab(this._dataChunk));
                            //delete this._dataChunk;

                            // #B49 — mirror the per-group / configured dir chosen at the write site
                            // above (file.on('end') closes over the same per-file fileUploadDir).
                            // #B419 — and the same per-part `stagedName`: this expression and the
                            // createWriteStream above are built INDEPENDENTLY, so uniquifying only
                            // one leaves this record pointing at a file that was never written.
                            tmpFilename = _(fileUploadDir + '/' + stagedName);

                            // #B142 (2026-07-21) — size here is PROVISIONAL: 'end' fires on
                            // the SOURCE stream while the liner Transform downstream can
                            // still hold queued chunks the byte counter has not seen
                            // (measured live: a 1.5MB upload reported ~25% short).
                            // liner._flush finalizes it. The push itself stays HERE: busboy
                            // emits parts sequentially, so pushing at the source's 'end'
                            // preserves part order in request.files — flush completion
                            // order can invert across parts when an earlier part's sink
                            // drains slower.
                            fileRecord = {
                                name: fieldname,
                                // #B140 — the RESOLVED group (`untagged` when the part
                                // carried no group tag), never the raw disposition
                                // param: this record is what `self.store()` routes on
                                group: fileGroup,
                                originalFilename: filename,
                                encoding: encoding,
                                type: mimetype,
                                size: this._dataLen,
                                path: tmpFilename
                            };
                            request.files.push(fileRecord);

                            // /tmp autoTmpCleanupTimeout
                            if (autoTmpCleanupTimeout) {
                                setTimeout(guardMultipartListener((tmpFilename) => {
                                    console.debug('[ BUNDLE ][ '+self.appName+' ][ server ][ upload ] Now removing `'+ tmpFilename +'` from tmp');
                                    var tmpFilename = new _(tmpFilename);
                                    if (tmpFilename.existsSync())
                                        tmpFilename.rmSync();
                                }), autoTmpCleanupTimeout, tmpFilename);
                            }
                        }));
                    });

                    // #B93 — resume the request lifecycle once the multipart body is fully
                    // parsed. Shared by the has-files path (after every write stream closes)
                    // and the fields-only path below, which produces no write streams and
                    // otherwise never reached this continuation.
                    var resumeAfterMultipart = function resumeAfterMultipart() {
                        loadBundleConfiguration(request, response, next, function onBundleConfigurationLoaded(err, bundle, pathname, config, req, res, next) {
                            if (!req.handled) {
                                req.handled = true;
                                if (err) {
                                    if (!res.headersSent)
                                        throwError(response, 500, 'Internal server error\n' + err.stack, next);
                                        return;
                                } else {
                                    handle(req, res, next, bundle, pathname, config)
                                }
                            }
                        })
                    };

                    var multipartAborted = false;
                    /**
                     * Stops the upload of a request that will not reach its action: the request stops
                     * feeding the parser, each write stream closes and each file the request staged is
                     * removed. Runs once per request and answers nothing.
                     *
                     * The parser is left as it is, not destroyed: destroying it emits an error on its
                     * own listener and on the active part's stream, for a stop that is not a parse
                     * failure, and with no more input and no reader it holds no resource. A destroyed
                     * write stream emits no 'finish', so `pending` never reaches 0 and nothing resumes.
                     * Each file is removed twice over, ENOENT tolerated: now, for a stream that has
                     * closed already and emits no further 'close', and at 'close', since a stream still
                     * opening creates its file after this call. The upload's `autoTmpCleanupTimeout`
                     * timer finds the file gone and does nothing.
                     *
                     * @inner
                     * @returns {void}
                     * @example
                     * request.on('close', function onClose() { abortMultipart(); });
                     */
                    var abortMultipart = function abortMultipart() {
                        if ( multipartAborted ) {
                            return;
                        }
                        multipartAborted = true;
                        request.unpipe(busboy);
                        console.debug('[ busboy ] [ onUploadStopped ] removing ' + writeStreams.length + ' staged file(s)');

                        var removeStagedFile = function removeStagedFile(stagedPath) {
                            fs.unlink(stagedPath, function onStagedFileRemoved(unlinkErr) {
                                if ( unlinkErr && unlinkErr.code != 'ENOENT' ) {
                                    console.error('[ busboy ] [ onStagedFileRemoveError ]', unlinkErr);
                                }
                            });
                        };
                        writeStreams.forEach(function eachWriteStream(writeStream) {
                            writeStream.once('close', function onWriteStreamClosed() {
                                removeStagedFile(writeStream.path);
                            });
                            writeStream.destroy();
                            removeStagedFile(writeStream.path);
                        });
                    };

                    /**
                     * #B1086 — stops the upload of a request refused while its body is parsed, once the refusal is answered.
                     *
                     * The upload stops (abortMultipart: the request no longer feeds the parser, the files it staged are
                     * removed), the request is held, then, over HTTP/2, the request's stream closes with NO_ERROR once the
                     * answer has gone out, and on Bun what the client still sends is discarded (closeStreamAfterAnswer,
                     * #B1071 / #B1076); over HTTP/1.1, the rest of the body is read and dropped for a bounded time
                     * (drainAfterAnswer, #B1208). The hold is for a refusal answered after the parser has stopped taking input (the
                     * write stream's 'error'): there unpipe() resumes the request, and its byte counter would read and drop
                     * whatever a client that never reads the answer keeps sending; held, that client stays at the stream
                     * window on Node.js. Without the stop a refused file part is never read, so the parser waits on it
                     * while the client keeps sending, and a refused text field lets the parser go on and stage later file
                     * parts that nobody owns. The shape of the stop of a parse that fails (onBusboyError). It answers
                     * nothing, and a second call does nothing more.
                     *
                     * @inner
                     * @returns {void}
                     * @example
                     * // in a busboy listener, right after a refusal has been answered:
                     * stopRefusedMultipart();
                     */
                    var stopRefusedMultipart = function stopRefusedMultipart() {
                        abortMultipart();
                        // the write stream's 'error' answers after the parser has stopped taking input: unpipe() then
                        // runs the pipe's pending drain handler, which resumes a request that still has a 'data'
                        // listener (the #B1056 counter), so hold it: on Node.js the client stays at the stream window
                        request.pause();
                        var isStreamClosing = closeStreamAfterAnswer(request);
                        // #B1208 — over HTTP/1.1 there is no stream to close: the rest of the body is read and dropped,
                        // for a bounded time. Left unread, it stalls a kept-alive connection and the next request on it
                        if ( !isStreamClosing ) { drainAfterAnswer(request, response, maxSize); }
                    };

                    // #B97 — a malformed / empty / non-multipart body sent with a
                    // multipart/form-data content-type makes busboy emit 'error' (never
                    // 'finish'). With no listener this surfaced as an uncaughtException,
                    // which proc.js answers with SIGTERM — so a single unauthenticated
                    // request could kill the bundle (and the client got no response at all).
                    // Answer 400 instead; guard against a double-response in case a file
                    // write stream already failed and responded.
                    busboy.on('error', function onBusboyError(err) {
                        console.error('[ busboy ] [ onParseError ]', (err && err.message) ? err.message : err);
                        // #B1062 — a failed parse never reaches 'finish', so nothing will resume:
                        // the upload stops here, ahead of the answer.
                        abortMultipart();
                        if (!response.headersSent && !request.handled) {
                            request.handled = true;
                            throwError(response, 400, 'Malformed multipart/form-data request', next);
                        }
                        // #B1071 — over HTTP/2, close the stream once the answer has gone out.
                        closeStreamAfterAnswer(request);
                        // #B1208 — over HTTP/1.1, drain what is left: unpipe() has paused the request.
                        drainAfterAnswer(request, response, maxSize);
                    });

                    busboy.on('finish', function() {
                        // #B92-adjacent — expose the captured text fields on the request
                        // BEFORE either dispatch path below runs, mirroring
                        // processRequestData's `request.body = request.post = obj` parity
                        // shape (the multipart branch never runs processRequestData). Only
                        // the body-carrying methods get the method slot — request.get /
                        // request.delete also feed URL params in the routing loop and are
                        // left alone; the fields stay readable on request.body regardless.
                        if ( multipartFields != null ) {
                            request.body = multipartFields;
                            var _fieldsMethod = ( request.method || '' ).toLowerCase();
                            if ( /^(post|put|patch)$/.test(_fieldsMethod) ) {
                                request[_fieldsMethod] = multipartFields;
                            }
                        }
                        // #B143 — the whole body is parsed; from here the per-stream close
                        // callbacks (armed at stream creation in the 'file' handler, where
                        // the historical attach loop that lost the early-finisher race used
                        // to live) are allowed to resume the request.
                        busboyDone = true;

                        // #B93 + #B143 — zero streams still pending covers BOTH terminals:
                        // a fields-only body created no write stream at all (#B93 — this
                        // branch is what un-hung it), and a multi-file body whose every
                        // write stream already finished and closed while later parts were
                        // still being parsed (#B143). Resume directly; otherwise the LAST
                        // close callback resumes (busboyDone && pending === 0). (Text
                        // fields, dropped when #B93 shipped, are captured since
                        // #B92-adjacent — see the 'field' handler and the assignment above.)
                        if (pending === 0) {
                            resumeAfterMultipart();
                        }
                    });

                    // #B1061 — a client that goes away ends nothing: the pipe to the parser never
                    // finishes and the write stream stays open. 'close' also fires at the normal end of
                    // an upload, with the request read to its end and the parser still working: that
                    // is not an abort, and neither is a 'close' after the parser has finished.
                    request.on('close', guardMultipartListener(function onMultipartRequestClose() {
                        if ( busboyDone || request.readableEnded ) {
                            return;
                        }
                        abortMultipart();
                    }));

                    // #B1056 — the content-length check above reads a header, which a chunked or an
                    // HTTP/2 request need not send, and the parser has no byte limit of its own. This
                    // counts what the header would have said, ahead of the parser (the listener is
                    // registered before the pipe), and answers as the header check does.
                    if ( maxSize ) {
                        var multipartBytes = 0;
                        request.on('data', guardMultipartListener(function onMultipartChunk(chunk) {
                            multipartBytes += chunk.length;
                            if ( multipartBytes <= maxSize || multipartAborted ) {
                                return;
                            }
                            abortMultipart();
                            if ( !response.headersSent && !request.handled ) {
                                request.handled = true;
                                throwError(response, 431, 'Attachment exceeded maximum file size [ '+ opt.maxFieldsSize +' ]');
                            }
                            // #B1071 — over HTTP/2 the destroy below resets nothing: close the stream once
                            // the answer has gone out.
                            closeStreamAfterAnswer(request);
                            // #B1200 — over HTTP/1.1 that destroy resets the connection, and the client may
                            // read the reset instead of the 431: drain for a bounded time, then close.
                            if ( drainAfterAnswer(request, response, maxSize) ) { return; }
                            // Stop the peer streaming into a request nobody will read (#OW2).
                            try { request.destroy() } catch (destroyErr) {}
                        }));
                    }

                    // #B844 (review F3) — the three guarded registrations are made: remove the
                    // override, so that what pipe() registers next goes through busboy's own `on`
                    // (a listener registered through the override is wrapped, and unpipe could no
                    // longer remove it).
                    delete busboy.on;
                    request.pipe(busboy);
                } else {


                    // #OW2 — bound the non-multipart body accumulation (OWASP A10).
                    // The accumulator below is the ONLY unbounded growth on the request
                    // path: multipart is capped by maxFieldsSize (the byte counter above), but a plain
                    // JSON/urlencoded body grew until the process died. Counting the RAW
                    // chunk bytes (not the decoded string length) is what a cap has to
                    // measure — a multi-byte UTF-8 body is larger on the wire than its
                    // string length suggests.
                    //
                    // Two thresholds, deliberately:
                    //  - `server.maxBodySize` ENFORCES (413 + destroy). Defaults to a
                    //    permissive 64MB: the ceiling exists to stop unbounded growth,
                    //    not to police payload shapes, and the framework's OWN
                    //    inter-bundle `self.query()` hop posts through this same pipeline
                    //    with no size contract — a tight enforced default would break
                    //    gina with gina, in a shape that reads as a consumer bug.
                    //  - `server.maxBodySizeWarn` only WARNS (default 2MB), so every
                    //    consumer measures their real distribution from their own logs
                    //    before a stricter ceiling is ever considered. Precedent: the
                    //    #B238 warn-not-flip disclosure gate.
                    // `0` / unset / unparseable disables either threshold (the
                    // maxFieldsSize convention — an invalid cap must not reject
                    // everything).
                    var _bodySrv      = ( self.conf[self.appName][self.env].server || {} );
                    var _maxBody      = parseByteSize(_bodySrv.maxBodySize);
                    var _maxBodyWarn  = parseByteSize(_bodySrv.maxBodySizeWarn);
                    var _bodyBytes    = 0;
                    var _bodyWarned   = false;
                    var _bodyRejected = false;

                    request.on('data', function(chunk){ // for this to work, don't forget the name attr for you form elements
                        if ( _bodyRejected ) { return }

                        _bodyBytes += chunk.length;

                        if ( _maxBodyWarn > 0 && !_bodyWarned && _bodyBytes > _maxBodyWarn ) {
                            _bodyWarned = true;
                            // No URL, no body content — #B433 keeps log lines free of
                            // request data; the method + byte count is the actionable part.
                            console.warn('[ SERVER ] Request body exceeded server.maxBodySizeWarn ('
                                + _bodySrv.maxBodySizeWarn + ') — '+ request.method +' body is over '
                                + _maxBodyWarn +' bytes and still accumulating. Not rejected.');
                        }

                        if ( _maxBody > 0 && _bodyBytes > _maxBody ) {
                            _bodyRejected = true;
                            request.body  = '';
                            throwError(response, 413, 'Request body exceeded maximum size [ '+ _bodySrv.maxBodySize +' ]', next);
                            // #B1071 — over HTTP/2 the destroy below resets nothing: close the stream once
                            // the answer has gone out.
                            closeStreamAfterAnswer(request);
                            // #B1200 — over HTTP/1.1, the same as the 431 above.
                            if ( drainAfterAnswer(request, response) ) { return }
                            // Stop the peer streaming into a request nobody will read.
                            try { request.destroy() } catch (destroyErr) {}
                            return
                        }

                        if ( typeof(request.body) == 'object') {
                            request.body = '';
                        }
                        request.body += chunk.toString()
                    });

                    request.on('end', function onEnd() {
                        // #OW2 — a rejected body already answered 413; dispatching here would
                        // double-respond (and parse a body we deliberately discarded). Over
                        // HTTP/1.1 'end' fires once the rest of that body has been dropped
                        // (#B1200); over HTTP/2 `destroy()` normally prevents it, but that is
                        // a race against already-buffered chunks — the flag is the guarantee.
                        if ( _bodyRejected ) { return }

                        // Preserve the exact unparsed body BEFORE processRequestData mutates
                        // request.body into the parsed object. Inbound webhooks that
                        // authenticate via an HMAC computed over the raw request bytes need
                        // the untouched body; by the time middlewares run, the stream is
                        // drained and request.body is the parsed object. request.body is the
                        // fully-accumulated string here ('' when the body was empty). This
                        // is a reference assignment, not a copy. The multipart branch above
                        // uses Busboy and never reaches here, so uploads are unaffected.
                        request.rawBody = (typeof request.body === 'string') ? request.body : '';
                        // #B793 — the request data is parsed on this stack, and nothing has
                        // been answered yet. An exception thrown in there used to reach the
                        // process as an uncaughtException, which ends the bundle: the GET,
                        // HEAD and DELETE branches hold no try, nor does the tail of the PUT
                        // one, nor the hand-off that follows the parse. It is now answered as
                        // a 500, as the POST, PUT and PATCH body branches already answer
                        // theirs, with its stack on the pairing line throwError() logs.
                        // This is a net under the parse, never a substitute for fixing what
                        // throws: each catch is logged at error level under its own ref.
                        // throwError() writes only while the headers are unsent.
                        try {
                            processRequestData(request, response, next);
                        } catch (parseErr) {
                            throwError(response, 500, 'Could not evaluate '+ request.method +' request data.\n'+ ( (parseErr && parseErr.stack) ? parseErr.stack : String(parseErr) ), next);
                        }
                    });

                    if (request.end) request.end();


                } //EO if multipart
            }


        });//EO this.instance


        // Timeout in milliseconds - e.g.: (1000x60)x2 => 2 min
        // #OW2 — configurable via `settings.json > server.timeout`; DEFAULT 0
        // (unlimited) is deliberate and must stay the default: gina serves SSE
        // (`text/event-stream`) and WebSockets, and a finite whole-request clock
        // kills both. The slow-body case a finite value would cover is already
        // closed by `server.maxBodySize` (the accumulator hits its ceiling
        // regardless of drip rate); connection-level bounds come from
        // keepAliveTimeout / headersTimeout and node's own defaults.
        // An unparseable value falls back to 0 rather than to something arbitrary.
        var _srvTimeoutCfg = self.conf[self.appName][self.env].server.timeout;
        var _srvTimeout    = ( typeof(_srvTimeoutCfg) == 'undefined' ) ? 0 : parseTimeout(_srvTimeoutCfg);
        self.instance.timeout = ( typeof(_srvTimeout) == 'number' && _srvTimeout >= 0 ) ? _srvTimeout : 0;
        // Port by default would be 3100
        // '::' as the binding address (ipv4 & ipv6)
        // To check: netstat -tuln
        // If you get "connection refused", make sure that `/proc/sys/net/ipv6/bindv6only` is set to 0
        // TODO - compare core/config.js and core/template/conf/settings.json
        // self.instance.listen(self.conf[self.appName][self.env].server.port, self.conf[self.appName][self.env].server.address, self.conf[self.appName][self.env].server.backlog);
        // Capture the raw server returned by listen() so proc.js can call
        // server.close() on SIGTERM for graceful shutdown. For the isaac engine,
        // self.instance IS the raw server and listen() returns it unchanged. For
        // the express engine, app.listen() creates the underlying http/http2 server
        // internally and returns it — without capturing here it is unreachable.
        var _rawServer = self.instance.listen(self.conf[self.appName][self.env].server.port);
        process.server = (_rawServer && typeof _rawServer.close === 'function') ? _rawServer : self.instance;
        // #B851 — until the server listens, a bind error ends the boot with exit 1 (it used to be
        // logged, or uncaught on express, and the boot went on as if it listened).
        watchBindOutcome(process.server, self.conf[self.appName][self.env].server.port);

        // #B1147 — first, the `shouldUpgradeCallback` that Node.js 22.21.0's http2
        // secure server lacks while its HTTP/1.1 fallback calls it; a server that
        // has one keeps it.
        ensureUpgradeCallback(process.server);

        // #INS8 — attach the authenticated WebSocket transport for /_gina/agent
        // to the raw server. Covers both the isaac and express engines (server.js
        // owns the single listen() call), so no engine-specific mirror is needed.
        attachInspectorAgentWs(process.server, self);

        self.emit('started', self.conf[self.appName][self.env], true);
    }

    /**
     * Parses and normalises the request data once the body is complete: the
     * query string for GET, HEAD and DELETE, the body for POST, PUT and PATCH
     * (`application/json`, `application/x-www-form-urlencoded`). A
     * `multipart/form-data` request never runs it: Busboy's listeners build its
     * fields. It then loads the bundle configuration and hands the request to
     * the dispatch.
     *
     * A throw from here is caught by its one caller, the request's `'end'`
     * listener, and answered as a 500 (#B793).
     *
     * @inner
     * @private
     * @param {object} request - Incoming request object
     * @param {object} response - Server response object
     * @param {function} next - Next middleware callback
     */
    var processRequestData = function(request, response, next) {

        // #B546 — every own-property count below goes through `ownCount()` rather than
        // `<container>.count()`. gina installs that helper on
        // `Object.prototype`, so the shorthand is a normal property lookup that an OWN
        // property of the same name shadows — and the containers counted here
        // (`request.body`, `request.query`, the parsed body `obj`) are keyed by the
        // CLIENT. A request carrying a top-level field literally named `count` made the
        // framework call a string: on the guarded body branches that surfaced as a 500,
        // and on the unguarded query branches as an uncaughtException that exited the
        // bundle process — reachable unauthenticated, on any URL, since this parse runs
        // before routing resolves. `.call()` reaches the helper itself, which no own
        // property can shadow, and is the same function body, so every other receiver
        // shape (string, number, array, plain object) counts exactly as it did.



        var bodyStr = null, obj = null, exception = null;

        /**
         * Serializes `request.query` for the GET/HEAD re-parse below,
         * unwrapping nested-JSON STRING values by PARSING them (#B407).
         *
         * A query value may legitimately arrive as serialized JSON — a
         * `?filter={"a":1}` reaches the engine query parser as the STRING
         * value `'{"a":1}'` — and the pipeline below expects it to land as
         * a real object. The previous implementation unwrapped TEXTUALLY on
         * the serialized document: two wrapper replaces for the quotes
         * around a `{`-leading value, then a blanket backslash strip to
         * clean the escapes INSIDE the unwrapped object. That strip ran
         * over the WHOLE document, destroying the escapes JSON.stringify
         * had just written for ORDINARY values: a newline (`%0A`) became
         * the letter `n`, a tab the letter `t`, a backslash vanished — and
         * a double quote in a value (or a JSON-ARRAY value, which the
         * wrapper replaces never handled) produced invalid JSON, which
         * `parseBody` reports (`[365] could not parse body`) before
         * returning undefined, so EVERY query param on the request was
         * silently dropped. Parsing each candidate value keeps the unwrap
         * intent — validated now, and correct for nested content carrying
         * escapes, which the textual unwrap also corrupted — while every
         * escape in an ordinary value survives serialization intact.
         *
         * Only own enumerable STRING values leaning `{`/`[` are candidates;
         * one that does not parse stays a verbatim string (previously that
         * shape, once the strip mangled it, also dropped the whole query).
         * The `"true"`/`"false"`/`"on"`/`"null"` text coercion at the call
         * sites is unchanged — with escapes intact it can only match
         * whole-string values, never an escaped occurrence inside one.
         *
         * @inner
         * @private
         * @param {object} query - The engine-parsed `request.query`
         * @returns {string} Serialized query, nested-JSON string values unwrapped
         */
        var serializeQueryForReparse = function (query) {
            for (var qKey in query) {
                if ( !Object.prototype.hasOwnProperty.call(query, qKey) ) continue;
                if ( typeof(query[qKey]) == 'string' && /^\s*[\{\[]/.test(query[qKey]) ) {
                    try {
                        query[qKey] = JSON.parse(query[qKey]);
                    } catch (qParseErr) {
                        // not JSON after all — keep the raw string value
                    }
                }
            }
            return JSON.stringify(query);
        };

        // to compare with /core/controller/controller.js -> getParams()
        switch( request.method.toLowerCase() ) {
            case 'post':
                var configuring = false, msg = null, isPostSet = false;
                if ( typeof(request.body) == 'string' ) {
                    // get rid of encoding issues
                    try {
                        // #B103 — same header test as the request-prologue flag; read the flag
                        // so the multipart content-type regex exists at exactly one site.
                        // was: if ( !/multipart\/form-data;/.test(request.headers['content-type']) ) {
                        if ( !request.isMultipart ) {
                            if ( /application\/json/i.test(request.headers['content-type']) ) {
                                // #B28 — application/json: parse the body verbatim. JSON already
                                // carries real types, so do NOT url-decode (a %XX inside a string
                                // value would be corrupted) and do NOT apply form-style
                                // "true"/"false"/"on"/"null" coercion or bracket-key expansion —
                                // those are urlencoded-form conventions, not JSON.
                                try {
                                    obj = JSON.parse(request.body);
                                    request.post = obj;
                                    isPostSet = true;
                                } catch (err) {
                                    // Tolerate a percent-encoded JSON body (e.g. an
                                    // encodeURIComponent / RFC5987-encoded payload). A genuine
                                    // raw-JSON body parses on the verbatim attempt above, so a
                                    // legitimate %XX inside a string value is never double-decoded
                                    // (preserves #B28 intent) — only a non-raw-JSON body reaches here.
                                    try {
                                        obj = JSON.parse(decodeURIComponent(request.body));
                                        request.post = obj;
                                        isPostSet = true;
                                    } catch (err2) {
                                        exception = new Error('Could not parse application/json POST body. '+ err.message);
                                        throwError(response, 500, exception, next);
                                        return;
                                    }
                                }
                            } else if ( request.isXmlBody ) {
                                // #FIN1 — hand an XML body to the application untouched: no
                                // decode, no "true"/"false"/"on"/"null" coercion, no bracket-key
                                // expansion. `request.body` stays the verbatim document (the same
                                // string `request.rawBody` snapshots above), and the method slot is
                                // left unset — the routing loop normalises it to {} further down,
                                // so a controller still reads an object from `request.post`.
                                //
                                // What the legacy branch below did to XML: the data helper it
                                // calls splits on `&`, then on `=`, and keeps only the first pair — so
                                // `<?xml version="1.0" encoding="UTF-8"?>` alone collapsed the
                                // WHOLE document to { '<?xml version': '"1.0" encoding' }, and that
                                // object (having a key) then REPLACED request.body at the tail.
                                // No error was ever raised; the document was silently truncated.
                                //
                                // `obj` must be set to an object rather than left null: the shared
                                // tail below reads `typeof(obj) == 'object' && ownCount(obj)`,
                                // and `typeof null === 'object'`, so a null would throw inside that
                                // guard and be answered as a 500. An empty object no-ops it.
                                obj = {};
                            } else {
                                if ( /application\/x\-www\-form\-urlencoded/.test(request.headers['content-type']) && /\+/.test(request.body) ) {
                                    request.body = request.body.replace(/\+/g, ' ');
                                }

                                if ( request.body.substring(0,1) == '?')
                                    request.body = request.body.substring(1);

                                // #B588 — the body reaches the data helper VERBATIM. It used to be
                                // percent-decoded here as a WHOLE, before the helper split it on `&`
                                // and `=`, so an encoded `&` or `=` inside ONE value became a separator
                                // and that value could add or override any other field of the request
                                // (`role=user&bio=hi%26role%3Dadmin` arrived as role=admin); the helper
                                // then decoded the whole string again, and once more per part
                                // (`100%2525` -> `100%`). The helper now decodes each key and value
                                // exactly once, AFTER the split. The quoted-token text pass that ran
                                // here on the decoded body is gone with it: for a `{`-leading body it
                                // duplicated the helper's own document-branch coercion (unchanged), and
                                // on a urlencoded body it only ever matched raw quotes and stripped them
                                // out of free text. The gated `+` -> space above stays: `+` is never a
                                // separator, and a literal plus arrives as `%2B`.
                                // was:
                                //     try {
                                //         bodyStr = decodeURIComponent(request.body); // it is already a string for sure
                                //     } catch (err) {
                                //         bodyStr = request.body;
                                //     }
                                //     if ( /(\"false\"|\"true\"|\"on\")/.test(bodyStr) )
                                //         bodyStr = bodyStr.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);
                                //     if ( /(\"null\")/i.test(bodyStr) )
                                //         bodyStr = bodyStr.replace(/\"null\"/ig, null);
                                bodyStr = request.body;

                                try {
                                    // obj = parseBody(bodyStr);
                                    obj = formatDataFromString(bodyStr);
                                    if ( !obj) {
                                        exception = new Error('Could not convert POST::BODY_STRING to POST::OBJECT. Possible JSON error in `bodyStr`');
                                        throwError(response, 500, exception, next);
                                        return;
                                    }
                                    request.post = obj;
                                    isPostSet = true;
                                } catch (err) {
                                    // ignore this one
                                    msg = '[ Could properly evaluate POST ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                                    console.warn(msg);
                                }
                                if (!isPostSet) {
                                    try {
                                        if (ownCount(obj) == 0 && bodyStr.length > 1) {
                                            request.post = obj;
                                        } else {
                                            request.post = JSON.parse(bodyStr)
                                        }

                                    } catch (err) {
                                        msg = '[ Exception found for POST ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                                        console.warn(msg);
                                    }
                                }
                            }
                        }

                    } catch (err) {
                        msg = '[ Could properly evaluate POST ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                        console.warn(msg);
                    }

                } else {
                    // 2016-05-19: fix to handle requests from swagger/express
                    if (ownCount(request.body) == 0 && typeof(request.query) != 'string' && ownCount(request.query) > 0 ) {
                        request.body = request.query
                    }
                    // 2023-01-31: fixed `request.body` might not be an `object`
                    bodyStr = ( typeof(request.body) == 'object') ? JSON.stringify(request.body) : request.body;
                    // false & true case
                    if ( /(\"false\"|\"true\"|\"on\")/.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);

                    obj = JSON.parse(bodyStr)
                }

                try {
                    if ( typeof(obj) == 'object' && ownCount(obj) > 0 ) {
                        // still need this to allow compatibility with express & connect middlewares
                        request.body = request.post = obj;
                    }
                } catch (err) {
                    msg = '[ Could complete POST ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                    console.error(msg);
                    throwError(response, 500, err, next);
                    return;
                }


                // see.: https://www.w3.org/Protocols/rfc2616/rfc2616-sec9.html#POST
                //     Responses to this method are not cacheable,
                //     unless the response includes appropriate cache-control or expires header fields.
                //     However, the 303 (See Other) response can be used to direct the user agent to retrieve a cacheable resource.
                if ( !response.headersSent ) {
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.setHeader('pragma', 'no-cache');
                    response.setHeader('expires', '0');
                }


                // cleaning
                request.query   = undefined;
                request.get     = undefined;
                request.put     = undefined;
                request.delete  = undefined;
                break;

            case 'get':
                // if ( typeof(request.query) == 'string' && /^(\{|\[\{)/.test(request.query) ) {
                //     bodyStr = request.query.replace(/\"{/g, '{').replace(/}\"/g, '}').replace(/\\/g, '');
                //     request.query = JSON.parse(bodyStr);
                // }
                if ( typeof(request.query) != 'undefined' && ownCount(request.query) > 0 ) {
                    var inheritedDataObj = {};
                    if ( typeof(request.query.inheritedData) != 'undefined' ) {


                        if ( typeof(request.query.inheritedData) == 'string' ) {
                            // #B30: request.query.inheritedData is ALREADY percent-decoded once by
                            // the engine query parser (server.isaac.js / express qs), and
                            // formatDataFromString performs its OWN guarded internal decode. The
                            // explicit decodeURIComponent here was a redundant SECOND decode whose
                            // only effects were (a) a URIError crash on a literal '%' surviving the
                            // first decode — e.g. inheritedData carrying {"x":"50%off"} → "%of" is a
                            // malformed escape → the bundle dies (URIError → proc.js uncaughtException → SIGTERM) — and
                            // (b) extra silent double-decode corruption. Dropped: formatDataFromString
                            // supplies the single guarded decode.
                            // was: inheritedDataObj = formatDataFromString(decodeURIComponent(request.query.inheritedData));
                            inheritedDataObj = formatDataFromString(request.query.inheritedData);
                        } else {
                            inheritedDataObj = JSON.clone(request.query.inheritedData);
                        }

                        delete request.query.inheritedData;

                    }

                    // #B407 — was: bodyStr = JSON.stringify(request.query).replace(/\"{/g, '{').replace(/}\"/g, '}').replace(/\\/g, '');
                    // (see serializeQueryForReparse above: the textual unwrap's blanket backslash
                    // strip corrupted every escape-bearing value and dropped the whole query on a
                    // double quote or a JSON-array value)
                    bodyStr = serializeQueryForReparse(request.query);
                    // false & true case
                    if ( /(\"false\"|\"true\"|\"on\")/i.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"false\"/ig, false).replace(/\"true\"/ig, true).replace(/\"on\"/ig, true);
                    if ( /(\"null\")/i.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"null\"/ig, null);


                    // #B30: redundant second decode dropped (see the GET inheritedData note
                    // above) — request.query values are already engine-decoded and
                    // formatDataFromString self-guards its own decode.
                    // was: obj = formatDataFromString(decodeURIComponent(bodyStr));
                    obj = formatDataFromString(bodyStr);

                    request.query = merge(obj, inheritedDataObj);
                    // delete obj;
                    obj = null;
                    inheritedDataObj = null;

                    request.get = request.query;
                }
                // else, will be matching route params against url context instead, once route is identified


                // cleaning
                request.query   = undefined;
                request.post    = undefined;
                request.put     = undefined;
                request.delete  = undefined;
                break;

            case 'put':
                // eg.: PUT /user/set/1
                if ( typeof(request.body) == 'string' ) {
                    // get rid of encoding issues
                    try {
                        // #B103 — same header test as the request-prologue flag; read the flag
                        // so the multipart content-type regex exists at exactly one site.
                        // was: if ( !/multipart\/form-data;/.test(request.headers['content-type']) ) {
                        if ( !request.isMultipart ) {
                            if ( /application\/json/i.test(request.headers['content-type']) ) {
                                // #B28 — application/json: parse the body verbatim. JSON already
                                // carries real types, so do NOT url-decode (a %XX inside a string
                                // value would be corrupted) and do NOT apply form-style
                                // "true"/"false"/"on"/"null" coercion or bracket-key expansion —
                                // those are urlencoded-form conventions, not JSON.
                                try {
                                    obj = JSON.parse(request.body);
                                } catch (err) {
                                    // Tolerate a percent-encoded JSON body (see the POST branch).
                                    // The verbatim attempt above wins for genuine raw JSON, so
                                    // #B28 intent holds and only an encoded body reaches here.
                                    try {
                                        obj = JSON.parse(decodeURIComponent(request.body));
                                    } catch (err2) {
                                        console.warn('[ Could not parse application/json PUT body ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err)));
                                    }
                                }
                            } else if ( request.isXmlBody ) {
                                // #FIN1 — verbatim XML body; see the POST branch for the full
                                // rationale. PUT's tail is already null-guarded (`if ( obj && … )`)
                                // unlike POST/PATCH, so the empty object is for uniformity across
                                // the three sites rather than to dodge a throw.
                                obj = {};
                            } else {
                                if ( /application\/x\-www\-form\-urlencoded/.test(request.headers['content-type']) ) {
                                    request.body = request.body.replace(/\+/g, ' ');
                                }

                                if ( request.body.substring(0,1) == '?')
                                    request.body = request.body.substring(1);

                                // #B588 — verbatim body, decoded once per key/value by the helper after
                                // the split; the whole-body decode and the quoted-token pass are gone
                                // (the POST branch carries the full rationale).
                                // was:
                                //     try {
                                //         bodyStr = decodeURIComponent(request.body); // it is already a string for sure
                                //     } catch (err) {
                                //         bodyStr = request.body;
                                //     }
                                //     if ( /(\"false\"|\"true\"|\"on\")/.test(bodyStr) )
                                //         bodyStr = bodyStr.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);
                                //     if ( /(\"null\")/i.test(bodyStr) )
                                //         bodyStr = bodyStr.replace(/\"null\"/ig, null);
                                bodyStr = request.body;

                                obj = formatDataFromString(bodyStr);


                                if ( typeof(obj) != 'undefined' && ownCount(obj) == 0 && bodyStr.length > 1 ) {
                                    try {
                                        request.put = merge(request.put, obj);
                                    } catch (err) {
                                        console.log('Case `put` #0 [ merge error ]: ' + (err.stack||err.message))
                                    }
                                }
                            }
                        }

                    } catch (err) {
                        var msg = '[ '+request.url+' ]\nCould not evaluate PUT.\n'+ err.stack;
                        throwError(response, 500, msg, next);
                        return;
                    }

                } else {
                    // 2016-05-19: fix to handle requests from swagger/express
                    if (ownCount(request.body) == 0 && typeof(request.query) != 'string' && ownCount(request.query) > 0 ) {
                        request.body = request.query
                    }
                    bodyStr = JSON.stringify(request.body);
                    // false & true case
                    if ( /(\"false\"|\"true\"|\"on\")/.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);
                    if ( /(\"null\")/i.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"null\"/ig, null);

                    obj = JSON.parse(bodyStr)
                }

                if ( obj && typeof(obj) != 'undefined' && ownCount(obj) > 0 ) {
                    
// still need this to allow compatibility with express & connect middlewares
                    request.body = request.put = merge(request.put, obj);

                }


                request.query   = undefined; // added on september 13 2016
                request.post    = undefined;
                request.delete  = undefined;
                request.get     = undefined;

                obj = null;
                break;


            case 'delete':
                if ( ownCount(request.query) > 0 ) {
                    // #B848 / #B847 — a plain copy holding the query's own fields, never the
                    // engine's object itself: on isaac its prototype could have been re-pointed
                    // by a `__proto__` field, and on Express 4 with a `querystring` parser it
                    // has no prototype (no `count()` to call). See copyOwnQueryKeys().
                    // was: request.delete = request.query;
                    request.delete = copyOwnQueryKeys(request.query);

                }
                // else, matching route params against url context instead once, route is identified

                request.post    = undefined;
                request.put     = undefined;
                request.get     = undefined;
                break

            case 'patch':
                // PATCH: partial update — only the fields sent are changed on the server.
                // Body parsing is identical to POST; the result lands on req.patch (not req.post)
                // so controllers can assert the method semantics explicitly when needed.
                var isPatchSet = false, msg = null;
                if ( typeof(request.body) == 'string' ) {
                    try {
                        // #B103 — same header test as the request-prologue flag; read the flag
                        // so the multipart content-type regex exists at exactly one site.
                        // was: if ( !/multipart\/form-data;/.test(request.headers['content-type']) ) {
                        if ( !request.isMultipart ) {
                            if ( /application\/json/i.test(request.headers['content-type']) ) {
                                // #B28 — application/json: parse the body verbatim. JSON already
                                // carries real types, so do NOT url-decode (a %XX inside a string
                                // value would be corrupted) and do NOT apply form-style
                                // "true"/"false"/"on"/"null" coercion or bracket-key expansion —
                                // those are urlencoded-form conventions, not JSON.
                                try {
                                    obj = JSON.parse(request.body);
                                    request.patch = obj;
                                    isPatchSet = true;
                                } catch (err) {
                                    // Tolerate a percent-encoded JSON body (see the POST branch).
                                    // The verbatim attempt above wins for genuine raw JSON, so
                                    // #B28 intent holds and only an encoded body reaches here.
                                    try {
                                        obj = JSON.parse(decodeURIComponent(request.body));
                                        request.patch = obj;
                                        isPatchSet = true;
                                    } catch (err2) {
                                        exception = new Error('Could not parse application/json PATCH body. '+ err.message);
                                        throwError(response, 500, exception, next);
                                        return;
                                    }
                                }
                            } else if ( request.isXmlBody ) {
                                // #FIN1 — verbatim XML body; see the POST branch for the full
                                // rationale. PATCH shares POST's tail shape, so the empty object
                                // is load-bearing here too: a null would throw inside
                                // `typeof(obj) == 'object' && ownCount(obj)` and answer 500.
                                obj = {};
                            } else {
                                if ( /application\/x\-www\-form\-urlencoded/.test(request.headers['content-type']) && /\+/.test(request.body) ) {
                                    request.body = request.body.replace(/\+/g, ' ');
                                }
                                if ( request.body.substring(0,1) == '?' )
                                    request.body = request.body.substring(1);
                                // #B588 — verbatim body, decoded once per key/value by the helper after
                                // the split; the whole-body decode and the quoted-token pass are gone
                                // (the POST branch carries the full rationale).
                                // was:
                                //     try {
                                //         bodyStr = decodeURIComponent(request.body);
                                //     } catch (err) {
                                //         bodyStr = request.body;
                                //     }
                                //     if ( /(\"false\"|\"true\"|\"on\")/.test(bodyStr) )
                                //         bodyStr = bodyStr.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);
                                //     if ( /(\"null\")/i.test(bodyStr) )
                                //         bodyStr = bodyStr.replace(/\"null\"/ig, null);
                                bodyStr = request.body;
                                try {
                                    obj = formatDataFromString(bodyStr);
                                    if ( !obj ) {
                                        exception = new Error('Could not convert PATCH::BODY_STRING to PATCH::OBJECT. Possible JSON error in `bodyStr`');
                                        throwError(response, 500, exception, next);
                                        return;
                                    }
                                    request.patch = obj;
                                    isPatchSet = true;
                                } catch (err) {
                                    msg = '[ Could not properly evaluate PATCH ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                                    console.warn(msg);
                                }
                                if (!isPatchSet) {
                                    try {
                                        request.patch = ( ownCount(obj) == 0 && bodyStr.length > 1 ) ? obj : JSON.parse(bodyStr);
                                    } catch (err) {
                                        msg = '[ Exception found for PATCH ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                                        console.warn(msg);
                                    }
                                }
                            }
                        }
                    } catch (err) {
                        msg = '[ Could not properly evaluate PATCH ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                        console.warn(msg);
                    }
                } else {
                    if ( ownCount(request.body) == 0 && typeof(request.query) != 'string' && ownCount(request.query) > 0 ) {
                        request.body = request.query;
                    }
                    bodyStr = ( typeof(request.body) == 'object') ? JSON.stringify(request.body) : request.body;
                    if ( /(\"false\"|\"true\"|\"on\")/.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);
                    if ( /(\"null\")/i.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"null\"/ig, null);
                    obj = JSON.parse(bodyStr);
                }
                try {
                    if ( typeof(obj) == 'object' && ownCount(obj) > 0 ) {
                        request.body = request.patch = obj;
                    }
                } catch (err) {
                    msg = '[ Could not complete PATCH ] '+ request.url +'\n'+ escapeLogControlChars((err && err.message) || String(err));
                    console.error(msg);
                    throwError(response, 500, err, next);
                    return;
                }
                if ( !response.headersSent ) {
                    response.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    response.setHeader('pragma', 'no-cache');
                    response.setHeader('expires', '0');
                }
                request.query   = undefined;
                request.get     = undefined;
                request.post    = undefined;
                request.put     = undefined;
                request.delete  = undefined;
                request.head    = undefined;
                break;

            case 'head':
                // HEAD: same query-string processing as GET; the response body is suppressed
                // in the render layer. Use HEAD to check whether a resource exists and read
                // its headers (content-type, content-length, cache headers) without downloading
                // the full body. Routes declared as GET automatically accept HEAD requests.
                if ( typeof(request.query) != 'undefined' && ownCount(request.query) > 0 ) {
                    var headInheritedDataObj = {};
                    if ( typeof(request.query.inheritedData) != 'undefined' ) {
                        if ( typeof(request.query.inheritedData) == 'string' ) {
                            // #B30: redundant second decode dropped (see the GET inheritedData note).
                            // was: headInheritedDataObj = formatDataFromString(decodeURIComponent(request.query.inheritedData));
                            headInheritedDataObj = formatDataFromString(request.query.inheritedData);
                        } else {
                            headInheritedDataObj = JSON.clone(request.query.inheritedData);
                        }
                        delete request.query.inheritedData;
                    }
                    // #B407 — was: bodyStr = JSON.stringify(request.query).replace(/\"{/g, '{').replace(/}\"/g, '}').replace(/\\/g, '');
                    // (see serializeQueryForReparse above: the textual unwrap's blanket backslash
                    // strip corrupted every escape-bearing value and dropped the whole query on a
                    // double quote or a JSON-array value)
                    bodyStr = serializeQueryForReparse(request.query);
                    if ( /(\"false\"|\"true\"|\"on\")/i.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"false\"/ig, false).replace(/\"true\"/ig, true).replace(/\"on\"/ig, true);
                    if ( /(\"null\")/i.test(bodyStr) )
                        bodyStr = bodyStr.replace(/\"null\"/ig, null);
                    // #B30: redundant second decode dropped (see the GET inheritedData note).
                    // was: obj = formatDataFromString(decodeURIComponent(bodyStr));
                    obj = formatDataFromString(bodyStr);
                    request.query = merge(obj, headInheritedDataObj);
                    obj = null;
                    headInheritedDataObj = null;
                    request.head = request.query;
                }
                request.query   = undefined;
                request.get     = undefined;
                request.post    = undefined;
                request.put     = undefined;
                request.delete  = undefined;
                request.patch   = undefined;
                break;


        };

        loadBundleConfiguration(request, response, next, function onLoadBundleConfiguration (err, bundle, pathname, config, req, res, next) {
            if (!req.handled) {
                req.handled = true;
                if (err) {
                    throwError(response, 500, 'Internal server error\n' + err.stack, next);
                    return;
                } else {
                    handle(req, res, next, bundle, pathname, config)
                }
            } else {
                if (typeof(next) != 'undefined')
                    return next();
                else
                    return;
            }

            return;
        })
    }

    /**
     * Looks up the MIME type for a filename by its extension using the
     * bundle's core MIME configuration. Falls back to `'plain/text'` when
     * the extension is unknown.
     *
     * @inner
     * @private
     * @param {string} filename - File path or name with extension
     * @returns {string} MIME type string
     */
    var getContentTypeByFilename = function(filename) {
        try {
            var s       = filename.split(/\./);
            var ext     = s[s.length-1];
            var type    = null;
            var mime    = self.conf[self.appName][self.env].server.coreConfiguration.mime;

            if ( typeof(mime[ext]) != 'undefined' ) {
                type = mime[ext];
            } else {
                console.warn('[ '+escapeLogControlChars(filename)+' ] extension: `'+escapeLogControlChars(s[2])+'` not supported by gina: `core/mime.types`. Pathname must be a directory. Replacing with `plain/text` ')
            }
            return type || 'plain/text';
        } catch (err) {
            console.error('Error while trying to getContentTypeByFilename('+ escapeLogControlChars(filename) +') extention. Replacing with `plain/text` '+ err.stack);
            return 'plain/text'
        }

    }

    /**
     * Retrieves the current Config singleton and resolves which bundle owns
     * the request URL. Then calls `onBundleConfigLoaded` which invokes
     * `callback(err, bundle, pathname, config, req, res, next)`.
     *
     * @inner
     * @private
     * @param {object} req - Incoming request object
     * @param {object} res - Server response object
     * @param {function} next - Next middleware callback
     * @param {function} callback - `function(err, bundle, pathname, config, req, res, next)`
     */
    var loadBundleConfiguration = function(req, res, next, callback) {

        // Once Config is initialised, `new Config()` built a throwaway only for its
        // getInstance() to return the singleton's envConf (re-setting Env/Scope/Host to
        // the values they already hold), and setBundles() wrote onto that throwaway,
        // which nothing read. Downstream, `config` is only asked isCacheless() and
        // getRouting(), which answer the same on the singleton. Before that — or in a
        // worker, where Config.initialized stays unset — the calls run as before, #B542's
        // refusal included (phase-2 per-request trims, slice E).
        var config, conf;
        if ( Config.initialized && Config.instance ) {
            config  = Config.instance;
            conf    = Config.instance.envConf;
        } else {
            config = new Config();
            config.setBundles(self.bundles);
            // for all loaded bundles
            conf = config.getInstance();
        }
        //for cacheless mode
        if ( typeof(conf) != 'undefined') {
            self.conf = conf;
        }

        var pathname    = req.url;
        var bundle      = self.appName; // by default

        // finding bundle
        if (self.isStandalone) {

        end:
            for (let b in conf) {
                if (self.bundles.indexOf(b) < 0) continue;
                if ( typeof(conf[b][self.env].content) != 'undefined' && typeof(conf[b][self.env].content.statics) != 'undefined' && conf[b][self.env].content.statics.count() > 0 ) {
                    for (let s in conf[b][self.env].content.statics) {
                        s = (s.substring(0,1) == '/') ? s.substring(1) : s;
                        if ( (new RegExp('^/'+s)).test(pathname) ) {
                            bundle = b;
                            break end
                        }
                    }
                } else {
                    // no statics ... use startingApp and leave it to handle()
                    self.isNotStatic = true
                    break
                }
            }
        }


        if ( /\/favicon\.ico/.test(pathname) && !hasViews(bundle)) {
            callback(false, bundle, pathname, config, req, res, next);
            return false
        }

        onBundleConfigLoaded(bundle, {
            err         : false,
            config      : config,
            pathname    : pathname,
            req         : req,
            res         : res,
            conf        : config,
            next        : next,
            callback    : callback
        });

        return;
    }

    /**
     * Invokes the routing `callback` once per request with the resolved bundle
     * and config. In cacheless mode this would also trigger a config refresh
     * (currently commented out).
     *
     * @inner
     * @private
     * @param {string} bundle - Resolved bundle name for this request
     * @param {object} options - Options bag from `loadBundleConfiguration`
     * @param {boolean|Error} options.err - Error state
     * @param {object} options.config - Config singleton
     * @param {string} options.pathname - Request URL pathname
     * @param {object} options.req - Incoming request object
     * @param {object} options.res - Server response object
     * @param {function} options.next - Next middleware callback
     * @param {function} options.callback - Final callback `function(err, bundle, pathname, config, req, res, next)`
     */
    var onBundleConfigLoaded = function(bundle, options) {
        var err             = options.err
            , isCacheless   = options.config.isCacheless()
            , pathname      = options.pathname
            , req           = options.req
            , res           = options.res
            , config        = options.conf
            , next          = options.next
            , callback      = options.callback
        ;

        //Reloading assets & files.
        // ⚠️ Before ever uncommenting the refresh below, settle secrets-backend
        // caching: `secrets.resolve` runs inside every config load, so with
        // `settings.secrets.exec` declared this dead branch would re-run the
        // operator's fetch command — a blocking child process — PER BUNDLE PER
        // REQUEST in cacheless mode. Today the exec fetch runs once per bundle
        // at boot only, precisely because this call site is dead.
        // if (!isCacheless) { // all but dev & debug
            callback(err, bundle, pathname, options.config, req, res, next)
        // } else {
        //     config.refresh(bundle, function(err, routing) {
        //         if (err) {
        //             throwError(res, 500, 'Internal server error: \n' + (err.stack||err), next)
        //             return;
        //         } else {
        //             refreshing routing at the same time.
        //            self.routing = routing;
        //             callback(err, bundle, pathname, options.config, req, res, next)
        //        }
        //     })
        // }
    }

    /**
     * Iterates through the Express-compatible middleware stack attached to
     * `instance._expressMiddlewares`, calling each in sequence and routing
     * to either `router.route` or `handleStatics` when the chain is exhausted.
     * Provides Express middleware portability for non-Express engines.
     *
     * @inner
     * @private
     * @param {Error|boolean} err - Error from the previous middleware, or false
     */
    // Wrap nextMiddleware in a
    // per-request factory. The original function held dispatch state on its
    // own properties (._index, ._request, ._response, ._next, ._nextAction).
    // Under concurrent requests, request B's setup at the entry point
    // overwrote request A's state, so A's awaited middleware callbacks
    // resumed against B's req object — visible as "[csrf] no req.session.id"
    // sporadic 500s when express-session correctly populated req.session for
    // A but CSRF then ran with B's req that never went through session.
    // Each call to createNextMiddleware now returns a fresh function with
    // closure-isolated state.
    var createNextMiddleware = function() {
    var nextMiddleware = function(err) {

        var router              = local.router;
        var expressMiddlewares  = self.instance._expressMiddlewares;

        if (err) {
            return throwError(nextMiddleware._response, 500, (err.stack||err.message||err), nextMiddleware._next, nextMiddleware._nextAction);
        }

        // #FI — per-middleware timing
        var _mwFn = expressMiddlewares[nextMiddleware._index];
        var _mwStart = (nextMiddleware._request._devTimeline) ? Date.now() : 0;

        _mwFn(nextMiddleware._request, nextMiddleware._response, function onNextMiddleware(err, request, response) {

            // #FI — record this middleware's duration
            if (_mwStart && nextMiddleware._request._devTimeline) {
                nextMiddleware._request._devTimeline.entries.push({
                    label: _mwFn.name || ('middleware[' + nextMiddleware._index + ']'),
                    cat: 'middleware',
                    startMs: _mwStart, endMs: Date.now(),
                    durationMs: Date.now() - _mwStart,
                    detail: null
                });
            }

            if (err) {
                return throwError(nextMiddleware._response, 500, (err.stack||err.message||err), nextMiddleware._next, nextMiddleware._nextAction);
            }

            ++nextMiddleware._index;
            if (request) {
                nextMiddleware._request  = request;
            }

            if (response) {
                nextMiddleware._response = response;
            }

            if (nextMiddleware._index > nextMiddleware._count) {

                if ( nextMiddleware._nextAction == 'route' ) {
                    router._server = self.instance;
                    router.route(nextMiddleware._request, nextMiddleware._response, nextMiddleware._next, nextMiddleware._request.routing);
                } else if ( nextMiddleware._nextAction == 'lane' ) { // #P49 — a fast-lane route
                    lib.lane.dispatch(nextMiddleware._laneEntry, nextMiddleware._request, nextMiddleware._response, nextMiddleware._next, self.instance, ( self.conf[nextMiddleware._request.routing.bundle] || self.conf[self.appName] )[self.env]);
                } else { // handle statics
                    handleStatics(nextMiddleware._staticProps, nextMiddleware._request, nextMiddleware._response, nextMiddleware._next);
                }
            } else {
                nextMiddleware.call(this, err, true)
            }
        });
    };
        return nextMiddleware;
    };

    /**
     * Detects CORS preflight (OPTIONS) requests by inspecting the method,
     * `Access-Control-Request-Method` header, and configured allowed-origin
     * lists. Sets `request.isPreflightRequest` accordingly.
     *
     * The method read is the request's own (`request.method`), whatever protocol
     * the bundle is configured for — an HTTP/1.1 request served by an http/2.0
     * bundle carries no `:method` pseudo-header (#B645). A detected preflight is
     * rewritten to the requested method: through the pseudo-header on an HTTP/2
     * request, through `request.method` otherwise.
     *
     * @inner
     * @private
     * @param {object} request - Incoming request object (mutated with `isPreflightRequest`)
     * @param {object} response - Server response object
     * @returns {object} The (mutated) request object
     */
    var checkPreflightRequest = function(request, response) {
        var config = self.conf[self.appName][self.env];
        // by default, if not set in `${projectPath}/env.json`
        var corsMethod = 'GET, POST, HEAD';
        // See https://developer.mozilla.org/en-US/docs/Web/HTTP/CORS
        if (
            typeof(config.server.response.header['access-control-allow-methods']) != 'undefined'
            &&
            config.server.response.header['access-control-allow-methods'] != ''
        ) {
            // as defined in `${projectPath}/env.json`
            corsMethod = config.server.response.header['access-control-allow-methods'];
        }

        // #B645 — the method is the REQUEST's own. Reading the `:method` pseudo-header because the
        // BUNDLE is configured for http/2.0 gave `undefined` for an HTTP/1.1 request served through
        // the allowHTTP1 fallback (a direct client, or a proxy speaking HTTP/1.1 upstream), so an
        // HTTP/1.1 preflight was never recognised. Node sets `request.method` on both protocols.
        // was: var method = ( /http\/2/.test(config.server.protocol) ) ? request.headers[':method'] : request.method
        var method                          = request.method || request.headers[':method']
            //, reMethod                      = new RegExp(method, 'i')
            , reAccessAllowMethod           = new RegExp('(' + corsMethod.replace(/\,\s+|\s+\,|\,/g, '|') +')', 'i')
            // preflight support - conditions required
            , isPreflightRequest            = (
                    // must meet all the following conditions
                    /OPTIONS/i.test(method)
                    && typeof(request.headers['access-control-request-method']) != 'undefined'

                    // as defined in `${projectPath}/env.json`,
                    // request method must match: config.server.response.header['access-control-allow-methods']
                    && reAccessAllowMethod.test(request.headers['access-control-request-method'])
                    && typeof(request.headers['access-control-request-headers']) != 'undefined'
                ) ? true : false
            , accessControlRequestHeaders   = null
            , serverResponseHeaders         = config.server.response.header//config.envConf[self.appName][self.env].server.response.header
        ;

        // additional checks
        // /(application\/x\-www\-form\-urlencoded|multipart\/form\-data|text\/plain)/i.test(request.headers['accept'])

        request.isPreflightRequest  = isPreflightRequest;
        if (isPreflightRequest) { // update request/response
            method                      = request.headers['access-control-request-method'];
            // updating to avoid conflict with requested route
            // #B645 — keyed on the request, not on the bundle's configured protocol: only an HTTP/2
            // request carries the pseudo-header (and on it `request.method` reads that header), so
            // an HTTP/1.1 request on an http/2.0 bundle takes the else branch.
            // was: if ( /http\/2/.test(config.server.protocol) ) {
            if ( typeof(request.headers[':method']) != 'undefined' ) {
                request.headers[':method'] = method;
            } else {
                request.method = method
            }
            accessControlRequestHeaders = ( typeof(request.headers['access-control-request-headers']) != 'undefined' ) ? request.headers['access-control-request-headers'].replace(/\s+/, '').split(/\,/g) : '';
            if ( typeof(request.headers['access-control-request-credentials']) != 'undefined' && typeof(serverResponseHeaders['access-control-allow-credentials']) != 'undefined' ) {
                request.isWithCredentials = true;
            }
            if (accessControlRequestHeaders.length > 0) {
                for (var h in accessControlRequestHeaders) {
                    if ( /x\-requested\-with/i.test(h) && /x\-requested\-with/i.test(serverResponseHeaders['access-control-allow-headers']) ) {
                        request.isXMLRequest = true;
                    }
                }
                response.setHeader('access-control-allow-headers', request.headers['access-control-request-headers']);
            }
        }

        return request
    }

    // #RC4 — serve an already-resolved render/output-cache entry (design f). Redis L1/L2
    // entries are `fromMemory` (never an `fs` filename — redis has no disk body), so this
    // is the memory-serve shape, mirroring server.isaac.js's cache-hit serve + render-json's
    // HTTP/2 respond. B2: a warm() that lost the race to a client abort must be FULLY
    // abandoned — never write to a dead socket, never fall through to a second render — so
    // the dead-response guard returns `true` (served/handled) with the response untouched
    // (L1 was already populated by warm(); harmless). Returns true when handled.
    // #RC5 — `source` names the physical tier the bytes came from on THIS request,
    // emitted as the RFC 9211 §2.8 `detail` parameter (implementation-specific by
    // design — the RFC's own example is `detail=MEMORY`): 'memory' = the in-process
    // L1 Map, 'redis' = a shared-L2 warm — the cross-replica cold-start, observable
    // on the wire.
    var serveRenderCacheHit = function(req, res, hit, source) {
        var _isH2 = /http\/2/.test(self.conf[self.appName][self.env].server.protocol) && res.stream;
        // B2 (+ F6) — response gone OR already committed: abandon. Covers a client abort
        // during the warm await (destroyed / ended) AND an already-headersSent response
        // (nothing before dispatch sends headers, so this arm is defensive) — either way
        // the setHeader loop below must not run (it would ERR_HTTP_HEADERS_SENT).
        if ( _isH2
                ? ( res.stream.destroyed || res.stream.headersSent )
                : ( res.writableEnded || res.destroyed || res.headersSent ) ) {
            return true;
        }
        // Remaining absolute ttl (redis entries are never sliding — validateConfig rejects
        // sliding+redis). createdAt was stamped by mem.set at warm/serve-into-L1 time, so
        // a re-served L1 entry reports its true shrinking remaining life (#C6 correctness).
        var _remaining = null;
        if ( typeof(hit.ttl) === 'number' && hit.ttl > 0 && hit.createdAt ) {
            _remaining = Math.max(0, Math.floor( (hit.createdAt.getTime() + Math.round(hit.ttl * 1000) - Date.now()) / 1000 ));
        }
        var _vis = ( hit.visibility === 'public' ) ? 'public' : 'private';
        // #B130 — a hit replays the STORED headers + body, both minted by the request
        // that WROTE the entry. When the stored CSP header carries a nonce, replaying
        // the pair verbatim would reuse one nonce for every client of this URL until
        // the TTL (and the Csp middleware never re-mints here — the hit short-circuits
        // dispatch). Mint fresh + rewrite the header copy AND the body occurrences so
        // nonces stay per-response. The stored entry is never mutated.
        // Keep in sync with the isaac pre-routing read (server.isaac.js).
        var _rn         = lib.RenderCache.renonceCspHeaders(hit.responseHeaders || null);
        var _hitContent = _rn ? lib.RenderCache.swapNonces(hit.content, _rn.oldNonces, _rn.nonce) : hit.content;
        // The page's own headers first, then the cache metadata.
        if ( hit.responseHeaders ) {
            var _hitHeaders = _rn ? _rn.headers : hit.responseHeaders;
            for (var h in _hitHeaders) {
                // #B1100 / #B1101 — never replay the filling request's per-request headers:
                // this response keeps the X-Request-Id onInstance set for it, and any cookie its
                // own middleware set (on express the bundle's session and CSRF layers run before
                // this hit). The store drops them; an entry stored by an older release (a redis
                // L2 value) may still carry them. Keep in sync with the isaac pre-routing read.
                if ( lib.RenderCache.isPerRequestHeader(h) ) { continue; }
                // #B1104 — nor the filling request's Access-Control-Allow-Origin: this response
                // keeps the value completeHeaders() set for THIS request in handle(), before this hit.
                if ( lib.RenderCache.isRecomputedHeader(h) ) { continue; }
                res.setHeader(h, _hitHeaders[h]);
            }
        }
        // #RC5 — ONE header string, set AND logged from the same var (the prior dual
        // construction at setHeader + console.info was a drift hazard).
        // #B238 — identifier from the boot-resolved stamp (was the literal
        // 'gina-cache'); default unchanged when server.cache.name is unset.
        var _cs = self.instance._cacheName + '; hit'
            + (_remaining !== null ? '; ttl=' + _remaining : '')
            + (source ? '; detail=' + source : '');
        res.setHeader('Cache-Status', _cs);
        if ( _remaining !== null ) {
            res.setHeader('Cache-Control', _vis + ', max-age=' + _remaining);
            // #B1164 — the page varies with its request variant: Vary lists those request
            // headers (an entry stored by an older release lacks them). Keep in sync with the
            // isaac pre-routing read.
            lib.RenderCache.appendVariantVary(res);
        }
        if ( _isH2 ) {
            // Fold res.getHeaders() (the cache metadata + page headers set just above)
            // into the stream.respond() headers — they don't travel on a raw Http2Stream.
            // NOTE completeHeaders() already ran for THIS request in handle(), before this
            // hit: the stored headers (the original render's completeHeaders output among
            // them, captured at write time) replay over it, except this request's own
            // Access-Control-Allow-Origin, which the loop above keeps (#B1104).
            if ( !res.stream.headersSent && !res.stream.destroyed ) {
                var _sh = { ':status': 200 };
                var _pending = res.getHeaders ? res.getHeaders() : {};
                for (var ph in _pending) { _sh[ph] = _pending[ph]; }
                // #B1005 — declare the body's length, so a client can tell a body cut short from a complete one (#B985)
                if ( typeof(_hitContent) == 'string' || ( typeof(_hitContent) == 'object' && Buffer.isBuffer(_hitContent) ) ) { _sh['content-length'] = Buffer.byteLength(_hitContent); }
                res.stream.respond(_sh);
                res.stream.end(_hitContent);
                // #B750 — `headersSent` is a getter-only accessor on the HTTP/2 compat
                // response and already reports this send (it reads the stream's state).
                // Assigning it threw a TypeError in this strict-mode file AFTER the body
                // went out: on every redis L2 warm served over HTTP/2 the access-log line
                // below was skipped and an unhandled rejection was logged instead.
                // was: res.headersSent = true;
            }
        } else {
            if ( !res.headersSent && !res.writableEnded ) {
                res.end(_hitContent);
            }
        }
        console.info(req.method + ' [200][' + _cs + '] ' + (req.originalUrl || req.url));
        return true;
    };

    // #RC4 — the render/output-cache redis L2 read (design f). Engine-agnostic (this
    // dispatch backs BOTH isaac and express — fixing #B111: express had no read path).
    // Tightly gated so an uncached GET pays nothing: only a GET on a route that opts into
    // caching AND resolves to the redis strategy AND with the cache enabled reaches redis.
    // isaac's pre-routing read already served any L1 hit before this runs (so here L1 is
    // the EXPRESS fast path); L2 warm() is the cold-replica path both engines share, and
    // repopulates L1 so the next request hits L1. Returns true when it SERVED (or abandoned
    // a dead response) → the caller returns; false → fall through to the normal render.
    var tryServeRenderCacheHit = async function(req, res, bundle) {
        // #B1132 — first, before any gate: the request variant the output cache keys on.
        // isaac stamped it before its pre-routing read; a slot-less engine (Express) computes
        // it here, once per matched request, for this read AND for the render writers that
        // follow, which read the stamp and never recompute it. A failure leaves `null`:
        // nothing is read or stored for this request.
        if ( typeof(req._ginaCacheVariant) == 'undefined' && String(self.instance._cacheIsEnabled).toLowerCase() === 'true' ) {
            try {
                req._ginaCacheVariant = self.instance._renderCacheVariant(req, bundle);
            } catch (_cacheVariantErr) {
                req._ginaCacheVariant = null;
            }
        }
        var _method = ( /http\/2/.test(self.conf[self.appName][self.env].server.protocol) ) ? req.headers[':method'] : req.method;
        if ( !/^get$/i.test(_method || req.method || '') ) { return false; }
        if ( !req.routing || !req.routing.cache ) { return false; }
        // #SPA1 — never SERVE a negotiable route from the output cache. The key has no
        // shape dimension and this serve point runs before the shape is resolved, so a
        // hit could replay a fragment to a page request. The writer refuses too
        // (render-swig writeCache), making this defence-in-depth rather than the only
        // guard — but it is stated at BOTH ends so the invariant is local to each site.
        if ( req.routing.negotiate === true ) { return false; }
        if ( String(self.instance._cacheIsEnabled).toLowerCase() !== 'true' ) { return false; }
        // No L2 store wired (memory/fs bundle, or boot degraded) → nothing to warm here;
        // isaac already served any L1 hit, and express memory/fs read is a later slice.
        if ( !(process.gina && process.gina._renderCacheStore) ) { return false; }

        // Effective strategy: route.cache.type wins, else the bundle-wide server.cache.type
        // (post the config.js fold). Must resolve to redis (delegate/writeCache parity).
        var _serverCache = self.conf[self.appName][self.env].server.cache;
        var _rc      = req.routing.cache;
        // F3 — effective strategy with writeCache parity: a route that sets `type` at
        // all (even blank/garbage) KEEPS it; only a route that OMITS `type` inherits the
        // bundle-wide default. (A bare `!_rcType` inherit made a route `type:""` warm L2
        // for a surface the writer never wrote.) `_rc` is truthy here (the guard above
        // rejected a falsy req.routing.cache), so it is a non-empty string or an object.
        var _rcType;
        if ( typeof(_rc) === 'string' ) {
            _rcType = _rc;
        } else if ( _rc && typeof(_rc.type) !== 'undefined' ) {
            _rcType = _rc.type;
        } else {
            _rcType = _serverCache && _serverCache.type;
        }
        if ( !/^redis$/i.test(_rcType || '') ) { return false; }
        // #B1132 — the entry stored for THIS request's variant, stamped by the engine before this read.
        var _variant = req._ginaCacheVariant || null;
        if ( !_variant ) { return false; }

        // F1 — warm() MUST re-register the route's invalidateOnEvents (a warmed entry
        // skipped the delegate's setEvents; without them an event can neither evict L1 nor
        // DEL L2). Route config is the source of truth — the L2 value never carries events.
        var _events = ( _rc && typeof(_rc) === 'object' && Array.isArray(_rc.invalidateOnEvents) ) ? _rc.invalidateOnEvents : [];
        var _url    = req.originalUrl || req.url; // parity with the delegate write (req.originalUrl)
        // Point at the shared Map; NO cachePath → pure L1 (redis entries have no fs body).
        renderCache.from(self.instance._cached);

        var _kinds = ['data', 'static']; // a URL is rendered by ONE action → ONE kind; try both
        var _hit   = null, _hitSource = null, i, _k;
        // L1 first (sync, no redis): a warmed entry from a prior request, or the express L1.
        for (i = 0; i < _kinds.length; i++) {
            _k = renderCache.buildKey(_kinds[i], bundle, _url, _variant);
            if ( renderCache.has(_k) ) {
                _hit = renderCache.get(_k);
                if ( _hit ) { _hitSource = 'memory'; break; }
                _hit = null;
            }
        }
        // L2 warm on an L1 miss (reads redis, repopulates L1; fail-open → undefined).
        if ( !_hit ) {
            for (i = 0; i < _kinds.length; i++) {
                _k = renderCache.buildKey(_kinds[i], bundle, _url, _variant);
                _hit = await renderCache.warm(_k, _events);
                if ( _hit ) { _hitSource = 'redis'; break; }
                _hit = null;
            }
        }
        if ( !_hit ) {
            // #RC5 — both tiers consulted, nothing found: report the RFC 9211 miss form
            // (`fwd=uri-miss`, §2.2 — "did not contain any responses that matched the
            // request URI") before falling through to the render. Reached ONLY past every
            // gate above, so an uncached / non-redis / disabled route still emits nothing.
            // On isaac this overwrites the pre-routing read's identical miss value; on
            // express it is the engine's FIRST miss signal (#B111 sibling). `stored` is
            // deliberately NOT claimed — whether the render's writeCache stores is not
            // knowable here, and headers are flushed before it settles.
            if ( !res.headersSent ) {
                // #B238 — identifier from the boot-resolved stamp (was the literal 'gina-cache').
                res.setHeader('Cache-Status', self.instance._cacheName + '; fwd=uri-miss');
            }
            return false; // miss → render normally
        }
        return serveRenderCacheHit(req, res, _hit, _hitSource);
    };

    // #M12b — wrap the async dispatch in the per-request log context so requestId /
    // durationMs propagate through the WHOLE await chain (router, controller, render,
    // connectors). Established here — not at onInstance — because the request.on('end')
    // boundary between them loses the async context, whereas handle()'s awaits preserve
    // it. The store carries {requestId, startMs} stamped at onInstance entry.
    // #B502 — the store is entered on EVERY request, in every log mode: it also carries
    // the request's proxied classification (`proxy`, filled by core/router.js after the
    // engine-agnostic slot fill) so the req-less lib/routing getRoute()/toUrl() resolves
    // THIS request's context instead of the worker-global latch — which is monotonic
    // once any port-less-Host request has written process.gina.PROXY_HOSTNAME, and so
    // made a later DIRECT request build its absolute URLs from another request's host.
    // The logger readers stay JSON-gated (lib/logger main.js + containers/default), so
    // text mode gains only the ALS enter; requestId/startMs are read there as before.
    var handle = async function(req, res, next, bundle, pathname, config) {
        if ( !process.gina ) { process.gina = {}; }
        if ( !process.gina._reqALS ) {
            var { AsyncLocalStorage } = require('async_hooks');
            process.gina._reqALS = new AsyncLocalStorage();
        }
        var _reqStore = {
            requestId : req._ginaReqId || _resolveRequestId(req),
            startMs   : (typeof req._ginaReqStartMs === 'number') ? req._ginaReqStartMs : Date.now(),
            proxy     : null,
            // #B534 — carry THIS request's trio so a detached callback can answer the
            // request whose call failed, rather than whichever one the process-wide
            // `router` context slot happened to see last. The slot (core/router.js) is
            // never cleared, so under concurrency it is the wrong request as often as
            // the right one; helpers/context.js's throwError prefers these.
            req       : req,
            res       : res,
            next      : next
        };
        return process.gina._reqALS.run(_reqStore, function() {
            return _handleDispatch(req, res, next, bundle, pathname, config);
        });
    };

    /**
     * Routes one request inside the per-request store `handle()` opened: answers a
     * CORS preflight, tries the warm route cache (keyed `method:pathname`), falls back
     * to the declaration-order scan of the bundle's routing table — restricted to the
     * rules the candidate index says could match (#P46) — then dispatches the rule
     * that matched. Every method check uses the request's own method, whatever
     * protocol the bundle is configured for (#B645). Once a rule matches, the method's
     * bag holds each URL placeholder's value (#B954), and a top-level JSON array body
     * reaches the action as that array, on a path's first request too (#B953), at its arrival
     * length on every request: a placeholder named with digits only stays in `req.params` (#B965).
     *
     * @inner
     * @private
     * @param {object} req - Incoming request (HTTP/1.x, or the HTTP/2 compatibility request)
     * @param {object} res - Server response
     * @param {function} next - Next middleware
     * @param {string} bundle - Bundle name
     * @param {string} pathname - Request path
     * @param {object} config - The bundle's Config instance
     * @returns {Promise<void>}
     */
    var _handleDispatch = async function(req, res, next, bundle, pathname, config) {

        // #FI — request setup time (header parsing, CORS, Inspector endpoint checks)
        if (req._devTimeline) {
            var _handleStart = Date.now();
            req._devTimeline.entries.push({
                label: 'request-setup', cat: 'routing',
                startMs: req._devTimeline.requestStart, endMs: _handleStart,
                durationMs: _handleStart - req._devTimeline.requestStart,
                detail: null
            });
        }

        var matched             = false
            , isRoute           = null
            , withViews         = hasViews(bundle)
            , router            = local.router
            , isCacheless       = config.isCacheless()
            , wroot             = null
        ;

        //matched = routingLib.getRouteByUrl(req.url, bundle, (req.method||req[':method']), req);

        req = checkPreflightRequest(req, res);

        // Short-circuit OPTIONS preflight: respond immediately with CORS headers and
        // HTTP 204, without routing the request to the controller.
        // Without this, checkPreflightRequest() overwrites the OPTIONS method to the
        // requested method (e.g. POST), the controller action runs without a body,
        // returns an error response (e.g. 412), and Access-Control-Allow-Origin is
        // never written — causing the browser's CORS check to fail.
        if ( req.isPreflightRequest ) {
            var preflightHeader = null;
            if ( /http\/2/.test(self.conf[self.appName][self.env].server.protocol) && res.stream ) {
                preflightHeader = { ':status': 204 };
                preflightHeader = completeHeaders(preflightHeader, req, res);
                if ( !res.stream.destroyed ) {
                    res.stream.respond(preflightHeader);
                    res.stream.end();
                }
            } else {
                completeHeaders(null, req, res);
                res.writeHead(204);
                res.end();
            }
            return;
        }

        // Pre-set CORS and default response headers on the response object.
        // render-json.js merges response.getHeaders() into the HTTP/2 stream.respond()
        // headers object, so headers written here reach the client on every JSON response.
        completeHeaders(null, req, res);

        // #B1168 — a method Node's HTTP parser does not accept is answered 501 Not Implemented
        // (RFC 9110 §15.6.2) before anything below reads it. Over HTTP/1.1 Node refuses such a
        // method with 400 before the request reaches gina, but an HTTP/2 client can send any token
        // as `:method`. The method used to reach the regexp below unescaped: `*` or `+` threw there,
        // so the request was never answered; `.` matched every rule's method, so an action ran
        // under a method its rule does not list, without its body; and a long run of `.*` made the
        // match backtrack. The routing loop also keys the request's bags by the method's name.
        if ( !isKnownHttpMethod(req.method || req.headers[':method']) ) {
            return throwError(res, 501, 'Not Implemented.\n The request method is not supported.', next);
        }

        // #B645 — the method is the REQUEST's own. It was read from the `:method` pseudo-header
        // whenever the BUNDLE was configured for http/2.0, but an HTTP/1.1 request served through
        // the allowHTTP1 fallback carries none: `method` was `undefined`, the regexp below matched
        // every method, the static-URL rules answered any method, and the wrong rule became the
        // warm route-cache answer for later clients of that method and path. Node sets
        // `req.method` for HTTP/1 and HTTP/2 requests alike.
        var params      = {}
            , _routing  = {}
            // was: , method = ( /http\/2/.test(self.conf[self.appName][self.env].server.protocol) ) ? req.headers[':method'] : req.method
            , method    = req.method || req.headers[':method']
            // #B1168 — escaped, so the method is matched as text. The guard above admits only the
            // methods Node lists (letters and `-`), whose matching does not change.
            // was: , reMethod  = new RegExp(method, 'i')
            , reMethod  = new RegExp(escapeRegExpSource(method), 'i')
        ;
        try {


            // #FI — route matching start
            var _routeMatchStart = (isCacheless && req._devTimeline) ? Date.now() : 0;

            var routing   = config.getRouting(bundle, self.env);

            if ( routing == null || routing.count() == 0 ) {
                console.error('Malformed routing or Null value for bundle [' + bundle + '] => ' + req.url);
                throwError(res, 500, 'Internal server error\nMalformed routing or Null value for bundle [' + bundle + '] => ' + req.url, next);
                return;
            }

        } catch (err) {
            throwError(res, 500, err.stack, next);
            return;
        }
        var isMethodAllowed = null, hostname = null, _methodMismatch405msg = null;
        // #B659 — the method lists of the URL-matched rules that refused the request (the 405's Allow)
        var _methodMismatchAllow = [];
        // #B1154 — set when a rule's matcher threw: its 500 has answered the request, so neither the
        // 405 nor the 404 below may answer it again.
        var _routeMatchFailed = false;

        // #B84 — per-request culture negotiation, shared by the cold (loop-match)
        // and warm (cached-route fast-path) paths. The cached fast-path breaks the
        // routing loop before the cold-path negotiation site below, so without
        // calling this on the warm path `req.culture` stayed unset on every cached
        // request (→ `gina.config.culture` empty → the i18n overlays are inert on
        // warm reloads). Re-negotiate per-request (never cache the resolved culture:
        // it varies per request via cookie / Accept-Language, so caching it with the
        // shared route entry would cross-request-bleed).
        var _negotiateReqCulture = function(req, routeBundle) {
            try {
                // #B1132 — the options come from resolveCultureNegotiation, which the output
                // cache's request variant reads too (instance._renderCacheVariant).
                req.culture = lib.i18n.negotiateCulture(req, resolveCultureNegotiation(routeBundle));
            } catch (_i18nErr) {
                req.culture = (getEnvVar('GINA_CULTURE') || 'en').replace(/-/g, '_');
            }
        };

        // Checking cached route
        // #B422 — a cached entry is a CANDIDATE, not a verdict. getCached() re-runs
        // compareUrls(), whose returned foundRoute carries the verdict in `.past`
        // (`request.routing` is populated only when `.past` is true) — but this call
        // site used to test the OBJECT's truthiness, so a warm entry whose
        // `requirements` REJECTED the request was still forced into `matched = true`
        // by the loop's cached-route break below, dispatching with `req.routing`
        // unset: the header-composition stub reached router.route(), whose
        // `params.param.control` deref threw inside the async chain — an unhandled
        // rejection, connection dropped, no HTTP response at all. Trigger: the cache
        // key is `method:pathname` and (on the isaac engine) `req.url` arrives
        // query-stripped, so ALL query variants of one pathname share ONE entry —
        // whichever variant is seen first decides what is cached, and every later
        // variant used to inherit that entry verdict-free.
        // Fix: honor the verdict. Any warm outcome other than `.past === true`
        // (requirements rejected, or a throwing `validator::` requirement) restores
        // the request bags the failed compareUrls run contaminated (same surface the
        // cold loop resets per iteration: req.params + req[method]) and falls
        // through to the cold scan, which owns every terminal: 404, a sibling rule,
        // or the cold catch's 500 naming the rule. Mirrors the two #B121 fixes in
        // lib/routing (`was: if (isRoute.past)`).
        var _reqMethodKey   = (method || req.method || 'GET').toLowerCase();
        // #B422 — pre-getCached capture: a truly-cold request reaches this point
        // with getCached() returning null WITHOUT running compareUrls, so restoring
        // this state makes the fall-through byte-equivalent to a cold request at
        // loop entry.
        var _preCacheParams     = Object.assign({}, req.params);
        var _preCacheReqMethod  = (typeof(req[_reqMethodKey]) != "undefined") ? Object.assign({}, req[_reqMethodKey]) : undefined;
        // #B957 — whether `req.body` names the method's bag (processRequestData makes them one
        // object on a non-empty POST, PUT or PATCH body). Read before the warm lookup and the loop,
        // which can replace the bag with a copy; the #B954 block after the loop restores the alias.
        // A top-level JSON array body is left out: the #B953 block after the loop gives the bag the
        // array back, and `req.body` keeps the array (#B594).
        var _bodyIsReqMethod    = ( typeof(req.body) == 'object' && req.body !== null && !Array.isArray(req.body) && req.body === req[_reqMethodKey] );
        // #B953 — the bag as the request arrived, when processRequestData parsed a top-level JSON
        // array body into it (POST, PATCH), and whether `req.body` is that array. The loop below
        // matches on an `Object.assign` copy, which keys an array by index; a warm hit breaks out
        // before the copy. A copy taken here, before the warm lookup writes into the bag, lets the
        // block after the loop give the first request the array as well.
        var _bagArray           = Array.isArray(req[_reqMethodKey]) ? req[_reqMethodKey].slice() : null;
        var _bodyIsBagArray     = ( _bagArray !== null && req.body === req[_reqMethodKey] );
        var hasCachedRoute      = null;
        var _cachedRouteThrew   = false;
        try {
            hasCachedRoute = await routingLib.getCached(req.method +':'+ pathname, req) || null;
        } catch (_cachedRouteErr) {
            // #B422 — a warm `validator::` requirement threw: treat as a miss. The
            // cold scan re-runs the same rule and answers through its own catch,
            // naming the rule — this warm site only knows the cache key.
            _cachedRouteThrew = true;
        }
        if ( _cachedRouteThrew || hasCachedRoute && hasCachedRoute.past !== true ) {
            // #B422 — requirements rejected this request (or evaluation threw). The
            // entry stays valid for the variants it accepts; THIS request re-enters
            // the cold scan clean.
            req.params = Object.assign({}, _preCacheParams);
            req[_reqMethodKey] = _preCacheReqMethod ? Object.assign({}, _preCacheReqMethod) : {};
            hasCachedRoute = null;
        }
        if ( hasCachedRoute ) {
            // Supposed to have everything we need to route
            isRoute = hasCachedRoute;
            // req = isRoute.request;
            // #B84 — the cached fast-path breaks out of the routing loop below
            // before the cold-path negotiation site, so negotiate here. getCached()
            // ran compareUrls(), which has already populated req.routing (incl.
            // culturePrefix + bundle), so the URL-prefix negotiation step still works.
            _negotiateReqCulture(req, ( req.routing && req.routing.bundle ) || bundle);
        } else {
            isRoute = {}
        }

        // #P46 — the rules that could match this request, from an index built once per
        // routing table: the loop below skips every other rule. The set is a superset of
        // what the loop accepts (see core/server.route-candidates.js); null — a path the
        // index does not model — scans every rule, and an empty set means none can match.
        // was: a lookup in lib/routing's radix trie, which nothing ever built (always null):
        // var _trieHits = routingLib.lookupTrie(safeDecodeURI(pathname), bundle);
        // if (_trieHits !== null && _trieHits.length > 0) { _trieCandidateSet = new Set(_trieHits); }
        var _trieCandidateSet = null;
        if (!hasCachedRoute) {
            _trieCandidateSet = routeCandidates.candidatesFor(routing, bundle, pathname, safeDecodeURI(pathname)); // #B30: malformed-%-safe — a bad escape here would otherwise reject the async dispatch promise → hung request
        }

        // #B422 — _reqMethodKey is computed above, before the getCached call, so the
        // pre-cache capture and this loop's per-iteration reset share one key.
        // Save the original req.params set by server.isaac.js (e.g. { 0: "/path" }).
        // fitsWithRequirements checks typeof(request.params) != 'undefined' — it must
        // exist, but contamination keys from failed compareUrls must be removed.
        var _origParams     = Object.assign({}, req.params);
        var _origReqMethod  = (typeof(req[_reqMethodKey]) != "undefined") ? Object.assign({}, req[_reqMethodKey]) : undefined;


        out:
            for (let name in routing) {
                // skip non-object entries (e.g. $schema annotations in routing.json)
                if ( typeof(routing[name]) != 'object' || routing[name] === null ) continue;

                // Ignore cached route
                if ( hasCachedRoute ) {
                    matched = true;
                    break;
                }

                // Route candidate index (#P46): skip rules that cannot match this URL structure
                if ( _trieCandidateSet !== null && !_trieCandidateSet.has(name) ) continue;

                // Ignoring routes out of scope
                if ( routing[name].scopes.indexOf(process.env.NODE_SCOPE) < 0 ) {
                    continue;
                }

                if ( typeof(routing[name]['param']) == 'undefined' ) {
                    continue; // replaced: break — skip entries without param rather than aborting route matching
                }

                // Clean cross-route contamination from previous iteration's compareUrls.
                // fitsWithRequirements sets req.params[key] and req[method][key] during
                // matching; leftover values cause parseRouting lines 396-407 to inject
                // phantom segments, compounding work on each subsequent compareUrls call.
                req.params = Object.assign({}, _origParams);
                req[_reqMethodKey] = _origReqMethod ? Object.assign({}, _origReqMethod) : {};

                // Updating hostname
                // if (
                //     typeof(routing[name].hostname) == 'undefined' && !/^redirect$/.test(routing[name].param.control)
                //     || !routing[name].hostname && !/^redirect$/.test(routing[name].param.control)
                // ) {
                //     hostname = self.conf[routing[name].bundle][self.env].hostname;
                //     routing[name].hostname = self.conf.routing[name].hostname = hostname;
                // }

                // For debug only
                // if ( name == 'name-of-targeted-rule@bundle') {
                //     console.debug('checking: ', name);
                // }

                if (routing[name].bundle != bundle) continue;

                // Early method filter — skip routes whose single HTTP method cannot
                // match the request.  This avoids the expensive async compareUrls()
                // call for obvious method mismatches on the cold path. (The warm route
                // cache is NOT cleared per request in any mode: `routingLib` is bound
                // once at module scope, so its entries persist until evicted.)
                // Multi-method routes (e.g. "get,post") are NOT filtered here.
                var _routeMethod = routing[name].method;
                if ( !/\,/.test(_routeMethod) && !reMethod.test(_routeMethod) ) {
                    // Exception — HEAD requests match GET routes (HTTP spec)
                    if ( /^head$/i.test(req.method) && /^get$/i.test(_routeMethod) ) {
                        /* fall through to compareUrls */
                    // Exception — GET → DELETE method override
                    // #B662 — granted only to an XHR that is not a browser cross-origin request
                    // (isGetToDeleteOverrideAllowed); any other GET on a DELETE-only rule gets the
                    // documented single-method 404, so a cross-site navigation cannot reach the action.
                    // was: } else if ( /^get$/i.test(req.method) && /^delete$/i.test(_routeMethod) ) {
                    } else if ( /^get$/i.test(req.method) && /^delete$/i.test(_routeMethod) && isGetToDeleteOverrideAllowed(req) ) {
                        /* fall through to compareUrls */
                    } else {
                        continue;
                    }
                }

                // Method filter
                method = routing[name].method;
                if ( /\,/.test( method ) && reMethod.test(method) ) {
                    method = req.method
                // #B667 — HEAD is served by every rule that serves GET (RFC 9110 §9.1), a `:param`
                // URL and a method list included. lib/routing refuses a `:param` match whose rule
                // method differs from the request's (fitsWithRequirements), so a HEAD on a GET
                // `/items/:id` answered 404, and a HEAD on a "GET,POST" rule answered 405. Matching
                // the rule as HEAD compares head with head, as the warm route cache already does.
                } else if ( /^head$/i.test(req.method) && ruleListsMethod(method, 'GET') ) {
                    method = 'HEAD';
                }

                // Preparing params to relay to the router.
                params = {
                    method              : method,
                    control             : routing[name].param.control,
                    requirements        : routing[name].requirements,
                    namespace           : routing[name].namespace || undefined,
                    url                 : safeDecodeURI(pathname), /// avoid %20 — #B30 malformed-%-safe
                    rule                : routing[name].originalRule || name,
                    cache               : routing[name].cache || null,
                    queryTimeout        : parseTimeout(routing[name].queryTimeout) || null,
                    // #CSRF2 — per-route opt-out for the Csrf middleware (webhook receivers, etc.)
                    csrfExempt          : routing[name].csrfExempt || false,
                    // #MS6 — per-route rate-limit override/exempt. typeof-guarded,
                    // NOT `||`: `false` is a MEANINGFUL value (exempt) that `|| null`
                    // would erase into the default policy.
                    rateLimit           : ( typeof(routing[name].rateLimit) != 'undefined' ) ? routing[name].rateLimit : null,
                    // #FIN6 — per-route idempotency opt-in. typeof-guarded for
                    // symmetry with the rate-limit line above (`false` is a
                    // meaningful explicit value).
                    idempotency         : ( typeof(routing[name].idempotency) != 'undefined' ) ? routing[name].idempotency : null,
                    // #I18N1 slice 3 — per-route culture-prefix opt-in.
                    // When true, the i18n negotiator reads
                    // req.routing.param.culture as the highest-priority
                    // culture source (URL `/fr/...` → req.culture='fr').
                    culturePrefix       : routing[name].culturePrefix || false,
                    // #SPA1 — per-route content-negotiation capability. Declares that
                    // this route may answer in more than one shape, so the render cache
                    // (whose key carries no shape dimension) must not serve or store it.
                    // Read at the request-pipeline boundary, BEFORE the cache serve
                    // points — which is precisely why the capability is route-declared
                    // rather than derived inside render().
                    negotiate           : routing[name].negotiate || false,
                    // We clone because we are going to modify it while comparing urls
                    param               : JSON.clone(routing[name].param),
                    // We clone because we are going to modify it while routing (.splice(..))
                    middleware          : JSON.clone(routing[name].middleware),
                    bundle              : routing[name].bundle,
                    isXMLRequest        : req.isXMLRequest,
                    isWithCredentials   : req.isWithCredentials
                };

                // Parsing for the right url.
                try {
                    isRoute = await routingLib.compareUrls(params, routing[name].url, req, res, next);
                } catch (err) {
                    var msg = 'Internal server error.\nRule [ '+name+' ] needs your attention.\n';
                    // TODO - Refactor `ApiError`to handle the following param
                    // var e = new ApiError({ message: msg, stack: err.stack});
                    // throwError(res, e)
                    throwError(res, 500, 'Internal server error.\nRule [ '+name+' ] needs your attention.\n'+ err.stack);
                    _routeMatchFailed = true; // #B1154
                    break;
                }

                if ( pathname == routing[name].url || isRoute.past ) {

                    _routing = req.routing;

                    // #B84 — negotiate req.culture on the cold (loop-match) path.
                    // The warm (cached-route) path negotiates earlier via the same
                    // `_negotiateReqCulture` helper, so the two paths cannot drift.
                    // (#I18N1 slice 3 — negotiation order: URL prefix
                    // req.routing.culturePrefix → cookie `gina_culture` →
                    // Accept-Language → settings.region.culture → GINA_CULTURE → 'en'.)
                    _negotiateReqCulture(req, routing[name].bundle);

                    // Comparing routing method VS request.url method
                    isMethodAllowed = reMethod.test(_routing.method);
                    if (!isMethodAllowed) {
                        // Exception — HEAD requests match GET routes (HTTP spec: HEAD is GET without a response body)
                        if ( /^head$/i.test(req.method) && /^get$/i.test(_routing.method) ) {
                            isMethodAllowed = true;
                        // Exception - Method override
                        // #B662 — the same gate as the early filter above. #B660 — the request becomes
                        // the literal DELETE, never the rule's whole method list: a GET on a
                        // "POST,DELETE" rule used to hand the action req.method === "POST,DELETE".
                        // was: } else if ( /get/i.test(req.method) && /delete/i.test(_routing.method) ) {
                        // was:     console.debug('ignoring case request.method[GET] on routing.method[DELETE]');
                        // was:     req.method = _routing.method;
                        } else if ( /^get$/i.test(req.method) && ruleListsMethod(_routing.method, 'DELETE') && isGetToDeleteOverrideAllowed(req) ) {
                            console.debug('ignoring case request.method[GET] on routing.method[DELETE]');
                            req.method = 'DELETE';
                            isMethodAllowed = true;
                        } else {
                            // #B659 — the refusing rule's methods feed the 405's Allow field
                            _methodMismatchAllow.push(_routing.method);
                            // URL matched but method didn't — keep looking for a route that matches both.
                            _methodMismatch405msg = 'Method Not Allowed.\n `'+req.url+'` does not support `' + req.method.toUpperCase() + '`';
                            continue;
                        }
                    }

                    // #B546 — shadow-proof own-property counts; see the note at the top of
                    // processRequestData. `req.query` and `req.params` are client-keyed, and a
                    // route param named `count` left the request hanging on an unhandled
                    // rejection inside the async dispatch rather than exiting the process.
                    // Handling GET method exception - if no param found
                    var methods = ['get', 'delete'], method = req.method.toLowerCase();
                    var p = null;
                    if (
                        methods.indexOf(method) > -1 && typeof(req.query) != 'undefined' && ownCount(req.query) == 0
                        || methods.indexOf(method) > -1 && typeof(req.query) == 'undefined' && typeof(req.params) != 'undefined' && ownCount(req.params) > 1
                    ) {
                        //req.params = parseObject(req.params);
                        p = 0;
                        for (let parameter in req.params) {
                            if (p > 0) {
                                // false & true case
                                if ( /^(false|true|on)$/.test( req.params[parameter] ) && typeof(req.params[parameter]) == 'string' )
                                    req.params[parameter] = ( /^(true|on)$/.test( req.params[parameter] ) ) ? true : false;

                                req[method][parameter] = req.params[parameter]
                            }
                            ++p
                        }

                    } else if ( method == 'put' ) { // merging req.params with req.put (passed through URI)
                        p = 0;
                        for (let parameter in req.params) {
                            if (p > 0) {
                                // false & true case
                                if ( /^(false|true|on)$/.test( req.params[parameter] ) && typeof(req.params[parameter]) == 'string' )
                                    req.params[parameter] = ( /^(true|on)$/.test( req.params[parameter] ) ) ? true : false;

                                req[method][parameter] = req.params[parameter]
                            }
                            ++p
                        }
                    } else if ( method === 'patch' ) { // merging req.params with req.patch (passed through URI)
                        p = 0;
                        for (let parameter in req.params) {
                            if (p > 0) {
                                // false & true case
                                if ( /^(false|true|on)$/.test( req.params[parameter] ) && typeof(req.params[parameter]) == 'string' )
                                    req.params[parameter] = ( /^(true|on)$/.test( req.params[parameter] ) ) ? true : false;

                                req.patch[parameter] = req.params[parameter]
                            }
                            ++p
                        }
                    } else if ( method === 'head' ) { // merging req.params with req.head (URI params, same semantics as GET)
                        p = 0;
                        for (let parameter in req.params) {
                            if (p > 0) {
                                // false & true case
                                if ( /^(false|true|on)$/.test( req.params[parameter] ) && typeof(req.params[parameter]) == 'string' )
                                    req.params[parameter] = ( /^(true|on)$/.test( req.params[parameter] ) ) ? true : false;

                                req.head[parameter] = req.params[parameter]
                            }
                            ++p
                        }
                    }


                    // onRouting Event ???
                    if (isRoute.past) {
                        matched = true;
                        // Caching route
                        routingLib.cache(req.method +':'+ pathname, name, routing[name], params, req[method]);
                        isRoute = {};

                        break;
                    }
                }
            } // EO for (let name in routing) {

        // #B546 — `_origReqMethod` is a shallow copy of the client-keyed `req[method]` bag,
        // so it inherits the shadow with it; counted through the helper for the same reason.
        // Restore req[method] if deleted during route matching (#fix: routes without URL params)
        if (typeof(req[_reqMethodKey]) == "undefined") {
            req[_reqMethodKey] = _origReqMethod || {};
        } else if (
            _origReqMethod && typeof(_origReqMethod) == "object"
            && ["get", "put", "post", "patch", "delete"].indexOf(_reqMethodKey) > -1
            && ownCount(_origReqMethod) > 0
        ) {
            // compareUrls recreates req[method] with only URL params, discarding
            // body data parsed by processRequestData (or query params for GET). Merge back in.
            // URL params (in req[method]) take precedence over original values.
            var _bodyKeys = Object.keys(_origReqMethod);
            for (var _bk = 0; _bk < _bodyKeys.length; ++_bk) {
                if (typeof(req[_reqMethodKey][_bodyKeys[_bk]]) == "undefined") {
                    req[_reqMethodKey][_bodyKeys[_bk]] = _origReqMethod[_bodyKeys[_bk]];
                }
            }
        }

        // #B953 — a top-level JSON array body reached the action as an object keyed by index on the
        // first request to each METHOD:path the route cache had not seen (the loop above matches on
        // an `Object.assign` copy of the bag) and as the array on every later one (a warm hit breaks
        // out before that copy). Once a rule has matched on such a copy, the bag is the array again:
        // the copy captured before the warm lookup, so a rejected warm candidate's writes are not
        // carried, holding the loop copy's other keys (the URL placeholders the router set) where the
        // array has no property of that name, as the router fills a bag (never an index, `length` or
        // one of its methods); `req.body` names it when it named the bag before routing.
        if ( matched && _bagArray !== null && !Array.isArray(req[_reqMethodKey]) ) {
            var _keyedBag = req[_reqMethodKey];
            if ( typeof(_keyedBag) == 'object' && _keyedBag !== null ) {
                for (let _kk in _keyedBag) {
                    if ( Object.prototype.hasOwnProperty.call(_keyedBag, _kk) && !/^[0-9]+$/.test(_kk) && typeof(_bagArray[_kk]) == 'undefined' ) {
                        _bagArray[_kk] = _keyedBag[_kk];
                    }
                }
            }
            req[_reqMethodKey] = _bagArray;
            if ( _bodyIsBagArray ) {
                req.body = _bagArray;
            }
        }

        // #B965 — on a warm route-cache hit the bag is still the array the request arrived with, and the
        // router's fill (lib/routing `fitsWithRequirements` writes a URL value where the bag has none of
        // that name) made a placeholder named with digits only an element past the array's end (`:5`
        // beside a two-element body: length 6, 3 holes), while the first request kept the array as it
        // arrived. Cut back to its arrival length, the array leaves that value in `req.params`, as on a
        // first request; a cold match has left `_bagArray` itself, at that length already.
        if ( matched && _bagArray !== null && Array.isArray(req[_reqMethodKey]) && req[_reqMethodKey].length > _bagArray.length ) {
            req[_reqMethodKey].length = _bagArray.length;
        }

        // #B954 / #B957 — once a rule has matched, a URL placeholder's value wins over a query or
        // body key of the same name, on the first request to a METHOD:PATH and on every later one.
        // The loop above copies `req.params` over the bag only on a cold match (on GET and DELETE
        // only when the query is empty), lib/routing fills the bag only where the client sent no
        // key of that name, and the warm route-cache path breaks out of the loop before either copy.
        // So a client value reached the action under a URL placeholder's name from the second
        // request on (#B957), and on a POST, or on a DELETE whose placeholder had no regex
        // requirement, from the first (#B954). Every own key of `req.params` but the engine's `0`
        // (the request path) is now copied over the bag the action reads, `req[req.method]`:
        // `req.delete` after the GET→DELETE override, `req.head` on a HEAD (the #B675 alias below
        // then exposes it as `req.get`). The loop's coercion of 'false', 'true' and 'on' applies.
        // The client's value stays in `req.query` on a DELETE, in `req.rawBody` on a POST, PUT or
        // PATCH, and in `req.originalUrl` on a GET. `req.body` names the bag again when it did
        // before routing: the cold loop matched on a copy, so on the first request it named the
        // client's object while every later request gave the bag. Otherwise (an empty body, GET,
        // DELETE, HEAD) it is left alone; for a top-level JSON array body the #B953 block above has
        // already pointed it at the array.
        if ( matched && typeof(req.params) == 'object' && req.params !== null ) {
            var _paramsBag = req[req.method.toLowerCase()];
            // #B953 — an array bag (a top-level JSON array body) takes the URL values too, except under
            // the names the array answers for itself (an index, `length`, one of its methods): those
            // values are read from `req.params`.
            // was: if ( typeof(_paramsBag) == 'object' && _paramsBag !== null && !Array.isArray(_paramsBag) ) {
            if ( typeof(_paramsBag) == 'object' && _paramsBag !== null ) {
                var _bagIsArray = Array.isArray(_paramsBag);
                for (let _pk in req.params) {
                    if ( _pk === '0' || !Object.prototype.hasOwnProperty.call(req.params, _pk) ) {
                        continue;
                    }
                    // false & true case
                    if ( /^(false|true|on)$/.test( req.params[_pk] ) && typeof(req.params[_pk]) == 'string' )
                        req.params[_pk] = ( /^(true|on)$/.test( req.params[_pk] ) ) ? true : false;

                    if ( _bagIsArray && ( /^[0-9]+$/.test(_pk) || _pk === 'length' || typeof(_paramsBag[_pk]) != 'undefined' && !Object.prototype.hasOwnProperty.call(_paramsBag, _pk) ) ) {
                        continue;
                    }
                    _paramsBag[_pk] = req.params[_pk];
                }
            }
            if ( _bodyIsReqMethod && req.body !== req[_reqMethodKey] ) {
                req.body = req[_reqMethodKey];
            }
        }

        // #FI — route matching end
        if (_routeMatchStart && req._devTimeline) {
            req._devTimeline.entries.push({
                label: 'route-match', cat: 'routing',
                startMs: _routeMatchStart, endMs: Date.now(),
                durationMs: Date.now() - _routeMatchStart,
                // #B1154 — after a matcher throw the request was answered 500, not 404.
                // was: detail: matched ? ('rule: ' + (req.routing && req.routing.rule || '?')) : '404'
                detail: matched ? ('rule: ' + (req.routing && req.routing.rule || '?')) : (_routeMatchFailed ? '500' : '404')
            });
        }

        // #B1154 — a rule's matcher threw and its 500 has answered: no second answer. The loop's
        // `break` left `matched` false, so the 404 below ran as well and logged a second error line,
        // with a ref of its own, for the same request.
        if ( _routeMatchFailed ) {
            return;
        }

        if (!matched && _methodMismatch405msg) {
            // #B659 — RFC 9110 §15.5.6: a 405 MUST carry Allow, the methods the resource does
            // support. Set before throwError: its HTTP/1 writeHead merges the headers set so far,
            // and its HTTP/2 respond folds response.getHeaders() in.
            if ( !res.headersSent ) {
                res.setHeader('allow', buildAllowHeader(_methodMismatchAllow));
            }
            return throwError(res, 405, _methodMismatch405msg, next);
        }

        if (matched) {
            // #B1171 — the routing method is the method the rule serves the request under, in upper
            // case, whichever path matched: a warm route-cache hit builds req.routing from the request,
            // with its method lower-cased (lib/routing getCached), the cold scan from the rule. The
            // routing guide documents `method : "GET"`, and setRequestMethod writes it upper-cased.
            if ( req.routing && typeof(req.routing.method) == 'string' ) {
                req.routing.method = req.routing.method.toUpperCase();
            }

            // #B675 — a HEAD served by a GET rule runs the GET action in full (RFC 9110 §9.3.2),
            // but processRequestData keeps a HEAD's params in `req.head` and clears `req.get`, so a
            // GET action reading `req.get.<param>` threw on the undefined bag and answered 500.
            // Expose the settled `req.head` as `req.get` — the same object, so the action sees the
            // URL and query params a GET would. It sits here, after route matching and the restore
            // above, because the loop rebuilds `req[method]` for each rule and a warm route-cache
            // hit breaks out before the merge block. `req.head`, `req.getParam()` and
            // `req.getParams()` are unchanged, and `req.method` stays HEAD.
            if ( /^head$/i.test(req.method) && typeof(req.head) == 'object' && req.head !== null ) {
                req.get = req.head;
            }

            // #RC4 — render/output-cache redis L2 read (design f). Runs AFTER route
            // matching (so req.routing.cache is materialised → uncached GETs pay nothing)
            // and BEFORE both dispatch paths. On a hit it serves + returns, skipping the
            // express-middleware chain AND router.route. `server.isaac.js` SOURCE is
            // unmodified — this shared handle() read is the L2-warm entry for BOTH
            // engines (on isaac it is the cold-L1 path; isaac's own pre-routing read
            // serves the warmed L1 on the next request).
            if ( await tryServeRenderCacheHit(req, res, bundle) ) {
                return;
            }

            // #P49 — a fast-lane route (`param.lane`, registered at boot) skips the
            // controller: on isaac it becomes the middleware chain's terminal, so the
            // bundle's session and CSRF middleware still run; on express, whose app
            // layers ran before this handler, it is dispatched directly below.
            var _laneEntry = ( req.routing.param && req.routing.param.lane ) ? lib.lane.lookup(req.routing) : null;

            if ( /^isaac/.test(self.engine) && self.instance._expressMiddlewares.length > 0) {
                installH2SendShim(res); // #B562
                // A per-request dispatcher (createNextMiddleware)
                var nextMiddleware = createNextMiddleware();
                nextMiddleware._index        = 0;
                nextMiddleware._count        = self.instance._expressMiddlewares.length-1;
                nextMiddleware._request      = req;
                nextMiddleware._response     = res;
                nextMiddleware._next         = next;
                nextMiddleware._nextAction   = 'route';
                if ( _laneEntry ) {
                    nextMiddleware._nextAction = 'lane';
                    nextMiddleware._laneEntry  = _laneEntry;
                }
                // #FI — express middleware start
                nextMiddleware._timelineStart = (req._devTimeline) ? Date.now() : 0;

                return nextMiddleware()
            }

            if ( _laneEntry ) {
                lib.lane.dispatch(_laneEntry, req, res, next, self.instance, ( self.conf[req.routing.bundle] || self.conf[self.appName] )[self.env]);
                return;
            }

            router._server = self.instance;

            return router.route(req, res, next, req.routing);
        }

        return throwError(res, 404, 'Page not found: \n' + pathname, next);
    }




    /**
     * Sends an HTTP error response. Renders an HTML error page when the
     * bundle has views and the request is not an XHR, or a JSON error body
     * for XHR/API requests. Also exposed on the server engine instance.
     *
     * #ERRREF — every JSON error body additionally carries a top-level
     * `ref`: a short incident ref minted per error (or honoured from a
     * relay-safe caller-supplied `msg.ref` / 1-arg errorObject `ref`),
     * present in ALL scopes, and paired server-side with the full error
     * detail (message + stack + cause) plus the request correlation id in
     * ONE error-level log line emitted at entry — so the detail the
     * NODE_SCOPE_IS_LOCAL egress gate strips from the wire stays findable
     * from a user-relayed ref. The HTML surfaces (custom error page data +
     * the inline fallback page) carry the same ref.
     *
     * #B842 — the custom error page is dispatched at most once per request:
     * the dispatch marks the request (`_ginaErrorPageDispatched`), and a
     * later call for a marked request answers with the built-in page instead
     * of dispatching the page again — the case of an error-page dispatch
     * that raises, whose catch in the router calls this function again.
     *
     * @inner
     * @private
     * @param {object} res - Server response object
     * @param {number} code - HTTP status code (e.g. 404, 500)
     * @param {string|Error|object} msg - Error message string, an `Error` (written as its
     *   stack text, cut to its first line outside the local scope — #B841) or an error object
     * @param {function} next - Next middleware callback
     */
    var throwError = function(res, code, msg, next) {

        // #B806 — resolve the request from the response it belongs to, not the Server-wide
        // request slot. onInstance overwrites that slot on every arrival (:4752/:6111), so after
        // any async gap an error raised for request A was built from whichever request arrived
        // last: the wrong JSON-vs-HTML form, another request's URL / routing / session rendered
        // into the error page, a mis-correlated #ERRREF log line, and CORS headers from the wrong
        // Origin. `res.req` is the response's own request (node + bun, HTTP/1.1 and the HTTP/2
        // compat API, through close — measured). The fallback keeps today's behaviour for a
        // non-native `res` (a middleware-swapped response, the setup.js alias) — strictly
        // no-worse-than-today there. Passing `res` (not the never-assigned response slot) to
        // checkPreflightRequest below also closes BC1 (an undefined response threw on a
        // preflight-shaped error).
        var _req = ( res && res.req ) ? res.req : local.request;

        var withViews       = local.hasViews[self.appName] || hasViews(self.appName);
        var isUsingTemplate = self.conf[self.appName][self.env].template;
        var isXMLRequest    = _req.isXMLRequest;
        var protocol        = getResponseProtocol(res);
        var stream          = ( /http\/2/.test(protocol) && res.stream ) ? res.stream : null;
        var header          = ( /http\/2/.test(protocol) && res.stream ) ? {} : null;
        var err             = null;
        var bundleConf      = self.conf[self.appName][self.env];
        var _h1ContentType  = null;

        // #ERRREF — incident ref + the ONE full-detail pairing line, EVERY scope.
        // The ref is a short random correlation code returned as a top-level
        // `ref` field on every JSON error body in ALL scopes (it carries no
        // server detail — the egress gate below keeps protecting the wire);
        // this line pairs it with the FULL error (message + stack + cause) and
        // the request's correlation id (#M12b/#COMPLY2) BEFORE the gate strips
        // the wire copy, so a user-relayed ref greps to the exact failure in
        // any scope, production included. Consolidates the two former in-gate
        // log emits + the per-branch summary lines (one line per thrown error
        // instead of two). Honours a relay-safe caller-supplied ref (msg.ref,
        // or the 1-arg errorObject shape's ref). Kept in sync with the
        // controller-side throwError twin (core/controller/controller.js).
        var ref = _mintErrorRef(
            ( msg && typeof(msg) == 'object' && msg.ref )
                ? msg.ref
                : ( typeof(code) == 'object' && code && code.ref ) ? code.ref : undefined
        );
        var _errSubject = ( typeof(msg) != 'undefined' && msg !== null )
            ? msg
            : ( typeof(code) == 'object' && code ) ? code : msg;
        var _errDetail  = '';
        if ( typeof(_errSubject) == 'string' ) {
            _errDetail = _errSubject;
        } else if ( _errSubject && typeof(_errSubject) == 'object' ) {
            try {
                _errDetail = _errSubject.stack || _errSubject.message || JSON.stringify(_errSubject);
            } catch (_refJsonErr) {
                _errDetail = String(_errSubject);
            }
            if ( _errSubject.cause ) {
                _errDetail += '\ncaused by: '+ ( _errSubject.cause.stack || _errSubject.cause.message || _errSubject.cause );
            }
        }
        var _displayCode = ( typeof(code) == 'object' && code && typeof(code.status) != 'undefined' ) ? code.status : code;
        console.error('[ BUNDLE ][ '+ self.appName +' ][ ref '+ ref +' ][ req '+ ( _req._ginaReqId || '-' ) +' ] '+ _req.method +' [ '+ _displayCode +' ] '+ _req.url + ( _errDetail ? '\n'+ escapeLogDetailKeepFrames(_errDetail) : '' ));

        // #B841 — an Error passed as `msg` is read as its stack text, the string the other feeders
        // pass (`err.stack`). Its `message` and `stack` are not enumerable, so the JSON bodies below
        // wrote it as `"error":{}`, a custom error page received the object itself (rendered
        // `[object Object]`), and outside the local scope the gate below deleted the caller's own
        // stack (JSON.clone hands an Error back as is). Feeders: the POST and PATCH body branches (a
        // malformed application/json body), the requireController and reverse-routing catches in
        // router.js, and a bundle's setup.js through the engine alias of this function. The pairing
        // line above has logged it in full; the gate keeps the stack in the local scope and its
        // first line elsewhere. The brand test also counts a subclass and another realm's Error.
        if ( Object.prototype.toString.call(msg) === '[object Error]' ) {
            msg = ( typeof(msg.stack) == 'string' && msg.stack ) ? msg.stack : String(msg);
        }

        // #B131 — scope-gated stack egress. Feeders (router.js action/middleware
        // catches, server.js internals) pass `err.stack` pre-flattened as `msg`,
        // so outside local scope every emit below (the JSON XHR/API branches, the
        // inline HTML fallback, the custom-error page data built from `err`) would
        // carry absolute framework paths + stack frames to HTTP clients. Outside
        // local scope: send the message line only / strip the field — the full
        // text is captured in EVERY scope by the #ERRREF pairing line above,
        // keyed by the ref the client receives. Local scope stays byte-identical
        // on the wire — the dev toolbar reads the
        // stack. The gate reads self.isLocalScope() — the same NODE_SCOPE_IS_LOCAL
        // env read as controller.js's module-level scope cache (both set once at
        // gna.js bootstrap), so the server-side and controller-side throwError
        // gates can never disagree. bundleConf.server.scopeIsLocal was rejected:
        // it derives from projects.json def_scope (config.js), which can lag the
        // RUNTIME scope of a boot started with an explicit NODE_SCOPE/--scope.
        var sanitizeWireError = function(m, c) {
            if ( self.isLocalScope() ) {
                return m;
            }
            // #ERRREF — the full text (stack included) is logged by the pairing
            // line at throwError entry, in every scope; this gate only shapes
            // the WIRE copy now.
            if ( typeof(m) == 'string' && /\n\s+at\s/.test(m) ) {
                return m.split('\n')[0];
            }
            if ( m && typeof(m) == 'object' && typeof(m.stack) != 'undefined' ) {
                m = JSON.clone(m);
                delete m.stack;
            }
            return m;
        };
        msg = sanitizeWireError(msg, code);

        if ( typeof(msg) != 'object' ) {
            err = {
                code    : code,
                message : msg
            }
        } else {
            err = JSON.clone(msg);
        }

        if (!res.headersSent) {
            // res.headersSent = true;
            _req = checkPreflightRequest(_req, res);
            // updated filter on controller.js : 2020/09/25
            //if (isXMLRequest || !withViews || !isUsingTemplate ) {
            if (isXMLRequest || !withViews || !isUsingTemplate || withViews && !isUsingTemplate ) {
                // allowing this.throwError(err)
                if ( typeof(code) == 'object' && !msg && typeof(code.status) != 'undefined' && typeof(code.error) != 'undefined' ) {
                    msg     = code.error;
                    code    = code.status;
                    // #B131 — the 1-arg errorObject shape lands `msg` after the
                    // top-of-function gate already ran; sanitize the reshaped value too.
                    msg     = sanitizeWireError(msg, code);
                }

                // Internet Explorer override
                if ( /msie/i.test(_req.headers['user-agent']) ) {
                    if ( /http\/2/.test(protocol) && stream ) {
                        header = {
                            ':status': code,
                            'content-type': 'text/plain; charset='+ bundleConf.encoding
                            //'content-type': bundleConf.server.coreConfiguration.mime[ext]+'; charset='+ bundleConf.encoding
                        };
                    } else {
                        _h1ContentType = 'text/plain; charset='+ bundleConf.encoding;
                    }

                } else {
                    if ( /http\/2/.test(protocol) && stream ) {
                        header = {
                            ':status': code,
                            'content-type': 'application/json; charset='+ bundleConf.encoding
                        };
                    } else {
                        _h1ContentType = 'application/json; charset='+ bundleConf.encoding;
                    }
                }

                // #ERRREF — the request summary previously logged here is
                // carried by the pairing line at throwError entry.

                // The HTTP/1.1 flush must come AFTER completeHeaders: writeHead marks
                // headers as sent and completeHeaders' header loop is
                // `!response.headersSent`-guarded, so a writeHead-first order turns the
                // env.json `server.response.header` overrides into a no-op on error
                // responses (the HTTP/2 branch already merges them into the headers
                // object passed to stream.respond).
                header = completeHeaders(header, _req, res);
                if ( /http\/2/.test(protocol) && stream) {
                    // #B1062 — the guard the HTML branch below carries (#H2): a stream can close
                    // between the moment an upload is parsed and its answer, and respond() throws then.
                    if (stream.destroyed || stream.closed) { return; }
                    // #B562 — defer the raw send into the shim's base end() when one is installed,
                    // so a session middleware's on-headers cookie and save-on-end proxy both fire
                    // on an error response. The body is the closure's PARAMETER, never the
                    // captured variable: a middleware may have transformed the bytes.
                    var __ginaSendErrJSON = function(errBody) {
                        var _pendingEJ = res.getHeaders ? res.getHeaders() : {};
                        for (var _ejk in _pendingEJ) {
                            if (!(_ejk in header)) header[_ejk] = _pendingEJ[_ejk];
                        }
                        // #B749 — the raw respond() below bypasses the compat response, whose
                        // statusCode kept its default 200 (the shim swallows writeHead(code)),
                        // so a 'finish' reader such as the metrics hook counted every HTTP/2
                        // error as a 200. The setter throws on an invalid code, undefined
                        // among them, which respond() still sends as 200: the send must not
                        // depend on it.
                        try { res.statusCode = code; } catch (e) {}
                        stream.respond(header);
                        stream.end(errBody);
                    };
                    var _errJSONBody = JSON.stringify({
                        status: code,
                        error: msg,
                        ref: ref
                    });
                    if (res._ginaSendShim) {
                        res._ginaRawSend = __ginaSendErrJSON;
                        res.writeHead(code);
                        res.end(_errJSONBody);
                    } else {
                        __ginaSendErrJSON(_errJSONBody);
                    }

                } else {
                    res.writeHead(code, { 'content-type': _h1ContentType } );
                    res.end(JSON.stringify({
                        status  : code,
                        error   : msg,
                        ref     : ref
                    }));
                }
                return;

            } else {

                // #ERRREF — the summary + sanitized-msg line previously logged
                // here is superseded by the full-detail pairing line at
                // throwError entry (which carries the pre-sanitize text + ref).
                // intercept none HTML mime types
                // #B30: throwError is the central error responder, reached synchronously from many
                // request callbacks; an unguarded decodeURI of a malformed-% URL here throws URIError →
                // proc.js uncaughtException handler (proc.js:319) → emerg + SIGTERM → the bundle dies
                // (it even turns a would-be graceful 404 on a malformed-% URL into a crash).
                // safeDecodeURI falls back to the raw URL.
                // was: var url = decodeURI(local.request.url) /// avoid %20
                var url                     = safeDecodeURI(_req.url) /// avoid %20
                    , ext                   = null
                    , isHtmlContent         = false
                    , hasCustomErrorFile    = false
                    , eCode                 = code.toString().substring(0,1) + 'xx'
                ;
                var extArr = url.substring(url.lastIndexOf('.')).match(/(\.[A-Za-z0-9]+)/);
                if (extArr) {
                    ext = extArr[0].substring(1);
                }
                if ( !ext || /^(html|htm)$/i.test(ext) ) {
                    isHtmlContent = true;
                    if (!ext) { ext = 'html'; } // #B815 — parity with the controller twin; an extensionless HTML URL was served `undefined; charset=…`
                }

                if (
                    isHtmlContent
                    && typeof(bundleConf.content.templates._common.errorFiles) != 'undefined'
                    && typeof(bundleConf.content.templates._common.errorFiles[code]) != 'undefined'
                    ||
                    isHtmlContent
                    && typeof(bundleConf.content.templates._common.errorFiles) != 'undefined'
                    && typeof(bundleConf.content.templates._common.errorFiles[eCode]) != 'undefined'
                ) {
                    hasCustomErrorFile = true;

                    var eFilename   = null
                        , eData     = {
                            isRenderingCustomError  : true,
                            bundle                  : self.appName,
                            status                  : code || null,
                            message                 : msg || null,
                            pathname                : url,
                            // #ERRREF — the custom error template can render
                            // the same ref the JSON wire carries
                            ref                     : ref
                        }
                    ;

                    if ( typeof(err) == 'object' && err.count() > 0 ) {
                        if ( typeof(err.stack)  != 'undefined' ) {
                            eData.stack = err.stack
                        }
                        if ( !eData.message && typeof(err.message) != 'undefined' ) {
                            eData.message = err.message
                        }
                    }
                    if (
                        code
                        // See: framework/${version}/core/status.code
                        && typeof(bundleConf.server.coreConfiguration.statusCodes[code]) != 'undefined'
                    ) {
                        eData.title = bundleConf.server.coreConfiguration.statusCodes[code];
                    }

                    if ( typeof(_req.routing) != 'undefined' ) {
                        eData.routing = _req.routing;
                    }

                    if (typeof(bundleConf.content.templates._common.errorFiles[code]) != 'undefined') {
                        eFilename = bundleConf.content.templates._common.errorFiles[code];
                    } else {
                        eFilename = bundleConf.content.templates._common.errorFiles[eCode];
                    }

                    var eRule = 'custom-error-page@'+ self.appName;
                    var routeObj = routingLib.getRoute(eRule);
                    routeObj.rule = eRule;
                    routeObj.url = url;
                    routeObj.param.title = ( typeof(eData.title) != 'undefined' ) ? eData.title : 'Error ' + eData.status;
                    routeObj.param.file = eFilename;
                    routeObj.param.error = eData;
                    routeObj.param.displayInspector = self.isCacheless();

                    _req.routing = routeObj;

                    var hasMiddlewareException = null;
                    for (let i=0, len = __stack.length; i<len; i++) {
                        let c = __stack[i].getFunctionName() || null;
                        if ( /processMiddlewares/.test(c) ) {
                            hasMiddlewareException = true;
                            break;
                        }
                    }
                    // #B842 — the error page is dispatched at most once per request. When building
                    // the error-page controller raises, the router's catch calls throwError again
                    // for the same request; dispatching the page again raised again, and the cycle
                    // ran until the call stack overflowed and the bundle exited, with no answer
                    // sent. The render-time guard (isRenderingCustomError) is read only once the
                    // page renders, which comes after that point. The mark is a property of the
                    // request resolved above, so it lasts as long as the request and is never
                    // cleared: a request that carries it falls through to the built-in page
                    // below, answered under the incident ref of this call.
                    if ( !hasMiddlewareException && !_req._ginaErrorPageDispatched ) {
                        var router = local.router;
                        if ( typeof(router._server) == 'undefined' ) {
                            router._server = self.instance;
                        }
                        _req._ginaErrorPageDispatched = true;
                        router.route(_req, res, next, _req.routing);

                        return;
                    }
                    hasMiddlewareException = null;
                    // TODO - Instead of setting `hasCustomErrorFile` to false, compile custom error page with:
                    // JSON.stringify({
                    //     status  : code,
                    //     error   : msg
                    // })
                    hasCustomErrorFile = false;
                }

                if ( /http\/2/.test(protocol) && stream ) {
                    header = {
                        ':status'       : code,
                        'content-type'  : bundleConf.server.coreConfiguration.mime[ext]+'; charset='+ bundleConf.encoding
                    };
                } else {
                    // flushed by the writeHead AFTER completeHeaders below — same
                    // ordering constraint as the sibling XHR/JSON branch above
                    _h1ContentType = bundleConf.server.coreConfiguration.mime[ext]+'; charset='+ bundleConf.encoding;
                }

                header = completeHeaders(header, _req, res);
                if ( /http\/2/.test(protocol) && stream ) {
                    // #H2 — guard against writing to a stream that was already closed/destroyed
                    if (stream.destroyed || stream.closed) { return; }
                    // #B562 — same deferral as the JSON sibling above; the body is built first
                    // so one closure covers both the HTML and the JSON fallback shapes.
                    var __ginaSendErrHTML = function(errBody) {
                        var _pendingEH = res.getHeaders ? res.getHeaders() : {};
                        for (var _ehk in _pendingEH) {
                            if (!(_ehk in header)) header[_ehk] = _pendingEH[_ehk];
                        }
                        // #B749 — as in __ginaSendErrJSON above: the compat response must
                        // carry the code the raw frame sends, or a 'finish' reader sees 200.
                        try { res.statusCode = code; } catch (e) {}
                        stream.respond(header);
                        stream.end(errBody);
                    };
                    var _errHTMLBody = null;
                    if ( isHtmlContent && !hasCustomErrorFile ) {
                        // #A11Y3 — the body previously opened two `<pre>` elements and closed
                        // only one, inside a document with no doctype, head, title or lang.
                        // was: stream.end(a11yErrorDocument(code, '<h1>Error '+ code +'.</h1><pre>'+ msg + <ref tail unchanged>, local.request));
                        // The ref tail is deliberately elided here: `error-ref.test.js` counts that
                        // literal over RAW source and asserts exactly two occurrences (the two live
                        // emit sites), so reproducing it in a comment would break that pin.
                        // #B554 — escape: `msg` carries caller/request-derived text (its 404/403/500
                        // callers build it from `req.url` / `:path`), previously emitted as markup.
                        _errHTMLBody = a11yErrorDocument(code, '<h1>Error '+ code +'.</h1><pre>'+ _escapeHtml(msg) + '\n\nref '+ ref +'</pre>', _req);
                    } else {
                        _errHTMLBody = JSON.stringify({
                            status  : code,
                            error   : msg,
                            ref     : ref
                        });
                    }
                    if (res._ginaSendShim) {
                        res._ginaRawSend = __ginaSendErrHTML;
                        res.writeHead(code);
                        res.end(_errHTMLBody);
                    } else {
                        __ginaSendErrHTML(_errHTMLBody);
                    }
                } else {
                    res.writeHead(code, { 'content-type': _h1ContentType } );
                    if ( isHtmlContent && !hasCustomErrorFile ) {
                        // #A11Y3 — this branch additionally closed `<body>` with an OPENING
                        // `<html>` tag, so the document never terminated. Same fix as the
                        // HTTP/2 branch above; both now share one document builder.
                        // was: res.end(a11yErrorDocument(code, '<h1>Error '+ code +'.</h1><pre>'+ msg + <ref tail unchanged>, local.request));
                        // The ref tail is deliberately elided here: `error-ref.test.js` counts that
                        // literal over RAW source and asserts exactly two occurrences (the two live
                        // emit sites), so reproducing it in a comment would break that pin.
                        // #B554 — escape: `msg` carries caller/request-derived text (its 404/403/500
                        // callers build it from `req.url` / `:path`), previously emitted as markup.
                        res.end(a11yErrorDocument(code, '<h1>Error '+ code +'.</h1><pre>'+ _escapeHtml(msg) + '\n\nref '+ ref +'</pre>', _req));
                    } else {
                        res.end(JSON.stringify({
                            status  : code,
                            error   : msg,
                            ref     : ref
                        }))
                    }
                }
                return;
            }

        } else {
            if ( typeof(next) != 'undefined' )
                next();
            return;
        }
    }
};

Server = inherits(Server, EventEmitter);
module.exports = Server