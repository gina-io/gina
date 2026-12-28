"use strict";
/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

//Imports.
var fs              = require('fs');
const {promises: {readFile}} = require("fs");
const { pipeline }  = require('stream/promises');
const exec          = require('child_process').exec;
var util            = require('util');
var crypto          = require('crypto'); // #ERRREF incident-ref mint
var promisify       = util.promisify;
var EventEmitter    = require('events').EventEmitter;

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

const { Resolver } = require('node:dns').promises;

var lib             = require('./../../lib') || require.cache[require.resolve('./../../lib')];

// #B551 — relative require (not the bare `lib/inspector-redact` form the render
// delegates use) so this module resolves without depending on the gna.js NODE_PATH
// bootstrap, matching inspector-window-emit.js. Node caches by resolved path, so it
// is the same module instance either way.
var inspectorRedact = require('../../lib/inspector-redact');
// Compiled once: the pattern set is a module constant.
var _carryRedactPatterns = inspectorRedact.compile(inspectorRedact.DEFAULT_PATTERNS);

// #B765 — the size and the switch of the automatic preload hints (the 200
// `link` header and the 103 Early Hints), shared with controller.render-swig.js.
var preloadHints    = require('./preload-hints');

// #B672 — `copyOwn()`: throwError() merges into a copy of the app's error object,
// never into the object itself (the same home as the render delegates' #B988 copy).
var renderData      = require('./render-data');

/**
 * #A11Y3 — BCP-47 language tag for a framework-generated document.
 *
 * Mirror of the helper in `core/server.js`; kept local because the fallback error
 * paths in both engines must stay self-contained. The negotiated culture is stored
 * underscore-separated (`en_CM`) and a raw `accept-language` value can still carry
 * its q-value (`fr;q=0.9`) — neither is a valid `lang` attribute, and a tag AT
 * cannot parse makes it select the wrong voice.
 *
 * @param {object} [req] - request whose negotiated `culture` should be used
 * @returns {string} a BCP-47-shaped language tag, never empty
 *
 * @example
 * a11yLangTag({ culture: 'en_CM' }); // 'en-CM'
 * a11yLangTag(null);                 // 'en'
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
 * #A11Y3 — wraps the inline fallback error body in a conforming HTML document.
 *
 * The body was previously sent as a bare `<h1>` + `<pre>` fragment with a
 * `text/html` content type: no doctype (quirks mode), no `<head>`, no `<title>`
 * (WCAG 2.4.2), no `lang` (WCAG 3.1.1) and no landmark. The caller's markup is
 * embedded verbatim, so the status and incident ref that the error-pages guide
 * promises the fallback shows are preserved unchanged.
 *
 * @param {number|string} code - HTTP status code, used for the document title
 * @param {string} bodyHtml - the already-built `msgString` markup
 * @param {object} [req] - request, for language negotiation
 * @returns {string} a complete, conforming HTML document
 *
 * @example
 * a11yErrorDocument(500, '<h1 class="status">Error 500.</h1>', req);
 *
 * @inner
 */
var a11yErrorDocument = function(code, bodyHtml, req) {
    return '<!doctype html><html lang="'+ a11yLangTag(req) +'">'
        + '<head><title>Error '+ code +'</title></head>'
        + '<body><main>'+ bodyHtml +'</main></body></html>';
};

/**
 * Whether this process runs under Bun: the HTTP/2 client's two runtime differences (#B971, #B1052) read it.
 *
 * @inner
 * @constant {boolean}
 */
var _RUNTIME_IS_BUN = require(__dirname + '/../../../../utils/runtime').isBun();

/**
 * #B971 — gives an HTTP/2 client stream its own timer on Bun, where `ClientHttp2Stream.setTimeout()` is the
 * session's (`session.setTimeout()`, every Bun read: 1.2.21, 1.3.14, 1.4.0 to 1.4.2). There, each call replaced
 * the session's one timer and left a `timeout` listener behind, and when the timer fired every call's callback
 * ran, whatever its `requestTimeout`. On 1.4.x a call that ended cleared it for all the others, and inbound frames
 * refreshed it, so with the 5 s keepalive PING a timeout above 5 s never fired.
 *
 * Replaces `req.setTimeout` on this stream only, so the code that calls it reads the same on every runtime. The timer
 * follows what Node's stream timer does (measured on Node 24): response headers do not refresh it, data does, the
 * completed upload does (`finish`: the query path sends its body with one `req.end(body)`, and Node counts the timeout
 * from that write's completion), and an upload that still moves does not time out. The two signals for that last one
 * are the ones a Bun client shows against a flow-controlling peer on all three versions: the body has not finished
 * and the session's outbound queue changed since the last look. The queue is the session's, so another stream's
 * upload can keep a stalled upload alive for as long as it moves; Node's own check also reads a session counter.
 *
 * Not called on Node, whose stream timer already does all this.
 *
 * @inner
 * @private
 * @param {object} req - the client stream `client.request()` returned
 * @param {object} client - its session, read for `state.outboundQueueSize`
 * @returns {void}
 *
 * @example
 * if (_RUNTIME_IS_BUN) { _ownBunStreamTimeout(req, client); }
 * req.setTimeout(10000, onStreamTimeout); // this stream's timer
 * req.setTimeout(0);                      // cleared; the session's other streams keep theirs
 */
var _ownBunStreamTimeout = function _ownBunStreamTimeout(req, client) {
    var _timer = null, _onTimeout = null, _queued = null;
    var _touch = function _touch() { if (_timer) { _timer.refresh(); } };
    var _clear = function _clear() { if (_timer) { clearTimeout(_timer); _timer = null; } _onTimeout = null; };
    var _queueSize = function _queueSize() { try { return client.state.outboundQueueSize; } catch (e) { return null; } };
    var _expired = function _expired() {
        var _q = _queueSize();
        if (!req.writableFinished && _q !== _queued) { _queued = _q; _timer.refresh(); return; }
        _timer = null;
        var _cb = _onTimeout; _onTimeout = null;
        if (_cb) { _cb(); }
    };
    req.on('data', _touch);
    req.on('finish', _touch);
    req.on('close', _clear);
    req.setTimeout = function setStreamTimeout(ms, cb) {
        _clear();
        if (ms > 0) { _onTimeout = cb; _queued = _queueSize(); _timer = setTimeout(_expired, ms); if (_timer.unref) { _timer.unref(); } }
        return req;
    };
};

// #B3 — persist resolver and cache across dev-mode cache-busts.
// controller.js is re-required on every request when isCacheless (dev mode), which would
// create a new Resolver and Cache instance each time, silently abandoning in-flight DNS
// lookups and dropping cache-invalidation listeners. Storing on process.gina (which survives
// module cache evictions) ensures both are created exactly once per process lifetime.
if (!process.gina) process.gina = {};
if (!process.gina._resolver) process.gina._resolver = new Resolver();
const resolver = process.gina._resolver;
if (!process.gina._cache) process.gina._cache = new lib.Cache();
const cache = process.gina._cache;
// #QI — AsyncLocalStorage binds the dev query log to the request's async context.
// Without this, process.gina._devQueryLog (a single global pointer) gets overwritten
// by concurrent requests, causing queries from async entity callbacks to push to
// the wrong request's array.
if (!process.gina._queryALS) {
    var { AsyncLocalStorage } = require('async_hooks');
    process.gina._queryALS = new AsyncLocalStorage();
}
// Inspector activation flag — when false, profiling (flow timeline, query log)
// is skipped and JSON responses stay clean. Set to true when the Inspector SPA
// is opened or an SSE client connects to /_gina/agent or /_gina/logs.
// Lives on process.gina so it survives dev-mode cache busting of controller.js.
if (typeof process.gina._inspectorActive === 'undefined') {
    process.gina._inspectorActive = false;
}
// #INS10 — instrumentation-window deadline (epoch ms; 0 = closed). Capture gates
// read this slot directly (process.gina._inspectorWindowUntil > Date.now()) so a
// time-boxed window can open query/flow capture OUTSIDE dev mode. gna.js seeds it
// plus the opt-in/key/bounds at server start; this guard covers very-early/test use.
if (typeof process.gina._inspectorWindowUntil === 'undefined') {
    process.gina._inspectorWindowUntil = 0;
}
var merge           = lib.merge;
var inherits        = lib.inherits;
var console         = lib.logger;
var Collection      = lib.Collection;
var routingLib      = lib.routing;
// removed: Domain import + domainLib instantiation — domainLib was never used in active code
// (only usage at line 508 is commented out); re-instantiating Domain on every dev-mode request
// via refreshCoreDependencies() caused [DOMAIN] PSL Loaded ×2 noise per request
// Swig is resolved through lib.swigResolver (process-cached on
// process.gina._swig). In a bundle this line runs before initSwigEngine():
// server.js and gna.js require ./router at module scope, and router.js
// requires this module, so get() hands out the framework copy here,
// provisionally (#B932). setOptions() and render() read the module through
// the resolver again, by which time it holds what initSwigEngine resolved
// from the bundle's swig settings.
var swig            = lib.swigResolver.get();

/**
 * #B535 — bridge a per-bundle engine's registration setters to the module.
 *
 * swig-core's `install()` gives every `new Swig()` instance FRESH filter, tag
 * and extension maps — copied from the frontend's built-in library, NOT from
 * the module's runtime registrations — and keeps them closure-private
 * afterwards (measured: a filter registered on the module before OR after
 * construction never reaches an instance, and vice versa). So once #B514
 * pointed `self.engine` at a per-bundle instance, every filter a bundle's
 * `controllers/setup.js` registered through `this.engine.setFilter()` — and
 * every gina filter the render delegates register per request — stopped
 * reaching any compile made through the MODULE: an application's own
 * `require('@rhinostone/swig').compile()` (an entity compiling a message
 * outside any request), and gina's own `core/server.js` asset-URL compile.
 * On 0.6.29 they all landed on the module because `self.engine` WAS the module.
 *
 * The maps cannot be copied out later, so the reach is restored where it is
 * lost: each setter registers on the instance first (its own validation throws
 * before the module is touched), then on the module. The instance keeps its
 * OWN options — in particular its loader — so #B514's include/extends
 * isolation is untouched; only the registration maps are shared again, which
 * is exactly the state every released version had. The reverse direction
 * (module → instance) is not bridged: registering anywhere other than through
 * `this.engine` in `setup.js` is documented as unsupported.
 *
 * Idempotent per (instance, module): a second call is a no-op, and the
 * owner-guard rebuild in `getDefaultSwigEngine` bridges each fresh instance.
 *
 * @inner
 * @param {*} engine  - A per-bundle `new swigMod.Swig()` instance
 * @param {*} swigMod - The resolved swig module the instance was built from
 * @returns {*} the same instance, its three setters bridged
 *
 * @example
 * var engine = bridgeRegistrationsToModule(new swig.Swig(opts), swig);
 * engine.setFilter('stamp', fn);   // visible to engine.compile() AND swig.compile()
 */
function bridgeRegistrationsToModule(engine, swigMod) {
    if (engine._ginaModuleBridge === swigMod) {
        return engine;
    }
    var _setFilter    = engine.setFilter;
    var _setTag       = engine.setTag;
    var _setExtension = engine.setExtension;
    engine.setFilter = function (name, method) {
        var result = _setFilter.apply(engine, arguments);
        swigMod.setFilter(name, method);
        return result;
    };
    engine.setTag = function (name, parse, compile, ends, blockLevel) {
        var result = _setTag.apply(engine, arguments);
        swigMod.setTag(name, parse, compile, ends, blockLevel);
        return result;
    };
    engine.setExtension = function (name, object) {
        var result = _setExtension.apply(engine, arguments);
        swigMod.setExtension(name, object);
        return result;
    };
    engine._ginaModuleBridge = swigMod;
    return engine;
}

/**
 * #B538 — give a per-bundle engine the `getOptions()` accessor the module
 * carries, so `self.engine.getOptions()` keeps working now that `self.engine`
 * is the instance.
 *
 * The constructor below installs `swig.getOptions` on the MODULE once per
 * request — a closure over that request's `local._swigOptions` — and until
 * #B514 `self.engine` WAS the module, so the documented call shape
 * `self.engine.compile(tpl, self.engine.getOptions())(data)` resolved. #B514
 * pointed `self.engine` at a per-bundle instance, which never received the
 * accessor, and the #B535 bridge carries registrations, not methods. That is
 * the whole defect: `TypeError: self.engine.getOptions is not a function`,
 * thrown on the accessor before any compile — and inside an async controller
 * callback it surfaces as an unhandled rejection that leaves the request
 * unanswered until the caller's own stream timeout, which reads as a proxy
 * fault rather than a render fault.
 *
 * The accessor cannot simply be copied from the module: that closure is
 * per-REQUEST and the instance is per-BUNDLE, shared by every request to the
 * bundle, so assigning it here would be the cross-request-bleed shape. The
 * instance instead reports what IT was built with: `opts` is snapshotted ONCE
 * at mint (per-bundle lifetime, matching the instance — measured: neither
 * `new Swig(opts)` nor `setDefaults(opts)` mutates the object handed in, so
 * the snapshot equals the pre-`setDefaults` clone every released version
 * returned), and every call hands back a fresh `JSON.clone` of it. The
 * per-call copy is a strict hardening over 0.6.29, which returned the same
 * object by reference on every call: a caller can no longer corrupt the
 * engine, or the next caller, by mutating the result. `JSON.clone` is gina's
 * own deep copy and preserves the loader's functions — the copy is a working
 * loader — which matters because swig-core validates a per-call loader and
 * refuses a bare `{}`. Handing the result back to `compile()` is a no-op
 * relative to calling `compile()` with no options (measured: identical
 * output, with a differing option as the control), so the round-trip is
 * supported for compatibility, never required.
 *
 * Not touched: the module-side `swig.getOptions` (still assigned per request
 * below; `core/server.js` reads it for its inline routing/asset compiles),
 * and the no-template-root fallback, where `self.engine` is the module and
 * the accessor was never lost.
 *
 * @inner
 * @param {*}      engine - A per-bundle `new swigMod.Swig()` instance
 * @param {object} opts   - The options it was built with (`{ autoescape, cache, loader }`)
 * @returns {*} the same instance, `getOptions()` attached
 *
 * @example
 * var engine = exposeOptionsOnEngine(new swig.Swig(opts), opts);
 * engine.compile(tpl, engine.getOptions())(data);   // the documented call shape
 */
function exposeOptionsOnEngine(engine, opts) {
    var snapshot = JSON.clone(opts);
    engine.getOptions = function () {
        return JSON.clone(snapshot);
    };
    return engine;
}

/**
 * Per-bundle swig ENGINE for the DEFAULT render path, keyed on the bundle
 * template root. Mirrors `controller.render-swig-async.js`'s `_swigEngines`
 * registry, for the same reason and with the same owner guard.
 *
 * #B514 sibling limb — `swig.setDefaults({ loader })` below stamps a loader on
 * the PROCESS SINGLETON once per render, and the delegates then await before
 * compiling. In merged-process mode (several bundles, one process) a concurrent
 * bundle's stamp lands in that window and `{% include %}` / `{% extends %}`
 * resolve against the OTHER bundle's templates root — or trip swig-core's
 * outside-root refusal. A per-call `loader` handed to `swig.compile()` cannot
 * fix it: swig-core merges per-call options into a local that never escapes
 * `self.parse` (engine.js:477), while `getParentsInternal` (:321) and
 * `parseFile` (:490) read `self.options.loader` unconditionally, and the
 * `{% include %}` codegen emits only `resolveFrom` (backend.js:420). An engine
 * INSTANCE per template root is the only shape the engine actually honours.
 *
 * Note this is structural rather than an invariant about who awaits when: the
 * narrower alternative (re-stamping the loader immediately before each compile)
 * would re-create exactly the "nothing awaits in between" assumption that
 * silently became false and produced #B514 in the first place.
 *
 * `engine.install` gives every instance FRESH tag and filter maps, so the gina
 * filters register per request through the delegates' existing `setFilter` loop
 * (they read per-request context from `process.gina._renderALS`, so a shared
 * engine cannot bleed), and a bundle's own `controllers/setup.js` filters land
 * here too because `self.engine` points at this instance before setup runs
 * (`router.js:1079` hands `controller.engine` to the setup module). Two things
 * the move off the module lost are restored per instance at mint: #B535
 * bridges the three registration setters back to the module, and #B538 gives
 * the instance its own `getOptions()` accessor (`exposeOptionsOnEngine`) —
 * the module's per-request one never reaches an instance.
 *
 * #B1176 — `opts.cache` is `'memory'` outside dev on swig 2.9.6 or later, and `false` otherwise (in
 * dev, or on an older swig a project renders with): outside dev the instance keeps every compiled
 * `{% include %}` and `compileFile` result for the life of the process, keyed by the resolved path
 * (as the nunjucks path keeps its templates). The page and layout compiles pass their own
 * `cache: false` (`controller.render-swig.js`, `controller.render-v1.js`), so the instance keeps only
 * files compiled as they are on disk, never the content gina assembles per render.
 *
 * @inner
 * @param {*}      swigMod      - The resolved swig module (exposes `.Swig`)
 * @param {string} templateRoot - Registry key: the bundle templates root
 * @param {object} opts         - `{ autoescape, cache, loader }` for this bundle (`cache`: `'memory'`
 *                                outside dev on swig >= 2.9.6, `false` otherwise; #B1176)
 * @returns {*} the cached-or-built per-bundle engine
 */
function getDefaultSwigEngine(swigMod, templateRoot, opts) {
    if (!process.gina._swigDefaultEngines) {
        process.gina._swigDefaultEngines = Object.create(null);
    }
    // Instances are bound to the module that built them — drop the whole
    // registry on a dev-mode swig hot-swap (mirrors _swigEnginesOwner).
    if (process.gina._swigDefaultEnginesOwner !== swigMod) {
        process.gina._swigDefaultEngines      = Object.create(null);
        process.gina._swigDefaultEnginesOwner = swigMod;
    }
    if (!process.gina._swigDefaultEngines[templateRoot]) {
        process.gina._swigDefaultEngines[templateRoot] = new swigMod.Swig(opts);
        // #B535 — registrations made on this instance must still reach the module.
        bridgeRegistrationsToModule(process.gina._swigDefaultEngines[templateRoot], swigMod);
        // #B538 — the module's getOptions() accessor must exist on the instance too.
        exposeOptionsOnEngine(process.gina._swigDefaultEngines[templateRoot], opts);
    }
    return process.gina._swigDefaultEngines[templateRoot];
}

/**
 * #B825 — record what a bundle registers on its per-bundle engine, for the
 * async render delegate.
 *
 * A bundle whose templates come from an async swig loader
 * (`settings.template.swig.loader`) renders on an engine the delegate builds
 * itself (`controller.render-swig-async.js`, `getSwigEngine`), and swig gives
 * every instance private filter and tag maps (swig-core `install()`): a filter
 * that `controllers/setup.js` registers through `this.engine` lands on this
 * engine (and, through the #B535 bridge, on the module), never on that one, so a
 * template using it answered `Invalid filter` (500), a tag `Unexpected tag`, and
 * an extension was missing from `_ext`. The maps cannot be copied out later, so
 * each registration is recorded as it is made, and the delegate replays the
 * record onto its engine whenever it changed (`replayBundleRegistrations`).
 *
 * Wraps the three setters as they are, the #B535 bridge included: a
 * registration still reaches the instance and the module first, and the
 * setter's own validation throws before anything is recorded. Idempotent per
 * instance. Installed by `setOptions` only for a bundle with an async swig
 * loader; the default render path never reads the record.
 *
 * @inner
 * @param {*} engine - A per-bundle `new swigMod.Swig()` instance
 * @returns {*} the same instance, its setters recording into `engine._ginaRegistrations`
 *   (`{ rev, filters, tags, extensions }`, `rev` incremented on every registration)
 *
 * @example
 * var engine = recordRegistrations(getDefaultSwigEngine(swig, dir, swigOptions));
 * engine.setFilter('stamp', fn);   // engine._ginaRegistrations.filters.stamp === fn
 */
function recordRegistrations(engine) {
    if (engine._ginaRegistrations) {
        return engine;
    }
    var record = {
        rev       : 0,
        filters   : Object.create(null),
        tags      : Object.create(null),
        extensions: Object.create(null)
    };
    var _setFilter    = engine.setFilter;
    var _setTag       = engine.setTag;
    var _setExtension = engine.setExtension;
    engine.setFilter = function (name, method) {
        var result = _setFilter.apply(engine, arguments);
        record.filters[name] = method;
        record.rev++;
        return result;
    };
    engine.setTag = function (name, parse, compile, ends, blockLevel) {
        var result = _setTag.apply(engine, arguments);
        record.tags[name] = { parse: parse, compile: compile, ends: ends, blockLevel: blockLevel };
        record.rev++;
        return result;
    };
    engine.setExtension = function (name, object) {
        var result = _setExtension.apply(engine, arguments);
        record.extensions[name] = object;
        record.rev++;
        return result;
    };
    engine._ginaRegistrations = record;
    return engine;
}
const { type }      = require('node:os');
var SwigFilters     = lib.SwigFilters;
var statusCodes     = requireJSON( _( getPath('gina').core + '/status.codes') );

/**
 * #B466 — is `v` a status code node's `writeHead()` will accept ?
 *
 * Encodes node's own rule (integer 100-999) rather than membership of
 * `statusCodes`: that table carries a `_comment` key, so a bare
 * `typeof(statusCodes[v]) != 'undefined'` test accepts the status
 * `"_comment"`, and it would also coerce a valid-but-unlisted code.
 * `/^\d{3}$/` is not sufficient either — it accepts `"099"`, which node
 * rejects. The `statusCodes` lookup remains in place as the DIAGNOSTIC
 * (the `[ ApiValidator ]` warn); this predicate is the CORRECTNESS gate.
 *
 * @param {*} v - candidate status
 * @returns {boolean} true when node would accept `v` as an HTTP status
 *
 * @example
 *      _isValidHttpStatus(404)      // true
 *      _isValidHttpStatus('404')    // true  (node accepts numeric strings)
 *      _isValidHttpStatus('draft')  // false
 *      _isValidHttpStatus('099')    // false (node rejects it)
 */
var _isValidHttpStatus = function (v) {
    var n = Number(v);
    return Number.isInteger(n) && n >= 100 && n <= 999;
};

// cached at module load — these env vars never change at runtime (#P19)
var _isDev          = process.env.NODE_ENV_IS_DEV && process.env.NODE_ENV_IS_DEV.toLowerCase() === 'true';
var _isLocalScope   = process.env.NODE_SCOPE_IS_LOCAL && process.env.NODE_SCOPE_IS_LOCAL.toLowerCase() === 'true';

/**
 * #ERRREF — mint (or validate a caller-supplied) incident ref for error
 * responses. Controller-side copy of the server-side helper — kept in sync
 * with core/server.js `_mintErrorRef` (two deliberate local copies, the
 * pruneDeadModuleChildren discipline: controller.js is evicted per request
 * in dev, so a shared home would churn; the helper is 4 lines).
 *
 * The ref is a short correlation code returned as a top-level `ref` field
 * on every `throwError` JSON error body — in ALL scopes — and paired
 * server-side with the full error detail in the throwError log line, so a
 * user-relayed ref resolves to the exact failure even where the stack
 * egress gate strips the wire. A caller-supplied ref is honoured when
 * relay-safe (bounded length, restricted charset — neutralises log
 * forging); anything else gets a fresh 6-uppercase-hex mint.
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

/**
 * #CE1 — resolves the bundle's `server.transientErrors` block into its
 * effective values. Total: never throws, and tolerates any malformed shape
 * by falling back to the documented defaults (the boot-time warn pass in
 * `core/gna.js` names each ignored key once at startup — keep both sites'
 * rules in sync). Strictness rules:
 *   - `enabled` must be strictly boolean `true` — any other type or value
 *     leaves the feature off (an error-rendering opt-in must never turn on
 *     by accident);
 *   - `retryAfter` must be an integer within 1..86400 seconds, else 30;
 *   - `message` must be a non-empty string, else null (the caller falls
 *     back to the standard status text).
 *
 * @private
 * @param {object} bundleConf - the per-request bundle configuration
 * @returns {{enabled: boolean, retryAfter: number, message: (string|null)}} effective values
 */
var _getTransientErrorsConf = function(bundleConf) {
    var out = { enabled: false, retryAfter: 30, message: null };
    try {
        var block = bundleConf && bundleConf.server && bundleConf.server.transientErrors;
        if ( !block || typeof(block) != 'object' ) {
            return out;
        }
        out.enabled = ( block.enabled === true );
        if (
            typeof(block.retryAfter) == 'number'
            && isFinite(block.retryAfter)
            && Math.floor(block.retryAfter) === block.retryAfter
            && block.retryAfter >= 1
            && block.retryAfter <= 86400
        ) {
            out.retryAfter = block.retryAfter;
        }
        if ( typeof(block.message) == 'string' && block.message.length > 0 ) {
            out.message = block.message;
        }
    } catch (confReadErr) {
        // hostile getters on a user-supplied config object — keep the
        // defaults; rendering of the request error must not be derailed
        // by a config-read failure (same total-function bar as
        // lib/connector-error.classify()).
    }
    return out;
};

// #P39 — per-culture locale-resolution memo. setOptions used to build TWO
// Collections per request over the boot-loaded region sets (a full deep copy
// of ~500 nested records each time, plus one 16-char id minted per record —
// ~750 webcrypto calls) to answer two lookups: language → region set, and
// country → one row. The lookups are pure functions of boot-static data
// (`getContext('gina').locales` is set once at bundle start), so they are
// memoized at module level. The memo holds only references into that
// process-global context — no request state — and rebuilds whenever the
// context array's identity changes (or when dev-mode eviction re-requires
// this module, where a rebuild costs one pass over the language rows).
var _localesIdxSrc = null;
var _localesIdx    = null;
var _localeRowMemo = null;

/**
 * Language index over the boot-loaded locales context.
 * Maps a language code to its `{ lang, content }` row — first row wins on a
 * duplicate language, matching the historical first-match lookup semantics.
 *
 * @private
 * @returns {object} lang → locales row (shared, pristine — callers must not mutate)
 */
var _resolveLocalesIndex = function() {
    var src = getContext('gina').locales;
    if (_localesIdxSrc !== src || !_localesIdx) {
        _localesIdxSrc = src;
        _localesIdx    = {};
        _localeRowMemo = {};
        for (var i = 0, len = src.length; i < len; ++i) {
            if ( typeof(_localesIdx[src[i].lang]) == 'undefined' ) {
                _localesIdx[src[i].lang] = src[i];
            }
        }
    }
    return _localesIdx;
};

/**
 * Country-row lookup within a language's region set, memoized per
 * `<lang>|<ISO>` culture pair (misses are memoized too).
 *
 * Region rows key countries by UPPERCASE `isoShort` (ISO 3166-1 alpha-2 —
 * #B101), so a strict compare after `toUpperCase()` matches what the former
 * case-insensitive whole-string lookup resolved on this data.
 *
 * @private
 * @param {array}  contentRows - a language's region set (the index row's `.content`)
 * @param {string} langCode    - the language the rows were resolved FOR (fallback-resolved lang keys consistently)
 * @param {string} countryCode - ISO 3166-1 alpha-2 country code, any case
 * @returns {object|null} the shared pristine row, or null when the country is not in the set
 */
var _resolveLocaleRow = function(contentRows, langCode, countryCode) {
    var iso = countryCode.toUpperCase();
    var key = langCode + '|' + iso;
    if ( typeof(_localeRowMemo[key]) != 'undefined' ) {
        return _localeRowMemo[key];
    }
    var row = null;
    for (var i = 0, len = contentRows.length; i < len; ++i) {
        if ( contentRows[i] && contentRows[i].isoShort === iso ) {
            row = contentRows[i];
            break;
        }
    }
    _localeRowMemo[key] = row;
    return row;
};

/**
 * Defines `conf.locales` as a LAZY, self-replacing accessor: the request's
 * own deep copy of the region set is materialized on first read and cached
 * on the request's conf object from then on.
 *
 * The render path itself never reads `conf.locales` — its only framework
 * reader is `self.getLocales()` — so the common request pays nothing, while
 * a request that does read it gets exactly the isolation the former eager
 * per-request copy provided (a fresh deep copy, safe to mutate). Whole-conf
 * consumers (`self.getConfig()`, serializers) materialize it through the
 * accessor transparently. The accessor is enumerable and writable-through
 * (assignment replaces it with a plain value), and configurable so a second
 * `setOptions()` on the same request re-defines it cleanly.
 *
 * @private
 * @param {object} conf    - the request's conf (the router's per-request shallow copy)
 * @param {array}  srcRows - the resolved language's region set (shared, pristine)
 * @returns {void}
 */
var _defineLazyLocales = function(conf, srcRows) {
    Object.defineProperty(conf, 'locales', {
        configurable: true,
        enumerable: true,
        get: function() {
            var rows = JSON.clone(srcRows);
            Object.defineProperty(this, 'locales', { configurable: true, enumerable: true, writable: true, value: rows });
            return rows;
        },
        set: function(v) {
            Object.defineProperty(this, 'locales', { configurable: true, enumerable: true, writable: true, value: v });
        }
    });
};
var _isProdScope    = process.env.NODE_SCOPE_IS_PRODUCTION && process.env.NODE_SCOPE_IS_PRODUCTION.toLowerCase() === 'true';

/**
 * The page.environment `memory allocated` label — the V8 heap limit in GB — computed on the
 * first render. The limit is fixed for the life of the process, yet reading it cost a
 * `require('v8')` and a getHeapStatistics() call on every routed request of a bundle with
 * views (phase-2 per-request trims, slice B).
 *
 * @private
 * @type {?string}
 */
var _heapLimitLabel = null;

/**
 * #TPL3 — the `version` in each project's own `package.json`, keyed by project path, read on the
 * first render that needs it and kept for the life of the process (a dev re-require of this
 * module reads it again). `''` records a project whose file or field is missing, so the file is
 * read once either way. Exposed as `page.environment.packageVersion`: the config token
 * `${projectVersion}` is the version in the gina manifest, a different value.
 *
 * @private
 * @type {Object.<string, string>}
 */
var _packageVersionByProject = {};

/**
 * Reads the `version` field of `<projectPath>/package.json`, once per project path.
 *
 * @inner
 * @private
 * @param {string} projectPath - The project root (`conf.projectPath`)
 * @returns {string} The version, or `''` when the path, the file or a string `version` is missing
 *
 * @example
 * var v = readPackageVersion('/srv/myproject'); // '3.0.43', or '' without a package.json
 */
var readPackageVersion = function(projectPath) {
    if ( !projectPath || typeof(projectPath) != 'string' ) {
        return '';
    }
    if ( typeof(_packageVersionByProject[projectPath]) == 'undefined' ) {
        var _version = '';
        try {
            var _pkg = JSON.parse( fs.readFileSync(projectPath.replace(/\/+$/, '') +'/package.json', 'utf8') );
            if ( _pkg && typeof(_pkg.version) == 'string' ) {
                _version = _pkg.version;
            }
        } catch (pkgErr) {
            // no package.json, or not JSON: the field stays unset
        }
        _packageVersionByProject[projectPath] = _version;
    }
    return _packageVersionByProject[projectPath];
};

/**
 * The encoded `page.environment.forms` whisper, memoized per forms catalog object (phase-2
 * per-request trims, slice B). The export is a function of the catalog alone, and the
 * catalog is built once per bundle load; the framework never writes it afterwards — the
 * validator and getFormsRules() work on clones, and getConfig() hands out copy-on-write
 * views — so encoding it again on every routed request of a bundle with views (5–7 µs per
 * KB of catalog, measured standalone) produced the same string each time. A reloaded
 * catalog is a new key, and a dropped one is collected with its entry. One difference:
 * `page.forms` holds the catalog by reference, so render data that deep-fills `page.forms`
 * writes into it; that write no longer reaches later requests' whispers.
 *
 * @private
 * @type {WeakMap<object, string>}
 */
var _formsWhisperMemo = new WeakMap();

/**
 * formatAttachmentDisposition
 *
 * Builds an `attachment` Content-Disposition value whose `filename`
 * parameter is emitted as an RFC 6266 quoted-string — `"` and `\` are
 * backslash-escaped so the value cannot terminate early. A bare token
 * cannot legally carry spaces, `;` or `,`, and user-supplied document
 * titles make those the common case; quoting keeps the header conformant
 * for every filename shape.
 *
 * #B1073 — a name holding a character Node cannot send as a header byte
 * (anything above U+00FF: a decomposed accent, a typographic apostrophe,
 * CJK, emoji) made `setHeader` throw `ERR_INVALID_CHAR` on HTTP/1.1 — a 500,
 * or a process exit when the throw ran inside an async callback — and was
 * cut to the low byte of each UTF-16 unit on HTTP/2. The name is now
 * NFC-normalised first, so a decomposed Latin accent becomes its Latin-1
 * letter.
 *
 * #B1113 — a Latin-1 letter (U+0080–U+00FF, as in `résumé.pdf`) was kept as
 * a raw byte in `filename="…"`. Node sends that byte, but Chromium and
 * WebKit decode a header's bytes as UTF-8 and saved the download with
 * U+FFFD in place of each such letter. Only a name of printable ASCII (and
 * tab) now keeps exactly the bytes this function emitted before. Any other
 * name follows RFC 6266 §4.3 and Appendix D: an all-ASCII `filename`
 * fallback, then the RFC 8187 `filename*=UTF-8''<percent-encoded>`
 * parameter, which browsers prefer. The fallback drops accents (the name is
 * NFKD-decomposed and its combining accents, U+0300–U+036F, removed, so `é`
 * becomes `e` and `ﬁ` becomes `fi`) and writes `?` for any other non-ASCII
 * character (`ß`, `æ`, `ø`, CJK, emoji, the typographic apostrophe), so a
 * client that reads only `filename` (`curl -OJ`) saves `resume.pdf`. Above
 * U+00FF this is the shape the `content-disposition` package (Express)
 * emits; for a Latin-1 name that package (0.5.2) still sends the raw byte.
 * The function never throws and never returns a value Node refuses or one
 * that holds a non-ASCII byte: a lone surrogate becomes U+FFFD before
 * encoding, and controls are percent-encoded in `filename*`.
 *
 * @function formatAttachmentDisposition
 * @private
 * @param {string} filename - name the client should save the download as
 * @returns {string} headerValue - e.g. `attachment; filename="monthly report.pdf"`
 *
 * @example
 *  formatAttachmentDisposition('monthly report.pdf');
 *  // -> 'attachment; filename="monthly report.pdf"'
 * @example
 *  formatAttachmentDisposition('résumé.pdf');
 *  // -> 'attachment; filename="resume.pdf"; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.pdf'
 * @example
 *  formatAttachmentDisposition('l’offre.pdf');
 *  // -> 'attachment; filename="l?offre.pdf"; filename*=UTF-8\'\'l%E2%80%99offre.pdf'
 */
function formatAttachmentDisposition(filename) {
    // was: return 'attachment; filename="' + String(filename).replace(/[\\"]/g, '\\$&') + '"';
    // (#B1073: a name above U+00FF made setHeader throw on HTTP/1.1 and was mangled on HTTP/2)
    var name = String(filename);
    if ( typeof(name.toWellFormed) == 'function' ) {
        name = name.toWellFormed();
    }
    name = name.normalize('NFC');
    // was: // every character Node accepts in a header value: today's exact bytes
    // was: if ( /^[\t\x20-\x7e\x80-\xff]*$/.test(name) ) …
    // #B1113 — printable ASCII (and tab) only keeps the plain form: a Latin-1 letter sent
    // as a raw byte is decoded as UTF-8 by Chromium and WebKit, which saved it as U+FFFD
    if ( /^[\t\x20-\x7e]*$/.test(name) ) {
        return 'attachment; filename="' + name.replace(/[\\"]/g, '\\$&') + '"';
    }
    var encoded = null;
    try {
        encoded = encodeURIComponent(name);
    } catch (encodeErr) {
        // an engine without toWellFormed left a lone surrogate in place
        encoded = encodeURIComponent(name.replace(/[\uD800-\uDFFF]/g, '\uFFFD'));
    }
    // RFC 8187 attr-char excludes ' ( ) * which encodeURIComponent leaves as they are
    encoded = encoded.replace(/['()*]/g, function(c) {
        return '%' + c.charCodeAt(0).toString(16).toUpperCase();
    });
    // was: var fallback = name.replace(/[^\x20-\x7e\xa0-\xff]/g, '?').replace(/[\\"]/g, '\\$&');
    // #B1113 — an all-ASCII fallback (RFC 6266 Appendix D): accents dropped (NFKD, then the
    // combining accents U+0300–U+036F removed: é -> e, ﬁ -> fi), `?` for any other non-ASCII
    // character; the quote and backslash escape runs last, since NFKD maps a fullwidth `"` or
    // `\` to ASCII
    var fallback = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '?').replace(/[\\"]/g, '\\$&');
    return 'attachment; filename="' + fallback + '"; filename*=UTF-8\'\'' + encoded;
}

/**
 * Parse an HTTP `Range` request header against a known representation size.
 *
 * Honours a SINGLE `bytes=` range in its three RFC 9110 shapes — `a-b`,
 * `a-` (open-ended) and `-n` (suffix: the last `n` bytes). Everything else —
 * an absent/non-string header, another unit, a multi-range list, syntactic
 * garbage, or `a-b` with `a > b` — returns `null`, which the caller treats as
 * "ignore the header, serve the full 200" (RFC-sanctioned: a server MAY
 * ignore Range). A syntactically valid range that matches no byte of the
 * representation — `start >= size`, a `-0` suffix, or any range against a
 * zero-length object — returns `{unsatisfiable: true}`, the caller's 416.
 * A satisfiable range comes back `{start, end}` with `end` INCLUSIVE and
 * clamped to `size - 1`, matching both the header semantics and the storage
 * drivers' `getRange` contract, so no arithmetic sits between them.
 *
 * @function _parseRangeHeader
 * @private
 * @param {string} header - The raw `Range` header value.
 * @param {number} size   - The representation size in bytes.
 * @returns {object|null} `{start, end}` inclusive · `{unsatisfiable: true}` · `null` (ignore).
 *
 * @example
 *  _parseRangeHeader('bytes=0-499', 1000);   // -> { start: 0, end: 499 }
 *  _parseRangeHeader('bytes=-500', 1000);    // -> { start: 500, end: 999 }
 *  _parseRangeHeader('bytes=0-1,5-9', 1000); // -> null (multi-range: full 200)
 *  _parseRangeHeader('bytes=1000-', 1000);   // -> { unsatisfiable: true } (416)
 */
function _parseRangeHeader(header, size) {
    if ( typeof(header) != 'string' ) {
        return null;
    }
    // #B1304 — the same headers accepted, each character read once
    // was: /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/
    var m = header.match(/^\s*bytes\s*=\s*(?:(\d+)\s*)?-\s*(?:(\d+)\s*)?$/);
    if ( !m ) {
        return null;
    }
    var startStr = m[1] || '', endStr = m[2] || '';
    if ( startStr === '' && endStr === '' ) {
        return null; // "bytes=-" is garbage
    }
    if ( startStr === '' ) {
        // suffix form `-n`: the last n bytes
        var n = parseInt(endStr, 10);
        if ( n === 0 || size === 0 ) {
            return { unsatisfiable: true }; // a -0 suffix matches no byte; empty matches none
        }
        var s = size - n;
        return { start: (s > 0) ? s : 0, end: size - 1 };
    }
    var start = parseInt(startStr, 10);
    if ( size === 0 || start >= size ) {
        return { unsatisfiable: true };
    }
    var end = ( endStr === '' ) ? size - 1 : parseInt(endStr, 10);
    if ( end < start ) {
        return null; // last-byte-pos < first-byte-pos: invalid spec, ignore (RFC 9110)
    }
    return { start: start, end: Math.min(end, size - 1) };
}

/**
 * Resolve the Content-Type a stored object is served with.
 *
 * The stored contentType is UPLOADER-supplied and stored verbatim (untrusted
 * at the seam), so serving it back on the app's own origin is a stored-XSS
 * vector: a declared `text/html`/`image/svg+xml` renders as active content
 * and `nosniff` does not stop a DECLARED type. Fail-closed: active-content
 * types downgrade to `application/octet-stream` unless the app passes an
 * explicit `opts.contentType` — the app's informed choice is served verbatim.
 *
 * @function _resolveServedContentType
 * @private
 * @param {string} [optsContentType] - The caller's explicit choice; wins verbatim.
 * @param {string} [metaContentType] - The stored, uploader-supplied MIME type.
 * @returns {string} The Content-Type to serve.
 *
 * @example
 *  _resolveServedContentType(null, 'image/png');       // -> 'image/png'
 *  _resolveServedContentType(null, 'text/html');       // -> 'application/octet-stream'
 *  _resolveServedContentType('image/svg+xml', 'x/y');  // -> 'image/svg+xml' (explicit)
 */
function _resolveServedContentType(optsContentType, metaContentType) {
    if ( typeof(optsContentType) == 'string' && optsContentType !== '' ) {
        return optsContentType;
    }
    if ( typeof(metaContentType) == 'string' && metaContentType !== '' ) {
        if ( /(html|xml|svg|javascript|ecmascript)/i.test(metaContentType) ) {
            return 'application/octet-stream';
        }
        return metaContentType;
    }
    return 'application/octet-stream';
}

/**
 * #B1122 — the status `redirect()` answers with, read from `param.code` of the route object the
 * redirect form leaves on the request: the redirect route itself; for `self.redirect(url)` and
 * `self.redirect('<route>@<bundle>')`, the route that dispatched the action; for a relative path,
 * the route its matcher resolves, when the matcher runs.
 *
 * A route that binds a URL segment under the name `code` (`"code": ":code"`, the binding shape the
 * routing guide teaches for any key) keeps the placeholder text there, because `req.routing.param`
 * is the raw routing config. Over HTTP/1.1 `writeHead(':code')` threw inside the async method, so
 * every redirect from that route answered 500; over HTTP/2 the status became 200, a page showing
 * the redirect's JSON body instead of a redirect.
 *
 * Only the five statuses whose Location the client follows (RFC 9110 §15.4: 301, 302, 303, 307,
 * 308) are honoured, read with the coercion `writeHead` applies (`value | 0`), so every value that
 * redirected before still does (`302`, `"302"`). Anything else answers the documented default,
 * 301; a non-empty one is logged once per route and value, so a mistyped redirect route shows in
 * the log. An absent, empty or zero `code` is the default, silently.
 *
 * @inner
 * @param {*} value - `req.routing.param.code`
 * @param {string} [rule] - the route's name, for the log line
 * @returns {number} 301, 302, 303, 307 or 308
 *
 * @example
 * redirectStatus(302, 'old@public');      // 302
 * redirectStatus('307', 'old@public');    // 307
 * redirectStatus(':code', 'item@public'); // 301, logged once for this route and value
 * redirectStatus(undefined);              // 301
 */
var REDIRECT_STATUSES = [301, 302, 303, 307, 308];
var redirectStatusLogged = {};
function redirectStatus(value, rule) {
    var status = 0;
    try {
        status = value | 0;
    } catch (coerceErr) {
        // a value with no primitive form (only code can set one) is not a status either
        status = 0;
    }
    if ( REDIRECT_STATUSES.indexOf(status) > -1 ) {
        return status;
    }
    if ( value ) {
        var shown = null;
        try { shown = JSON.stringify(value); } catch (showErr) { shown = typeof(value); }
        var key = String(rule) +'|'+ shown;
        if ( !redirectStatusLogged[key] ) {
            redirectStatusLogged[key] = true;
            console.warn('[ Controller ] redirect(): route `'+ rule +'` declares `param.code` '+ shown +', which is not a redirect status (301, 302, 303, 307 or 308): answering 301.'
                + ( ( typeof(value) == 'string' && value.charAt(0) == ':' ) ? ' A URL segment bound under the name `code` keeps its placeholder text there: bind it under another name.' : '' ));
        }
    }
    return 301;
}

/**
 * @class SuperController
 * @constructor
 * @this {SuperController}
 * @extends EventEmitter
 *
 * Base controller class. Instantiated fresh on every request via `inherits`
 * (`b.apply(this, arguments)` in `lib/inherits/src/main.js:75`), giving each
 * request its own isolated `local` closure. No singleton static properties are
 * maintained. (#M1)
 *
 * @param {object} options - Per-request options injected by the router
 *
 * @package     Gina
 * @namespace
 * @author      Rhinostone <contact@gina.io>
 *
 * @api         Public
 */
function SuperController(options) {

    //public
    this.name = 'SuperController';
    this.engine = {};


    var self = this;
    //private
    var local = {
        req       : null,
        res       : null,
        next      : null,
        options   : options || null,
        query     : {},
        _data     : {},
        view      : {},
        _queryLog : []
    };

    /**
     * Per-request init — wires `self._options` from the constructor argument.
     * Called on every `new SuperController()` (each request creates a fresh
     * instance via `inherits`: `b.apply(this, arguments)` runs the parent
     * constructor on a brand-new `this` with a brand-new `local` closure).
     * No singleton static properties are used or set. (#M1)
     *
     * @inner
     */
    var init = function() {
        if (local.options) {
            self._options = local.options;
        }
    }


    /**
     * Returns `true` when the current route has a template configured.
     *
     * @inner
     * @returns {boolean}
     */
    var hasViews = function() {
        return ( typeof(local.options.template) != 'undefined' ) ? true : false;
    }

    /**
     * isHttp2
     * Returns `true` if server configured for HTTP/2
     *
     * @returns {boolean} isHttp2
     */
    var isHttp2 = function() {
        var options =  local.options;
        var protocolVersion = ~~options.conf.server.protocol.match(/\/(.*)$/)[1].replace(/\.\d+/, '');
        var httpLib =  options.conf.server.protocol.match(/^(.*)\//)[1] + ( (protocolVersion >= 2) ? protocolVersion : '' );


        return /http2/.test(httpLib)
    }

    /**
     * Returns `true` when response headers have already been sent.
     * Checks both HTTP/2 stream and HTTP/1.1 `res.headersSent`.
     *
     * Also returns `true` when the per-request response refs were already
     * released by a terminal exit (`local.res` is null) — a released response
     * can no longer be written to, so callers' `!headersSent()` guards no-op
     * instead of dereferencing null (#B31).
     *
     * @inner
     * @param {object} [res] - Defaults to `local.res`
     * @returns {boolean}
     */
    var headersSent = function(res) {
        var _res = ( typeof(res) != 'undefined' ) ? res : local.res;
        // #B31 — the per-request response refs may already be released (the
        // terminal-exit triplet: redirect()/renderTEXT()/throwError() and the
        // render delegates set local.res = null once the response is out). A
        // released response cannot be written to anymore, so report it as
        // "sent": callers' existing !headersSent() guards then no-op instead
        // of throwing `Cannot read properties of null (reading 'stream')` —
        // an uncaughtException that proc.js escalates to SIGTERM (bundle kill).
        if ( !_res ) {
            return true;
        }
        if (
            typeof(_res.stream) != 'undefined'
            && typeof(_res.stream.headersSent) != 'undefined'
            // Fixed: was `!= 'null'` (string comparison), which evaluated true for
            // boolean `false` (Http2ServerStream.headersSent before any write), causing
            // self.render() to always fall through to the "Unexpected controller error"
            // error path on HTTP/2. Use strict boolean check instead.
            && _res.stream.headersSent === true
        ) {
            return true
        }

        if ( typeof(_res.headersSent) != 'undefined' ) {
            return _res.headersSent
        }


        return false;
    }
    /**
     * Returns `true` when the server is configured for HTTPS.
     *
     * @inner
     * @returns {boolean}
     */
    var isSecured = function() {
        return /https/.test(local.options.conf.server.scheme)
    }

    /**
     * Returns the current request object.
     *
     * @returns {object} req
     */
    this.getRequestObject = function() {
        return local.req;
    }

    /**
     * Returns the current response object.
     *
     * @returns {object} res
     */
    this.getResponseObject = function() {
        return local.res;
    }

    /**
     * Returns the `next` middleware callback for the current request.
     *
     * @returns {function|null} next
     */
    this.getNextCallback = function() {
        return local.next;
    }

    /**
     * Check if env is running cacheless
     * */
    // replaced: per-request process.env lookup — use cached booleans (#P19)
    this.isCacheless = function() {
        return _isDev;
    }
    /**
     * Check if the project scope is set for local
     * */
    this.isLocalScope = function() {
        return _isLocalScope;
    }
    /**
     * Check if the project scope is set for production
     * */
    this.isProductionScope = function() {
        return _isProdScope;
    }


    /**
     * Inject per-request state into the shared `local` closure.
     * Called by the router on every request before the controller action runs.
     *
     * @param {object}   req     - Incoming request
     * @param {object}   res     - Server response
     * @param {function} next    - Next middleware callback
     * @param {object}   options - Per-request options (conf, template, routing, …)
     * @returns {void}
     */
    this.setOptions = function(req, res, next, options) {
        // #M1 — each request has its own `local` closure; overwrite directly.
        local.options = options;
        // #B519 — register THIS request's options and error responder on its own store
        // (core/server.js handle() runs every dispatch inside process.gina._reqALS), so a
        // template filter called in this request with no render store of its own — a
        // template run in an action outside a render delegate — resolves this request's
        // context instead of a process-wide slot. Two property writes, no allocation.
        // The identity test keeps a controller built on another request object (a
        // synthetic one, a test instance) from registering on a store that is not its own.
        var _reqStore = ( typeof(process) != 'undefined' && process.gina && process.gina._reqALS )
            ? process.gina._reqALS.getStore()
            : null;
        if ( _reqStore && _reqStore.req === req ) {
            _reqStore.options    = options;
            _reqStore.throwError = self.throwError;
        }
        local.options.renderingStack = (local.options.renderingStack) ? local.options.renderingStack : [];
        local.options.isRenderingCustomError = (local.options.isRenderingCustomError) ? local.options.isRenderingCustomError : false;

        // #QI — dev-mode query instrumentation: the query log lives on `req` so it
        // survives requireController() and form-validator paths that call setOptions()
        // again with a different controller (and thus a different `local`). Only the
        // FIRST setOptions() for this request creates the array; subsequent calls
        // reuse it. AsyncLocalStorage.enterWith() binds the log to this request's
        // async context so connector queries always push to the correct array,
        // even when concurrent requests interleave.
        // Activated when the Inspector is open locally (_inspectorActive) OR when
        // the request came from a cross-bundle self.query() call with the Inspector
        // header (x-gina-inspector). This ensures QI captures queries on target
        // bundles (e.g. an upstream API bundle) without always-on overhead.
        // #INS10 — also enter capture during a prod instrumentation window. Window-only in prod:
        // the x-gina-inspector header path still requires _isDev, so a spoofed header cannot
        // trigger capture in production (only an explicitly-opened window does).
        if ((process.gina && process.gina._inspectorWindowUntil > Date.now()) || (_isDev && (process.gina._inspectorActive || (req.headers && req.headers['x-gina-inspector'] === 'true')))) {
            if (!req._devQueryLog) {
                req._devQueryLog = [];
            }
            // #AISTREAM — sibling per-request buffer for AI token-stream inspection,
            // threaded through the SAME _queryALS store for concurrency-correct
            // attribution (the AI connector's stream() reaches it via getStore()).
            if (!req._devAiLog) {
                req._devAiLog = [];
            }
            // #EVTBUS — sibling per-request buffer for observable application
            // events (self.emitEvent / lib.inspectorEvents.emit), threaded through
            // the SAME _queryALS store as queries/AI for concurrency-correct
            // attribution (emit reaches it via getStore()).
            if (!req._devEventLog) {
                req._devEventLog = [];
            }
            local._queryLog = req._devQueryLog;
            local._aiLog    = req._devAiLog;
            local._eventLog = req._devEventLog;
            if (process.gina._queryALS) {
                process.gina._queryALS.enterWith({ _devQueryLog: req._devQueryLog, _devAiLog: req._devAiLog, _devEventLog: req._devEventLog });
            }
            // #FI — propagate request timeline into local for render access
            if (req._devTimeline) {
                local._timeline = req._devTimeline;
            }
        }

        // N.B.: Avoid setting `page` properties as much as possible from the routing.json
        // It will be easier for the framework if set from the controller.
        //
        // Here is a sample if you choose to set  `page.view.title` from the rule
        // ------rouging rule sample -----
        // {
        //    "default": {
        //        "url": ["", "/"],
        //            "param": {
        //            "control": "home",
        //            "title": "My Title"
        //        }
        // }
        //
        // ------controller action sample -----
        // Here is a sample if you decide to set `page.view.title` from your controller
        //
        // this.home = function(req, res, next) {
        //      var data = { page: { view: { title: "My Title"}}};
        //      self.render(data)
        // }

        if ( typeof(options.conf.content.routing[options.rule].param) !=  'undefined' ) {
            var p = options.conf.content.routing[options.rule].param;
            // #B98 — promote the rule-declared title to `page.view.title`.
            // The generic promotion loop that lived here had been inert since
            // its introduction (its dispatch sat after a `continue` that always
            // fired), and every other `param` key already reaches templates
            // through live paths further down:
            //   `:bindings` + static keys -> `page.view.params.<key>`
            //   section                   -> `page.section` (bespoke setter)
            //   file                      -> `page.view.file`
            // `title` was the one promotion with no live equivalent (it is
            // deliberately excluded from `page.view.params`). The route-name
            // write below stays the FALLBACK: `set()` merges target-wins, so
            // this earlier write survives it.
            if ( typeof(p.title) == 'string' && p.title !== '' ) {
                set('page.view.title', p.title);
            }
        }

        local.req = req;
        local.res = res;
        local.next = next;

        getParams(req);
        if (
            typeof(local.options.template) != 'undefined'
            && typeof(local.options.control) != 'undefined'
        ) {
            var  action             = local.options.control
                , rule              = local.options.rule
                , ext               = 'html' // by default
                , isWithoutLayout   = false // by default
                , namespace         = local.options.namespace || ''
            ;

            if (
                typeof(local.options.template) != 'undefined'
                && local.options.template
            ) {
                if (
                    typeof(local.options.template.ext) != 'undefined'
                    && local.options.template.ext
                    && local.options.template.ext != ''
                ) {
                    ext = local.options.template.ext
                }

                if ( !/\./.test(ext) ) {
                    ext = '.' + ext;
                    local.options.template.ext = ext
                }

                if (
                    typeof(local.options.template.layout) == 'undefined'
                    || /^false$/.test(local.options.template.layout)
                    || local.options.template.layout == ''
                ) {
                    isWithoutLayout = true;
                }
            }


            if ( hasViews() ) {

                if ( typeof(local.options.file) == 'undefined') {
                    local.options.file = 'index'
                }

                if ( typeof(local.options.isWithoutLayout) == 'undefined' || !isWithoutLayout ) {
                    local.options.isWithoutLayout = false;
                }

                rule        = local.options.rule;
                namespace   = local.options.namespace || 'default';


                set('page.view.file', local.options.file);
                // replaced: new RegExp('@' + bundle) — use split/join instead (#P1)
                // #B98 — fallback only: a rule-declared `param.title` promoted
                // earlier in setOptions wins (set() merges target-wins), so this
                // route-name write fills the title only when the rule declares none.
                set('page.view.title', rule.split('@' + options.conf.bundle).join(''));
                set('page.view.namespace', namespace);
                // Auto-promote `route.param.section` to `page.section` so templates
                // that compose include paths from the section name (sub-section
                // dispatch from a single index.html that fans out to per-section
                // partials based on the matched route) work without requiring the
                // controller to set `data.page.section` itself.
                if ( local.req && local.req.routing && local.req.routing.param && local.req.routing.param.section ) {
                    set('page.section', local.req.routing.param.section);
                }
            }


            var ctx = getContext('gina');
            // new declaration && overrides
            var arch = process.arch;
            switch (process.arch) {
                case 'x64':
                    arch = 'amd64'
                    break;
                case 'armv7l':
                    arch = 'armhf'
                    break;
                case 'x86':
                    arch = 'i386'
                    break;
                default:
                    break;
            }
            var version = {
                "number"        : ctx.version,
                "platform"      : process.platform,
                "arch"          : arch,
                "nodejs"        : process.versions.node,
                "middleware"    : ctx.middleware
            };

            if (_heapLimitLabel === null) {
                _heapLimitLabel = (require('v8').getHeapStatistics().heap_size_limit / (1024 * 1024 * 1024)).toFixed(2) +' GB';
            }
            set('page.environment.memory allocated', _heapLimitLabel);
            if ( self.isLocalScope() ) {
                const mem = process.memoryUsage();
                set('page.environment.memory heap', `${(mem.heapUsed / 1024 / 1024).toFixed(2)} MB` );
            }

            set('page.environment.gina', version.number);
            // gina-container (daemonless launcher) injects no GINA_PID global — fall back to this pid
            set('page.environment.gina pid', getEnvVar('GINA_PID') || String(process.pid));
            set('page.environment.nodejs', version.nodejs +' '+ version.platform +' '+ version.arch);
            set('page.environment.engine', options.conf.server.engine);//version.middleware
            set('page.environment.uvThreadpoolSize', process.env.UV_THREADPOOL_SIZE);
            set('page.environment.env', process.env.NODE_ENV);
            // replaced: per-request process.env lookups — use cached booleans (#P19)
            set('page.environment.envIsDev', _isDev);
            set('page.environment.scope', process.env.NODE_SCOPE);
            set('page.environment.scopeIsLocal', _isLocalScope);
            set('page.environment.scopeIsProduction', _isProdScope);
            // one stamp per request, shared with the locale's `date.now` below (phase-2
            // per-request trims, slice B): two calls could straddle a second boundary
            var _nowIso = new Date().format("isoDateTime");
            set('page.environment.date.now', _nowIso);
            set('page.environment.isCacheless', self.isCacheless());

            // var requestPort = req.headers.port || req.headers[':port'];
            // var isProxyHost = (
            //     typeof(req.headers.host) != 'undefined'
            //     && typeof(requestPort) != 'undefined'
            //     &&  /^(80|443)$/.test(requestPort)
            //     && local.options.conf.server.scheme +'://'+ req.headers.host +':'+ requestPort != local.options.conf.hostname.replace(/\:\d+$/, '') +':'+ local.options.conf.server.port
            //     ||
            //     typeof(req.headers[':authority']) != 'undefined'
            //     && local.options.conf.server.scheme +'://'+ req.headers[':authority'] != local.options.conf.hostname
            //     ||
            //     typeof(req.headers.host) != 'undefined'
            //     && typeof(requestPort) != 'undefined'
            //     && /^(80|443)$/.test(requestPort)
            //     && req.headers.host == local.options.conf.host
            //     ||
            //     typeof(req.headers['x-nginx-proxy']) != 'undefined'
            //     && /^true$/i.test(req.headers['x-nginx-proxy'])
            // ) ? true : false;
            // setContext('isProxyHost', isProxyHost);
            // #B66 S2b — the routing-clone gate (drives the _proxyHostname derivation
            // + the per-route host rewrite below) AND the browser-whispered proxy host
            // (page.environment.proxyHost/proxyHostname -> gina.config.* via loader.js)
            // read THIS request's per-request #B65 classification (local.req slots)
            // instead of the sticky worker-global latch, so a mixed proxied+direct (or
            // concurrent multi-host) worker resolves the request in hand, not the last
            // proxied global. The worker-global stays the fallback for req-less/Express
            // paths that never set the slots.
            var isProxyHost = ( local.req && typeof(local.req._ginaIsProxyHost) != 'undefined' ) ? local.req._ginaIsProxyHost : ( getContext('isProxyHost') || false );
            set('page.environment.isProxyHost', isProxyHost);
            if ( /^true$/.test(isProxyHost) ) {
                set('page.environment.proxyHost', ( local.req && local.req._ginaProxyHost ) ? local.req._ginaProxyHost : process.gina.PROXY_HOST);
                set('page.environment.proxyHostname', ( local.req && local.req._ginaProxyHostname ) ? local.req._ginaProxyHostname : process.gina.PROXY_HOSTNAME);
            }

            var _config = ctx.config.envConf[options.conf.bundle][process.env.NODE_ENV];
            // by default
            var hostname    = _config.hostname + _config.server.webroot;
            var scheme      = hostname.match(/^(https|http)/)[0];
            var requestPort = (local.req.headers.port||local.req.headers[':port']);

            var hostPort = hostname.match(/(\:d+\/|\:\d+)$/);
            hostPort = (hostPort) ? ~~(hostPort[0].replace(/\:/g, '')) : _config.port[_config.server.protocol][_config.server.scheme];
            // Linking bundle B from bundle A wihtout proxy
            var isSpecialCase = (
                    getContext('bundle') != _config.bundle
                    && requestPort != hostPort
                    && local.req.headers[':host'] != process.gina.PROXY_HOST
            ) ? true : false;

            if (isSpecialCase) {
                hostname = _config.hostname;
                // #B1132 — this page's hostname comes from another bundle's config, which the
                // output cache's request variant does not carry: the render writers refuse to
                // store it (lib/render-cache storableVariant).
                if ( local.req ) {
                    local.req._ginaHostSpecialCase = true;
                }
            }

            // if (
            //     isProxyHost
            //     && !isSpecialCase
            // ) {
            //     // Rewrite hostname vs req.headers.host
            //     hostname    = scheme + '://'+ (local.req.headers.host||local.req.headers[':host']);

            //     if (
            //         !/^(80|443)$/.test(requestPort)
            //         && !new RegExp(requestPort+'$').test(hostname)
            //     ) {
            //         hostname += ':'+ requestPort;
            //     }
            // }

            // #B66 — the hostname whispered to the browser (gina.config.hostname).
            // On a proxied deployment (per-request #B65 classification) whisper the
            // PUBLIC host-only origin (scheme://public-host, port-less — the webroot is
            // whispered separately below) instead of the bundle's INTERNAL
            // scheme://host:port(+webroot). This closes an information-disclosure AND
            // lets the browser routing self-check flip isProxyHost=true (it cannot while
            // the whispered value carries a port/webroot the self-check can't strip), so
            // cross-bundle toUrl resolves same-origin. The internal `hostname` var above
            // is left byte-identical — it still feeds _proxyHostname + the routing clone
            // below. RAW (direct host:port) whispers the internal value, byte-identical.
            // `_ginaProxyHostname` is the per-request #B65 slot (host-only, forwarded
            // scheme); per-request (NOT a process-global) so it can't leak across a mix
            // of proxied + direct requests. See server.isaac.js for the writer.
            var _publicHostname = hostname;
            if ( local.req && local.req._ginaIsProxyHost === true && local.req._ginaProxyHostname ) {
                _publicHostname = local.req._ginaProxyHostname;
            }
            set('page.environment.hostname', _publicHostname);
            // Updating _config.rootDomain - 2024/04/15
            // _config.rootDomain = domainLib.getRootDomain(hostname).value;


            set('page.environment.rootDomain', _config.rootDomain);
            // Public webroot — composed from the X-Forwarded-Prefix the reverse
            // proxy advertised (captured by server.isaac.js into the per-request
            // `req._ginaProxyPrefix` slot) and the bundle's internal
            // server.webroot. The bundle stays unaware of its public mount
            // path; only this output value (templated into gina.onload.min.js →
            // gina.config.webroot AND into the synchronous window.__ginaWebroot
            // global) carries the prefix so browser-side URL construction
            // (/_gina/assets/routing.json, the gina.min.css link injection,
            // etc.) targets the correct upstream through the proxy. Internal
            // disk-path resolution and asset URL rewriting still use
            // options.conf.server.webroot directly.
            //
            // Per-request slot (NOT a process-global) so the prefix cannot
            // leak across requests when the worker handles a mix of proxied +
            // direct calls. See server.isaac.js for the writer.
            var _publicWebroot = options.conf.server.webroot;
            if ( local.req && typeof(local.req._ginaProxyPrefix) != 'undefined' && local.req._ginaProxyPrefix ) {
                var _prefix = local.req._ginaProxyPrefix;
                var _wr     = _publicWebroot.replace(/^\/+/, '');
                _publicWebroot = _prefix + '/' + _wr;
                if ( !/\/$/.test(_publicWebroot) ) {
                    _publicWebroot += '/';
                }
            }
            set('page.environment.webroot', _publicWebroot);

            if ( typeof(ctx.config.envConf._isRoutingUpdateNeeded) == 'undefined') {
                ctx.config.envConf._isRoutingUpdateNeeded = false;
            }

            // #B67 — a hostname must never carry a webroot. Previously this wrote
            // `hostname` (= _config.hostname + server.webroot), so getRoute's
            // `PROXY_HOSTNAME || envConf._proxyHostname` fallback (main.js:1105)
            // appended a child bundle's webroot to a value already ending in the
            // parent's webroot -> the <host>/<webroot>//<webroot> blend. Write the
            // host-only `_config.hostname`; the primary public-host resolution now
            // comes from the engine-agnostic PROXY_HOSTNAME refresh (router.js),
            // leaving this a webroot-free fallback. Compare host-only too, so the
            // change-detection does not spuriously refire every request.
            if (
                typeof(ctx.config.envConf._proxyHostname) == 'undefined'
                ||
                _config.hostname != ctx.config.envConf._proxyHostname
            ) {
                ctx.config.envConf._proxyHostname = (isProxyHost) ? _config.hostname : null;
                ctx.config.envConf._isRoutingUpdateNeeded = true;
            }

            if ( typeof(ctx.config.envConf._routingCloned) == 'undefined' ) {
                ctx.config.envConf._routingCloned = JSON.clone(ctx.config.envConf.routing);
            }

            var routing = local.options.conf.routing = ctx.config.envConf._routingCloned; // all routes
            if ( String(ctx.config.envConf._isRoutingUpdateNeeded).toLowerCase() === 'true' ) {

                // replaced: for...in — use Object.keys() (#P22)
                var routingKeys = Object.keys(ctx.config.envConf.routing);
                for (var ri = 0; ri < routingKeys.length; ++ri) {
                    var r = routingKeys[ri];
                    if ( isProxyHost ) {
                        local.options.conf.routing[r].host = hostname.replace(/^(https|http)\:\/\//, '');
                        local.options.conf.routing[r].hostname = hostname;
                        var scheme = hostname.match(/^(https|http)/)[0];
                        local.options.conf.routing[r].hostname    = scheme + '://'+ (local.req.headers.host||local.req.headers[':host']);
                        var requestPort = (local.req.headers.port||local.req.headers[':port']);
                        // replaced: /^(80|443)$/ + new RegExp(requestPort+'$') — use string methods (#P1, #P12)
                        if (
                            requestPort !== '80' && requestPort !== '443' && requestPort !== 80 && requestPort !== 443
                            && !local.options.conf.routing[r].hostname.endsWith('' + requestPort)
                        ) {
                            local.options.conf.routing[r].hostname += ':'+ requestPort
                        }
                        continue;
                    }
                    // #B423 — copy only what the source actually HAS. A `redirect`
                    // rule is deliberately excluded from the host/hostname defaulting
                    // (config.js gates it on `!/^redirect$/.test(param.control)`), so
                    // those keys are ABSENT on such rules — and an unconditional copy
                    // assigned `undefined`, CREATING own properties valued `undefined`
                    // on `_routingCloned`. That object is cached on envConf for the
                    // process lifetime, so every later no-arg `getConfig()` ->
                    // `JSON.clone(local.options.conf)` walked into the rule, hit
                    // `source[key] === undefined` and emitted the clone's
                    // "should not be left `undefined`. Assigning to `null`" warn —
                    // once per redirect rule per clone, forever. Absent stays absent.
                    if ( typeof(ctx.config.envConf.routing[r].host) != 'undefined' ) {
                        local.options.conf.routing[r].host = ctx.config.envConf.routing[r].host;
                    }
                    if ( typeof(ctx.config.envConf.routing[r].hostname) != 'undefined' ) {
                        local.options.conf.routing[r].hostname = ctx.config.envConf.routing[r].hostname;
                    }
                }
                ctx.config.envConf._isRoutingUpdateNeeded = false;

            }
            // Adding 289 KB of datas in the page when including routing & reverseRouting
            // set('page.environment.routing', encodeRFC5987ValueChars(JSON.stringify(routing))); // export for GFF
            set('page.environment.routing',encodeRFC5987ValueChars('{}'));

            //// reverseRouting
            var reverseRouting = local.options.conf.reverseRouting = ctx.config.envConf.reverseRouting; // all routes
            // set('page.environment.reverseRouting', encodeRFC5987ValueChars(JSON.stringify(reverseRouting))); // export for GFF
            set('page.environment.reverseRouting',encodeRFC5987ValueChars('{}'));

            var forms = local.options.conf.forms = options.conf.content.forms // all forms
            // #B344 -- the `mocks` group (dev fixture data walked from `<bundle>/forms/mocks/`)
            // is server-side only: the client bundle consumes `rules` (validator live-check)
            // and `validators` (user-defined validators), never `mocks` -- so the whispered
            // export excludes it in EVERY env (uniform client contract, page weight).
            // Shallow copy only: `forms` is the SHARED per-process catalog reference also
            // grafted below (`conf.forms`, `page.forms`) -- never mutate it.
            // Memoized per catalog object — see `_formsWhisperMemo` (phase-2 per-request trims,
            // slice B). The `typeof` guard keeps this block runnable where the module-scope memo
            // is out of reach (a test harness compiles it on its own); there it computes every time.
            var _formsWhisperKey = ( typeof(_formsWhisperMemo) != 'undefined' && forms && typeof(forms) == 'object' ) ? forms : null;
            var _formsWhisper    = ( _formsWhisperKey ) ? _formsWhisperMemo.get(_formsWhisperKey) : undefined;
            if ( typeof(_formsWhisper) == 'undefined' ) {
                var _whisperedForms = {};
                if ( forms && typeof(forms) == 'object' ) {
                    // replaced: for...in -- use Object.keys() (#P22)
                    var _formsGroups = Object.keys(forms);
                    for (var _fgi = 0; _fgi < _formsGroups.length; ++_fgi) {
                        if (_formsGroups[_fgi] === 'mocks') continue;
                        _whisperedForms[_formsGroups[_fgi]] = forms[_formsGroups[_fgi]];
                    }
                }
                _formsWhisper = encodeRFC5987ValueChars(JSON.stringify(_whisperedForms)); // export for GFF (#B344: minus `mocks`)
                if ( _formsWhisperKey ) {
                    _formsWhisperMemo.set(_formsWhisperKey, _formsWhisper);
                }
            }
            set('page.environment.forms', _formsWhisper);
            set('page.forms', options.conf.content.forms);



            set('page.environment.bundle', options.conf.bundle);
            set('page.environment.project', options.conf.projectName);
            // #TPL3 — the version in the project's own package.json; not set when it has none
            var _packageVersion = readPackageVersion(options.conf.projectPath);
            if (_packageVersion) {
                set('page.environment.packageVersion', _packageVersion);
            }
            set('page.environment.protocol', options.conf.server.protocol);
            set('page.environment.scheme', options.conf.server.scheme);
            set('page.environment.port', options.conf.server.port);
            set('page.environment.debugPort', options.conf.server.debugPort);
            set('page.environment.pid', process.pid);
            // Whisper the request's negotiated culture (server.js negotiateCulture,
            // underscore form e.g. `fr_FR`) to the browser as `gina.config.culture`,
            // so the client validator can select app-registered per-culture built-in
            // rule labels. Empty string when i18n is inactive / no culture negotiated.
            set('page.environment.culture', (req && req.culture) ? req.culture : '');
            // #i18n (client whisper) — resolve the negotiated culture's built-in rule
            // label subset from the bundle catalog (`_validator.<rule>`) and whisper it
            // as `gina.config.validatorLabels`, so the client validator overlays the
            // localized labels even without an app `setErrorLabels()` call. Only the
            // present (app-defined) keys are emitted — English defaults are filled
            // client-side (keeps the payload small). `{}` when i18n is inactive or no
            // `_validator` node exists for the culture. The resolver chain mirrors the
            // server FormValidator overlay (form-validator.js): walkFallback ->
            // getCatalog -> resolveKey('_validator') — keep the two in sync.
            var _validatorLabels = {};
            if ( req && typeof(req.culture) === 'string' && req.culture && lib.i18n ) {
                try {
                    var _vlChain = lib.i18n.walkFallback(req.culture);
                    for (var _vli = 0; _vli < _vlChain.length; _vli++) {
                        var _vlCat = lib.i18n.getCatalog(options.conf.bundle, _vlChain[_vli]);
                        if (_vlCat) {
                            var _vlNode = lib.i18n.resolveKey(_vlCat, '_validator');
                            if (_vlNode && typeof(_vlNode) === 'object') { _validatorLabels = _vlNode; break; }
                        }
                    }
                } catch (_vlErr) { _validatorLabels = {}; }
            }
            set('page.environment.validatorLabels', encodeRFC5987ValueChars(JSON.stringify(_validatorLabels)));

            // #CSRF2 — expose CSRF token + pre-formatted hidden input to swig templates.
            // The Csrf plugin (core/plugins/lib/csrf/src/main.js) attaches `req.csrfToken`
            // when the bundle has registered the middleware. When absent (bundle hasn't
            // adopted the plugin), neither key is exposed — templates guard with
            // `{% if gina.csrfToken %}`. Field name comes from settings.csrf.fieldName
            // (default `_csrf`) and is HTML-attribute-escaped defensively, even though
            // the plugin already restricts it to a settings-controlled string. The
            // token itself is base64url ([A-Za-z0-9_-]) so it needs no escaping.
            if ( local.req && typeof(local.req.csrfToken) == 'string' && local.req.csrfToken ) {
                var _csrfFieldName = '_csrf';
                try {
                    var _csrfSettings = options
                        && options.conf
                        && options.conf.content
                        && options.conf.content.settings
                        && options.conf.content.settings.csrf;
                    if ( _csrfSettings && typeof(_csrfSettings.fieldName) == 'string' && _csrfSettings.fieldName ) {
                        _csrfFieldName = _csrfSettings.fieldName;
                    }
                } catch (e) { /* fall back to default '_csrf' */ }

                var _escapedFieldName = String(_csrfFieldName)
                    .replace(/&/g, '&amp;')
                    .replace(/"/g, '&quot;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;');

                set('gina.csrfToken', local.req.csrfToken);
                set('gina.csrfInput',
                    '<input type="hidden" name="' + _escapedFieldName + '" value="' + local.req.csrfToken + '">'
                );
            }


            set('page.view.ext', ext);
            set('page.view.control', action);
            set('page.view.controller', local.options.controller.replace(options.conf.bundlesPath, ''), true);
            if (typeof (local.options.controlRequired) != 'undefined' ) {
                set('page.view.controlRequired', local.options.controlRequired);
            }
            set('page.view.method', local.options.method);
            set('page.view.namespace', namespace); // by default
            set('page.view.url', req.url);
            if ( local.options.template ) {
                // replaced: new RegExp(templates+'/') — use split/join instead (#P1)
                set('page.view.layout', local.options.template.layout.split(local.options.template.templates+'/').join('').split('/').slice(1).join('/'));
                set('page.view.html.properties.mode.javascriptsDeferEnabled', local.options.template.javascriptsDeferEnabled);
                set('page.view.html.properties.mode.routeNameAsFilenameEnabled', local.options.template.routeNameAsFilenameEnabled);
            }


            if ( String(self.serverInstance._cacheIsEnabled).toLowerCase() === 'true' ) {
                set('page.view.cacheIsEnabled', self.serverInstance._cacheIsEnabled);
                set('page.view.cacheKey', "static:"+ local.req.url);
                // Some routes might not have caching strategy
                if ( typeof(local.req.routing.cache) != 'undefined' && local.req.routing.cache != null ) {
                    var cachingOption = ( typeof(local.req.routing.cache) == 'string' ) ? { type: local.req.routing.cache } : JSON.clone(local.req.routing.cache);
                    if ( typeof(cachingOption.ttl) == 'undefined' ) {
                        cachingOption.ttl = local.options.conf.server.cache.ttl
                    }
                    set('page.view.cacheType', cachingOption.type);
                    set('page.view.cacheTTL', cachingOption.ttl);
                } else {
                    set('page.view.cacheType', 'Not configured for this route');
                }
            }


            var parameters = JSON.clone(req.getParams());
            parameters = merge(parameters, options.conf.content.routing[rule].param);
            // excluding default page properties
            delete parameters[0];
            delete parameters.file;
            delete parameters.control;
            delete parameters.title;

            // #B546 — own-property counts in this file go through `Object.prototype.count`
            // rather than `<container>.count()`. The helper gina installs on
            // `Object.prototype` is reached by a normal property lookup, which an OWN
            // property of the same name shadows; the containers counted here descend from
            // `req.params` / `req[method]` / `req.files` / caller-supplied query data, whose
            // keys the client chooses. A field named `count` therefore made the framework
            // call a string. `.call()` is the same function body reached without the
            // shadowable lookup, so no other receiver shape changes.
            if (ownCount(parameters) > 0)
                set('page.view.params', parameters); // view parameters passed through URI or route params

            set('page.view.route', rule);


            // gina-container injects no GINA_CULTURE global — fall back to the framework default
            var acceptLanguage = getEnvVar('GINA_CULTURE') || 'en_CM'; // by default : language-COUNTRY
            if ( typeof(req.headers['accept-language']) != 'undefined' ) {
                acceptLanguage = req.headers['accept-language']
            } else if ( typeof(local.options.conf.server.response.header['accept-language']) != 'undefined' ) {
                acceptLanguage = local.options.conf.server.response.header['accept-language']
            }

            // set user locale: region & culture
            var userCulture     = acceptLanguage.split(',')[0];
            // #I18N1 slice 3 — prefer the formalised req.culture when the
            // request-pipeline negotiator set it (covers URL prefix and
            // cookie sources that the legacy Accept-Language-only block
            // above ignores). Converted underscore → hyphen because the
            // downstream region-data lookup splits on `-`. They agree in
            // the common case (no URL prefix, no cookie); they diverge
            // when negotiation picked a higher-priority source.
            if ( req.culture && typeof req.culture === 'string' ) {
                userCulture = req.culture.replace(/_/g, '-');
            }
            var userCultureCode = userCulture.split(/\-/);
            var userLangCode    = userCultureCode[0];
            var userCountryCode = userCultureCode[1];

            // #P39 — memoized language index over the boot-static locales
            // context (was: a per-request Collection deep-copying every region
            // set and minting an id per record, twice, to answer two lookups).
            var localesIdx      = _resolveLocalesIndex();
            var userLangRow     = localesIdx[userLangCode];
            var userLocales     = null;

            try {
                userLocales = userLangRow.content;
            } catch (err) {
                // #B100 — guarded fallback: the old blind `region.shortCode` deref
                // threw here when the `region` block was absent, and the unguarded
                // fallback lookup threw when the resolved language was not in the
                // loaded region set.
                var _fallbackLang    = getLocaleFallbackLang(local.options.conf);
                console.warn('language code `'+ userLangCode +'` not handled by current locales setup: replacing by default: `'+ _fallbackLang +'`');
                var _fallbackLocales = localesIdx[_fallbackLang] || localesIdx['en'];
                userLocales = ( _fallbackLocales && _fallbackLocales.content ) ? _fallbackLocales.content : [];
            }

            // user locales list
            // #P39 — materialized lazily: the request's own deep copy is built
            // on first read (see _defineLazyLocales), so a request that never
            // reads `conf.locales` — the common case — no longer pays a copy
            // of the whole region set.
            _defineLazyLocales(local.options.conf, userLocales);

            // user locale
            // #B101 — region rows key countries by `isoShort` (uppercase ISO
            // 3166-1 alpha-2); the historical `short` filter matched a key the
            // data never carried, so this resolved `{}` whenever a country code
            // was present — and an arbitrary first record without one, because
            // a filter whose only key is undefined-valued serializes to `{}`
            // and matches everything. A country-less culture (bare `en`) now
            // resolves to an explicit `{}` instead.
            // #P39 — the row comes from the culture memo (shared, pristine) and
            // is deep-copied per request: the `.date` write a few lines below —
            // and anything a template or an action does to `page.view.locale` —
            // must never reach a sibling request.
            options.conf.locale = ( typeof(userCountryCode) == 'string' && userCountryCode.length > 0 )
                ? ( JSON.clone( _resolveLocaleRow(userLocales, userLangCode, userCountryCode) || {} ) )
                : {};

            // current date
            if ( typeof(options.conf.locale) == 'undefined' || !options.conf.locale ) {
                options.conf.locale = {}
            }
            options.conf.locale.date = {
                now: _nowIso
            }
            set('page.view.locale', options.conf.locale);
            // #A11Y3 — `userCulture` is underscore-form (`en_CM`) and, when it came from a
            // raw `accept-language`, can still carry a q-value (`fr;q=0.9`). Neither is a
            // valid BCP-47 `lang` attribute. Only the value that reaches the document is
            // normalised — the locale lookup above deliberately keeps the raw form, whose
            // resolution behaviour is out of scope here.
            set('page.view.lang', a11yLangTag({ culture: userCulture }));
        }


        //TODO - detect when to use swig
        var dir = null;
        if (local.options.template || self.templates) {
            dir = local.options.template.html || self.templates;

            // #B932 — the swig module the resolver holds now, not the copy this module
            // saw when it loaded: initSwigEngine has since resolved the bundle's
            // swig.package / swig.useProject.
            swig = lib.swigResolver.get();

            // Output auto-escaping — this per-render setDefaults GOVERNS the
            // default (no-loader) render path: it re-applies swig defaults on
            // every request, overriding initSwigEngine's boot default. So it must
            // read the SAME bundle setting (settings.swig.autoescape, mirroring
            // settings.nunjucks.autoescape). `_tSwig` is guarded to {} exactly as
            // initSwigEngine guards `_swigSettings`, so the strict `=== true`
            // select yields a real boolean: ABSENT ⇒ false (unchanged behaviour,
            // byte-identical to the old `: false` — including the JSON.clone'd
            // copy read by swig.getOptions(), where an `undefined` would be
            // dropped); a non-boolean value was already refused at boot by
            // initSwigEngine.
            var _swigAutoescape = false;
            try {
                // #B695 — was: read through the global `getConfig()`, whose caller-file
                // walk threw on every request under an npm install; this catch then
                // turned auto-escaping off while the bundle had it on. The request's
                // own conf is the same object (router.js builds `options.conf` from
                // the bundle's envConf[bundle][env] and shares its `settings`).
                // var _tSwig = ( getConfig()[local.options.conf.bundle][local.options.conf.env].content.settings.swig ) || {};
                var _tSwig = ( local.options.conf.content.settings.swig ) || {};
                _swigAutoescape = ( _tSwig.autoescape === true );
            } catch (_swigAeErr) {
                _swigAutoescape = false;
            }
            var swigOptions = {
                // was: autoescape: ( typeof(local.options.autoescape) != 'undefined') ? local.options.autoescape : false,
                autoescape  : _swigAutoescape,
                // was (f222c6936, 2022): « `memory` is no working yet ... advanced rendering setup required »
                // cache       : (local.options.isCacheless) ? false : 'memory'
                // cache       : false
                // #B1176 — with `cache: false` every {% include %} (and every compileFile through
                // self.engine) read and compiled its file on each call, once per loop iteration.
                // Outside dev the engine now keeps compiled templates, as the nunjucks path does
                // (noCache in dev only): an include is compiled once per process, and a template
                // change reaches a running bundle at its restart. Each page and layout compile
                // passes its own `cache: false` (controller.render-swig.js, controller.render-v1.js):
                // gina compiles the page from content it assembles per render under one filename
                // (#B1129's tokened layout), which a filename-keyed entry would serve stale.
                // Only from swig 2.9.6: before it, swig's memory cache carried one page's override of
                // a nested block into a cached layout (fixed in 2.9.5) and one call's option locals
                // into later calls for the same file (fixed in 2.9.6), so a project that renders with
                // its own older swig (swig.useProject) keeps `cache: false`. A missing version reads
                // as 0.0.0, so the cache stays off.
                cache       : ( self.isCacheless() || lib.swigResolver.compareSemver(swig.version, '2.9.6') < 0 ) ? false : 'memory'
            };
            if (dir) {
                // #TPL2 — confined loader (mirrors core/server.js initSwigEngine).
                // gina's processed layout cache is now in-root (.gina-layout-cache
                // under the templates root) and the dev statusbar is inlined, so no
                // template resolves outside the bundle templates root. swig-core's
                // basepath confinement (CVE-2023-25345, allowOutsideRoot defaults
                // false) therefore guards every resolution, including untrusted
                // nested {% include %} / {% import %}.
                swigOptions.loader = swig.loaders.fs(dir);
            }
            if ( typeof(local._swigOptions) == 'undefined' ) {
                local._swigOptions = JSON.clone(swigOptions);
            }
            swig.setDefaults(swigOptions);
            // used for self.engine.compile(tpl, swigOptions)(swigData)
            swig.getOptions = function() {
                return local._swigOptions;
            }
            // preserve the same timezone as the system
            var defaultTZOffset = new Date().getTimezoneOffset();
            swig.setDefaultTZOffset(defaultTZOffset);
            defaultTZOffset = null;


            // #B514 sibling limb — render through a per-bundle ENGINE instead of the
            // process singleton, so a concurrent bundle's loader stamp cannot reach
            // this render's include/extends resolution. The setDefaults call above is
            // deliberately KEPT: core/server.js still compiles inline strings through
            // the module with swig.getOptions(), and leaving the module's defaults
            // alone keeps that path byte-identical. Nothing renders a bundle template
            // through the module any more, so the stamp it races is now inert.
            // Falls back to the module when there is no template root, or when the
            // resolved swig exposes no `.Swig` constructor (older forks / test doubles).
            local._swigEngine = ( dir && typeof(swig.Swig) === 'function' )
                ? getDefaultSwigEngine(swig, dir, swigOptions)
                : swig;
            // #B825 — a bundle whose templates come from an async swig loader renders
            // on the async delegate's own engine, which never sees what setup.js
            // registers on this one: record the registrations, and the delegate replays
            // them. The test is the one render() uses to pick the async delegate; a
            // bundle without an async loader keeps this engine untouched.
            var _asyncRoot = local.options.conf && local.options.conf.content
                && local.options.conf.content.templates && local.options.conf.content.templates._common
                && local.options.conf.content.templates._common.html;
            if (
                local._swigEngine !== swig
                && _asyncRoot && typeof(process.gina) != 'undefined' && process.gina
                && process.gina._swigLoaders && process.gina._swigLoaders[_asyncRoot]
                && process.gina._swigLoaders[_asyncRoot].loader
                && process.gina._swigLoaders[_asyncRoot].loader.async === true
            ) {
                recordRegistrations(local._swigEngine);
            }
            // Must precede controllers/setup.js: router.js hands `controller.engine`
            // to the setup module, so a bundle's own filters register HERE.
            self.engine = local._swigEngine;

            dir = null;
            swigOptions = null;

        }

    }

    /**
     * Set a value in the render data tree (`local.userData`) by dotted path.
     *
     * `set('page.view.title', 'Home')` writes `local.userData.page.view.title`,
     * creating missing intermediates as plain objects and REPLACING an
     * intermediate that is not a plain object (`null`, an array, a primitive) —
     * the same rule `lib/merge` applies when it descends. Contract at the leaf:
     *
     *  - first write wins: a later `set()` to an existing leaf keeps the existing
     *    value. The `override` argument is accepted for signature compatibility
     *    and is INERT — it never reached the merge in the previous implementation
     *    either (#B427);
     *  - an object written onto an existing object leaf deep-fills it (missing
     *    keys added, existing keys kept), through `lib/merge`;
     *  - a first-write value is stored BY REFERENCE and is never walked, copied
     *    or mutated — `set('page.forms', conf.content.forms)` must not touch the
     *    shared per-process forms catalog.
     *
     * #P39 slice 2 (2026-08-27) — was: a JSON-string path builder + JSON.parse
     * + a `parseDataObject` walk + a merge of the built subtree into
     * `local.userData`, per call. That merge recursed into every grafted object
     * value and re-merged each array inside it with itself, which cost
     * 0.4–1.5 ms per request for a real forms catalog AND swapped the shared
     * catalog's arrays for copies on every request (a mutation of the caller's
     * object). Measured ×4.5 on the 59 primitive sets of a render and ×800+ on
     * the catalog set. Equivalence to the retired implementation is pinned by
     * test/core/controller-set-path.test.js.
     *
     * @param {string} name - dotted path (`a.b.c`); a name without a dot is a flat key
     * @param {*} value - value to store; a flat key's value must be a string (backslashes stripped)
     * @param {boolean} [override] - accepted, inert: first write wins (#B427)
     *
     * @returns {void}
     *
     * @throws {Error} when a path segment is `__proto__` (it would write through the prototype accessor)
     *
     * @example
     * set('page.view.title', 'Home');
     * set('page.view.title', 'Other');          // ignored — first write wins
     * set('page.forms', conf.content.forms);    // stored by reference, never mutated
     * */
    var set = function(name, value, override) {

        // string forms, not regexes: ~60 calls per routed request of a bundle with views
        // (phase-2 per-request trims, slice D1)
        if ( typeof(name) == 'string' && name.indexOf('.') !== -1 ) {
            var keys = name.split('.'), last = keys.length - 1;
            var node = local.userData;
            if ( node === null || typeof(node) != 'object' ) {
                node = local.userData = {};
            }
            for (var i = 0; i < last; ++i) {
                var k = keys[i];
                if (k === '__proto__') {
                    throw new Error('[SuperController::set] `__proto__` is not a valid path segment in `' + name + '`');
                }
                var next = node[k];
                if ( next === null || typeof(next) != 'object' || Array.isArray(next) ) {
                    next = node[k] = {};
                }
                node = next;
            }
            var leaf = keys[last];
            if (leaf === '__proto__') {
                throw new Error('[SuperController::set] `__proto__` is not a valid path segment in `' + name + '`');
            }
            if ( typeof(node[leaf]) == 'undefined' ) {
                // first write: by reference — the value is not walked, copied or mutated
                node[leaf] = value;
            } else {
                // collision: the exact leaf-level branch the retired whole-tree merge reached
                var one = {};
                one[leaf] = value;
                merge(node, one);
            }
        } else if ( typeof(local.userData[name]) == 'undefined' ) {
            local.userData[name] = value.replace(/\\/g, '');
        }
    }

    /**
     * Get data
     *
     * @param {String} variable Data name to set
     * @returns {Object | String} data Data object or String
     * */
    var get = function(variable) {
        return local.userData[variable]
    }

    /**
     * Set resources — builds the page's `<link>` / `<script>` tag strings from
     * the view configuration and stores them as `page.view.stylesheets` /
     * `page.view.scripts`, the per-request values the layout's placeholders
     * render.
     *
     * #P48 — also decides whether this render emits content-versioned asset
     * URLs: yes, unless the view configuration sets `assetVersioningEnabled`
     * to `false`, the render is layoutless (render-swig concatenates those tags
     * into the template it compiles and caches, where a token could outlive
     * the file it names), or the bundle runs cacheless (dev, where statics are
     * served `no-store`).
     *
     * @inner
     * @private
     * @param {object} viewConf - The resolved template configuration (`stylesheets` / `javascripts`)
     * @returns {void}
     * */
    var setResources = function(viewConf) {
        if (!viewConf) {
            return self.throwError(500, new Error('No views configuration found. Did you try to add views before using Controller::render(...) ? Try to run: gina view:add '+ options.conf.bundle +' @'+ options.conf.projectName));
        }

        var authority = ( typeof(local.req.headers['x-forwarded-proto']) != 'undefined' ) ? local.req.headers['x-forwarded-proto'] : local.options.conf.server.scheme;
        authority += '://'+ local.req.headers.host;
        var useWebroot = false;
        if (
            local.options.conf.server.webroot !== '/'
            && local.options.conf.server.webroot.length > 0
            // && local.options.conf.hostname.replace(/\:\d+$/, '') == authority
        ) {
            useWebroot = true
        }
        authority = null;

        // replaced: new RegExp('^'+ webroot) — use startsWith instead (#P1)
        var _webroot = local.options.conf.server.webroot;

        var cssStr      = ''
            , jsStr     = ''
        ;
        // #P48 — content-versioned URLs (see the JSDoc); a missing key is ON.
        // The layoutless test reads local.options, as computeH2PreloadPrefix()
        // does, so a 103 hint and the tag it announces always agree.
        var _versioned = (
            viewConf.assetVersioningEnabled !== false
            && !( local.options && local.options.isWithoutLayout )
            && !self.isCacheless()
        ) ? true : false;
        //Get css
        if( viewConf.stylesheets ) {
            // cssStr  = getNodeRes('css', viewConf.stylesheets, useWebroot, reURL);
            // Fixed on 2025-03-08: ordered by route, making sure that _common could all be loaded first
            var cssColl = new Collection(viewConf.stylesheets).orderBy({route: 'asc'})
            cssStr   = getNodeRes('css', cssColl, useWebroot, _webroot, _versioned);
            cssColl = null;
        }
        //Get js
        if( viewConf.javascripts ) {
            // jsStr   = getNodeRes('js', viewConf.javascripts, useWebroot, reURL);
            // Fixed on 2025-03-08: ordered by route, making sure that _common could all be loaded first
            var jsColl = new Collection(viewConf.javascripts).orderBy({route: 'asc'})
            jsStr   = getNodeRes('js', jsColl, useWebroot, _webroot, _versioned);
            jsColl = null;
        }

        set('page.view.stylesheets', cssStr);
        set('page.view.scripts', jsStr);

        _webroot = null;
        cssStr  = null;
        jsStr   = null;
    }

    /**
     * Get node resources — builds the `<link>` (css) / `<script>` (js) tag
     * string for the view's declared assets.
     *
     * #OW3 — when the bundle opted in via templates.json `"sriEnabled": true`,
     * every same-origin asset that resolves to a readable file on disk gets an
     * `integrity="sha384-..." crossorigin="anonymous"` attribute pair
     * (computed by lib/sri, fail-open), and its HTTP/2 preload hint is
     * suppressed (the hint carries no integrity metadata, so a hinted fetch
     * could not be matched to the integrity-checked consumer).
     *
     * #P48 — when `isVersioned` (decided by `setResources()`), every same-origin
     * URL is emitted with `?v=<10 hex of the file's sha384>` (lib/sri, fail-open)
     * for the tag and its preload hint alike, except a js `isExternalPlugin`
     * tag, which render-swig splices into the layout it compiles; gina's own
     * script tag also carries `data-gina-routing-v`, the token of the routing
     * table variant this request is served.
     *
     * @param {string} type - `'css'` or `'js'`
     * @param {array} resArr
     * @param {boolean} useWebroot
     * @param {string} webrootStr - Webroot string prefix for startsWith check (#P1)
     * @param {boolean} [isVersioned=false] - Emit content-versioned URLs (#P48)
     *
     * @returns {string} tag string to inject into the layout
     *
     * @example
     * // css, versioning on: '\n\t\t<link href="/css/app.css?v=6a0bf42b46" rel="stylesheet" type="text/css">'
     * getNodeRes('css', [{ url: '/css/app.css', rel: 'stylesheet', type: 'text/css' }], false, '/', true);
     *
     * @private
     * */
    var getNodeRes = function(type, resArr, useWebroot, webrootStr, isVersioned) {

        var r               = 0
            , rLen          = resArr.length
            , obj           = null
            , str           = ''
            // #B66 S2b — read THIS request's per-request #B65 proxy classification
            // (slot) instead of the sticky worker-global latch; worker-global stays
            // the fallback for req-less/Express paths that never set the slot.
            , isProxyHost   = ( local.req && typeof(local.req._ginaIsProxyHost) != 'undefined' ) ? local.req._ginaIsProxyHost : ( getContext('isProxyHost') || false )
            , requestHost   = ( /http\/2/.test(local.options.conf.server.protocol) )
                    ? local.req.headers[':host']
                    : local.req.headers.host
            , hostname      = ( typeof(requestHost) != 'undefined' && local.options.conf.host != requestHost)
                    ? local.options.conf.server.scheme +'://'+ requestHost
                    : local.options.conf.hostname
            , scheme = hostname.match(/^(https|http)/)[0]
        ;
        var requestPort = (local.req.headers.port||local.req.headers[':port']);
        var hostPort = local.options.conf.hostname.match(/(\:d+\/|\:\d+)$/);
        hostPort = (hostPort) ? ~~(hostPort[0].replace(/\:/g, '')) : local.options.conf.port[local.options.conf.server.protocol][local.options.conf.server.scheme];
        // Linking bundle B from bundle A wihtout proxy
        var isSpecialCase = (
                getContext('bundle') != local.options.conf.bundle
                && requestPort != hostPort
                && local.req.headers[':host'] != process.gina.PROXY_HOST
        ) ? true : false;

        if (isSpecialCase) {
            hostname = local.options.conf.hostname
        }

        // #OW3 — opt-in Subresource Integrity (templates.json `"sriEnabled": true`).
        // Attribute computation is fully delegated to lib/sri, which is
        // fail-open by design: an asset that cannot be honestly hashed
        // (external URL, unresolvable path, unreadable file) simply gets no
        // integrity attribute and loads exactly as before.
        var sriEnabled = (local.options.template.sriEnabled) ? true : false;

        // #P48 — the routing table's token for THIS request's variant (the
        // host-stripped map when proxied), rendered on gina's own script tag so
        // the client fetches a year-cacheable URL. Only a 10-hex value is ever
        // emitted; the handlers compare it with the variant they serve.
        var routingVersion = null;
        if (
            isVersioned
            && self.serverInstance
            && self.serverInstance._routingVersion
        ) {
            routingVersion = self.serverInstance._routingVersion[ ( isProxyHost === true ) ? 'stripped' : 'full' ];
            if ( !/^[0-9a-f]{10}$/.test(routingVersion || '') ) {
                routingVersion = null;
            }
        }


        if (
            isProxyHost
            && !isSpecialCase
        ) {

            // #B66 S2b — last-resort host fallback prefers THIS request's slot over the
            // worker-global (local.req is guaranteed here — headers are dereferenced above).
            hostname    = scheme + '://'+ (local.req.headers.host||local.req.headers[':host']||local.req._ginaProxyHost||process.gina.PROXY_HOST);

            // replaced: /^(80|443)$/ + new RegExp(requestPort+'$') — use string methods (#P1, #P12)
            if (
                requestPort !== '80' && requestPort !== '443' && requestPort !== 80 && requestPort !== 443
                && !hostname.endsWith('' + requestPort)
            ) {
                hostname += ':'+ requestPort;
            }
        }

        switch(type){
            case 'css':
                for (; r < rLen; ++r) {
                    obj = resArr[r];
                    if (useWebroot && !obj.url.startsWith(webrootStr) ) {
                        obj.url = local.options.conf.server.webroot + obj.url.substring(1);
                    }
                    // #P48 — from here on the tag, its preload hint and its SRI
                    // lookup (which ignores the query) use the versioned URL.
                    // `obj` is a copy (the Collection setResources builds clones
                    // its input), never the template conf.
                    if ( isVersioned ) {
                        obj.url = lib.sri.getVersionedUrl(obj.url, local.options.conf, local.options.conf.server.webroot);
                    }
                    // #OW3 — SRI attribute pair for same-origin disk-resolvable
                    // assets when the bundle opted in; '' otherwise (fail-open).
                    var sriAttributes = (sriEnabled) ? lib.sri.getIntegrityAttributes(obj.url, local.options.conf, local.options.conf.server.webroot) : '';
                    // HTTP2 Push via Link
                    if (
                        /http\/2/.test(local.options.conf.server.protocol)
                        && !self.isCacheless()
                        // #OW3 — no preload hint for an SRI'd asset: the hint
                        // carries no integrity metadata, so a hinted fetch may
                        // not match the integrity-checked consumer and would
                        // then be a wasted double-fetch.
                        && !sriAttributes
                    ) {
                        local.options.template.h2Links += '<'+ obj.url +'>; as=style; rel=preload,'
                    }
                    // TODO - add support for cdn
                    // Remove this part, since it is best to work with relative paths
                    // if (!/\:\/\//.test(obj.url) ) {
                    //     obj.url = hostname + obj.url;
                    // }

                    if (obj.media) {
                        str += '\n\t\t<link href="'+ obj.url +'" media="'+ obj.media +'" rel="'+ obj.rel +'" type="'+ obj.type +'"'+ sriAttributes +'>';
                    } else {
                        str += '\n\t\t<link href="'+ obj.url +'" rel="'+ obj.rel +'" type="'+ obj.type +'"'+ sriAttributes +'>';
                    }
                }
                break;

            case 'js':
                var deferMode = (local.options.template.javascriptsDeferEnabled) ? ' defer' : '';

                for (; r < rLen; ++r) {
                    obj = resArr[r];
                    if (useWebroot && !obj.url.startsWith(webrootStr) ) {
                        obj.url = local.options.conf.server.webroot + obj.url.substring(1);
                    }
                    // #P48 — as in the css case, except an `isExternalPlugin`
                    // tag: render-swig splices those into the layout it compiles
                    // (and persists with the render cache on), so a token there
                    // could outlive the file it names. `_plainUrl` keeps the
                    // unversioned URL for the checks below.
                    var _plainUrl = obj.url;
                    if ( isVersioned && !obj.isExternalPlugin ) {
                        obj.url = lib.sri.getVersionedUrl(obj.url, local.options.conf, local.options.conf.server.webroot);
                    }
                    // #OW3 — SRI attribute pair for same-origin disk-resolvable
                    // assets when the bundle opted in; '' otherwise (fail-open).
                    var sriAttributes = (sriEnabled) ? lib.sri.getIntegrityAttributes(obj.url, local.options.conf, local.options.conf.server.webroot) : '';
                    // HTTP2 Push via Link
                    if (
                        /http\/2/.test(local.options.conf.server.protocol)
                        && !self.isCacheless()
                        // #OW3 — no preload hint for an SRI'd asset: the hint
                        // carries no integrity metadata, so a hinted fetch may
                        // not match the integrity-checked consumer and would
                        // then be a wasted double-fetch.
                        && !sriAttributes
                    ) {
                        local.options.template.h2Links += '<'+ obj.url +'>; as=script; rel=preload,'
                    }
                    // TODO - add support for cdn
                    // Remove this part, since it is best to work with relative paths
                    // if (!/\:\/\//.test(obj.url) ) {
                    //     obj.url = hostname + obj.url;
                    // }


                    if ( /\/jquery\.(.*)\.(min\.js|js)$/i.test(_plainUrl) ) {
                        console.warn('jQuery Plugin found in templates.json !\nIf you want to load it before [gina.min.js], you should declare it at the top of your handler using requireJS or add property "isExternalPlugin: true" in your templates.json, under: '+ (obj.route || local.req.routing.rule) +' .');
                    }
                    // Allow jQuery & other external plugins to be loaded in the HEAD section before gina
                    if (
                        obj.isExternalPlugin
                    ) {
                        local.options.template.externalPlugins.splice(1, 0, '\n\t\t<script'+ deferMode +' type="'+ obj.type +'" src="'+ obj.url +'"'+ sriAttributes +'></script>');
                    }
                    else {
                        // normal case — gina's own tag also carries the routing
                        // table's token for this request (#P48, read by core.js)
                        str += '\n\t\t<script'+ deferMode +' type="'+ obj.type +'" src="'+ obj.url +'"'+ ( ( routingVersion && obj.name == 'gina' ) ? ' data-gina-routing-v="'+ routingVersion +'"' : '' ) + sriAttributes +'></script>';
                    }
                }
                break;
        }
        r       = null;
        rLen    = null;
        obj     = null;


        return str;
    }

    /**
     * #B496 — build the config-declared CSS/JS preload prefix for the 103 Early
     * Hints response, as a PURE read: it allocates its own string and never
     * touches `local.options.template.h2Links`, the asset objects, or anything
     * else the render path shares.
     *
     * Why this exists at all rather than reusing what `getNodeRes()` accumulates:
     * `getNodeRes()` runs from `setResources()`, which every render delegate calls
     * AFTER `render()` has dispatched to it — so at hint time `h2Links` is still
     * the `''` the router seeded (`router.js`), and the automatic 103 could never
     * fire. Recomputing here keeps the final-200 `link` header's producer entirely
     * untouched, which bounds this whole feature's blast radius to the 103.
     *
     * The URL rule is deliberately duplicated from `getNodeRes()` instead of being
     * extracted into a shared helper: extracting would edit the 200 header's hot
     * path, and the worst case of drift here is a slightly inaccurate HINT, never a
     * wrong page. Extract it once this has been proven live if you want the two
     * kept in lockstep.
     *
     * Mirrors `getNodeRes()`: same `Collection.orderBy({route:'asc'})` ordering,
     * same webroot rewrite, same #OW3 rule that an SRI'd asset gets no preload
     * hint (the hint carries no integrity metadata), and the same #P48 versioned
     * URL under the same rule as `setResources()` — a hint must name the exact
     * URL its tag fetches, or the browser fetches the asset twice.
     *
     * @param {object} viewConf - The resolved template config (`stylesheets` / `javascripts`)
     * @returns {string} `'<url>; as=style; rel=preload,'`-joined prefix, `''` when nothing qualifies
     *
     * @example
     * computeH2PreloadPrefix({ stylesheets: [{ url: '/css/app.css' }] });
     * // -> '</css/app.css>; as=style; rel=preload,'
     *
     * @private
     */
    var computeH2PreloadPrefix = function(viewConf) {
        if ( !viewConf ) {
            return '';
        }

        var _webroot    = local.options.conf.server.webroot;
        var useWebroot  = ( _webroot !== '/' && _webroot.length > 0 ) ? true : false;
        var sriEnabled  = ( local.options.template && local.options.template.sriEnabled ) ? true : false;
        // #P48 — setResources()' rule, read off the same objects, so each hint
        // names the exact URL its tag will fetch
        var isVersioned = (
            local.options.template
            && local.options.template.assetVersioningEnabled !== false
            && !local.options.isWithoutLayout
            && !self.isCacheless()
        ) ? true : false;
        var links       = '';

        var appendAll = function(as, resArr) {
            if ( !resArr ) {
                return;
            }
            var coll = new Collection(resArr).orderBy({route: 'asc'});
            for (var r = 0, rLen = coll.length; r < rLen; ++r) {
                var obj = coll[r];
                if ( !obj || !obj.url ) {
                    continue;
                }
                var url = ( useWebroot && !obj.url.startsWith(_webroot) )
                    ? _webroot + obj.url.substring(1)
                    : obj.url;
                // #OW3 — an SRI'd asset is never hinted (see getNodeRes)
                if ( sriEnabled && lib.sri.getIntegrityAttributes(url, local.options.conf, _webroot) ) {
                    continue;
                }
                // #P48 — the versioned URL, except for a js external plugin,
                // whose tag stays unversioned (see getNodeRes)
                if ( isVersioned && !( as == 'script' && obj.isExternalPlugin ) ) {
                    url = lib.sri.getVersionedUrl(url, local.options.conf, _webroot);
                }
                links += '<'+ url +'>; as='+ as +'; rel=preload,';
            }
            coll = null;
        };

        appendAll('style', viewConf.stylesheets);
        appendAll('script', viewConf.javascripts);

        return links;
    }

    /**
     * TODO -  SuperController.setMeta()
     * */
    // this.setMeta = function(metaName, metacontent) {
    //
    // }



    /**
     * Tells redirect() whether its target is an absolute URL rather than a
     * route name.
     *
     * #B794 — the first test requires a dot in the host, so an absolute URL on
     * a dot-less host (`http://localhost:3100/…`, a single-label host such as a
     * container service name, a bracketed IPv6 address) failed it, and
     * redirect() treated the URL as a route name and answered 404. The second
     * test accepts any `scheme://host[:port]` followed by a path, a query, a
     * fragment or the end. It is anchored, so a route name or a relative path,
     * neither of which starts with a scheme, is still refused, and every value
     * the first test accepts is still accepted.
     *
     * @inner
     * @param {string} url - redirect target
     * @returns {boolean} `true` for an absolute http, https, ftp or sftp URL
     */
    var isValidURL = function(url){
        // var re = /(http|ftp|https|sftp):\/\/[\w-]+(\.[\w-]+)+([\w.,@?^=%&amp;:\/~+#-]*[\w@?^=%&amp;\/~+#-])?/;
        // was: return (/(http|ftp|https|sftp):\/\/[\w-]+(\.[\w-]+)+([\w.,@?^=%&amp;:\/~+#-]*[\w@?^=%&amp;\/~+#-])?/.test(url)) ? true : false;
        return (
            /(http|ftp|https|sftp):\/\/[\w-]+(\.[\w-]+)+([\w.,@?^=%&amp;:\/~+#-]*[\w@?^=%&amp;\/~+#-])?/.test(url)
            || /^(http|ftp|https|sftp):\/\/(\[[0-9a-fA-F:.]+\]|[\w-]+)(:\d+)?([\/?#]|$)/.test(url)
        ) ? true : false;
    }

    /**
     * Override the route's default template path / extension at action time.
     *
     * Use case: a controller action that resolves the template dynamically
     * (e.g. a catch-all router that picks the template by URL pattern). With
     * Gina's standard 1:1 routing.json → template mapping the rule's
     * `param.file` is sufficient, but dynamic dispatch needs a runtime
     * override that survives until render-time.
     *
     * The render delegates (controller.render-swig.js,
     * controller.render-nunjucks.js) read `localOptions._templateOverride`
     * and join it under the section's template root (`html` in
     * templates.json, `templates/html` by default) — with no namespace
     * prefixing — before falling back to `data.page.view.file`/`.ext`.
     * The resolved path must stay inside that root (#B867): a value that
     * resolves outside it (a `..` segment, a backslash-separated `..`, an
     * absolute path) makes the render answer 500 instead of reading the file,
     * so a request value can be passed here without leaving the root.
     * Setting this after `setOptions()` has already populated
     * `data.page.view.*` is the supported way to redirect rendering from
     * inside an action — that eviction-order is otherwise unreachable from
     * controller code because `local.options` is closure-private.
     *
     * @memberof BaseController
     * @param {string} file - Template path relative to the section's template
     *                        root (no extension; pass `ext` separately). It must
     *                        resolve inside that root.
     * @param {string} [ext] - File extension (with or without leading dot).
     *                         Defaults to whatever `data.page.view.ext` carries.
     * @returns {void}
     * @example
     * // Catch-all action dispatching to a template chosen at runtime:
     * this.catchAll = function (req, res, next) {
     *     var self = this;
     *     self.setTemplate('errors/' + res.statusCode); // → templates/html/errors/404.html
     *     self.render({ message: 'Not found' });
     * };
     */
    this.setTemplate = function (file, ext) {
        if (!local.options) return; // setOptions hasn't run yet — bail safely
        if (!local.options._templateOverride) local.options._templateOverride = {};
        if (typeof file === 'string') {
            local.options._templateOverride.file = file;
        }
        if (typeof ext === 'string' && ext) {
            local.options._templateOverride.ext = (ext.charAt(0) === '.') ? ext : ('.' + ext);
        }
    };

    /**
     * Render the current view without its layout wrapper.
     * Delegates to `self.render()` after setting `local.options.isWithoutLayout = true`.
     *
     * @param {object}  data            - Template data
     * @param {boolean} [displayInspector] - Show the Gina dev inspector when `true`
     * @returns {void}
     */
    this.renderWithoutLayout = function (data, displayInspector) {

        // preventing multiple call of self.renderWithoutLayout() when controller is rendering from another required controller
        if (local.options.renderingStack.length > 1) {
            return false;
        }

        local.options.isWithoutLayout = true;

        self.render(data, displayInspector);
    }


    var getData = function() {
        return refToObj( local.userData )
    }

    /**
     * #TPL3 — runs the bundle's `controllers/setup.js` on the swig engine a render is about to use,
     * when that engine has not yet run this `setup.js` module.
     *
     * The router runs `setup.js` only for a request that reaches a controller action: the route
     * middlewares run first and the reserved hooks run in their `done` callback, and an XHR request
     * past the first one skips it (`isSetupRequired`). A route middleware that answers with
     * `self.render()` never calls `done`, so its template saw no bundle filter, tag or extension until
     * an earlier request had run `setup.js` on the same engine: a 500 `Invalid filter` from boot until
     * a controller request, and on every request for a route set whose middleware renders them all.
     * The engine is per template root and outlives the request (`getDefaultSwigEngine`), so one run
     * per engine is enough for its registrations. The key is the module itself, so a dev re-require
     * (the router evicts `setup.js` when a controller changed) runs the new code once, as the router
     * does; outside dev a recorded run, or a recorded absence of the file, ends the check without a
     * probe (#P39 (G)). The router records its own runs on the same engine, so an action request does
     * not run `setup.js` twice. The receiver is the router's (router.js, #B807): a fresh object
     * inheriting from the export, with the same 15 members. Mirrors the nunjucks delegate's
     * `registerUserFilters`, which runs `setup.js` at render time once per Environment.
     *
     * Not awaited, as on the router path: a `setup.js` that registers after an `await` is not waited
     * for. A throw, or a rejection, is logged and the render goes on (the nunjucks precedent): a
     * template that needs nothing from `setup.js` still renders.
     *
     * Called before the delegate re-registers gina's own filters, so a bundle filter named like one of
     * gina's still loses, as it does on the action path.
     *
     * @inner
     * @private
     * @param {object} engine - The swig engine the render uses (`local._swigEngine`)
     * @param {object} req - The request being answered
     * @param {object} res - Its response
     * @param {function} [next] - Its `next`
     * @returns {void}
     *
     * @example
     * runBundleSetupForRender(local._swigEngine, local.req, local.res, local.next);
     */
    var runBundleSetupForRender = function(engine, req, res, next) {
        if ( !engine || typeof(engine) != 'object' || typeof(engine.setFilter) != 'function' ) {
            return;
        }
        var cacheless = self.isCacheless();
        if ( !cacheless && ( engine._ginaSetupFn || engine._ginaSetupAbsent ) ) {
            return;
        }
        var opts = local.options;
        if ( !opts || !opts.conf || !opts.conf.bundlesPath || !opts.bundle ) {
            return;
        }
        var setupFile = _(opts.conf.bundlesPath +'/'+ opts.bundle +'/controllers/setup.js', true);
        if ( !fs.existsSync(setupFile) ) {
            if ( !cacheless ) {
                engine._ginaSetupAbsent = true;
            }
            return;
        }
        var Setup = null;
        try {
            Setup = require(setupFile);
        } catch (loadErr) {
            console.warn('[ BUNDLE ][ '+ opts.bundle +' ][ Controller ] controllers/setup.js could not be loaded for a render: '+ (loadErr.message || loadErr));
            return;
        }
        if ( typeof(Setup) != 'function' || engine._ginaSetupFn === Setup ) {
            return;
        }
        // recorded before the call, so a render setup.js itself starts does not run it again
        engine._ginaSetupFn = Setup;

        var setupContext = Object.create(Setup);
        setupContext.engine              = engine;
        setupContext.getConfig           = self.getConfig;
        setupContext.checkBundleStatus   = self.checkBundleStatus;
        setupContext.getLocales          = self.getLocales;
        setupContext.getFormsRules       = self.getFormsRules;
        setupContext.throwError          = ( self.serverInstance && self.serverInstance.throwError ) ? self.serverInstance.throwError : self.throwError;
        setupContext.redirect            = self.redirect;
        setupContext.render              = self.render;
        setupContext.renderJSON          = self.renderJSON;
        setupContext.renderWithoutLayout = self.renderWithoutLayout;
        setupContext.isXMLRequest        = self.isXMLRequest;
        setupContext.isWithCredentials   = self.isWithCredentials;
        setupContext.isPopinContext      = self.isPopinContext;
        setupContext.isCacheless         = self.isCacheless;
        setupContext.requireController   = self.requireController;

        try {
            var _setupResult = Setup.apply(setupContext, [req, res, next]);
            if ( _setupResult && typeof(_setupResult.then) == 'function' ) {
                _setupResult.then(null, function onSetupRejected(setupErr) {
                    console.warn('[ BUNDLE ][ '+ opts.bundle +' ][ Controller ] controllers/setup.js rejected during a render: '+ ( (setupErr && setupErr.message) || setupErr ));
                });
            }
        } catch (setupErr) {
            console.warn('[ BUNDLE ][ '+ opts.bundle +' ][ Controller ] controllers/setup.js threw during a render: '+ ( (setupErr && setupErr.message) || setupErr ));
        }
    }



    /**
     * Render HTML templates : Swig is the default template engine
     *
     *  Extend default filters
     *  - length
     *
     * Available filters:
     *  - getWebroot()
     *  - getUrl()
     *
     *  N.B.: Filters can be extended through your `<project>/src/<bundle>/controllers/setup.js`
     *
     *
     * @param {object} userData
     * @param {boolean} [displayInspector]
     * @param {object} [errOptions]
     * @returns {void}
     * */
    this.render = function (userData, displayInspector, errOptions) {
        // #FI — controller action ended, rendering begins
        if (_isDev && local._timeline && local._timeline._actionStart) {
            var _renderStart = Date.now();
            local._timeline.entries.push({
                label: 'controller-action', cat: 'controller',
                startMs: local._timeline._actionStart, endMs: _renderStart,
                durationMs: _renderStart - local._timeline._actionStart,
                detail: (local.options.control || null)
            });
            local._timeline._renderStart = _renderStart;
        }
        // Dispatch to the render delegate matching the bundle's configured
        // template engine. `settings.json > render.engine` defaults to "swig"
        // so existing bundles see zero change; "nunjucks" routes through
        // controller.render-nunjucks.js (MVP — see that file for the list of
        // deferred features relative to render-swig). The render-nunjucks
        // delegate fetches the nunjucks module itself via
        // `lib.nunjucksResolver.get()`, so the `swig` / `SwigFilters` deps
        // passed below are harmless when unused.
        // #SPA1 — content negotiation, resolved BEFORE the delegate is chosen because
        // this is the one place all four HTML delegates converge and where `local.req`
        // (routing + gina headers) and `local.res` are both live. Two independent effects:
        //
        //   (a) a NEGOTIABLE route ALWAYS advertises `Vary: X-Gina-Navigate` — a cache
        //       must be told the response varies whether or not THIS request asked for a
        //       fragment. Set via res.setHeader so it reaches both engines: every HTTP/2
        //       send site folds res.getHeaders() into stream.respond(). `completeHeaders`
        //       is NOT usable for this — it runs at server.js:6452, before the params
        //       block builds req.routing, so the flag would not exist yet (measured).
        //
        //   (b) `X-Gina-Navigate: fragment` reuses the PROVEN layoutless path by setting
        //       isWithoutLayout, rather than adding a fifth delegate. A custom-error
        //       render is unaffected by construction: those delegates read `errOptions`,
        //       not `local.options`.
        //
        // Wrapped so an absent/undeclared flag leaves the default path byte-identical,
        // and so any unexpected value simply falls through to the full page.
        try {
            if ( local.req && local.req.routing && local.req.routing.negotiate === true ) {
                var _navRes = local.res;
                if ( _navRes && typeof(_navRes.setHeader) == 'function' && !_navRes.headersSent ) {
                    var _existingVary = ( typeof(_navRes.getHeader) == 'function' ) ? _navRes.getHeader('vary') : null;
                    if ( !_existingVary ) {
                        _navRes.setHeader('vary', 'X-Gina-Navigate');
                    } else if ( !/x-gina-navigate/i.test( String(_existingVary) ) ) {
                        // Vary is a LIST header — append, never clobber a sibling value
                        // (the CORS paths set `vary: Origin`).
                        _navRes.setHeader('vary', String(_existingVary) + ', X-Gina-Navigate');
                    }
                }
                if ( local.req.ginaHeaders && local.req.ginaHeaders.navigate === 'fragment' ) {
                    local.options.isWithoutLayout = true;
                }
            }
        } catch (negotiationErr) {
            // Negotiation is an enhancement — it must never break a render.
            console.warn('[#SPA1] content negotiation skipped: '+ (negotiationErr.message || negotiationErr));
        }

        var _engine = 'swig';
        try {
            var _settings = local.options
                && local.options.conf
                && local.options.conf.content
                && local.options.conf.content.settings;
            if (_settings && _settings.render && _settings.render.engine) {
                _engine = _settings.render.engine;
            }
        } catch (e) { /* fall back to default 'swig' */ }

        // #M11 — extension-keyed engine dispatch. An explicit template
        // extension is an unambiguous engine signal, so a single bundle can
        // mix engines per section (templates.json `ext`) or per
        // `self.setTemplate(file, ext)` call: `.njk` renders through
        // nunjucks, `.swig` through swig. The precedence mirrors the
        // delegates' own resolution (setTemplate override ext first, then
        // the rule's template ext) so the dispatch can never disagree with
        // the file the delegate resolves; the ambiguous `.html` default —
        // and any other extension — keeps following `render.engine` above,
        // which leaves every existing bundle byte-unchanged.
        // initNunjucksEngine scans templates.json for `.njk` sections so a
        // mixed bundle still fails fast at startup when the project lacks
        // nunjucks; a pure-runtime `.njk` switch (setTemplate on a bundle
        // with no `.njk` config at all) surfaces the resolver's explicit
        // "get() called before load()" error instead.
        try {
            var _effExt = null;
            if ( local.options && local.options._templateOverride && local.options._templateOverride.ext ) {
                _effExt = local.options._templateOverride.ext;
            } else if ( local.options && local.options.template && local.options.template.ext ) {
                _effExt = local.options.template.ext;
            }
            if (_effExt) {
                _effExt = String(_effExt).toLowerCase();
                if ( !/^\./.test(_effExt) ) {
                    _effExt = '.' + _effExt;
                }
                if (_effExt === '.njk') {
                    _engine = 'nunjucks';
                } else if (_effExt === '.swig') {
                    _engine = 'swig';
                }
            }
        } catch (e) { /* keep the settings-level engine */ }

        var _delegate;
        if (_engine === 'nunjucks') {
            // #TPL1 — a nunjucks bundle with a configured async loader renders
            // through a per-request Environment in controller.render-nunjucks-async.js;
            // every other nunjucks bundle keeps the cached-Environment filesystem
            // path. The dispatch key is the same expression initNunjucksEngine
            // stashed under (conf.content.templates._common.html).
            var _njAsync = false;
            try {
                var _njRoot = local.options && local.options.conf && local.options.conf.content
                    && local.options.conf.content.templates && local.options.conf.content.templates._common
                    && local.options.conf.content.templates._common.html;
                _njAsync = !!(
                    _njRoot && process.gina._nunjucksLoaders && process.gina._nunjucksLoaders[_njRoot]
                    && process.gina._nunjucksLoaders[_njRoot].loader
                    && process.gina._nunjucksLoaders[_njRoot].loader.async === true
                );
            } catch (e) { /* fall back to the cached-env render-nunjucks path */ }
            _delegate = _njAsync ? '/controller.render-nunjucks-async' : '/controller.render-nunjucks';
        } else {
            // #TPL1 — a swig bundle with a configured async loader renders through
            // the isolated per-bundle engine in controller.render-swig-async.js;
            // every other swig bundle keeps the byte-identical filesystem path.
            // The dispatch key is the same expression initSwigEngine stashed under
            // (conf.content.templates._common.html).
            var _swigAsync = false;
            try {
                var _troot = local.options && local.options.conf && local.options.conf.content
                    && local.options.conf.content.templates && local.options.conf.content.templates._common
                    && local.options.conf.content.templates._common.html;
                _swigAsync = !!(
                    _troot && process.gina._swigLoaders && process.gina._swigLoaders[_troot]
                    && process.gina._swigLoaders[_troot].loader
                    && process.gina._swigLoaders[_troot].loader.async === true
                );
            } catch (e) { /* fall back to the filesystem render-swig path */ }
            _delegate = _swigAsync ? '/controller.render-swig-async' : '/controller.render-swig';
        }

        if  (this.isCacheless() ) {
            delete require.cache[require.resolve( _(__dirname + '/controller.render-v1', true))];
            delete require.cache[require.resolve( _(__dirname + '/controller.render-swig', true))];
            try {
                delete require.cache[require.resolve( _(__dirname + '/controller.render-nunjucks', true))];
            } catch (e) { /* nunjucks delegate may not exist on older framework dirs */ }
            try {
                delete require.cache[require.resolve( _(__dirname + '/controller.render-swig-async', true))];
            } catch (e) { /* async delegate may not exist on older framework dirs */ }
            try {
                delete require.cache[require.resolve( _(__dirname + '/controller.render-nunjucks-async', true))];
            } catch (e) { /* async delegate may not exist on older framework dirs */ }
        }

        // #B496 — populate the CSS/JS preload prefix for the Early Hints block below.
        //
        // Placement is load-bearing and bounded on both sides. It must run after the
        // #SPA1 negotiation block, because that is what resolves isWithoutLayout for a
        // fragment request and every delegate filters its asset list to common-only
        // under that flag — computing earlier would hint the full list on fragments and
        // disagree with the 200 header. It must run before the dispatch below, which is
        // what keeps the hint engine-agnostic and ahead of getAssets() and compilation.
        // Within that window it sits here, at the far end rather than up against #SPA1,
        // for a test-mechanical reason worth knowing before you move it: the negotiation
        // block owns a 4000-character negative-invariant window (spa-content-negotiation
        // .test.js § 04 asserts nothing inside it reads isXMLRequest) and the gate below
        // legitimately does. Nothing between #SPA1 and here writes isWithoutLayout, the
        // template config or errOptions — measured — so the state read here is the same
        // state #SPA1 left.
        //
        // The delegates resolve their own view config as `errOptions || local.options`
        // (all five of them), so this mirrors that rather than reading local.options
        // directly — otherwise a custom-error render would hint the failing route's
        // assets instead of the error page's.
        //
        // `_ehPopulated` is a PER-CALL local, deliberately not request state: a nested
        // render (a required controller) re-enters render() while the OUTER delegate's
        // getNodeRes() may have already accumulated into the same h2Links, and a
        // request-scoped flag would let the restore below wipe it.
        var _ehPopulated = false;
        try {
            if (
                hasViews()
                && !self.isXMLRequest()
                && !self.isCacheless()
                && /http\/2/.test(local.options.conf.server.protocol)
                && local.options.template
                && local.options.template.h2Links === ''
            ) {
                var _ehOptions  = (errOptions) ? errOptions : local.options;
                var _ehViewConf = _ehOptions.template;
                if ( _ehOptions.isWithoutLayout && _ehViewConf ) {
                    _ehViewConf = JSON.clone(_ehViewConf);
                    if ( Collection && Array.isArray(_ehViewConf.javascripts) ) {
                        _ehViewConf.javascripts = new Collection(_ehViewConf.javascripts)
                            .find({ isCommon: false }, { isCommon: true, name: 'gina' });
                    }
                    if ( Collection && Array.isArray(_ehViewConf.stylesheets) ) {
                        _ehViewConf.stylesheets = new Collection(_ehViewConf.stylesheets)
                            .find({ isCommon: false }, { isCommon: true, name: 'gina' });
                    }
                }
                local.options.template.h2Links = computeH2PreloadPrefix(_ehViewConf);
                _ehPopulated = true;
            }
        } catch (earlyHintsErr) {
            // A preload hint is an enhancement — it must never break a render.
            console.warn('[#B496] early-hints preload skipped: '+ (earlyHintsErr.message || earlyHintsErr));
        }

        // #EH1 — auto-send 103 Early Hints from the accumulated h2Links (CSS/JS preloads).
        // Populated immediately above since #B496; before that it read the router's
        // '' seed here and the hint never fired. Sending before the delegate compiles
        // the template gives the browser the CSS/JS hints during the largest available
        // latency window. The Link header on the final 200 is unaffected — the delegate
        // rebuilds it from a clean h2Links (restored below) exactly as before.
        var _h2Links = local.options && local.options.template && local.options.template.h2Links;
        if (_h2Links) {
            // trim trailing comma inserted by computeH2PreloadPrefix()
            var _hints = /,$/.test(_h2Links) ? _h2Links.slice(0, -1) : _h2Links;
            // #B765 — templates.json's switch and size cap; duplicates dropped (#B767)
            _hints = preloadHints.shapeLinks(_hints, (errOptions) ? errOptions.template : local.options.template);
            if (_hints) self.setEarlyHints(_hints);
        }
        // #B496 — restore the router's seed so the delegate's getNodeRes() accumulates
        // the 200's prefix from clean, byte-identically to before this block existed.
        // Guarded on the per-call flag: only the call that populated may restore.
        if ( _ehPopulated ) {
            local.options.template.h2Links = '';
        }

        // #TPL3 — a swig render runs the bundle's setup.js on its engine when that engine has not yet
        // run it: a route middleware's render, or an XHR one, gets the bundle's filters as an action's does
        if ( _engine !== 'nunjucks' ) {
            runBundleSetupForRender(local._swigEngine, local.req, local.res, local.next);
        }

        // #B932 — hand the delegate the swig module the resolver holds now (see setOptions).
        swig = lib.swigResolver.get();

        return require( _(__dirname + _delegate, true) )(userData, displayInspector, errOptions, {
            self        : self,
            local       : local,
            getData     : getData,
            hasViews    : hasViews,
            setResources: setResources,
            swig        : (local._swigEngine || swig),
            // #B808 — the swig MODULE, for the async delegate: it builds an engine of its
            // own with `new swigMod.Swig({ loader })`, and `swig` above has been the bundle's
            // engine INSTANCE since #B514 (0.6.30), which has no `.Swig` — every render of a
            // bundle with an async loader threw `swigMod.Swig is not a constructor` (500).
            swigModule  : swig,
            SwigFilters : SwigFilters,
            headersSent : headersSent
        }); //(userData, displayInspector, errOptions)
    }



    /**
     * Returns `true` when the current request was made via `XMLHttpRequest`.
     *
     * @returns {boolean}
     */
    this.isXMLRequest = function() {
        return local.options.isXMLRequest;
    }

    /**
     * Returns `true` when the request was made with credentials (cookies / auth headers).
     *
     * @returns {boolean}
     */
    this.isWithCredentials = function() {
        return ( /true/.test(local.options.withCredentials) ) ? true : false;
    }

    /**
     * Returns `true` when the request originated from inside a Gina popin
     * (detected via `x-gina-popin-id` or `x-gina-popin-name` request headers).
     *
     * @returns {boolean}
     */
    this.isPopinContext = function() {
        // #B35 — released-response guard (see getSession, #B31/#B33): a terminal exit
        // (e.g. redirect-then-continue) nulls local.req; reading local.req.headers here
        // would crash the bundle (uncaughtException → SIGTERM). A released request is
        // not a popin context.
        if ( local.req == null ) {
            return false;
        }
        return (
            typeof(local.req.headers['x-gina-popin-id']) != 'undefined'
            || typeof(local.req.headers['x-gina-popin-name']) != 'undefined'
        ) ? true : false;
    }



    /**
     * Serialise `jsonObj` and send it as a JSON response.
     * Delegates to `controller.render-json.js` (cache-busted in dev mode).
     *
     * @param {object|string} jsonObj - Data to serialise; parsed if passed as a string
     * @returns {void}
     */
    this.renderJSON = function(jsonObj) {
        // #FI — controller action ended, rendering begins
        if (_isDev && local._timeline && local._timeline._actionStart) {
            var _renderStart = Date.now();
            local._timeline.entries.push({
                label: 'controller-action', cat: 'controller',
                startMs: local._timeline._actionStart, endMs: _renderStart,
                durationMs: _renderStart - local._timeline._actionStart,
                detail: (local.options.control || null)
            });
            local._timeline._renderStart = _renderStart;
        }
        if  (this.isCacheless() ) {
            delete require.cache[require.resolve( _(__dirname + '/controller.render-json', true))];
        }

        return require( _(__dirname + '/controller.render-json', true) )(jsonObj, {
            self        : self,
            local       : local,
            headersSent : headersSent
        });
    }


    /**
     * Stream an AsyncIterable as a chunked HTTP response without buffering.
     * Required for LLM token streaming and SSE endpoints.
     *
     * Content-type determines framing:
     *   - `text/event-stream` (default) — SSE: each yielded chunk becomes `data: {chunk}\n\n`
     *   - any other type               — raw chunks written in sequence
     *
     * HTTP/2: stream.respond() + stream.write() + stream.end()
     * HTTP/1.1: response.write() with automatic chunked transfer-encoding
     *
     * The iterable should yield strings or Buffers. Objects are coerced via String().
     * Buffers pass through byte-exact on non-SSE content-types (SSE decodes them as
     * UTF-8 text). HEAD requests answer headers-only — the iterable is never consumed.
     * Upstream response headers (CORS, Content-Range, etc.) are preserved in the initial
     * headers frame, and the delegate's own defaults yield to pre-set values.
     *
     * @param {AsyncIterable} asyncIterable - Source of chunks; typically an AI SDK stream
     * @param {string}        [contentType] - Response Content-Type (default: text/event-stream)
     * @returns {void}
     *
     * @example
     * Controller.prototype.chat = async function(req, res, next) {
     *     var self = this;
     *     var ai   = getModel('claude');
     *     async function* tokens() {
     *         var s = ai.client.messages.stream({ model: ai.model, max_tokens: 1024,
     *             messages: [{ role: 'user', content: req.post.message }] });
     *         for await (var ev of s)
     *             if (ev.type === 'content_block_delta') yield ev.delta.text;
     *     }
     *     self.renderStream(tokens());
     * };
     */
    this.renderStream = function(asyncIterable, contentType) {
        // #FI — controller action ended, streaming begins
        if (_isDev && local._timeline && local._timeline._actionStart) {
            var _streamRenderStart = Date.now();
            local._timeline.entries.push({
                label: 'controller-action', cat: 'controller',
                startMs: local._timeline._actionStart, endMs: _streamRenderStart,
                durationMs: _streamRenderStart - local._timeline._actionStart,
                detail: (local.options.control || null)
            });
            local._timeline._renderStart = _streamRenderStart;
        }

        if (this.isCacheless()) {
            delete require.cache[require.resolve( _(__dirname + '/controller.render-stream', true))];
        }

        return require( _(__dirname + '/controller.render-stream', true) )(asyncIterable, contentType, {
            self        : self,
            local       : local,
            headersSent : headersSent
        });
    }


    /**
     * Send a pre-serialised XML document (#FIN2).
     *
     * The outbound counterpart to #FIN1's verbatim inbound handling: gina does
     * not build XML any more than it parses it. Serialise with the library of
     * your choice and hand over a string — the delegate owns the wire concerns
     * (content-type, charset, HEAD suppression, the HTTP/2 vs HTTP/1.1 split).
     *
     * The status code comes from `response.statusCode`, not from the payload:
     * an XML string has no envelope for `renderJSON`'s `{ status }` convention,
     * so set it upstream or answer errors with `self.throwError()`.
     *
     * Delegates to `controller.render-xml.js` (cache-busted in dev mode).
     *
     * @param {string} xmlContent    - The serialised document. Coerced via `toString()`
     *                                 when not a string; null/undefined sends an empty body.
     * @param {string} [contentType] - Response Content-Type. Default `application/xml`
     *                                 (RFC 7303 §4.1 recommends it over `text/xml`).
     *                                 Pass the suffix family explicitly when needed:
     *                                 `application/soap+xml`, `application/atom+xml`, …
     * @returns {void}
     *
     * @example
     * // routing.json: { "url": "/iso20022/pain001", "method": "POST", ... }
     * Controller.prototype.acknowledge = function(req, res, next) {
     *     var self = this;
     *     var ack  = myXmlBuilder.build({ msgId: req.body });
     *     self.renderXML(ack);
     * };
     *
     * @example
     * // An Atom feed, with the content type the format expects
     * Controller.prototype.feed = function(req, res, next) {
     *     this.renderXML(myFeedBuilder.toXml(), 'application/atom+xml');
     * };
     */
    this.renderXML = function(xmlContent, contentType) {
        // #FI — controller action ended, rendering begins
        if (_isDev && local._timeline && local._timeline._actionStart) {
            var _xmlRenderStart = Date.now();
            local._timeline.entries.push({
                label: 'controller-action', cat: 'controller',
                startMs: local._timeline._actionStart, endMs: _xmlRenderStart,
                durationMs: _xmlRenderStart - local._timeline._actionStart,
                detail: (local.options.control || null)
            });
            local._timeline._renderStart = _xmlRenderStart;
        }

        if ( this.isCacheless() ) {
            delete require.cache[require.resolve( _(__dirname + '/controller.render-xml', true))];
        }

        return require( _(__dirname + '/controller.render-xml', true) )(xmlContent, contentType, {
            self        : self,
            local       : local,
            headersSent : headersSent
        });
    }


    /**
     * Send a plain-text response.
     * Coerces `content` to string if necessary and sets `content-type: text/plain`.
     *
     * @param {string|*} content - Response body; coerced via `.toString()` if not a string
     * @returns {void}
     */
    this.renderTEXT = function(content) {

        // preventing multiple call of self.renderTEXT() when controller is rendering from another required controller
        if (local.options.renderingStack.length > 1) {
            return false
        }
        if ( self.isProcessingError ) {
           return;
        }

        var request     = local.req;
        var response    = local.res;
        var next        = local.next || null;
        // var stream      = null;
        // if ( /http\/2/.test(local.options.conf.server.protocol) ) {
        //     stream = response.stream;
        // }

        // Added on 2023-06-12
        if ( headersSent(response) ) {
            local.req = null;
            local.res = null;
            local.next = null;
            return;
        }

        if ( typeof(content) != "string" ) {
            content = content.toString();
        }

        // if (typeof(options) != "undefined" && typeof(options.charset) !="undefined") {
        //     response.setHeader("charset", options.charset);
        // }
        if ( !response.getHeaders()['content-type'] ) {
            response.setHeader('content-type', 'text/plain' + '; charset='+ local.options.conf.encoding);
        }

        if ( !headersSent() ) {
            console.info(request.method +' ['+response.statusCode +'] '+ request.url);
            response.end(content);
            try {
                response.headersSent = true
            } catch(err) {
                // Ignoring warning
                //console.warn(err);
            }

            local.req = null;
            local.res = null;
            local.next = null;
        }
    }



    /**
     * Emit an RFC 9218 `Priority` RESPONSE header (#H12).
     *
     * An origin uses the response header to state its own view of how the
     * response should be prioritized (RFC 9218 §5); an intermediary that
     * honours it merges it with the client's request header (§8). An explicit
     * `urgency` is always emitted — including `3` — because only an explicit
     * member overrides the client's value; `incremental` is emitted as `i` when
     * true. Browsers do not act on a response `Priority`, and the framework
     * cannot reorder its own writes (no Node API for it): this is signalling
     * for the path between origin and client, never a scheduling promise.
     *
     * Silently no-ops when there is nothing to say, when the response has been
     * released (#B31) or when headers were already sent. Returns `self` for
     * chaining.
     *
     * @param   {{urgency?: number, incremental?: boolean}} spec
     * @returns {object} self
     *
     * @example
     *   this.export = function(req, res, next) {
     *       // a long background export may yield to the page's other fetches
     *       self.setPriority({ urgency: 6, incremental: true });
     *       self.renderStream(source);
     *   };
     */
    this.setPriority = function(spec) {
        var _value = lib.priority.serialize(spec);
        if ( !_value ) return self;

        var _res = local.res;
        if ( !_res || typeof(_res.setHeader) != 'function' ) return self;
        if ( headersSent(_res) ) return self;

        try {
            _res.setHeader('priority', _value);
        } catch(e) {
            // best-effort — a header that cannot be set must never affect the response
        }
        return self;
    };


    /**
     * Send a 103 Early Hints informational response (#EH1).
     *
     * Call this at the start of a controller action, before the terminal
     * method (render, renderJSON, etc.), to hint the client about resources
     * it will need so the browser can start preloading while the server is
     * still preparing the final response.
     *
     *   HTTP/2  — `stream.additionalHeaders({ ':status': 103, link: '...' })`
     *   HTTP/1.1 — only when `settings.json > server.earlyHintsOverHTTP1` is
     *              `true` (#B771): `res.writeEarlyHints({ link: [...] })`, one
     *              array element per entry (#B770), cut at the page's
     *              `preloadHintsMaxSize` (templates.json, #B765)
     *
     * Why HTTP/1.1 is off by default: browsers act on a 103 only over HTTP/2
     * and HTTP/3, so over HTTP/1.1 it reaches a reverse proxy, and nginx before
     * 1.29 takes an upstream 103 for the final response, which breaks every
     * page behind it. Turn it on behind a proxy that handles 103 (nginx 1.29 or
     * later with `early_hints`, Apache).
     *
     * Silently no-ops when:
     *   - `links` is falsy or an empty array / string
     *   - headers have already been sent (guards against double-call)
     *   - the request is HTTP/1.1 and `server.earlyHintsOverHTTP1` is not `true`
     *   - the runtime does not support `writeEarlyHints` (Node < 18.11)
     *   - any internal error occurs (103 is best-effort, never fatal), including
     *     node refusing an HTTP/1.1 entry it does not take as a link value (a
     *     parameter value holding a space, such as an `imagesrcset`)
     *
     * Returns `self` for optional chaining.
     *
     * @param {string|string[]} links
     *   Link header value(s), e.g.:
     *     '<https://cdn.example.com/app.css>; rel=preload; as=style'
     *     or an array of such strings (joined with ', ' into one header).
     * @returns {object} self
     *
     * @example
     * self.setEarlyHints([
     *     '</css/app.css>; rel=preload; as=style',
     *     '</js/app.js>; rel=preload; as=script'
     * ]);
     */
    this.setEarlyHints = function(links) {
        if (!links) return self;

        var _res  = local.res;
        var _link;

        if (Array.isArray(links)) {
            _link = links.filter(Boolean).join(', ');
        } else {
            _link = String(links).trim();
        }

        if (!_link) return self;
        if (headersSent(_res)) return self;

        try {
            // HTTP/2 — stream.additionalHeaders() sends a HEADERS frame with :status 103
            if (_res.stream && !_res.stream.headersSent) {
                _res.stream.additionalHeaders({ ':status': 103, 'link': _link });
            } else if (
                typeof _res.writeEarlyHints === 'function'
                // #B771 — over HTTP/1.1 only when the bundle asks for it (see above)
                && local.options.conf.server.earlyHintsOverHTTP1 === true
            ) {
                // HTTP/1.1 — available since Node.js 18.11.0. #B770: node checks a
                // string as ONE link value, and a ', '-joined list failed that check,
                // so nothing was sent; an array is checked entry by entry
                var _entries = preloadHints.toEarlyHintsList(links, local.options.template);
                if (_entries.length > 0) {
                    _res.writeEarlyHints({ 'link': _entries });
                }
            }
            // else: no 103 — HTTP/1.1 without the setting, or Node.js older than 18.11
        } catch(e) {
            // 103 is best-effort — never let a hint failure affect the main response
        }

        return self;
    };


    /**
     * #H10 — Register HTTP/2 response trailers (trailing headers) to be emitted
     * after the response body.
     *
     * Opt-in and best-effort: calling this only RECORDS the trailer fields; the
     * active render delegate (renderJSON / renderStream / renderXML / swig /
     * nunjucks, from disk or a memory loader) then sets `waitForTrailers: true`
     * on `stream.respond()` and hands each field to the HTTP/2 compatibility
     * response (`response.addTrailers()`), whose own `wantTrailers` listener
     * sends them after the final DATA frame. The delegate's own `wantTrailers`
     * listener on the raw stream stays as the fallback for a stream with no
     * compatibility response (#B1080: through 0.7.8 it was the only path, and it
     * ran after the compatibility layer had already sent its own empty trailer
     * list, so no field arrived). When no trailers are registered the response
     * path is byte-for-byte unchanged, so existing bundles are unaffected.
     *
     * Trailers here are an HTTP/2-only mechanism. On HTTP/1.1 the call is a
     * silent no-op (the chunked-trailer path is out of scope). HEAD responses,
     * a 204 (its stream ends with its headers) and already-destroyed streams
     * never emit trailers, and neither does an answer `throwError()` gives (a
     * custom error page, a JSON error body): it drops the recorded fields.
     *
     * Pseudo-header keys (those beginning with `:`) are stripped — HTTP/2
     * forbids pseudo-headers in a trailing HEADERS frame. So is every field the
     * HTTP/2 layer could not send: it sends them all in one call after the body,
     * and one such field would make that call throw (#B1080) — a name that is
     * not an HTTP token, a connection-specific name (`connection`, `upgrade`,
     * `http2-settings`, `keep-alive`, `proxy-connection`, `transfer-encoding`,
     * and `te` unless its value is `trailers`), a value that is neither a
     * string nor a number, and a string value holding a character other than a
     * tab, U+0020 to U+007E and U+0080 to U+00FF (a CR, a LF, a NUL or another
     * control character, DEL, or a character above U+00FF). Names are stored
     * trimmed and lower-case, as HTTP/2 sends them; the other fields are sent.
     *
     * Typical use is gRPC-style streaming (a final `grpc-status` / `grpc-message`)
     * or a content-integrity `Digest` emitted after a chunked body.
     *
     * @param {object} fields  Map of trailer header names to string values.
     * @returns {object} self — for optional chaining.
     *
     * @example
     * // In a controller action streaming a gRPC-style response:
     * self.sendTrailers({ 'grpc-status': '0', 'grpc-message': 'OK' });
     * self.renderStream(myAsyncIterable, 'application/grpc+proto');
     */
    this.sendTrailers = function(fields) {
        if (!fields || typeof(fields) !== 'object') return self;
        // Strip HTTP/2 pseudo-headers (`:`-prefixed) — forbidden in a trailing
        // HEADERS frame and would throw at sendTrailers() time.
        var _clean = {};
        var _has   = false;
        for (var k in fields) {
            if (!Object.prototype.hasOwnProperty.call(fields, k)) continue;
            if (k.charAt(0) === ':') continue;
            // #B1080 — the HTTP/2 layer sends every recorded field in ONE call after the body, and a field it cannot send makes that call throw outside the delegates' try/catch (the stream never ends, or the bundle stops): keep only a field it can send — an HTTP token name (RFC 9110) that is not connection-specific (RFC 9113 §8.2.2), with a number value or a string value made only of a tab, U+0020 to U+007E and U+0080 to U+00FF (Node's header-value rule; the HTTP/2 layer cannot send another value as given) — under the name it sends (trimmed, lower-case)
            var _name  = k.trim().toLowerCase();
            var _value = fields[k];
            if ( !/^[\^_`a-z\-0-9!#$%&'*+.|~]+$/.test(_name) ) continue;
            if ( /^(connection|upgrade|http2-settings|keep-alive|proxy-connection|transfer-encoding)$/.test(_name) || _name === 'te' && _value !== 'trailers' ) continue;
            if ( typeof(_value) !== 'string' && typeof(_value) !== 'number' ) continue;
            if ( typeof(_value) === 'string' && /[^\t\x20-\x7e\x80-\xff]/.test(_value) ) continue;
            _clean[_name] = _value;
            _has = true;
        }
        // Arm the trailer path only when at least one valid field remains.
        local._trailers = _has ? _clean : null;
        return self;
    };


    /**
     * #AI6 — Start an async job. Runs `fn` out-of-band on the framework's
     * concurrency-limited job worker and returns a job id immediately, so the
     * action can respond before the slow work (e.g. a 1-30s model `.infer()`)
     * finishes. Thin pass-through to `lib.job.create`.
     *
     * Unlike `sendTrailers` / `setEarlyHints`, this stashes NOTHING on the
     * per-request `local` closure: the job outlives the request, so there is no
     * in-request reader. The deferred function runs AFTER this request has
     * completed, so it MUST NOT close over `req` / `res` (the controller nulls
     * `local.req` / `local.res` at response exit) — capture plain values.
     *
     * @param {function(): (Promise<*>|*)} fn - Deferred work. May be `async`, return a Promise, or return a value synchronously.
     * @param {Object} [opts]                 - Forwarded to `lib.job.create` (e.g. `meta`, `callbackUrl`, `maxAttempts`).
     * @returns {string}                      - The job id; return it to the client to poll `/_gina/jobs/:id`.
     *
     * @example
     *   this.summarise = function(req, res, next) {
     *       var prompt = req.post.text;
     *       var jobId  = self.startJob(function() {
     *           return getModel('myModel').infer([{ role: 'user', content: prompt }]);
     *       });
     *       self.renderJSON({ jobId: jobId });
     *   };
     */
    this.startJob = function(fn, opts) {
        return lib.job.create(fn, opts);
    };


    /**
     * #AI6 — Read a job's full record by id (state, result, error, timestamps).
     * Thin pass-through to `lib.job.get`. Use this from your OWN authenticated
     * route to return a completed job's `result` — the built-in
     * `/_gina/jobs/:id` endpoint is state-only and never exposes `result`.
     *
     * @param {string} id                    - The job id returned by {@link startJob}.
     * @param {function(?Error, ?Object)} cb - Node-style callback `cb(err, record|null)`.
     * @returns {void}
     *
     * @example
     *   this.jobResult = function(req, res, next) {
     *       self.jobStatus(req.params.id, function(err, job) {
     *           if (err || !job)               return self.throwError(404, 'unknown job');
     *           if (job.state !== 'completed') return self.renderJSON({ state: job.state });
     *           return self.renderJSON({ state: job.state, result: job.result });
     *       });
     *   };
     */
    this.jobStatus = function(id, cb) {
        lib.job.get(id, cb);
    };


    /**
     * #AI6 — Start an async job that runs a model inference out-of-band and
     * return its job id immediately. Convenience wrapper composing the AI
     * connector (`getModel(connector).infer(...)`) through `self.startJob`,
     * since the 1-30s `.infer()` latency is the motivating case for #AI6.
     *
     * The job `result` is the trimmed inference `{ content, model, usage }` —
     * the raw provider response is dropped to keep the record lean and
     * serialisable for a connector-backed store. Poll `/_gina/jobs/:id` for
     * state; read the result from your own authenticated route via
     * `self.jobStatus`.
     *
     * `messages` / `options` are captured as plain values, and the connector
     * is resolved lazily inside the worker via the global `getModel` — so the
     * deferred function never touches `req` / `res` (safe after response exit).
     *
     * @param {Array<{role:string, content:string}>} messages - Chat messages for the model.
     * @param {Object} [options]            - Inference options forwarded to `.infer()` (`model`, `maxTokens`, `temperature`, `system`).
     * @param {string} [options.connector]  - Name of the AI connector (the key from connectors.json) passed to `getModel`. Required to resolve a model.
     * @param {Object} [jobOpts]            - Forwarded to `lib.job.create` (`meta`, `callbackUrl`, `maxAttempts`).
     * @returns {string}                    - The job id; return it to the client to poll `/_gina/jobs/:id`.
     *
     * @example
     *   this.summarise = function(req, res, next) {
     *       var jobId = self.inferAsync(
     *           [{ role: 'user', content: req.post.text }],
     *           { connector: 'myModel', maxTokens: 500 }
     *       );
     *       self.renderJSON({ jobId: jobId });
     *   };
     */
    this.inferAsync = function(messages, options, jobOpts) {
        options = options || {};
        var _connector = options.connector;
        return self.startJob(function() {
            return getModel(_connector).infer(messages, options).then(function(_r) {
                return { content: _r.content, model: _r.model, usage: _r.usage };
            });
        }, jobOpts);
    };

    /**
     * #EVTBUS — Emit an observable application event into the Inspector's Event
     * tab. Thin pass-through to `lib.inspectorEvents.emit`: under the dev /
     * instrumentation-window gate it emits a live `inspector#event` frame over
     * `/_gina/agent`, and — when called inside a request's async context — also
     * pushes a `{type:'event',id,name,t}` entry into the per-request buffer (→
     * end-of-request `user.events` snapshot). Called outside a request (a detached
     * timer / background job) it still emits the live frame; only the snapshot is
     * skipped. A cheap no-op only when the gate is closed or `name` is invalid.
     *
     * The event NAME always rides the wire; the `metadata` object's VALUES ride
     * only when `settings.inspector.events.captureArgs` is on (default false) —
     * the gate + opt-in + authenticated channel are the protection, not redaction.
     *
     * @param {string} name       - Dotted event name, e.g. `'order.created'`.
     * @param {Object} [metadata] - Optional metadata; values gated by captureArgs.
     * @returns {boolean} true if the live frame was emitted (gate open + valid name);
     *                    false only when gated out or the name is invalid.
     *
     * @example
     *   this.checkout = function(req, res, next) {
     *       // ... create the order ...
     *       self.emitEvent('order.created', { orderId: order.id });
     *       self.renderJSON({ ok: true });
     *   };
     */
    this.emitEvent = function(name, metadata) {
        return lib.inspectorEvents.emit(name, metadata);
    };


    /**
     * Render/output-cache handle for controller (and model) code — the firing half of
     * the per-route `cache.invalidateOnEvents` contract.
     *
     * A route declares WHICH events evict it:
     * ```json
     * "invoice-get": {
     *     "url": "/invoice/:id",
     *     "cache": { "type": "memory", "ttl": 3600, "invalidateOnEvents": ["invoice#saved"] }
     * }
     * ```
     * …and this fires them. Every entry registered to the event is evicted immediately,
     * whatever its remaining TTL; for an `fs`-cached entry the body + its `.meta`
     * sidecar are removed from disk too.
     *
     * Scope is the CALLING PROCESS's cache. The `memory` store lives in the bundle's own
     * heap, so a cross-bundle invalidation (bundle A's write must evict bundle B's cached
     * pages) needs the external trigger instead — `POST /_gina/cache/clear?event=<name>`
     * or `gina cache:clear --event=<name>`.
     *
     * Deliberately NARROW: it exposes invalidation only. The underlying store is a
     * process-wide singleton whose `from()` re-points the shared Map — handing bundle
     * code the raw cache would let one route silently re-point every other route's store.
     *
     * @namespace SuperController#cache
     *
     * @example <caption>Evict on a domain write</caption>
     *   this.save = function(req, res, next) {
     *       invoice.onComplete(function(err) {
     *           if (err) { return self.throwError(err); }
     *           self.cache.invalidateByEvent('invoice#saved'); // => 3 (entries evicted)
     *           self.renderJSON({ ok: true });
     *       });
     *       invoice.save();
     *   };
     */
    this.cache = {
        /**
         * Evict every cached entry registered to `event`.
         *
         * @memberof SuperController#cache
         * @param {string} event - Event name, exactly as spelled in the route's
         *                         `cache.invalidateOnEvents` array.
         * @returns {number} entries evicted (0 when nothing is registered to `event`,
         *                   or when the server's store is not reachable).
         */
        invalidateByEvent: function(event) {
            if ( !self.serverInstance || !self.serverInstance._cached ) {
                return 0;
            }
            // from() + the call in ONE tick: from() re-points the process-wide backing
            // Map, so nothing may run between adopting the store and reading it.
            return new lib.RenderCache()
                .from(self.serverInstance._cached)
                .invalidateByEvent(event);
        },

        /**
         * Flush the output cache — the `static:` (HTML) and `data:` (JSON) namespaces
         * only; compiled templates and HTTP/2 sessions share the Map and are never
         * touched.
         *
         * @memberof SuperController#cache
         * @param {string} [bundle] - Restrict to one bundle; omit to flush every bundle
         *                            in this process.
         * @returns {number} entries removed.
         */
        clear: function(bundle) {
            if ( !self.serverInstance || !self.serverInstance._cached ) {
                return 0;
            }
            return new lib.RenderCache()
                .from(self.serverInstance._cached)
                .clear(bundle);
        }
    };


    /**
     * #I18N1 — Translate a key using the bundle's loaded i18n catalogs.
     * Auto-binds the request's culture from `req.culture` (formalised by
     * slice 3) and the bundle name from `local.options.conf.bundle`.
     *
     * Caller can override the auto-bound culture via the optional 3rd
     * argument (useful when an action needs to render a confirmation
     * email in a specific locale, etc.).
     *
     * Returns the key verbatim when no translation is found anywhere in
     * the fallback chain (specific culture → base language → bundle
     * default → process default → 'en'); a `[MISSING] <key>` marker is
     * available via `settings.json > i18n.devMissingKey` (slice 1
     * surfaces the knob; the controller wires it through).
     *
     * @param {string}      key          - Dotted-path key, e.g. `'common.welcome'`.
     * @param {Object|null} [params]     - Interpolation values. Pass `count` for
     *                                     CLDR plural-form resolution.
     * @param {string}      [culture]    - Override of the auto-bound `req.culture`.
     * @returns {string}
     *
     * @example
     *   this.home = function(req, res, next) {
     *       var msg = self.t('common.welcome');
     *       self.render({ msg: msg });
     *   };
     *
     * @example
     *   var subject = self.t('email.confirmSubject', { name: user.name }, user.preferredCulture);
     */
    this.t = function(key, params, culture) {
        if ( !culture ) {
            culture = (local.req && local.req.culture) || null;
        }
        var bundleName = (
            local.options
            && local.options.conf
            && local.options.conf.bundle
        ) ? local.options.conf.bundle : null;
        var devMissingKey = (
            local.options
            && local.options.conf
            && local.options.conf.content
            && local.options.conf.content.settings
            && local.options.conf.content.settings.i18n
            && typeof local.options.conf.content.settings.i18n.devMissingKey === 'string'
        ) ? local.options.conf.content.settings.i18n.devMissingKey : null;
        var fallbackChain = (
            local.options
            && local.options.conf
            && local.options.conf.content
            && local.options.conf.content.settings
            && local.options.conf.content.settings.i18n
            && Array.isArray(local.options.conf.content.settings.i18n.fallbackChain)
        ) ? local.options.conf.content.settings.i18n.fallbackChain : null;
        return lib.i18n.t(key, params, culture, {
            bundleName    : bundleName,
            devMissingKey : devMissingKey,
            fallbackChain : fallbackChain
        });
    };

    /**
     * #I18N2 — ICU MessageFormat opt-in. Same auto-binding shape as
     * {@link this.t} (culture from `req.culture`, bundle / devMissingKey /
     * fallbackChain from `local.options.conf.content.settings.i18n`) but
     * resolves the catalog string as ICU MessageFormat syntax.
     *
     * @param {string}      key
     * @param {Object|null} [params]
     * @param {string}      [culture] - Override of the auto-bound `req.culture`.
     * @returns {string}
     *
     * @example
     *   this.cart = function(req, res, next) {
     *       var msg = self.t.icu('cart.itemCount', { count: cart.items.length });
     *       self.render({ msg: msg });
     *   };
     */
    this.t.icu = function(key, params, culture) {
        if ( !culture ) {
            culture = (local.req && local.req.culture) || null;
        }
        var bundleName = (
            local.options
            && local.options.conf
            && local.options.conf.bundle
        ) ? local.options.conf.bundle : null;
        var devMissingKey = (
            local.options
            && local.options.conf
            && local.options.conf.content
            && local.options.conf.content.settings
            && local.options.conf.content.settings.i18n
            && typeof local.options.conf.content.settings.i18n.devMissingKey === 'string'
        ) ? local.options.conf.content.settings.i18n.devMissingKey : null;
        var fallbackChain = (
            local.options
            && local.options.conf
            && local.options.conf.content
            && local.options.conf.content.settings
            && local.options.conf.content.settings.i18n
            && Array.isArray(local.options.conf.content.settings.i18n.fallbackChain)
        ) ? local.options.conf.content.settings.i18n.fallbackChain : null;
        return lib.i18n.tIcu(key, params, culture, {
            bundleName    : bundleName,
            devMissingKey : devMissingKey,
            fallbackChain : fallbackChain
        });
    };


    /**
     * Set method - Override current method
     * E.g.: in case of redirect, to force PUT to GET
     *
     * @param {string} requestMethod - GET, POST, PUT, DELETE
     */
    var localRequestMethod = null, localRequestMethodParams = null;
    this.setRequestMethod = function(requestMethod, conf) {
        // #B35 — released-response guard (see getSession): skip on a released request;
        // reading the request method / routing here would crash the bundle.
        if ( local.req == null ) {
            return null;
        }
        // http/2 case
        if ( /http\/2/i.test(conf.server.protocolShort) ) {
            local.req.headers[':method'] = local.req.method.toUpperCase()
        }

        localRequestMethod = local.req.method = local.req.routing.method = requestMethod.toUpperCase();

        local.res.setHeader('access-control-allow-methods', localRequestMethod);

        return localRequestMethod;
    }

    /**
     * Returns the (possibly overridden) HTTP method for the current request.
     *
     * @returns {string|null} HTTP method in uppercase, e.g. `'GET'`
     */
    this.getRequestMethod = function() {
        return localRequestMethod;
    }

    /**
     * Override the parsed request-method params on `req[method]`.
     *
     * @param {object} params - Parsed request params to store
     * @returns {void}
     */
    this.setRequestMethodParams = function(params) {
        // #B35 — released-response guard: skip the local.req write on a released request.
        if ( local.req == null ) {
            return;
        }
        localRequestMethodParams = local.req[local.req.method.toLowerCase()] = localRequestMethodParams = params
    }

    /**
     * Returns the request-method params set via `setRequestMethodParams`,
     * falling back to the raw `req[method]` object.
     *
     * @returns {object}
     */
    this.getRequestMethodParams = function() {
        // #B35 — released-response guard: return the cached value without dereferencing local.req.
        if ( local.req == null ) {
            return localRequestMethodParams;
        }
        return (localRequestMethodParams) ? localRequestMethodParams : local.req[local.req.method.toLowerCase()]
    }

    /**
     * isStaticRoute
     * Trying to determine if url is a `statics` ressource
     *
     * @param {string} url
     * @param {string} method
     *
     * @returns {boolean} isStaticRoute
     */
    var isStaticRoute = function(url, method, bundle, env, conf) {

        // replaced: !/get/i.test() (#P13)
        if ( method.toUpperCase() !== 'GET' ) {
            return false
        }

        // priority to statics - this portion of code has been duplicated to Server.js

        var staticsArr = conf[bundle][env].publicResources;
        var staticProps = {
            firstLevel          : '/' + url.split(/\//g)[1] + '/',
            // to be considered as a stativ content, url must content at least 2 caracters after last `.`: .js, .html are ok
            // #B1304 — the same endings, each character read once (see core/server.js)
            isStaticFilename    : /(\.[A-Za-z0-9]{2,}|\/)$/.test(url)
        };

        // handle resources from public with webroot in url
        if ( staticProps.isStaticFilename && conf[bundle][env].server.webroot != '/' && staticProps.firstLevel == conf[bundle][env].server.webroot ) {
            var matchedFirstInUrl = url.replace(conf[bundle][env].server.webroot, '').match(/[A-Za-z0-9_-]+\/?/);
            if ( matchedFirstInUrl && matchedFirstInUrl.length > 0 ) {
                staticProps.firstLevel = conf[bundle][env].server.webroot + matchedFirstInUrl[0];
            }
            matchedFirstInUrl = null;
        }

        if (
            staticProps.isStaticFilename && staticsArr.indexOf(url) > -1
            || staticProps.isStaticFilename && staticsArr.indexOf( url.replace(url.substring(url.lastIndexOf('/')+1), '') ) > -1
            || staticProps.isStaticFilename && staticsArr.indexOf(staticProps.firstLevel) > -1
        ) {
            staticProps = null;
            return true
        }
        staticProps = null;

        return false;
    }

    /**
     * redirect
     *
     * TODO - improve redirect based on `lib.routing`
     * e.g.: self.redirect('project-get', { companyId: companyId, clientId: clientId, id: projectId }, true)
     *
     * How to avoid redirect inside popin context
     * N.B.: When you are in a popin context, add an `id` to your template tag so it can be ignored by the default PopinHandler
     *    E.g.: id="delete-link" -> <a href="#" id="delete-link">delete</a>
     *
     * You have two ways of using this method
     *
     * 1) Through routing.json
     * ---------------------
     * Allows you to redirect to an internal [ route ], an internal [ path ], or an external [ url ]
     *
     * For this to work you have to set in your routing.json a new route using  "param":
     * { "control": "redirect", "route": "one-valid-route" }
     * The [ route ] name resolves as the method form's does (2, below), as lib.routing.getRoute() resolves a name:
     * lowercased; without `@bundle` a route of the current bundle; `one-valid-route@other-bundle[/env]` names that
     * bundle's route, reached on that bundle's hostname. #B1134: up to 0.7.10 the name was looked up as written, so a
     * bare or mixed-case name, or one with an env suffix, answered 404, and another bundle's route got a relative
     * Location on this host.
     * OR
     * { "control": "redirect", "url": "http://www.somedomain.com/page.html" }
     *
     * OR
     * { "control": "redirect", "path": "/", "ignoreWebRoot": true }
     *
     * OR
     * { "control": "redirect", "url": "http://home@public/production", "ignoreWebRoot": true }
     *
     * A [ path ] is a path of this bundle: the webroot is prepended (`/general` under the webroot
     * `/web/` answers `/web/general`), unless the route sets `ignoreWebRoot`, the webroot is `/` or
     * the path is an absolute URL. The same holds when a custom action hands its request to
     * `self.redirect(req, res, next)` on a route that declares `param.path`. #B1137: up to 0.7.10
     * the path only lost its first character under a non-root webroot, a relative Location.
     *
     * Set the status with [ code ]: 301, 302, 303, 307 or 308 (default 301). Any other value answers
     * 301 and is logged once per route and value (#B1122: up to 0.7.10 the value was sent as it was,
     * so the placeholder text a URL segment bound under the name `code` leaves there made writeHead
     * throw, a 500 over HTTP/1.1, and went out as a 200 page over HTTP/2). The method form (2) reads
     * [ code ] from the route that dispatched the action for a URL or a route name, and from the
     * route a relative path resolves to when its matcher runs.
     *
     * The redirect is logged at info as `<METHOD> [<code>] <target>` with the target's query string
     * and fragment left out (#B1193: up to 0.7.15 the whole target was written there, so a signed URL
     * or an authorize URL on another site reached the info log with its values); the full target is
     * logged at debug, through the same redaction.
     *
     * Add [ keep-params ] to carry the incoming request's query string onto the
     * redirect target (#B352). Default is `false`: the target is used verbatim and the
     * caller's query is dropped, which is the historical behaviour of every redirect
     * route. Set it when the redirect is a path normalisation and must stay transparent
     * to request state — the framework's own auto-generated `webroot@<bundle>` route
     * does exactly that, which is why `/webroot?token=…` now lands on
     * `/webroot/?token=…` instead of losing the parameter:
     * { "control": "redirect", "path": "/documentation/", "keep-params": true }
     *
     * Only a LOCAL target inherits the query. An absolute [ url ] names another origin,
     * and forwarding the caller's parameters there would disclose whatever the query
     * carried to a third party, so the flag is ignored for the absolute form, and for a
     * [ path ] that starts with `//`, which names another host too (#B1212). If the
     * target already carries a query the incoming one is appended with `&`.
     *
     * A [ url ] without a scheme (`"url": "web-echo"`) gets the request's scheme (#B503): over
     * HTTP/2 Node's own `req.scheme`; over HTTP/1.1, which has none, the client-facing scheme of a
     * proxied request (its `_ginaProxyHostname`, #B367), else the bundle's `server.scheme`. Up to
     * 0.7.16 HTTP/1.1 answered `Location: undefined://web-echo`.
     *
     *
     * 2) By calling this.redirect(rule, [ignoreWebRoot]):
     * ------------------------------------------------
     * where `this` is :
     *  - a Controller instance
     *
     * Where `rule` is either a string defining
     *  - the rule/route name
     *      => home (will use same bundle, same protocol scheme & same environment)
     *      => home@public (will use same protocol scheme & same environment)
     *      => http://home@public/dev (port style for more precision)
     *      A route name is resolved as lib.routing.getRoute() resolves it: lowercased, and without
     *      `@bundle` it names a route of the current bundle (#B1125: up to 0.7.10 a name without
     *      `@bundle` was looked up as `<webroot characters>-<name>`, a name config.js never creates,
     *      so it threw under the default webroot `/`, a 500, and answered 404 under any other webroot;
     *      a mixed-case `Name@bundle` answered 404).
     *
     *  - an URI
     *      => /home
     *
     *  - a URL
     *      => http://www.google.com/
     *
     *
     * And Where `ignoreWebRoot` is an optional parameter used to ignore web root settings (Standalone mode or user set web root)
     * `ignoreWebRoot` behaves the like set to `false` by default
     *
     * N.B.: Gina will tell browsers not to cache redirections when running in the `dev` environment
     * OR when the request is classified as reverse-proxied — a proxied redirect's target host is
     * composed from proxy context, so a browser-cacheable 301 would freeze a transient value
     *
     * Data carry: when the current request holds params (the current method bucket merged
     * with the pre-switch one), they cross the redirect through the session flash channel
     * (`inheritedData` on the session user or the session itself) whenever a live session
     * exists; router.js merges them into `req.get` on the next routed GET, one-shot — a
     * page refresh does not replay them. Session-less bundles fall back to the clear-text
     * `?inheritedData=` URL form (2000-char cap → 424), as before.
     *
     * Trobleshouting:
     * ---------------
     *
     * Redirecting to a popin from the controller while posting from a form
     *      If this does not work, like doing a real redirect, this
     *      only means that the ID you are using for the form might be
     *      a duplicate one from the the main document !!!
     *
     * Async since #B121: the relative-path form (`self.redirect('/path')`) resolves its
     * target through the async route matcher (`getRouteByUrl` awaits the same
     * `compareUrls` machinery as the engine's routing loop). The URL, route-name and
     * `ignoreWebRoot` forms carry no await and still complete synchronously before the
     * returned promise settles. Prefer `return self.redirect(...)` from controller
     * actions — the router attaches a rejection handler to a returned thenable.
     *
     * @param {object|string} req|rule|url - Request Object or Rule/Route name
     * @param {object|boolean} res|ignoreWebRoot - Response Object or Ignore WebRoot & start from domain root: /
     * @param {object} [params] TODO
     *
     * @callback [ next ]
     * */
    this.redirect = async function(req, res, next) {
        // #B37 — released-response guard (see getSession / #B31/#B35/#B36): redirect
        // reads local.req/local.res throughout; a terminal exit (a prior redirect, or a
        // render-error path) nulls the triplet, and a second redirect on the released
        // instance would crash the bundle (uncaughtException → SIGTERM). Nothing to
        // redirect once the response was already sent/released. The relative-path form
        // suspends on an await (#B121), so it re-checks this guard after resuming.
        if ( local.req == null ) {
            return;
        }
        var conf    = self.getConfig();
        var bundle  = conf.bundle;
        var env     = conf.env;
        var wroot   = conf.server.webroot;
        var ctx     = getContext('gina');
        var routing = ctx.config.getRouting();//conf.content.routing;
        var route   = '', rte = '';
        var ignoreWebRoot = null, isRelative = false;
        var originalUrl = null;
        var method = null;
        var originalMethod = null;

        if ( typeof(req) === 'string' ) {

            // if ( typeof(res) == 'undefined') {
            //     // nothing to do
            //     ignoreWebRoot = false
            // } else
            if (typeof(res) === 'string' || typeof(res) === 'number' || typeof(res) === 'boolean') {
                if ( /^(true|1)$/i.test(res) ) {
                    ignoreWebRoot = true
                } else if ( /^(false|0)$/i.test(res) ) {
                    ignoreWebRoot = false
                } else {
                    res = local.res;
                    // #B670 — `__stack` returns raw V8 CallSite objects, whose toString() has no
                    // `    at ` prefix: joined as-is, the list escaped throwError's non-local cut
                    // and shipped every absolute path to the client. Written as V8 frames, the
                    // cut recognises it and the ref line keeps it whole.
                    // was: var stack = __stack.splice(1).toString().split(',').join('\n');
                    var stack = __stack.splice(1).map(function (c) { return '    at '+ c; }).join('\n');
                    self.throwError(res, 500, new Error('RedirectError: @param `ignoreWebRoot` must be a boolean\n' + stack));
                    return;
                }
            } else {
                // detect by default
                if (!ignoreWebRoot) {
                    // replaced: new RegExp('^'+wroot) — use startsWith instead (#P1)
                    ignoreWebRoot = req.startsWith(wroot);
                }

            }

            if ( req.substring(0,1) === '/') { // is relative (not checking if the URI is defined in the routing.json)
                // if (wroot.substring(wroot.length-1,1) == '/') {
                //     wroot = wroot.substring(wroot.length-1,1).replace('/', '')
                // }

                if ( /^\//.test(req) && !ignoreWebRoot )
                    req = req.substring(1);

                rte             = ( ignoreWebRoot != null && ignoreWebRoot  ) ? req : wroot + req;
                // cleaning url in case of ?param=value
                originalUrl     = rte;
                rte             = rte.replace(/\?(.*)/, '');

                req             = local.req;
                originalMethod = ( typeof(req.originalMethod) != 'undefined') ? req.originalMethod :  req.method;
                console.debug('[ BUNDLE ][ '+ local.options.conf.bundle +' ][ Controller ] trying to get route: ', rte, bundle, req.method);
                if ( !ignoreWebRoot || !isStaticRoute(rte, req.method, bundle, env, ctx.config.envConf) && !ignoreWebRoot ) {
                    // #B121 — the route matcher is async (it awaits the same `compareUrls`
                    // machinery as the engine's routing loop, incl. `validator::`
                    // requirements); the historical un-awaited call could never match, and
                    // its `false` sentinel crashed the whole bundle downstream. Resolution
                    // errors are contained here: a bad redirect target must cost the
                    // request, never the process. The result lands in a local FIRST —
                    // never straight onto `req.routing` — because the matcher itself
                    // reads and stamps `request.routing` on the request it is handed
                    // (a `false` in that slot silently voids those writes), and because
                    // the error reporters downstream expect the request to keep a valid
                    // routing: on a miss the request keeps the route that dispatched it.
                    var resolvedRouting = null;
                    try {
                        resolvedRouting = await lib.routing.getRouteByUrl(rte, bundle, req.method, req);
                        // try alternative method
                        if (!resolvedRouting) {
                            resolvedRouting = await lib.routing.getRouteByUrl(rte, bundle, 'GET', req, true); // true == override
                            if (resolvedRouting) {
                                method = req.method = 'GET'
                            }
                        }
                    } catch (redirectRouteErr) {
                        return self.throwError(500, redirectRouteErr);
                    }
                    // post-await release re-guard (the #M1/#B37 discipline): a concurrent
                    // terminal exit during the await released the triplet — nothing left
                    // to redirect on this instance.
                    if ( local.req == null ) {
                        return;
                    }
                    if ( !resolvedRouting ) {
                        // closes the long-admitted gap ("should throw a 404"): an
                        // unresolvable redirect target now 404s the request instead of
                        // falling through with a `false` routing sentinel (pre-#B121 that
                        // sentinel killed the bundle at the response-header composer;
                        // it would also have crashed the 404 reporter itself on its
                        // routing-derefing diagnostics).
                        return self.throwError(404, new Error('redirect target not found: `'+ rte +'` (method: '+ req.method +')'));
                    }
                    req.routing = resolvedRouting;

                    //route = route = req.routing.name;
                } else {
                    req.routing = {
                        param : {
                            url: rte
                        }
                    }
                }

                res             = local.res;
                next            = local.next;
                isRelative      = true;

                req.routing.param.path = rte
            } else if ( isValidURL(req) ) { // might be an URL
                rte             = req;
                originalUrl     = rte;
                rte             = rte.replace(/\?(.*)/, '');

                req     = local.req;
                res     = local.res;
                next    = local.next;

                req.routing.param.url = rte
            } else { // is by default a route name

                if ( /\@/.test(req) ) {
                    var rteArr = req.split(/\//);
                    if ( typeof(rteArr[1]) != 'undefined' )
                        env = rteArr[1];

                    rte = route = rteArr[0];
                    rteArr = rteArr[0].split(/\@/);

                    bundle = rteArr[1];
                    // #B1125 — the name lowercased, as lib.routing.getRoute() resolves it and config.js keys every route.
                    rte = route = rteArr[0].toLowerCase() +'@'+ bundle;

                } else {
                    // replaced: new RegExp('^/'+bundle+'-$') — use === instead (#P1)
                    // #B1125 — a route name without `@bundle` names a route of the current bundle, resolved as
                    // lib.routing.getRoute() resolves it: lowercased, as config.js keys every route `<rule>@<bundle>`.
                    // The old lookup joined the webroot's characters to the name (`/dashboard/` → `dashboard-<name>`),
                    // a key config.js never creates: a TypeError under the default webroot `/` (a 500), a 404 elsewhere.
                    // was: rte = route = ( req === '/'+conf.bundle+'-' ) ? req : wroot.match(/[^/]/g).join('') +'-'+ req;
                    rte = route = req.toLowerCase() +'@'+ bundle;
                }


                req     = local.req;
                res     = local.res;
                next    = local.next;

                req.routing.param.route = routing[rte]
            }

        } else {
            // #B1134 — a routing.json redirect route names its target in `param.route`. It resolves as the string form
            // above does since #B1125, as lib.routing.getRoute() resolves a name: lowercased; without `@bundle` a route of
            // the current bundle; with `@bundle[/env]` that bundle and env, so the `bundle != conf.bundle` step below
            // prefixes the target bundle's hostname. The name used to be looked up as written while config.js keys every
            // route `<rule lowercased>@<bundle>`: a bare or mixed-case name, or one with an env suffix, answered 404, and
            // another bundle's route got a relative Location on this host.
            route = req.routing.param.route;
            if ( typeof(route) == 'string' && route !== '' ) {
                var _jsonRoute = route.split(/\//);
                if ( /\@/.test(_jsonRoute[0]) ) {
                    if ( typeof(_jsonRoute[1]) != 'undefined' && _jsonRoute[1] !== '' ) {
                        env = _jsonRoute[1];
                    }
                    _jsonRoute = _jsonRoute[0].split(/\@/);
                    bundle = _jsonRoute[1];
                    route = _jsonRoute[0].toLowerCase() +'@'+ bundle;
                } else {
                    route = route.toLowerCase() +'@'+ bundle;
                }
            }
        }

        if ( !originalMethod ) {
            originalMethod = ( typeof(req.originalMethod) != 'undefined') ? req.originalMethod :  req.method;
        }

        var path        = originalUrl || req.routing.param.path || '';
        // #B1137 — a redirect that uses `param.path` (a routing.json redirect route, or a custom action calling
        // self.redirect(req, res, next) on a route that declares `param.path`) gets the bundle's webroot, as the string
        // form `self.redirect('/x')` does: under `/web/`, `/general` and `general` answer `/web/general`, and `/`
        // answers `/web/`. Left as written: the string form (it adds the webroot itself), a `route` target (its url
        // carries its own webroot), `ignoreWebRoot`, the webroot `/`, and an absolute URL (`scheme://…` or `//…`).
        // Up to 0.7.10 config.js meant to add it at boot and only cut the path's first character, so the Location
        // was relative: `general`, `eneral`, or empty.
        if (
            !originalUrl
            && !route
            && path
            && !req.routing.param.ignoreWebRoot
            && wroot
            && wroot.length > 1
            && !/^([a-z][a-z0-9+.\-]*:)?\/\//i.test(path)
        ) {
            path = wroot + ( ( path.charAt(0) === '/' ) ? path.substring(1) : path );
        }
        var url         = req.routing.param.url;
        // #B1122 — a URL segment bound under the name `code` (`"code": ":code"`) left its placeholder text in
        // `param.code`, and that text reached writeHead as the status: a 500 over HTTP/1.1, a 200 page over
        // HTTP/2. Only a redirect status is honoured now (redirectStatus(), above SuperController).
        // was: var code        = req.routing.param.code || 301;
        var code        = redirectStatus(req.routing.param.code, req.routing.rule || req.routing.name);

        var keepParams  = req.routing.param['keep-params'] || false;

        var condition   = true; //set by default for url @ path redirect

        if (route) { // will go with route first
            condition = ( typeof(routing[route]) != 'undefined') ? true : false;
        }

        if ( !self.forward404Unless(condition, req, res) ) { // forward to 404 if bad route

            var localRequestPort = local.req.headers.port || local.req.headers[':port'];
            var isProxyHost = (
                typeof(local.req.headers.host) != 'undefined'
                && typeof(localRequestPort) != 'undefined'
                && (localRequestPort === '80' || localRequestPort === '443' || localRequestPort === 80 || localRequestPort === 443)
                && local.options.conf.server.scheme +'://'+ local.req.headers.host +':'+ localRequestPort != local.options.conf.hostname.replace(/\:\d+$/, '') +':'+ local.options.conf.server.port
                ||
                typeof(local.req.headers[':authority']) != 'undefined'
                && local.options.conf.server.scheme +'://'+ local.req.headers[':authority'] != local.options.conf.hostname
                ||
                typeof(local.req.headers.host) != 'undefined'
                && typeof(localRequestPort) != 'undefined'
                && (localRequestPort === '80' || localRequestPort === '443' || localRequestPort === 80 || localRequestPort === 443)
                && req.headers.host == local.options.conf.host
                ||
                typeof(local.req.headers['x-nginx-proxy']) != 'undefined'
                && String(local.req.headers['x-nginx-proxy']).toLowerCase() === 'true'
                ||
                // #B66 S2b — the freeze-prone catch-all term: prefer THIS request's
                // per-request #B65 classification (slot) over the worker-global "has this
                // worker ever seen a proxy" latch, so a raw/direct request on a worker
                // that previously served a proxied one is not misclassified as proxied.
                // Worker-global stays the fallback for req-less/Express paths (no slot).
                ( ( local.req && typeof(local.req._ginaIsProxyHost) != 'undefined' ) ? local.req._ginaIsProxyHost === true : typeof(process.gina.PROXY_HOSTNAME) != 'undefined' )
            ) ? true : false;

            // var isProxyHost = getContext('isProxyHost');
            // #B66 S2b — redirect target host prefers THIS request's slot over the worker-global.
            var hostname = (isProxyHost)
                    ? ( ( local.req && local.req._ginaProxyHostname ) ? local.req._ginaProxyHostname : process.gina.PROXY_HOSTNAME )
                    : ctx.config.envConf[bundle][env].hostname;

            // #B75 — mirror #B68's no-store onto the XHR/popin redirect JSON exits.
            // These renderJSON responses carry a proxy-context-derived target host
            // (popin.url / location), exactly like the writeHead 30x Location, so a
            // heuristically-cacheable copy could replay a stale host after a fix ships.
            // Gated identically to the writeHead path (dev OR proxied); a direct-prod
            // redirect stays byte-identical. Set on local.res so render-json's HTTP/2
            // getHeaders() fold and the HTTP/1.1 path both carry it.
            var _applyNoStoreToRedirectJSON = function() {
                var _noStoreNeeded = ( self.isCacheless() || isProxyHost );
                if ( _noStoreNeeded ) {
                    local.res.setHeader('cache-control', 'no-cache, no-store, must-revalidate');
                    local.res.setHeader('pragma', 'no-cache');
                    local.res.setHeader('expires', '0');
                }
            };


            if (route) { // will go with route first

                if ( /\,/.test(routing[route].url) ) {
                    var paths = routing[route].url.split(/\,/g);
                    path = (ignoreWebRoot) ? paths[0].replace(wroot, '') : paths[0];
                } else {
                    path = (ignoreWebRoot) ? routing[route].url.replace(wroot, '') : routing[route].url;
                }

                if (bundle != conf.bundle) {
                    path = hostname + path;
                }
            } else if (url && !path) {
                // #B503 — Node sets `req.scheme` on an HTTP/2 request only (from `:scheme`), so over HTTP/1.1 a
                // `param.url` without a scheme answered `Location: undefined://<url>`. When it is unset, a proxied
                // request takes the client-facing scheme gina already derived for it (#B367: x-forwarded-proto when
                // it reads http or https, else the proxy scheme, else server.scheme), a direct one the bundle's
                // server.scheme. HTTP/2, and a `req.scheme` the application set, are unchanged.
                // was: path = ( (/\:\/\//).test(url) ) ? url : req.scheme + '://' + url;
                var _urlScheme = req.scheme;
                if ( !_urlScheme ) {
                    var _slotHostname = ( local.req && local.req._ginaIsProxyHost === true ) ? local.req._ginaProxyHostname : null;
                    _urlScheme = ( typeof(_slotHostname) == 'string' && /^https?:\/\//.test(_slotHostname) )
                        ? _slotHostname.split(':')[0]
                        : local.options.conf.server.scheme;
                }
                path = ( (/\:\/\//).test(url) ) ? url : _urlScheme + '://' + url;

                if (/\@/.test(path)) {
                    // #B152 — same re-point as the getUrl filters: the route object
                    // inherits the worker-global proxy latch from getRoute; prefer
                    // THIS request's #B65 slots so a port-less internal caller's
                    // PROXY_* rewrite can't leak into this redirect's target host.
                    // No slot (req-less / slot-less engine) -> untouched route,
                    // byte-identical.
                    var _rteRedirect = lib.routing.getRoute(path);
                    if ( local.req && typeof(local.req._ginaIsProxyHost) != 'undefined' ) {
                        _rteRedirect.isProxyHost = ( local.req._ginaIsProxyHost === true );
                        if ( _rteRedirect.isProxyHost && local.req._ginaProxyHostname ) {
                            _rteRedirect.proxy_hostname = local.req._ginaProxyHostname;
                        }
                    }
                    path = _rteRedirect.toUrl(ignoreWebRoot);
                }

            //} else if(path && typeof(isRelative) !=  'undefined') {
            // nothing to do, just ignoring
            //} else {
            } else if ( !path && typeof(isRelative) ==  'undefined' ) {

                path = hostname + path
                //path = local.req.headers.host + path
            }

            // #B352 — `keep-params`: carry the incoming request's query string onto the
            // redirect target. The option has been documented as a redirect-route key
            // since the pre-GitHub import, but was never implemented: `keepParams` was
            // read into a local above and then dropped, so EVERY redirect-control route
            // silently discarded the caller's query.
            //
            // This is what made the framework's own auto-generated `webroot@<bundle>`
            // route lossy (config.js — it now sets the flag): that route's `param.path`
            // is a CONSTANT (the configured webroot), so nothing else could ever have
            // carried the query, and a bare-webroot hit carrying a token or a redirect
            // target — `/app?t=…` -> 302 `/app/` — arrived at the application with the
            // parameter already gone. A path-normalisation redirect must be transparent
            // to request state.
            //
            // Query source is `originalUrl || url`, the established idiom here (#B219,
            // pauseRequest, server.js access logs): the isaac engine strips the query
            // from `req.url` before controllers run and preserves the byte-exact
            // incoming URL on `req.originalUrl` (stamped as its listener's first
            // statement); express sets `originalUrl` natively. A request carrying
            // neither (bare/harness) simply contributes no query.
            //
            // Deliberately narrow scope — LOCAL targets only. An absolute `param.url`
            // names another origin, and forwarding the caller's parameters there would
            // hand a third party whatever the query carried (session tokens, ids). An
            // opt-in convenience flag must not be able to leak cross-origin, so the
            // absolute form is excluded rather than trusted.
            //
            // Placement is load-bearing: it runs BEFORE the `inheritedData` block below,
            // whose `?`-vs-`&` test must see the query appended here. On the wrong-method
            // (HEAD -> GET, 303) path both mechanisms fire, so the target carries the
            // query verbatim AND the `inheritedData` copy — redundant but consistent.
            //
            // #B1212 — a target that starts with `//` is protocol-relative: it names another
            // host although it holds no `://`, so it is excluded like the absolute form.
            if ( keepParams && (/^\/\//).test(path) ) { keepParams = false; }
            if ( keepParams && !(/\:\/\//).test(path) ) {
                var _incomingUrl = local.req.originalUrl || local.req.url || '';
                var _queryIndex  = _incomingUrl.indexOf('?');
                if ( _queryIndex > -1 ) {
                    // verbatim — already percent-encoded as received, so re-encoding
                    // would corrupt it. CR/LF stripped: a Location built from client
                    // input must not be able to split the response header.
                    var _incomingQuery = _incomingUrl.substring(_queryIndex + 1).replace(/[\r\n]/g, '');
                    if ( _incomingQuery ) {
                        path += ( (/\?/).test(path) ? '&' : '?' ) + _incomingQuery;
                    }
                }
            }

            var isPopinContext = false;
            if (
                typeof(req.routing.param.isPopinContext) != 'undefined'
                && String(req.routing.param.isPopinContext).toLowerCase() === 'true'
                && self.isXMLRequest()
                ||
                self.isPopinContext()
                && self.isXMLRequest()
            ) {
                isPopinContext = true;
            }

            if (!headersSent()) {

                // backing up oldParams
                var oldParams = local.req[originalMethod.toLowerCase()];
                var requestParams = req[req.method.toLowerCase()] || {};
                // #B559 — a request parameter must never steer control flow. This spot
                // used to test the incoming params for a key named `error` and, when it
                // was present, call throwError() with that raw client value and return
                // instead of redirecting. `req[method]` is the CLIENT-populated
                // container (server.js assigns `request.get = request.query`, and
                // `request.post` from the parsed body), so ANY unauthenticated request
                // to ANY route whose action redirects could force a 500 just by adding
                // the key -- on both engines, with no route opt-in. An EMPTY value was
                // worse: the empty string is falsy, so the #B44 late-call guard in
                // throwError() mistook it for a call on an already-released response,
                // logged "ignoring late error:" with nothing after the colon, and
                // returned without writing anything -- leaving the request unanswered
                // for as long as the client held the socket. Nothing reaps that:
                // `server.timeout` defaults to 0, deliberately, so SSE and WebSockets
                // are not killed by a whole-request clock.
                //
                // Deleted rather than hardened, because the key was never a supported
                // convention: nothing in gina produces it, no test pinned it, and this
                // method's own JSDoc never mentions it. The published guide teaches the
                // OPPOSITE -- its canonical "carrying request data across the redirect"
                // example assigns that key on the request and then redirects, which
                // this gate turned into a 500. The line's own 2021 ancestor used this
                // same condition to DELETE the key so it would not ride the target URL;
                // the throw replaced the delete in 2022 inside an unrelated omnibus
                // commit, with no comment and no mention in its message.
                //
                // With it gone the key is an ordinary parameter: it rides the redirect
                // in `inheritedData` like every other one, which is what the guide
                // documents. Nothing downstream treats it specially.

                // #B353 — HEAD is a SAFE method: it is GET without a response body, so a
                // redirect must treat it exactly as it treats GET. This gate exists to stop
                // an UNSAFE method being replayed against the target — its own warning says
                // "A redirection is not permitted in this scenario", which is a
                // POST/PUT/DELETE concern — but it tested `!== 'GET'`, so HEAD was swept in
                // with them. Every consequence was wrong for a safe method: a warning on a
                // route that explicitly lists HEAD in its own `method` list (the framework's
                // auto-generated `webroot@<bundle>` route does), a 303 telling the client to
                // re-issue as GET and fetch a body it deliberately did not ask for, and —
                // because switching the method made `originalMethod !== req.method` — an
                // `inheritedData` copy appended to the target that the same request as a GET
                // never receives. Admitting HEAD converges it on GET: same status, same
                // Location, no warning.
                //
                // Kept as string comparisons rather than a regex, per #P13 below, which
                // deliberately moved this condition off `/GET/i.test()`.
                var _reqMethod  = req.method.toUpperCase();
                var _origMethod = originalMethod ? originalMethod.toUpperCase() : null;
                // replaced: !/GET/i.test() (#P13)
                if (
                    ( _reqMethod !== 'GET' && _reqMethod !== 'HEAD' )
                    ||
                    ( _origMethod && _origMethod !== 'GET' && _origMethod !== 'HEAD' )
                ) { // trying to redirect using the wrong method ?

                    console.warn(new Error('Your are trying to redirect using the wrong method: `'+ req.method+'`.\nThis can often occur while redirecting from a controller to another controller or from a bundle to another.\nA redirection is not permitted in this scenario.\nDon\'t panic :)\nSwitching request method to `GET` method instead.\n').message);
                    method = local.req.method = self.setRequestMethod('GET', conf);
                    code = 303;
                }

                var inheritedDataIsNeeded = ( req.method.toLowerCase() == originalMethod.toLowerCase() ) ? false: true;

                // merging new & olds params
                requestParams = merge(requestParams, oldParams);
                // remove session to prevent reaching the 2000 chars limit
                // if you need the session, you need to find another way to retrieve while in the next route
                if ( typeof(requestParams.session) != 'undefined' ) {
                    delete requestParams.session;
                }
                // #B551 — credentials must not ride the redirect. `requestParams` is the
                // request's own parsed container (for a POST, `req.post` verbatim), and the
                // merge above does NOT clone — lib/merge's clone block is commented out —
                // so this is a LIVE reference to that container. Filtering it in place
                // would strip fields the application's own action may still be reading, so
                // build a filtered COPY and carry that instead.
                //
                // Measured before this guard existed: a login POST put
                // {"email":..,"password":"<plaintext>"} into the session store, where it
                // survived the consuming GET on the authenticated path and was copied on
                // into the halted-request stash on the failed one. A session-less bundle
                // put the same payload in the redirect URL instead, i.e. into access logs,
                // proxy logs, browser history and Referer.
                //
                // The key list is lib/inspector-redact's — the same maintained, tokenising
                // matcher the Inspector already uses to mask these very fields in its own
                // pane, so `apiKey`/`api_key` are covered while metadata keys such as
                // `passwordRules` are deliberately not. Dropped rather than masked: a
                // literal '[redacted]' arriving at the target reads like a real value.
                //
                // Logged at debug, NOT warn: a login POST always carries a password, so a
                // warn here would fire on the success path of the commonest flow in the
                // framework — the #B552 mistake, which this must not repeat.
                var _carriedParams = {};
                var _droppedCarry  = [];
                var _carryKeys     = Object.keys(requestParams);
                for (var _ck = 0; _ck < _carryKeys.length; _ck++) {
                    if ( inspectorRedact.keyMatches(_carryKeys[_ck], _carryRedactPatterns) ) {
                        _droppedCarry.push(_carryKeys[_ck]);
                        continue;
                    }
                    _carriedParams[ _carryKeys[_ck] ] = requestParams[ _carryKeys[_ck] ];
                }
                if ( _droppedCarry.length > 0 ) {
                    // Names only, never values — not carrying them is the whole point.
                    // #B830 — a key name is the client's text too: its control characters are written as visible escapes
                    console.debug('[ Controller ] redirect(): credential-class field(s) not carried across the redirect: '+ escapeLogControlChars(_droppedCarry.join(', ')));
                }
                requestParams = _carriedParams;
                // #B546 — shadow-proof own-property count; see the note in setOptions().
                if ( typeof(requestParams) != 'undefined' && ownCount(requestParams) > 0 ) {

                    // #B75 — a session-less bundle (no Session plugin mounted) must
                    // not deref req.session.user here (an XHR redirect carrying
                    // request params would 500). Null userSession falls to the
                    // session-less fallback, where inheritedData rides in the URL as before.
                    var userSession = ( typeof(req.session) != 'undefined' && req.session )
                        ? ( req.session.user || req.session )
                        : null;

                    // Session-less fallback ONLY: the data rides the URL in clear — capped.
                    // With a live session, `requestParams` rides the session instead (below):
                    // no URL string is built and the 2000-char cap does not apply.
                    var inheritedData = null;
                    if ( !userSession ) {
                        if ( /\?/.test(path) ) {
                            inheritedData = '&inheritedData='+ encodeRFC5987ValueChars(JSON.stringify(requestParams));
                        } else {
                            inheritedData = '?inheritedData='+ encodeRFC5987ValueChars(JSON.stringify(requestParams));
                        }

                        if ( inheritedData.length > 2000 ) {
                            var error = new ApiError('Controller::redirect(...) exceptions: `inheritedData` reached 2000 chars limit', 424);
                            self.throwError(error);
                            return;
                        }
                    }

                    // if redirecting from a xhrRequest
                    if ( self.isXMLRequest() ) {
                        // `requestParams` should be stored in the session to avoid passing datas in clear
                        var redirectObj = { isXhrRedirect: true };
                        if (isPopinContext) {
                            redirectObj.popin = {
                                url: path
                            }
                        } else {
                            redirectObj.location = path;
                        }
                        if (ownCount(requestParams) > 0)  {
                            if ( userSession ) {
                                // consumed by router.js's route dispatch on the next
                                // routed GET (one-shot merge into `req.get`, then deleted)
                                userSession.inheritedData = requestParams;
                            } else { // session-less fallback: will be passed in clear
                                if (isPopinContext) {
                                    redirectObj.popin.url += inheritedData
                                } else {
                                    redirectObj.location += inheritedData;
                                }
                            }
                        }

                        _applyNoStoreToRedirectJSON(); // #B75
                        // #B550 — terminate through the compat response, as this method's
                        // 303 exit already does (`res.writeHead` + `res.end` further down).
                        // On HTTP/2 the JSON delegate would otherwise write straight to the
                        // raw stream, calling neither, so a session rotated immediately
                        // before the redirect never gets its new cookie to the client and
                        // the client keeps presenting the old, already-replaced id. The
                        // HTTP/1.1 path always took this branch, so this only makes the two
                        // redirect exits agree.
                        req._ginaForceCompatSend = true;
                        self.renderJSON(redirectObj);
                        return;
                    }

                    if (inheritedDataIsNeeded) {
                        if ( userSession ) {
                            // method-switching redirect (e.g. POST→GET 303): same session
                            // carry as the XHR branch — consumed by router.js on the next
                            // routed GET; the clear-text URL form stays the session-less fallback
                            userSession.inheritedData = requestParams;
                        } else {
                            path += inheritedData;
                        }
                    }
                }
                // Popin redirect
                if ( isPopinContext ) {
                    _applyNoStoreToRedirectJSON(); // #B75
                    // #B550 — same compat-path termination as the sibling XHR exit above.
                    req._ginaForceCompatSend = true;
                    return self.renderJSON({
                        isXhrRedirect: true,
                        popin: {
                            url: path
                        }
                    })
                }

                var ext = 'html';
                res.setHeader('content-type', local.options.conf.server.coreConfiguration.mime[ext]);

                var resHeaderACAM = res.getHeader('access-control-allow-methods');
                if (
                    // typeof(local.res._headers) != 'undefined'
                    // && typeof(local.res._headers['access-control-allow-methods']) != 'undefined'
                    // && local.res._headers['access-control-allow-methods'] != req.method
                    typeof(resHeaderACAM) != 'undefined'
                    && resHeaderACAM != req.method
                    ||
                    // replaced: new RegExp(method, 'i') — use indexOf + toLowerCase instead (#P1)
                    (res.getHeader('access-control-allow-methods') || '').toLowerCase().indexOf(req.method.toLowerCase()) < 0
                ) {
                    res.setHeader('access-control-allow-methods', req.method.toUpperCase() );
                }
                //path += '?query='+ JSON.stringify(self.getRequestMethodParams());
                local.req[req.method.toLowerCase()] = self.getRequestMethodParams() || {};

                var headInfos = {
                    'location': path
                };

                // A proxied request's redirect target is composed from proxy context (see the
                // `hostname` pick above): a browser-cacheable 301 would freeze a transient value
                // permanently. Folded into `headInfos` — not the writeHead call — so the
                // inter-bundle query 3xx intercepts, which replay `{ status, headers }`
                // verbatim, inherit the no-store set too.
                if (self.isCacheless() || isProxyHost) {
                    headInfos = merge(headInfos, {
                        'cache-control': 'no-cache, no-store, must-revalidate', // preventing browsers from using cache
                        'pragma': 'no-cache',
                        'expires': '0'
                    });
                }
                res.writeHead(code, headInfos);
                // in case of query from another bundle waiting for a response
                var redirectObject = JSON.stringify({ status: code, headers: headInfos });

                try {
                    res.end(redirectObject);
                    local.res.headersSent = true;// done for the render() method
                } catch(err){
                    // ignoring the warning
                    // console.warn(err.stack);
                }

                // #B1193 — the target's query string and fragment are no longer written at info. A target on
                // another site (an identity provider's authorize URL, a storage provider's signed URL) carries
                // values meant for that site (`state`, `login_hint`, a signature) that no other gina line logs
                // and that name-based redaction cannot all cover; a same-site target's query is still logged
                // by the follow-up request's own access line. The full target goes to debug, through the same
                // redaction. Replaced: console.info(local.req.method.toUpperCase() +' ['+code+'] '+ path);
                var _logTarget = String(path).split('#')[0].split('?')[0];
                console.info(local.req.method.toUpperCase() +' ['+code+'] '+ _logTarget);
                if ( _logTarget !== String(path) ) {
                    console.debug(local.req.method.toUpperCase() +' ['+code+'] '+ path);
                }

                // Release per-request refs before exiting — next is already a local copy.
                local.req = null;
                local.res = null;
                local.next = null;

                if ( typeof(next) != 'undefined' )
                    next();
            }

        }
    }

    /**
     * Move files to assets dir
     *
     * #B223 — each move streams the source into a temp sibling
     * (`<target>.<pid>.<rand>.tmp`) inside the destination directory, then
     * publishes it with an atomic `rename(2)`: a reader never observes a
     * partial file under the final name, and a pre-existing destination is
     * replaced atomically instead of being deleted up front. Failures settle
     * the callback ONCE with the real filesystem `Error` — source-side stream
     * errors included (they previously had no listener, so a source vanishing
     * mid-move escalated to an uncaughtException that killed the bundle
     * process) — and a failed move never consumes the source file.
     *
     * @inner
     * @param {number} i - Current index in `files`
     * @param {object} res - Response reference (unused; kept for signature stability)
     * @param {array} files - `{ source, target }` pairs — spliced as moves complete
     *
     * @callback cb
     * @param {Error|boolean} err - `false` once every file moved; the real `Error` on the first failure
     * */
    var movefiles = function (i, res, files, cb) {
        if (!files.length || files.length == 0) {
            cb(false)
        } else {
            // #B223 — no destination pre-delete: the atomic rename below replaces
            // it only once the new content is fully written
            // was: if ( fs.existsSync(files[i].target) ) new _(files[i].target).rmSync();
            var _tmpTarget  = files[i].target + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
            var _settled    = false;

            var sourceStream = fs.createReadStream(files[i].source);
            // was: var destinationStream = fs.createWriteStream(files[i].target);
            var destinationStream = fs.createWriteStream(_tmpTarget);

            var onMoveError = function (err) {
                if (_settled) return;
                _settled = true;
                try { destinationStream.destroy() } catch (_e) {}
                try { if ( fs.existsSync(_tmpTarget) ) fs.unlinkSync(_tmpTarget) } catch (_e) {}
                cb(err)
            };

            // #B223 — the source stream previously had NO error listener: an
            // unreadable/vanished source raised an unhandled 'error' event
            sourceStream.on('error', onMoveError);

            sourceStream
                .pipe(destinationStream)
                .on('error', onMoveError)
                .on('close', function () {
                    // 'close' also follows 'error' on an autoDestroyed stream — the
                    // settled latch keeps a failed move from resuming the loop (the
                    // pre-fix shape settled the callback a second time, as a success,
                    // and unlinked the source of a move that had just failed)
                    if (_settled) return;

                    try {
                        fs.renameSync(_tmpTarget, files[i].target);
                    } catch (err) {
                        return onMoveError(err)
                    }
                    try {
                        fs.unlinkSync(files[i].source);
                    } catch (err) {
                        // the source vanishing AFTER a successful publish is not a
                        // move failure (e.g. the upload tmp-cleanup timer took it)
                        if (err.code != 'ENOENT') {
                            return onMoveError(err)
                        }
                    }
                    files.splice(i, 1);

                    movefiles(i, res, files, cb)
                })
        }
    }

    /**
     * Health-check action — responds with `{ status: 200, isAlive: true }`.
     * Mount on a route with `"control": "getBundleStatus"` in `routing.json`.
     *
     * @param {object}   req  - Incoming request
     * @param {object}   res  - Server response
     * @param {function} next - Next middleware callback
     * @returns {void}
     */
    this.getBundleStatus = function(req, res, next) {
        var conf = self.getConfig();
        self.renderJSON({
            status: 200,
            isAlive: true,
            message: 'I am alive !',
            // bundle: conf.bundle,
            // project: conf.projectName
        });
    }

    /**
     * Ping a sibling bundle's health-check endpoint and return its status.
     *
     * @param {string}   bundle - Bundle name to probe (must have a `bundle-status@<bundle>` route)
     * @param {function} [cb]   - `cb(err, { isAlive: boolean })` — omit to get a Promise
     * @returns {Promise<object>|void}
     */
    this.checkBundleStatus = async function(bundle, cb) {
        var opt     = self.getConfig('app').proxy[bundle];
        var route   = lib.routing.getRoute('bundle-status@'+bundle);
        opt.method  = 'GET';
        opt.path    = route.url;
        var response = { isAlive: false }, error = false;
        await util.promisify(self.query)(opt, {})
            .then( function onQueryResponse(_status) {
                response = _status
            });

        if (cb) {
            cb(error, response);
        } else {
            return response;
        }
    }

    /**
     * downloadFromURL
     * Download from an URL
     *  - attachment/inline
     *  OR
     *  - locally: `Controller.store(target, cb)` must be called to store on `onComplete` event
     *
     *      - Will trigger on frontend : Failed to load resource: Frame load interrupted
     *        because there is no `res.end()`: whitch is normal, we want to stay on the referrer page
     *
     *      - To avoid this, add to your download link the attribute `data-gina-link`
     *        This will convert the regular HTTP Request to an XML Request
     *
     * These inputs are answered with a 500 through `throwError()`, and the
     * method returns without a request: an `options` that is neither an object
     * nor `null` (a string, a number, a boolean), a url that is not a string, a
     * scheme other than `http` or `https`, a url carrying credentials
     * (`user:password@`: they go in `options.auth`, #B1121), a url without a
     * filename, a filename (the url's, or `options.file`) without an extension
     * of ASCII word characters, and an extension `mime.types` does not know
     * (#B1111, #B1114, #B1118: such an `options`, the first two and a bad
     * `options.file` used to throw inside this async method, so its promise
     * rejected and the request got no response).
     *
     * When the url's host is that of a bundle named in `app.json`'s `proxy` (a
     * `bundle@project` hostname) and the url's port is not that bundle's port,
     * the request goes to the bundle's port (#B1120: up to 0.7.10 this override
     * replaced the host with the port number, and the method answered 500).
     *
     * @param {string} url - an `http` or `https` url ending in a filename with
     *  an extension, eg.: https://upload.wikimedia.org/wikipedia/fr/2/2f/Firefox_Old_Logo.png;
     *  with no port in it and no `options.port`, the request goes to the
     *  scheme's port, 443 for `https` and 80 for `http` (#B1119: up to 0.7.10 an
     *  `https` url without a port went to port 80, and the download answered 500).
     *  The host and the port are read from the url's authority, what follows
     *  `scheme://` up to the first `/`, `?` or `#`, so a `:<digits>` later in
     *  the path or the query is not a port; an IPv6 literal is written in
     *  brackets (`https://[::1]:8443/x.pdf`) and reaches Node without them; the
     *  path goes out as written (#B1121: up to 0.7.10 a `:<digits>/` anywhere in
     *  the url set the port, a `user:password@` stayed in the host and an IPv6
     *  literal lost part of its address)
     * @param {object} [options] - read, never changed: the method works on a
     *  copy of it and of its `headers`, so one object can serve several calls
     *  (#B1112: up to 0.7.10 the defaults, the formatted content-disposition
     *  and the forwarded headers were written into it, so a second call given
     *  the same object went out under the first one's name and request id);
     *  `null` takes the defaults, and a function in its place, as in
     *  `downloadFromURL(url, cb)`, is copied the same way and not called (#B1118)
     * @param {string} [options.file] - the name the client saves the download
     *  as, in place of the url's; it must end in an extension of ASCII word
     *  characters (`.pdf`, not `.été`), which gives the content type
     * @param {string} [options.contentDisposition='attachment'] - `inline` lets
     *  the browser display the resource
     * @param {string} [options.contentType] - replaces the type `mime.types`
     *  gives the extension (the extension must still be known)
     * @param {number} [options.fileSize] - sent as `content-length`
     * @param {number} [options.port] - the port to use when the url names none;
     *  a port in the url wins
     * @param {string} [options.auth] - `user:password`, sent as Basic credentials
     *  (Node's own request option); credentials written in the url are refused
     * @param {function} [cb] - called with `false` once the resource is piped
     *  to the client, or with the request's error (an unreachable upstream, a
     *  status of 400 or more), in which case nothing is answered for you
     * @returns {Promise<void>}
     *
     * N.B.: when `options.contentDisposition` is left at its `attachment`
     * default, the emitted header carries the target filename as an RFC 6266
     * quoted-string (see `formatAttachmentDisposition`).
     *
     * @example
     *  // saved by the client as invoice-42.pdf
     *  self.downloadFromURL('https://example.com/files/2026/proof.pdf', { file: 'invoice-42.pdf' });
     * @example
     *  // displayed by the browser instead of saved
     *  self.downloadFromURL('https://example.com/brand/logo.png', { contentDisposition: 'inline' });
     * @example
     *  // one options object kept at module level serves every request: each
     *  // download keeps its own name and request id (#B1112)
     *  var DOWNLOAD_OPTIONS = { contentType: 'application/pdf' };
     *  this.proof = function(req, res, next) {
     *      self.downloadFromURL('https://example.com/proofs/'+ req.params.id +'.pdf', DOWNLOAD_OPTIONS);
     *  };
     * @example
     *  // credentials go in options.auth, never in the url (#B1121)
     *  self.downloadFromURL('https://files.example.com/2026/proof.pdf', {
     *      auth: 'reports:' + process.env.REPORTS_PASSWORD
     *  });
     * */
    this.downloadFromURL = async function(url, options, cb) {

        var defaultOptions = {
            // file name i  you want to rename the file
            file: null,
            fileSize: null,
            // only if you want to store locally the downloaded file
            toLocalDir: false, // this option will disable attachment download
            // content-disposition (https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Disposition)
            contentDisposition: 'attachment',
            // content-type (https://developer.mozilla.org/en-US/docs/Web/Security/Securing_your_site/Configuring_server_MIME_types)
            contentType: 'application/octet-stream',

            agent: false,
            // set to false to ignore certificate verification
            rejectUnauthorized: true,
            //responseType: 'blob',
            // was: port: 80,
            // #B1119 — with `port: 80` here an `https` url that names no port went to port 80
            // (Node's own 443 applies only when no port is given); see « defining port » below
            method: 'GET',
            keepAlive: true,
            headers: {}
        };

        // was: var opt = ( typeof(options) != 'undefined' ) ? merge(options, defaultOptions) : defaultOptions;
        // #B1112 — lib/merge fills and returns its target, so the caller's own object became
        // `opt`: the formatted content-disposition and the forwarded headers (x-request-id…)
        // were written into it, and a second call given the same object went out under the
        // first one's filename and request id. An object is copied first, with its own copy of
        // `headers`, the one nested object written below; every other value it holds (an
        // http.Agent, TLS buffers, a lookup function) is passed on as it is.
        var opt = defaultOptions;
        // #B1118 — a function in the options position (`downloadFromURL(url, cb)`) is
        // copied like an object, so nothing is written onto it; `null` takes the defaults
        if ( options !== null && ( typeof(options) == 'object' || typeof(options) == 'function' ) ) {
            opt = Object.assign({}, options);
            if ( opt.headers && typeof(opt.headers) == 'object' ) {
                opt.headers = Object.assign({}, opt.headers);
            }
            opt = merge(opt, defaultOptions);
        } else if ( typeof(options) != 'undefined' && options !== null ) {
            // #B1118 — a string, a number or a boolean came back from lib/merge as it was, so
            // `requestOptions.headers` stayed undefined and the header write below threw inside
            // this async method: the promise rejected and the request got no response
            self.throwError(local.res, 500, new Error('`options` must be an object, got '+ typeof(options) +'.'));
            return;
        }

        // replaced: for...in + regex test — use Object.keys() + string checks (#P22)
        var requestOptions = {};
        var optKeys = Object.keys(opt);
        for (var oi = 0; oi < optKeys.length; ++oi) {
            var o = optKeys[oi];
            if ( o !== 'toLocalDir' && o !== 'contentDisposition' && o !== 'contentType' && o !== 'file' )
                requestOptions[o] = opt[o];
        }

        // defining protocol & scheme
        var protocol    = null;
        var scheme      = null;

        // #B1114 — a url that is not a string threw at its first `url.match` below,
        // inside this async method: the promise rejected, the request got no response
        if ( typeof(url) != 'string' ) {
            self.throwError(local.res, 500, new Error('`url` must be a string, got '+ ( (url === null) ? 'null' : typeof(url) ) +'.'));
            return;
        }

        if ( /\:\/\//.test(url) ) {
            // was: scheme = url.match(/^\w+\:/)[0];
            //      scheme = scheme.substring(0, scheme.length-1);
            // #B1114 — the scheme is what precedes `://`; the pattern could not read one
            // that is not a leading run of word characters (` http://…`) and threw
            scheme = url.substring(0, url.indexOf('://'));

            // was: if ( !/^http/.test(scheme) ) {
            // #B1114 — `/^http/` let `httpfoo` or `http2` through to `require(''+ scheme)`
            // below, which rejected (« Cannot find module ») or loaded a module named
            // after the url
            if ( !/^https?$/.test(scheme) ) {
                self.throwError(local.res, 500, new Error('[ '+ scheme +' ] Scheme not supported. Ref.: `http` or `https` only'));
                return;
            }

        } else { // by default
            scheme = 'http';
        }

        requestOptions.scheme = scheme +':';

        //defining port
        // console.debug('[ CONTROLLER ][ HTTP/2.0#downloadFromURL ] defining port from: ', url);
        // was: var port = url.match(/\:\d+\//) || null;
        //      if ( port != null ) {
        //          port = port[0].match(/\d+/)[0];
        //          requestOptions.port = ~~port;
        //      }
        // #B1121 — the port and the host come from the url's authority only: what follows
        // `scheme://` up to the first `/`, `?` or `#`. The pattern above read `:<digits>/`
        // anywhere in the url, so a path such as `/files/a:1/x.pdf`, or a query holding
        // `:9/`, set the port.
        var urlRest         = ( url.indexOf('://') > -1 ) ? url.substring(url.indexOf('://') + 3) : url;
        var urlAuthorityEnd = urlRest.search(/[\/?#]/);
        var urlAuthority    = ( urlAuthorityEnd > -1 ) ? urlRest.substring(0, urlAuthorityEnd) : urlRest;
        var urlPath         = ( urlAuthorityEnd > -1 ) ? urlRest.substring(urlAuthorityEnd) : '';
        // a userinfo (`user:password@`) is not part of the host
        var urlUserinfo     = ( urlAuthority.lastIndexOf('@') > -1 ) ? urlAuthority.substring(0, urlAuthority.lastIndexOf('@')) : null;
        var urlHost         = urlAuthority.substring(urlAuthority.lastIndexOf('@') + 1);
        var urlPort         = null;
        if ( urlHost.charAt(0) == '[' && urlHost.indexOf(']') > -1 ) {
            // an IPv6 literal goes without its brackets, as in Node's own request options
            // for a URL; a port may follow the closing bracket
            urlPort = urlHost.substring(urlHost.indexOf(']') + 1);
            urlHost = urlHost.substring(1, urlHost.indexOf(']'));
            urlPort = ( /^\:\d+$/.test(urlPort) ) ? urlPort.substring(1) : null;
        } else if ( /\:\d*$/.test(urlHost) ) {
            urlPort = urlHost.substring(urlHost.lastIndexOf(':') + 1) || null;
            urlHost = urlHost.substring(0, urlHost.lastIndexOf(':'));
        }
        if ( urlPort != null ) {
            requestOptions.port = ~~urlPort;
        }
        // credentials do not go in a url (RFC 3986 deprecates `user:password` there, and the
        // Fetch standard refuses such a url): `options.auth` carries them
        if ( urlUserinfo != null ) {
            self.throwError(local.res, 500, new Error('The url carries credentials (`user:password@`): pass them in `options.auth` instead.'));
            return;
        }
        // #B1119 — the scheme's port when neither the url nor `options.port` names one
        if ( typeof(requestOptions.port) == 'undefined' || requestOptions.port === null ) {
            requestOptions.port = ( scheme == 'https' ) ? 443 : 80;
        }

        // defining hostname & path
        // replaced: new RegExp(scheme + '://') — use string replace (#P1)
        // was: var parts = url.replace(scheme + '://', '').split('/');
        //      requestOptions.host = parts[0].replace(/\:\d+/, '');
        //      requestOptions.path = '/' + parts.splice(1).join('/');
        // #B1121 — that host kept a userinfo (`u:p@host`) and cut an IPv6 literal
        // (`[::1]` became `[:]`); the path is the rest of the url, sent as written
        requestOptions.host = urlHost;
        requestOptions.path = ( urlPath.charAt(0) == '/' ) ? urlPath : '/' + urlPath;

        // check for protocol upgrade
        // Compare with current proxy list if available
        var appConf = self.getConfig('app');
        if ( typeof(appConf.proxy) != 'undefined' ) {
            var ctx = getContext();
            for ( let service in appConf.proxy) {
                let bundleObj = appConf.proxy[service];

                if ( /\@/.test(bundleObj.hostname) ) {

                    let bundle  = ( bundleObj.hostname.replace(/(.*)\:\/\//, '') ).split(/\@/)[0];
                    // No shorcut possible because conf.hostname might differ from user inputs
                    bundleObj.host        = ctx.gina.config.envConf[bundle][ctx.env].host.replace(/(.*)\:\/\//, '').replace(/\:\d+/, '');
                    bundleObj.hostname    = ctx.gina.config.envConf[bundle][ctx.env].hostname;
                    bundleObj.port        = ~~ctx.gina.config.envConf[bundle][ctx.env].server.port;

                    if (
                        requestOptions.host == bundleObj.host
                        && requestOptions.port != bundleObj.port
                    ) {
                        // Override
                        console.info("Overriding port to fit protocol upgrade: "+ requestOptions.port +" -> "+ bundleObj.port);
                        // was: requestOptions.host = bundleObj.port
                        // #B1120 — the host became the port number, so the request was never made and the
                        // method answered 500 (« The "options.host" property must be of type string »)
                        requestOptions.port = bundleObj.port;
                        break;
                    }
                }
            }
        }


        // extension and mime
        var filename    = url.split(/\//g).pop();
        if (!filename) {
            self.throwError(local.res, 500, new Error('Filename not found in url: `'+ url +'`'));
            return;
        }


        if ( !/\.\w+$/.test(filename) ) {
            self.throwError(local.res, 500, new Error('[ '+ filename +' ] extension not found.'));
            return;
        }


        // filename renaming
        // was: if (opt.file)
        //          filename = opt.file;
        // #B1111 — `options.file` replaced the url's name after the extension test above,
        // so a name with no ASCII-word extension (`report`, `notes.été`, `a.pdf ` with a
        // trailing space) or a value that is not a string reached the `ext` line below
        // and threw inside this async method: the promise rejected and the request got
        // no response. The final name now gets the url's test and the same answer.
        if (opt.file) {
            if ( typeof(opt.file) != 'string' ) {
                self.throwError(local.res, 500, new Error('`options.file` must be a string, got '+ typeof(opt.file) +'.'));
                return;
            }
            if ( !/\.\w+$/.test(opt.file) ) {
                self.throwError(local.res, 500, new Error('[ '+ opt.file +' ] extension not found in `options.file`.'));
                return;
            }
            filename = opt.file;
        }

        if ( opt.contentDisposition == 'attachment') {
            opt.contentDisposition = formatAttachmentDisposition(filename);
        }

        var ext             = filename.match(/\.\w+$/)[0].substring(1)
            , contentType   = null
            , tmp           = _(GINA_TMPDIR +'/'+ filename, true)
        ;

        if ( typeof(local.options.conf.server.coreConfiguration.mime[ext]) != 'undefined' ) {

            contentType = (opt.contentType != defaultOptions.contentType) ? opt.contentType : local.options.conf.server.coreConfiguration.mime[ext];

        } else { // extension not supported
            self.throwError(local.res, 500, new Error('[ '+ ext +' ] Extension not supported. Ref.: gina/core mime.types'));
            return;
        }

        // defining responseType
        requestOptions.headers['content-type'] = contentType;
        requestOptions.headers['content-disposition'] = opt.contentDisposition;

        if (
            typeof(local.req.headers['x-client-ip']) != 'undefined'
            && local.req.headers['x-client-ip'] != requestOptions.headers['x-client-ip']
        ) {
            requestOptions.headers['x-client-ip'] = local.req.headers['x-client-ip']
        }
        // [HTTP1] For your Nginx Ingress service host, you should add :
        // # BO - Specific headers for Gina
		// proxy_set_header X-Client-IP $remote_addr;
		// proxy_set_header X-Ingress-IP $server_addr
		// proxy_set_header X-Forwarded-For $remote_addr;
		// # EO - Specific headers for Gina
        if (
            typeof(local.req.headers['x-ingress-ip']) != 'undefined'
            && local.req.headers['x-ingress-ip'] != requestOptions.headers['x-ingress-ip']
        ) {
            requestOptions.headers['x-ingress-ip'] = local.req.headers['x-ingress-ip']
        }

        if (
            typeof(local.req.headers['x-forwarded-for']) != 'undefined'
            && local.req.headers['x-forwarded-for'] != requestOptions.headers['x-forwarded-for']
        ) {
            requestOptions.headers['x-forwarded-for'] = local.req.headers['x-forwarded-for']
        }

        // MS1 — forward the always-on correlation id so a fan-out stays traceable.
        // Source is the sanitised, resolved req._ginaReqId (never a raw inbound
        // header); a caller that set x-request-id explicitly always wins.
        if (
            local.req && local.req._ginaReqId
            && typeof(requestOptions.headers['x-request-id']) == 'undefined'
        ) {
            requestOptions.headers['x-request-id'] = local.req._ginaReqId;
        }

        var browser = require(''+ scheme);

        try {
             const response = await new Promise((resolve, reject) => {
                const req = browser.get(requestOptions, (res) => {
                    // Vérification du status HTTP (optionnel mais conseillé)
                    if (res.statusCode >= 400) {
                        res.destroy(); // release the undrained IncomingMessage — nobody will consume it
                        return reject(new Error(`Server responded with ${res.statusCode}`));
                    }
                    resolve(res);
                });

                // Capture l'erreur de connexion (ECONNREFUSED, etc.)
                req.on('error', reject);
            });

            // We need this before piping so we can send back to the requester the final response
            local.res.setHeader('content-type', contentType + '; charset='+ local.options.conf.encoding);
            local.res.setHeader('content-disposition', opt.contentDisposition);
            if (opt.fileSize) {
                local.res.setHeader('content-length', opt.fileSize);
            }

            await pipeline(response, local.res);
            if ( typeof(cb) != 'undefined' ) {
                cb(false)
            }
        } catch (err) {
            if (err.code === 'ECONNREFUSED') {
                let helpMessage = '\nSwitching [SCOPE] for testing? \nCheck if your document url matches the current scope & env\nbefore calling Controller::downloadFromURL(url, opt)\n=> ' + url;
                helpMessage += '\n\nHere is a suggested fix to add in your logic: \n';
                helpMessage += `
// Override for local scope when switching env
if ( /^local$/i.test(process.env.NODE_SCOPE) ) {
    var ctx = getContext();
    var envHostname = ctx.gina.config.envConf['api'][ctx.env].hostname;
    var re = new RegExp('^'+ envHostname);
    if (!re.test(file.url) ) {
        var urlHostname = file.url.match(/^[a-z]+:\/\/[^/:]+(?::\d+)?/)[0];
        file.url = file.url.replace(new RegExp('^' + urlHostname), envHostname);
    }
}`;
                err.message = (err.message || "") + helpMessage;
                err.error = err.message;
            }

            if ( typeof(cb) != 'undefined' ) {
                return cb(err)
            }
            self.throwError(local.res, 500, err);
        }

    } // EO this.downloadFromURL()


    /**
     * Download to targeted filename.ext - Will create target if new
     * Use `cb` callback or `onComplete` event
     *
     *      - Will trigger on frontend : Failed to load resource: Frame load interrupted
     *        because there is no `res.end()`: whitch is normal, we want to stay on the referrer page
     *
     *      - To avoid this, add to your download link the attribute `data-gina-link`
     *        This will convert the regular HTTP Request to an XML Request
     *
     * N.B.: the `content-disposition` header carries the file's basename as
     * an RFC 6266 quoted-string (see `formatAttachmentDisposition`).
     *
     * @param {string} filename
     **/
    this.downloadFromLocal = function(filename) {

        // #B38 — released-response guard (see #B31): a terminal exit (redirect()/
        // renderTEXT()/throwError()/a render-error path) nulled the per-request refs.
        // downloadFromLocal is terminal — it streams a file as the response — so a
        // released instance means the response is already out; a no-op return is correct
        // (a live request is unaffected: the guard is skipped while the refs exist).
        if ( local.res == null ) {
            return;
        }

        var file            = filename.split(/\//g).pop();
        var ext             = file.split(/\./g).pop()
            , contentType   = null
        ;

        if ( typeof(local.options.conf.server.coreConfiguration.mime[ext]) != 'undefined' ) {

            contentType = local.options.conf.server.coreConfiguration.mime[ext];
            local.res.setHeader('content-type', contentType);
            local.res.setHeader('content-disposition', formatAttachmentDisposition(file));

            var filestream = fs.createReadStream(filename);
            filestream.pipe(local.res);

        } else { // extension not supported
            self.throwError(local.res, 500, new Error('[ '+ ext +' ] Extension not supported. Ref.: gina/core mime.types'));
            return;
        }
    }


    /**
     * Serve a stored object over HTTP with full Range support — the read-side
     * companion of `store()`'s driver-routed upload path (#STO1).
     *
     * Terminal: renders the bytes (via `renderStream`) or ends the response
     * itself (304/416), or routes through `throwError` (404/500). The whole
     * HTTP protocol dance is owned here so applications never re-implement it:
     *
     *  - `stat()`-gated: an unknown/released key answers 404; on the `stream`
     *    strategy a finalize-heal residue (row write failed, bytes readable)
     *    also 404s until the idempotent finalize heals the row.
     *  - Strong validators: `ETag: "<key>"` (storage keys are immutable — every
     *    strategy publishes via temp+rename and no in-place mutation API
     *    exists) + `Last-Modified` from the publish time.
     *  - Conditional GET: `If-None-Match` matching the key ETag → 304, no
     *    driver read.
     *  - Range (GET only, gated on `driver.capabilities.ranges`): a single
     *    `bytes=` range → 206 with `Content-Range`/exact `Content-Length`;
     *    unsatisfiable → 416 + `Content-Range: bytes *\/<size>`; multi-range /
     *    other units / garbage → the full 200 (RFC-sanctioned ignore).
     *    `If-Range` honours the Range only on an exact validator match —
     *    anything unevaluable degrades to the full 200, fail-safe.
     *  - `Accept-Ranges: bytes` advertised whenever the driver can serve them.
     *  - Content-Type: `opts.contentType` verbatim (the app's informed choice),
     *    else the STORED type with active-content downgrade — it is
     *    uploader-supplied, so `text\/html`/`svg`/`xml`/`javascript` fall back
     *    to `application\/octet-stream` (stored-XSS fail-closed). Every
     *    response carries `X-Content-Type-Options: nosniff`.
     *  - Caching: `Cache-Control: private, max-age=31536000, immutable` by
     *    default (correct for immutable-per-key objects; `private` keeps
     *    shared caches out of the application's authorization), overridable
     *    verbatim via `opts.cacheControl`.
     *  - HEAD answers headers-only (full-size accounting, no driver read).
     *  - OFFLOAD (`capabilities.offload`, the `s3` adapter): GET/HEAD answer
     *    **307** to a short-lived presigned URL instead of proxying the bytes
     *    — after the 304 check, with the facade's decisions riding the URL as
     *    signed `response-*` overrides (the DOWNGRADED content type included,
     *    so the stored-XSS guard holds when the provider serves). Range goes
     *    with the client to the provider, which answers 206/416 natively. The
     *    redirect itself is `no-store` (it outlives no signature); the
     *    payload's caching policy rides `response-cache-control`.
     *    `opts.offload: false` forces the proxy path (`get`/`getRange`) —
     *    private buckets, IP-gated egress, or byte-level control.
     *
     * Works identically on both engines: headers/status ride `local.res`, and
     * the byte emission is `renderStream`'s two arms.
     *
     * @param {string}  driverName            - The `settings.storage` driver name (as `store()` routed it).
     * @param {string}  key                   - The opaque storage key (from the `store()` result slot).
     * @param {object}  [opts]                - Serving options.
     * @param {string}  [opts.contentType]    - Explicit Content-Type; served verbatim, bypasses the downgrade.
     * @param {string}  [opts.cacheControl]   - Explicit Cache-Control; replaces the immutable default.
     * @param {boolean} [opts.download]       - `true` → `Content-Disposition: attachment`.
     * @param {string}  [opts.filename]       - Download filename (implies attachment); defaults to the stored originalName.
     * @param {boolean} [opts.offload]        - `false` → proxy the bytes even on an offload-capable
     *                                          driver (no redirect). Default: offload when the
     *                                          driver can.
     * @returns {void}
     *
     * @example
     * // a document route: GET /files/:id — Range, 304 and HEAD handled for free
     * this.download = function(req, res) {
     *     var self = this;
     *     var doc  = getDocFromDb(req.params.id);   // { storageKey, mime, name }
     *     self.serveFromStorage('media', doc.storageKey, { contentType: doc.mime });
     * };
     *
     * @example
     * // force a download dialog with a safe filename
     * self.serveFromStorage('media', record.storageKey, { download: true, filename: 'report-2026.pdf' });
     */
    this.serveFromStorage = function(driverName, key, opts) {
        // #B31/#B38 family — released-response guard: a prior terminal exit
        // nulled the per-request refs; a live request is unaffected.
        if ( local.res == null ) {
            return;
        }
        opts = opts || {};

        var request  = local.req;
        var response = local.res;
        var method   = ( request && request.method ) ? request.method.toUpperCase() : 'GET';

        var driver = null;
        try {
            driver = lib.storage.get(driverName);
        } catch (acquireErr) {
            // not configured / unknown driver — an app config error, never a 404
            return self.throwError(response, 500, acquireErr);
        }

        /**
         * #B1073 — every header below is set inside a storage driver's own
         * event-loop callback, outside the action's synchronous frame, so a
         * throw there (a header value Node refuses on HTTP/1.1, as a stored
         * name above U+00FF did) escaped as an `uncaughtException` and the
         * framework exited the bundle. Run each callback through this guard: a
         * throw answers 500 through `throwError` instead. The serving headers
         * already set (the object's strong ETag, the immutable caching) are
         * removed first, so the error response never carries them. A throw
         * after the response was released is logged and dropped.
         *
         * @inner
         * @param {function} fn - The driver callback.
         * @returns {function} The guarded callback (same arguments, same `this`).
         */
        var guardServeCallback = function(fn) {
            return function() {
                try {
                    return fn.apply(this, arguments);
                } catch (serveErr) {
                    if ( local.res == null ) {
                        console.error('[ Controller ] serveFromStorage(): error after the response was released: '+ ( ( serveErr && serveErr.stack ) || serveErr ));
                        return;
                    }
                    if ( !response.headersSent && typeof(response.removeHeader) == 'function' ) {
                        ['etag', 'last-modified', 'accept-ranges', 'cache-control', 'content-disposition', 'content-range', 'content-length'].forEach(function(h) {
                            response.removeHeader(h);
                        });
                    }
                    return self.throwError(response, 500, serveErr);
                }
            };
        };

        driver.stat(key, guardServeCallback(function onServeStat(statErr, meta) {
            // re-guard after the async hop (the #M1/#B37 discipline)
            if ( local.res == null ) {
                return;
            }
            if ( statErr ) {
                return self.throwError(response, 500, statErr);
            }
            if ( !meta ) {
                return self.throwError(response, 404, new Error('serveFromStorage(): no object for key `' + key + '` on driver `' + driverName + '`'));
            }

            var size         = meta.size;
            var contentType  = _resolveServedContentType(opts.contentType, meta.contentType);
            var etag         = '"' + key + '"';
            var lastModified = ( typeof(meta.createdAt) == 'number' ) ? new Date(meta.createdAt).toUTCString() : null;
            var rangesOn     = !!( driver.capabilities && driver.capabilities.ranges );

            /**
             * Headers every serve outcome shares (200/206/304/416/HEAD).
             * Applied only once an outcome is decided, so a driver error can
             * still route through `throwError` with no Range headers leaked.
             *
             * @inner
             * @returns {void}
             */
            var setCommonHeaders = function() {
                response.setHeader('x-content-type-options', 'nosniff');
                response.setHeader('etag', etag);
                if ( lastModified ) {
                    response.setHeader('last-modified', lastModified);
                }
                if ( rangesOn ) {
                    response.setHeader('accept-ranges', 'bytes');
                }
                response.setHeader('cache-control',
                    ( typeof(opts.cacheControl) == 'string' && opts.cacheControl !== '' )
                        ? opts.cacheControl
                        : 'private, max-age=31536000, immutable'
                );
                if ( opts.download === true || typeof(opts.filename) == 'string' ) {
                    // the stored originalName is uploader-supplied: strip control
                    // chars so setHeader cannot throw on CR/LF (header injection)
                    var _fname = String(opts.filename || meta.originalName || 'download').replace(/[\x00-\x1f\x7f]/g, '');
                    response.setHeader('content-disposition', formatAttachmentDisposition(_fname));
                }
            };

            // Conditional GET — If-None-Match vs the strong key ETag (weak
            // comparison per RFC 9110, hence indexOf: a W/-prefixed echo matches).
            var inm = ( request && request.headers ) ? request.headers['if-none-match'] : null;
            if ( inm && ( method === 'GET' || method === 'HEAD' )
                && ( inm === '*' || String(inm).indexOf(etag) > -1 )
            ) {
                setCommonHeaders();
                response.statusCode = 304;
                local.req = null; local.res = null; local.next = null;
                return response.end();
            }

            // #STO1 s3 — OFFLOAD: an offload-capable driver hands the byte
            // transfer to its provider through a short-lived presigned URL.
            // Runs AFTER the 304 check (the key ETag needs no presign) and
            // carries this facade's decisions into the PROVIDER's response as
            // signed response-* overrides — the DOWNGRADED content type
            // included, which is what keeps the stored-XSS guard intact when
            // the provider serves the bytes. Range is deliberately NOT
            // evaluated here: the client re-issues it against the redirect
            // target and the provider answers 206/416 natively. 307 preserves
            // the method (HEAD stays HEAD). The redirect itself is `no-store`
            // — a cached redirect would outlive its signature — while the
            // payload's caching policy rides response-cache-control.
            var offloadOn = !!( driver.capabilities && driver.capabilities.offload ) && ( opts.offload !== false );
            if ( offloadOn && ( method === 'GET' || method === 'HEAD' ) ) {
                var wantsAttachment = ( opts.download === true || typeof(opts.filename) == 'string' );
                driver.resolve(key, {
                    contentType  : contentType,
                    download     : wantsAttachment,
                    filename     : wantsAttachment
                        ? String(opts.filename || meta.originalName || 'download').replace(/[\x00-\x1f\x7f]/g, '')
                        : undefined,
                    cacheControl : ( typeof(opts.cacheControl) == 'string' && opts.cacheControl !== '' )
                        ? opts.cacheControl
                        : 'private, max-age=31536000, immutable'
                }, guardServeCallback(function onServeResolve(resolveErr, resolved) {
                    if ( local.res == null ) {
                        return;
                    }
                    if ( resolveErr ) {
                        return self.throwError(response, ( resolveErr.code === 'STORAGE_NO_OBJECT' ) ? 404 : 500, resolveErr);
                    }
                    if ( !resolved || resolved.kind !== 'url' || typeof(resolved.url) != 'string' ) {
                        // capability said offload, resolve() answered something
                        // else — a driver contract violation, surfaced loudly
                        // rather than silently degraded to the proxy path.
                        return self.throwError(response, 500, new Error('serveFromStorage(): driver `' + driverName + '` declares capabilities.offload but resolve() returned no `{kind:\'url\'}` — driver contract violation'));
                    }
                    response.setHeader('x-content-type-options', 'nosniff');
                    response.setHeader('cache-control', 'private, no-store');
                    response.setHeader('location', resolved.url);
                    response.statusCode = 307;
                    local.req = null; local.res = null; local.next = null;
                    return response.end();
                }));
                return;
            }

            // HEAD — full-size accounting, headers only, no driver read; the
            // renderStream HEAD branch ends the response without a body.
            if ( method === 'HEAD' ) {
                setCommonHeaders();
                response.setHeader('content-length', String(size));
                response.statusCode = response.statusCode || 200;
                return self.renderStream(null, contentType);
            }

            // Range evaluation — GET only, and only when the driver can serve
            // ranges (capability-gated: an offloading adapter that cannot is
            // transparently answered with the full 200).
            var range = null;
            if ( method === 'GET' && rangesOn && request && request.headers && request.headers.range ) {
                var ifRange   = request.headers['if-range'];
                var ifRangeOk = true;
                if ( typeof(ifRange) == 'string' && ifRange !== '' ) {
                    // exact validator match only; anything unevaluable → full 200
                    ifRangeOk = ( ifRange === etag ) || ( lastModified != null && ifRange === lastModified );
                }
                if ( ifRangeOk ) {
                    range = _parseRangeHeader(request.headers.range, size);
                }
            }

            if ( range && range.unsatisfiable ) {
                setCommonHeaders();
                response.setHeader('content-range', 'bytes */' + size);
                response.statusCode = 416;
                local.req = null; local.res = null; local.next = null;
                return response.end();
            }

            /**
             * Apply the decided outcome's headers and stream the bytes.
             * Runs only in a driver-success callback (headers-on-success).
             *
             * @inner
             * @param {number} status       - 200 or 206.
             * @param {object} extraHeaders - Outcome-specific headers.
             * @param {object} readable     - The driver's byte stream.
             * @returns {void}
             */
            var sendStream = function(status, extraHeaders, readable) {
                if ( local.res == null ) {
                    return;
                }
                setCommonHeaders();
                for (var h in extraHeaders) {
                    response.setHeader(h, extraHeaders[h]);
                }
                response.statusCode = status;
                return self.renderStream(readable, contentType);
            };

            if ( range ) {
                driver.getRange(key, range.start, range.end, guardServeCallback(function onServeRange(rErr, readable) {
                    if ( local.res == null ) {
                        return;
                    }
                    if ( rErr ) {
                        // post-stat race (cas grace expiry, vanished file) → 404;
                        // anything else is an I/O anomaly → 500
                        return self.throwError(response, ( rErr.code === 'STORAGE_NO_OBJECT' ) ? 404 : 500, rErr);
                    }
                    sendStream(206, {
                        'content-range'  : 'bytes ' + range.start + '-' + range.end + '/' + size,
                        'content-length' : String(range.end - range.start + 1)
                    }, readable);
                }));
                return;
            }

            driver.get(key, guardServeCallback(function onServeGet(gErr, readable) {
                if ( local.res == null ) {
                    return;
                }
                if ( gErr ) {
                    return self.throwError(response, ( gErr.code === 'STORAGE_NO_OBJECT' ) ? 404 : 500, gErr);
                }
                sendStream(200, { 'content-length': String(size) }, readable);
            }));
        }));
    }


    /**
     * Store file(s) to a targeted directory - Will create target if new
     * You only need to provide the destination path
     * Use `cb` callback or `onComplete` event
     *
     * Files are published atomically (temp sibling + rename — #B223), so a
     * reader never observes a partially-written file under the final name.
     *
     * #STO1 (slice 1) — a file whose upload group carries a `driver` key
     * (`settings.json > upload.groups.<name>.driver`) is published through the
     * named `settings.storage` driver instead of moving to `target`; its result
     * entry then carries an OPAQUE `key` (+ `group`, `driver`, and the layer's
     * on-disk `size`) and NO `filename` — read it back via
     * `gina.storage(driver)`. Files in groups without a `driver` keep the
     * historical move path byte-for-byte, and one call may mix both kinds
     * (result slots stay 1:1 with the input array). `target` may be `null`
     * ONLY when every file routes to a driver.
     *
     * @param {?string} target is the upload dir destination (required when any
     *   file is NOT driver-routed)
     * @param {array} [files]
     *
     * @callback [cb]
     *  @param {Error|boolean} error - `false` on success; the real move/publish
     *    `Error` on failure (`No file to upload` only when there was nothing to
     *    store)
     *  @param {array} files
     *
     * @returns {{onComplete: function}|undefined} the fluent handle when `cb`
     *   is omitted OR is not a function (`null` included, #B480) —
     *   `store(target).onComplete(cb)`, delivering to that call's callback
     *   alone (#B475) — or `undefined` when a function `cb` is provided.
     *   `onComplete()` throws a `TypeError` synchronously when given a
     *   non-function (#B480): fail fast at the caller's line rather than
     *   inside an fs callback.
     *
     * @example
     * // store the request's uploaded files, surfacing the real failure cause
     * self.store(uploadDir, req.files, function onStored(err, files) {
     *     if (err) {
     *         // err.code carries the filesystem diagnostic (EACCES, ENOSPC, ENOENT, ...)
     *         return self.throwError(500, err);
     *     }
     *     self.renderJSON({ files: files });
     * });
     *
     * @example
     * // a driver-routed group's entries carry a storage key, not a path
     * self.store(uploadDir, req.files, function onStored(err, files) {
     *     if (err) { return self.throwError(500, err); }
     *     // files[i] = { file, filename, size, type, encoding }        (moved)
     *     // files[i] = { file, group, driver, key, size, type, encoding } (driver-routed)
     *     self.renderJSON({ files: files });
     * });
     *
     * @example
     * // fluent form — no callback argument: chain .onComplete(cb).
     * // #B420: the declaration is deliberately NOT `async` — this handle must
     * // be returned synchronously; an `async` wrapper would hand back a
     * // Promise carrying no `onComplete`.
     * self.store(uploadDir).onComplete(function onStored(err, files) {
     *     if (err) { return self.throwError(500, err); }
     *     self.renderJSON({ files: files });
     * });
     * */
    this.store = function(target, files, cb) {

        // #STO1 — per-group storage-driver routing (slice 1). Group config is
        // read DIRECTLY off the request's resolved bundle conf (a getConfig()
        // call would clone the whole settings block per store() call); only the
        // literal `driver` string is consumed here — every placeholder-bearing
        // upload key stays boot-side territory.
        var _uploadGroups = ( local.options
            && local.options.conf
            && local.options.conf.content
            && local.options.conf.content.settings
            && local.options.conf.content.settings.upload
            && local.options.conf.content.settings.upload.groups
        ) ? local.options.conf.content.settings.upload.groups : null;

        /**
         * Resolve a file record's upload group to its configured storage driver
         * name, or `null` when the group is not driver-routed.
         *
         * A record with no `group` routes as `untagged` — the same default the
         * multipart gate applies — which also covers caller-synthesized file
         * lists that never went through the parser.
         *
         * @inner
         * @param {object} fileRecord - A `req.files`-shaped record.
         * @returns {?string} The driver name, or `null` (historical move path).
         */
        var getFileDriverName = function(fileRecord) {
            var g = ( fileRecord && fileRecord.group ) ? fileRecord.group : 'untagged';
            if ( _uploadGroups
                && _uploadGroups[g]
                && typeof(_uploadGroups[g].driver) == 'string'
                && _uploadGroups[g].driver.length > 0
            ) {
                return _uploadGroups[g].driver;
            }
            return null;
        };

        /**
         * Publish driver-routed entries through `lib/storage`, sequentially —
         * mirroring `movefiles`: abort on the FIRST failure, keep
         * already-published objects, and tolerate a source consumed by the
         * upload tmp-cleanup timer AFTER a successful publish (ENOENT).
         *
         * Each entry's pre-filled result slot receives the layer's opaque `key`
         * and its on-disk `size` on publish.
         *
         * @inner
         * @param {object[]} entries - `{ record, fileName, driverName, slot }` tuples.
         * @param {function} done - `done(err)` — `false` once every entry published.
         * @returns {void}
         */
        var putfiles = function(entries, done) {
            var e = 0;
            var next = function() {
                if ( e >= entries.length ) {
                    return done(false);
                }
                var entry  = entries[e];
                var driver = null;
                try {
                    driver = lib.storage.get(entry.driverName);
                } catch (resolveErr) {
                    return done(resolveErr);
                }
                driver.put(fs.createReadStream(entry.record.path), {
                    originalName : entry.fileName,
                    contentType  : entry.record.type
                }, function (putErr, putRes) {
                    if (putErr) {
                        return done(putErr);
                    }
                    try {
                        fs.unlinkSync(entry.record.path);
                    } catch (unlinkErr) {
                        // the source vanishing AFTER a successful publish is not
                        // a failure (e.g. the upload tmp-cleanup timer took it)
                        if (unlinkErr.code != 'ENOENT') {
                            return done(unlinkErr);
                        }
                    }
                    entry.slot.key  = putRes.key;
                    entry.slot.size = putRes.size;
                    ++e;
                    next();
                });
            };
            next();
        };

        var start = function(target, files, cb) {

            if (arguments.length == 2 && typeof(arguments[1]) == 'function' ) {
                var cb = arguments[1];
            }

            // #B38 — released-response guard (see #B31): the documented
            // `store(target).onComplete(cb)` form calls start() SYNCHRONOUSLY from the
            // returned wrapper, OUTSIDE the store() body, so on a released request
            // (the per-request refs nulled by a terminal exit) this is a SIGTERM bundle
            // kill — not the non-fatal async class. Notify through cb, then bail.
            // #B480 — cb is always a function here; the former `else { self.emit('uploaded', …) }` arm is gone.
            if ( local.req == null ) {
                var _releasedErr = new Error('Controller::store — response already released');
                cb(_releasedErr);
                return;
            }

            if ( typeof(files) == 'undefined' || typeof(files) == 'function' ) {
                files = local.req.files
            }

            var uploadedFiles = [];

            // #B546 — shadow-proof own-property count; see the note in setOptions().
            if ( typeof(files) == 'undefined' || ownCount(files) == 0 ) {
                cb(new Error('No file to upload'))
            } else {
                // saving files
                var uploadDir   = null
                    , list      = []
                    , i         = 0
                    , folder    = null;

                // #STO1 — partition FIRST: a driver-routed file never touches
                // `target`, so the target dir is only required — and only
                // created — when at least one file stays on the historical
                // move path.
                var fileName    = null
                    , routed    = []
                    , unrouted  = [];
                for (var len = files.length; i < len; ++i ){

                    fileName = files[i].filename || files[i].originalFilename

                    var _driverName = getFileDriverName(files[i]);
                    if ( _driverName ) {
                        // slot filled now so the result keeps 1:1 index parity
                        // with `files`; `key`/`size` land on publish
                        uploadedFiles[i] = {
                            file        : fileName,
                            group       : ( files[i].group ) ? files[i].group : 'untagged',
                            driver      : _driverName,
                            key         : null,
                            size        : files[i].size,
                            type        : files[i].type,
                            encoding    : files[i].encoding
                        };
                        routed.push({ record: files[i], fileName: fileName, driverName: _driverName, slot: uploadedFiles[i] });
                        continue;
                    }
                    unrouted.push({ record: files[i], fileName: fileName, slotIndex: i });
                }

                if ( unrouted.length && (target == null || target === '') ) {
                    // #STO1 — an all-routed call may omit the target; a call
                    // with files on the move path cannot
                    var _targetErr = new Error('Controller::store — a target directory is required: `'+ unrouted[0].fileName +'` (group `'+ (( unrouted[0].record.group ) ? unrouted[0].record.group : 'untagged') +'`) is not routed to a storage driver');
                    cb(_targetErr)
                    return;
                }

                if ( unrouted.length ) {
                    uploadDir   = new _(target);
                    folder      = uploadDir.mkdirSync();
                }

                if (folder instanceof Error) {
                    cb(folder)
                } else {
                    // files list
                    for (var u = 0, uLen = unrouted.length; u < uLen; ++u ){

                        list[u] = {
                            source: unrouted[u].record.path,
                            target: _(uploadDir.toString() + '/' + unrouted[u].fileName)
                        };

                        uploadedFiles[unrouted[u].slotIndex] = {
                            file        : unrouted[u].fileName,
                            filename    : list[u].target,
                            size        : unrouted[u].record.size,
                            type        : unrouted[u].record.type,
                            encoding    : unrouted[u].record.encoding
                        };

                    }

                    movefiles(0, local.res, list, function (err) {
                        if (err) {
                            // #B223 — surface the REAL move error: every failure used
                            // to be reported as the fabricated empty-upload message,
                            // masking the actual filesystem diagnostics (ENOSPC,
                            // EACCES, a vanished source, ...)
                            var _moveErr = ( err instanceof Error ) ? err : new Error(String(err));
                            cb(_moveErr)
                        } else {
                            // #STO1 — then the driver-routed files; abort on the
                            // first failure, keep already-published objects (the
                            // mover's partial-success semantics — no rollback)
                            putfiles(routed, function (putErr) {
                                if (putErr) {
                                    var _putErr = ( putErr instanceof Error ) ? putErr : new Error(String(putErr));
                                    cb(_putErr)
                                } else {
                                    cb(false, uploadedFiles)
                                }
                            })
                        }
                    })
                }
            }
        }

        // #B480 — mint the handle for ANY non-function cb, `null` included, mirroring
        // query()'s guard: `store(target, files, null)` used to fall into the callback
        // branch and lose its outcome to an event nobody listened to. start() is
        // therefore only ever entered with a function, so its seven former
        // `else { emit('uploaded', …) }` arms are gone — nothing in-tree ever
        // listened to that event and it was never a documented @fires.
        if ( typeof(cb) != 'function' ) {

            return {
                onComplete : function(cb){
                    // #B480 — fail fast at the caller's line: a non-function would otherwise
                    // reach start()'s delivery sites inside fs callbacks, where the TypeError
                    // is an uncaughtException, not a caught error.
                    if ( typeof(cb) != 'function' ) {
                        throw new TypeError('Controller::store — onComplete expects a function, got ' + ( cb === null ? 'null' : typeof(cb) ));
                    }
                    // #B475 — deliver through the callback path: a per-call channel,
                    // no listener left on the shared instance emitter (the .on() this
                    // used to register was never removed, so a later store() on the
                    // same instance re-invoked every earlier callback with its result)
                    start(target, files, cb)
                }
            }
        } else {
            start(target, files, cb)
        }
    }


    /**
     * Query
     *
     * Allows you to act as a proxy between your frontend and a 1/3 API
     * */
    function sha256(s) {
        return crypto.createHash('sha256').update(s).digest('base64');
    }
    local.query.data = {};
    local.query.options = {
        // Must be an IP
        host                : undefined,
        // cname of the host e.g.: `www.google.com` or `localhost`
        hostname            : undefined,
        // e.g.: /test.html
        path                : undefined,
        // #80 by default but can be 3000 or <bundle>@<project>/<environment>
        port                : 80,
        // POST|GET|PUT|DELETE|HEAD
        method              : 'GET',
        // `"username:password"` — minted into an `Authorization: Basic` header
        // before dispatch on BOTH transports (#B465); a caller-supplied
        // authorization header wins.
        auth                : undefined,
        keepAlive           : true,
        // Simultanous active conns
        maxSockets          : 100,
        keepAliveMsecs      : 1000,
        // Only keep 10 open conn while idle
        maxFreeSockets      : 10,
        // Set to false to ignore certificate verification when requesting on https (443)
        // Same as process.env.NODE_TLS_REJECT_UNAUTHORIZED = "1";
        rejectUnauthorized  : true,
        headers             : {
            'content-type': 'application/json',
            'content-length': local.query.data.length
        },
        // Will try x3 (0, 1, 2). Hard ceiling is 10 (see retry handler) to bound timer accumulation under sustained failure.
        maxRetry            : 2,
        // #B53 — when true, allow auto-retry of a non-safe method (POST/PUT/PATCH/DELETE) after
        // a post-send transient failure. Default false: only safe methods (GET/HEAD/OPTIONS/TRACE)
        // auto-retry, so a request the upstream already executed is never silently re-run. Opt in
        // per call only when the target endpoint is genuinely replay-safe. See isRetryableMethod().
        retryUnsafe         : false,
        // Socket inactivity timeout — accepts "30s", "500ms", "1m" or a number (ms)
        requestTimeout      : "10s",
        agent               : false/**,
        checkServerIdentity: function(host, cert) {
            // Make sure the certificate is issued to the host we are connected to
            const err = tls.checkServerIdentity(host, cert);
            if (err) {
                return err;
            }

            // Pin the public key, similar to HPKP pin-sha25 pinning
            const pubkey256 = 'pL1+qb9HTMRZJmuC/bB/ZI9d302BYrrqiVuRyW+DGrU=';
            if (sha256(cert.pubkey) !== pubkey256) {
                const msg = 'Certificate verification error: ' +
                    `The public key of '${cert.subject.CN}' ` +
                    'does not match our pinned fingerprint';
                return new Error(msg);
            }

            // Pin the exact certificate, rather then the pub key
            const cert256 = '25:FE:39:32:D9:63:8C:8A:FC:A1:9A:29:87:' +
                'D8:3E:4C:1D:98:DB:71:E4:1A:48:03:98:EA:22:6A:BD:8B:93:16';
            if (cert.fingerprint256 !== cert256) {
                const msg = 'Certificate verification error: ' +
                    `The certificate of '${cert.subject.CN}' ` +
                    'does not match our pinned fingerprint';
                return new Error(msg);
            }

            // This loop is informational only.
            // Print the certificate and public key fingerprints of all certs in the
            // chain. Its common to pin the public key of the issuer on the public
            // internet, while pinning the public key of the service in sensitive
            // environments.
            do {
                console.debug('Subject Common Name:', cert.subject.CN);
                console.debug('  Certificate SHA256 fingerprint:', cert.fingerprint256);

                hash = crypto.createHash('sha256');
                console.debug('  Public key ping-sha256:', sha256(cert.pubkey));

                lastprint256 = cert.fingerprint256;
                cert = cert.issuerCertificate;
            } while (cert.fingerprint256 !== lastprint256);

        }*/

    };

    /**
     * #B399 — own an async app-callback rejection at every query delivery seam.
     * `query()` delivers outcomes to the app through a Node-style callback (or
     * the `{onComplete}` facade registering one): a SYNC throw inside that
     * callback is caught by the success-delivery guards, but an `async`
     * callback's rejected promise passed through every bare `callback(...)` /
     * `cb(...)` delivery unowned — no response, the request hung to
     * client/proxy timeout, and the only trace floated to the process-level
     * rejection handler (same class as the reserved-action hook half of
     * #B399). Every app-callback delivery expression is wrapped with this
     * helper: a thenable return gets a `.catch` routing to the same
     * `throwError` shape the sync-delivery catches build (flat 500 — parity
     * with those guards). Sync behaviour at every wrapped site is
     * byte-unchanged, plain callbacks mint zero promises, and a callback that
     * already responded before rejecting is absorbed by the #B31
     * released-response guard (warn + ignore).
     *
     * @inner
     * @param {*} result - the app callback's return value
     * @returns {*} `result`, unchanged
     */
    var _ownAsyncCbRejection = function(result) {
        if ( result && typeof(result.then) == 'function' ) {
            result.catch(function(asyncErr) {
                var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
                var msg = 'Controller Query Exception on async callback rejection.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r' + ( asyncErr && (asyncErr.stack || asyncErr.message) || String(asyncErr) );
                var exception = new Error(msg);
                exception.status = 500;
                self.throwError(exception);
            });
        }
        return result;
    };

    /**
     * Owns a SYNCHRONOUS app-callback throw on a transport-error delivery (#B402).
     * The error-path deliveries had no try/catch at all: on the event/timer-frame
     * sites a sync throw escaped to the process handler (lib/proc.js emerg + SIGTERM
     * -- a whole-bundle kill on both engines for consumer bundles), and on the
     * caller-frame sites it re-entered the query-scope catch, invoking the app
     * callback a second time with its own exception. Same exception shape as the
     * sync-delivery catches, distinct marker, flat 500; the #ERRREF ref and pairing
     * line are minted inside throwError itself.
     *
     * @inner
     * @param {*} syncErr - whatever the app callback threw
     * @returns {boolean|undefined} the self.throwError(exception) return value
     */
    var _ownSyncCbThrow = function(syncErr) {
        var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
        var msg = 'Controller Query Exception on transport-error callback throw.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r' + ( syncErr && (syncErr.stack || syncErr.message) || String(syncErr) );
        var exception = new Error(msg);
        exception.status = 500;
        return self.throwError(exception);
    };

    /**
     * Build the per-call delivery adapter behind the fluent `{onComplete}`
     * handle (#B475). Reproduces the contract the former emitter-side facades
     * gave the application: a JSON-looking string body is parsed, a
     * single-argument error delivery (#B404) reaches `cb(err)`, a known
     * non-2xx status reaches `cb(data)`, success reaches `cb(false, data)`,
     * and a native or typed `Error` — the bare shape the callback path hands
     * over on a transport or pre-transport failure — is wrapped as the
     * `{status, error}` object the fluent form documents (`err.status` when
     * the error carries one, 500 otherwise). A synchronous throw inside `cb`
     * is answered by the same "while catching back" 500 as the callback path;
     * a rejected thenable is owned by `_ownAsyncCbRejection`. Returns nothing,
     * so the delivering site's own async-rejection wrap around its callback
     * never sees the thenable a second time.
     *
     * @inner
     * @param {function} cb - The application callback registered through `onComplete`
     * @returns {function} `deliver(err, data)` — invoked by the per-call channel
     */
    var _fluentDelivery = function(cb) {
        return function deliverToFluentCallback(err, data) {
            if ( typeof(data) == 'string' && /^(\{|%7B|\[{)|\[\]/.test(data) ) {
                try {
                    data = JSON.parse(data)
                } catch (parseErr) {
                    data = {
                        status    : 500,
                        error     : data
                    }
                }
            }
            // a bare Error (transport or pre-transport failure) rides the
            // {status, error} wrap the fluent form has always delivered
            if ( err instanceof Error ) {
                err = { status: err.status || 500, error: err };
            }
            try {
                // #B404 — error deliveries are single-argument (`cb(err)` on
                // failure, `cb(false, data)` on success): with `data` undefined
                // the payload rides the error slot
                if ( typeof(data) == 'undefined' ) {
                    _ownAsyncCbRejection(cb(err));
                    return;
                }
                if ( data.status && !/^2/.test(data.status) && typeof(local.options.conf.server.coreConfiguration.statusCodes[data.status]) != 'undefined') {
                    _ownAsyncCbRejection(cb(data));
                    return;
                }
                _ownAsyncCbRejection(cb(err, data));
            } catch (e) {
                var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
                var msg = 'Controller Query Exception while catching back.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r' + e.stack;
                var exception = new Error(msg);
                exception.status = 500;
                self.throwError(exception);
            }
        };
    };

    /**
     * Make an outbound HTTP/HTTPS request from a controller action.
     *
     * Accepts arguments in any of these forms:
     * - `query(options, data, callback)`
     * - `query(options, callback)`
     * - `query(options, data)` — returns a handle exposing `onComplete(cb)`.
     *   Since #B475 the handle is a PER-CALL channel: concurrent fluent
     *   queries on one controller each deliver to their own callback, every
     *   registration fires (`onComplete()` returns the handle, so it chains),
     *   a registration made after the call settled still fires on the next
     *   tick, and the handle comes back on EVERY path — a synchronous failure
     *   (missing host, unreadable certificate, open circuit, a nested-render
     *   refusal) reaches `cb(err)` on the next tick instead of throwing at the
     *   call site. `query#complete`
     *   is emitted on the controller only when nothing consumed the outcome
     *   (no callback, no `onComplete`), one tick after settlement.
     *   The handle is NOT a thenable — to `await`, promisify the call the way
     *   the framework does internally:
     *   `await require('util').promisify(self.query)(options, {})`.
     *   A non-2xx upstream status rejects the promisified call with the plain
     *   `{status, error, message}` object; a connection failure rejects with a
     *   native `Error`. The status is the body's `status` when the upstream
     *   sent one. Otherwise a 4xx or 5xx that the status-code map knows is
     *   read from the response's status line (#B984): `error` is the map's
     *   label and `message` the body text, the JSON text, or the label for an
     *   empty body. Up to 0.7.6 such an answer was a success; a status the map
     *   does not know (599) still is.
     *   An HTTP/1.1 call that reaches `requestTimeout` fails with a native
     *   `Error` coded `ETIMEDOUT`, `status` 503 and `retryCount` (#B969), so
     *   the handle and `throwError(err)` answer 503, as for an HTTP/2 timeout
     *   (a `GinaHttp2Error` coded `TIMEOUT`).
     *   `onComplete(cb)` itself delivers err-first (#B404): on failure
     *   `cb(err)` with `data` undefined — a plain `{status, error}` object for
     *   a non-2xx status or a transport failure, a native `Error` for a
     *   pre-transport failure (missing host, unreadable certificate, open
     *   circuit, nested-render refusal) — and on success `cb(false, data)`.
     *
     * The success `data` is the upstream body as the client parsed it — a
     * JSON-shaped body becomes an object, anything else stays a string — and
     * is the same over HTTP/1.1 and HTTP/2: a body without `status` arrives
     * without one. Before #P47 F6 the HTTP/2 client added `status: 200` to such
     * a body and logged a warn on every call.
     *
     * A query issued while the controller is rendering from another required
     * controller (`renderingStack` deeper than one frame — the required
     * controller shares the caller's options object) is refused without
     * contacting the upstream (#B479): the callback receives an `Error` whose
     * `code` is `NESTED_RENDER` — in-line in the callback form, on the next
     * tick through the handle — and the handle still comes back.
     *
     * An `async` callback's rejected promise is owned at every delivery seam
     * (#B399): it answers 500 instead of leaving the request hanging.
     *
     * @param {object}   options          - Request options (host, port, path, method, …).
     *   `options.auth` (`"user:password"`) is minted into an `Authorization: Basic`
     *   header on both transports before dispatch; a caller-supplied
     *   `authorization` header wins (#B465).
     *   `options.body` (Buffer | string, #B489) is sent verbatim under the caller's
     *   own `headers['content-type']` (defaulting to `application/octet-stream`) on
     *   both transports — the json labelling and the HTTP/2 incoming content-type
     *   relabel are both skipped. `data` must then be empty (`BODY_AND_DATA`); any
     *   other body type is refused (`BODY_TYPE`). Both refusals are synchronous and
     *   the upstream is never contacted.
     * @param {object}   [data]           - The values to send. A PUT, POST or PATCH sends
     *   them as a JSON body (#B952: PATCH included). Any other method (GET, HEAD, DELETE, …)
     *   sends them in the query string only, with no body (#B945): each key once, an object
     *   value as its JSON text; joined with `&` when `options.path` already holds a query
     *   string, and a key that query string already holds is not appended again — the
     *   path's value travels. A PUT, POST or PATCH whose `headers['content-type']` is not
     *   JSON, text or form-encoded keeps the older shape: the values in the query string and
     *   as the body.
     * @param {function} [callback]       - `callback(err, result)` — omit (or pass `null`) to get the onComplete handle
     * @fires SuperController#query.complete only from the one-tick fallback, when nothing consumed the outcome (no callback, no `onComplete`) — the two transport handlers never emit
     * @returns {void|object} `undefined` in callback form; the `{onComplete}` handle otherwise — on every path, including the synchronous failures (#B475) and the nested-render refusal (#B479)
     * @example
     * // GET: the values travel in the query string, once; the path's own `page` wins
     * self.query({ hostname: 'api-internal', path: '/items?page=2', method: 'GET' },
     *     { page: 5, tag: 'new' }, function(err, result) { ... });   // GET /items?page=2&tag=new
     *
     * // PATCH: the values travel as a JSON body
     * self.query({ hostname: 'api-internal', path: '/items/42', method: 'PATCH' },
     *     { title: 'Renamed' }, function(err, result) { ... });      // body {"title":"Renamed"}
     */
    // replaced: arguments object — use named params (#P23)
    this.query = function(options, data, callback) {
        var err = null;
        if ( typeof(data) == 'function' ) {
            callback = data;
            data = {};
        }
        data = data || {};
        // #B475 — the fluent form gets ONE per-call delivery channel. A missing
        // (or null) callback used to mean "emit `query#complete` on the shared
        // instance emitter", which the `{onComplete}` facades consumed with a
        // destructive `removeAllListeners` + `once`: a second fluent query on
        // the same instance evicted the first listener (its callback never
        // fired, the survivor could receive the other call's payload), and the
        // synchronous failure paths returned emit()'s boolean instead of the
        // handle. Now every fluent query rides the callback path — every
        // delivery guard and every retry carries this channel — and query()
        // returns the handle on every path. The event still fires, one tick
        // after settlement, when nothing consumed the outcome (a discarded
        // handle, a direct listener): the documented "if omitted, emits".
        var _handle = undefined;
        if ( typeof(callback) != 'function' ) {
            var _fluentCbs = [], _settledArgs = null;
            _handle = {
                onComplete: function(cb) {
                    // #B485 — fail fast at the caller's line, mirroring store()'s
                    // registration guard (#B480): a non-function used to be minted
                    // into a deliverer whose call threw inside _fluentDelivery's own
                    // try/catch and came back as a "Query Exception while catching
                    // back" 500 blaming the application callback.
                    if ( typeof(cb) != 'function' ) {
                        throw new TypeError('Controller::query — onComplete expects a function, got ' + ( cb === null ? 'null' : typeof(cb) ));
                    }
                    var deliver = _fluentDelivery(cb);
                    _fluentCbs.push(deliver);
                    if (_settledArgs) { // registered after the call settled
                        var lateArgs = _settledArgs;
                        process.nextTick(function() { deliver.apply(null, lateArgs); });
                    }
                    return _handle;
                }
            };
            callback = function perCallDelivery(err, data) {
                var args = arguments;
                if (_fluentCbs.length) {
                    _settledArgs = args;
                    for (var i = 0, len = _fluentCbs.length; i < len; ++i) {
                        _fluentCbs[i].apply(null, args);
                    }
                    return;
                }
                // nothing registered yet — a synchronous failure settling before
                // `.onComplete()` could run, or a handle nobody chained on: hold
                // one tick, then deliver if a callback arrived, else emit
                process.nextTick(function() {
                    _settledArgs = args;
                    if (_fluentCbs.length) {
                        for (var i = 0, len = _fluentCbs.length; i < len; ++i) {
                            _fluentCbs[i].apply(null, args);
                        }
                        return;
                    }
                    if (args.length > 1) {
                        self.emit('query#complete', args[0], args[1]);
                    } else {
                        self.emit('query#complete', args[0]);
                    }
                });
            };
        }
        // preventing multiple call of self.query() when controller is rendering from another required controller
        if (
            typeof(local.options) != 'undefined'
            && typeof(local.options.renderingStack) != 'undefined'
            && local.options.renderingStack.length > 1
        ) {
            // #B479 — this exit handed back a bare boolean and delivered nothing:
            // the callback form never fired and the fluent chain threw on it. A
            // refused query now settles like every other synchronous failure
            // (#B475): a coded Error reaches the per-call channel — in-line for
            // the callback form, next tick through the handle — under both
            // owners, the handle comes back, and the upstream is never contacted.
            // No emitter fallback: after the minting above `callback` is always
            // a function here.
            err = new Error('SuperController::query() refused: the controller is rendering from another required controller (renderingStack depth '+ local.options.renderingStack.length +')');
            err.code = 'NESTED_RENDER';
            try {
                _ownAsyncCbRejection(callback(err))
            } catch (_syncCbErr) {
                _ownSyncCbThrow(_syncCbErr);
            }
            return _handle;
        }
        // by default
        self.isProcessingError = false;

        // H3: critical flag — extract before merge() so it is never forwarded as an HTTP header.
        // When critical: false, HTTP/2 errors are swallowed (log-only) rather than propagating
        // to the caller or triggering throwError. Use for fire-and-forget calls like
        // updateLastLoginDate() where a background failure must not kill the user-facing response.
        var isCritical = typeof options.critical === 'boolean' ? options.critical : true;
        delete options.critical; // not an HTTP option — remove before merge/clean

        // #H12 — outbound priority OPTION, extracted BEFORE the merge/clone below for
        // the same reason as `critical`: on HTTP/2 every non-pseudo key left on
        // `options` is folded into the wire headers unless denylisted, so a `priority`
        // option would ship as a header named `priority` carrying an object. It is
        // resolved further down — after gina's own header injections — by
        // lib.priority.resolveOutbound().
        var _prioOption = options.priority;
        delete options.priority;

        // #B489 — raw-body pass-through: a Buffer or string sent as-is under the caller's
        // own content-type. Extracted HERE, before the clone/merge below, for the same
        // reason `critical` is: JSON.clone() recurses into any object, so a Buffer left on
        // `options` would come out of the clone as a plain object of bytes.
        var rawBody    = options.body;
        var hasRawBody = ( typeof(rawBody) != 'undefined' && rawBody !== null );
        // Whether the CALLER labelled it: defaultOptions below fills content-type with the
        // json mime, so after the merge an unlabelled raw body is indistinguishable from a
        // deliberately json-labelled one. Decided here, while options is still the caller's.
        var hasRawBodyCT = !!( hasRawBody && options.headers && options.headers['content-type'] );
        delete options.body;
        if ( hasRawBody && !Buffer.isBuffer(rawBody) && typeof(rawBody) != 'string' ) {
            err = new Error('SuperController::query() `body` must be a Buffer or a string, got ' + typeof(rawBody));
            err.code = 'BODY_TYPE';
            try {
                _ownAsyncCbRejection(callback(err))
            } catch (_syncCbErr) {
                _ownSyncCbThrow(_syncCbErr);
            }
            return _handle;
        }

        var queryData           = {}
            , defaultOptions    = local.query.options
            , path              = options.path
            , browser           = null
        ;

        // Priority chain — all checks must run BEFORE merge(defaultOptions), which fills in "10s":
        //   1. options.requestTimeout  — explicit call-site override (highest priority)
        //   2. req.routing.queryTimeout — per-route default from routing.json
        //   3. "10s" from defaultOptions (lowest, filled by merge below)

        // Fall back to the calling route's queryTimeout if still not set.
        if (
            typeof options.requestTimeout === 'undefined'
            && typeof local.req !== 'undefined' && local.req
            && local.req.routing
            && local.req.routing.queryTimeout
        ) {
            options.requestTimeout = local.req.routing.queryTimeout;
        }

        // options must be used as a copy in case of multiple calls of self.query(options, ...)
        options = merge(JSON.clone(options), defaultOptions);
        // replaced: for...in + delete — build filtered copy (#P22, #P20)
        var cleanedOptions = {};
        var optionKeys = Object.keys(options);
        for (var oi = 0; oi < optionKeys.length; ++oi) {
            if ( typeof(options[optionKeys[oi]]) != 'undefined' && options[optionKeys[oi]] != undefined) {
                cleanedOptions[optionKeys[oi]] = options[optionKeys[oi]];
            }
        }
        options = cleanedOptions;

        // #B465 — mint Authorization from `auth`, then drop the option.
        // Node's `request()` consumed `auth` on HTTP/1.x only; on HTTP/2 the
        // option-copy loop forwarded it as a literal `auth:` header (the strip
        // set did not list it) and no Authorization was ever minted — credential
        // disclosure in a nonstandard header plus silently-unperformed auth.
        // Minting here and deleting the option gives both transports identical
        // wire bytes through one code path. A caller-supplied authorization
        // header always wins (node behaved the same way on HTTP/1.x). The block
        // reads `options` and the global `Buffer` only — keep it self-contained.
        if ( typeof(options.auth) != 'undefined' ) {
            if ( typeof(options.auth) == 'string' && options.auth != '' ) {
                if ( !options.headers ) {
                    options.headers = {};
                }
                var _hasAuthorizationHeader = false;
                var _authHeaderKeys = Object.keys(options.headers);
                for (var _ahi = 0; _ahi < _authHeaderKeys.length; ++_ahi) {
                    if ( _authHeaderKeys[_ahi].toLowerCase() == 'authorization' ) {
                        _hasAuthorizationHeader = true;
                        break;
                    }
                }
                if ( !_hasAuthorizationHeader ) {
                    options.headers.authorization = 'Basic ' + Buffer.from(options.auth).toString('base64');
                }
            }
            // Deleted unconditionally — an empty or malformed credential must
            // not leak as a header either.
            delete options.auth;
        }
        // end #B465

        // Normalize requestTimeout to ms once — covers both HTTP/1 and HTTP/2 paths.
        if (typeof options.requestTimeout !== 'undefined') {
            options.requestTimeout = parseTimeout(options.requestTimeout);
        }

        if (self.isCacheless() || self.isLocalScope() ) {
            options.rejectUnauthorized = false;
        }

        if ( !options.host && !options.hostname ) {
            err = new Error('SuperController::query() needs at least a `host IP` or a `hostname`');
            try {
                _ownAsyncCbRejection(callback(err))
            } catch (_syncCbErr) {
                _ownSyncCbThrow(_syncCbErr);
            }
            return _handle;
        }


        
        if ( hasRawBody ) {
            // #B489 — the raw body travels verbatim; data beside it has no wire form and is
            // refused rather than silently dropped.
            if ( data && typeof(data) == 'object' && Object.keys(data).length > 0 ) {
                err = new Error('SuperController::query() refused: `body` and a non-empty `data` were both given');
                err.code = 'BODY_AND_DATA';
                try {
                    _ownAsyncCbRejection(callback(err))
                } catch (_syncCbErr) {
                    _ownSyncCbThrow(_syncCbErr);
                }
                return _handle;
            }
            queryData = rawBody;
            // read by the HTTP/2 request prep (skips the incoming content-type relabel);
            // listed in _NON_HTTP_OPTS so it never becomes a header
            options._rawBody = true;
        // #B546 — shadow-proof own-property count; see the note in setOptions().
        } else if ( typeof(data) != 'undefined' &&  ownCount(data) > 0) {

            queryData = '?';
            // TODO - if 'application/json' && method == (put|post)
            // #B952 — a PATCH carries a body as PUT and POST do. It took the query-string branch
            // below, which put its data in the path AND sent the `?k=v` string as the body under
            // the json label set further down, so a gina receiver answered 500 (« Could not parse
            // application/json PATCH body ») and the request never reached its action.
            // was: if ( ['put', 'post'].indexOf(options.method.toLowerCase()) >-1 && /(text\/plain|application\/json|application\/x\-www\-form)/i.test(options.headers['content-type']) ) {
            if ( ( ['put', 'post'].indexOf(options.method.toLowerCase()) >-1 || /^patch$/i.test(options.method) ) && /(text\/plain|application\/json|application\/x\-www\-form)/i.test(options.headers['content-type']) ) {
                // Send the body as raw JSON. The wire content-type is forced to
                // application/json below, and the receiving parser (server.js
                // processRequestData) reads application/json verbatim — so the body must
                // NOT be percent-encoded. RFC5987 value-encoding is defined for HTTP
                // header values (e.g. filename*=), not request bodies; applying it here
                // produced a body the framework's own parser rejected.
                queryData = JSON.stringify(data)
            } else {
                //Sample request.
                //options.path = '/updater/start?release={"version":"0.0.5-dev","url":"http://10.1.0.1:8080/project/bundle/repository/archive?ref=0.0.5-dev","date":1383669077141}&pid=46493';
                // do not alter the orignal data
                // replaced: for...in — use Object.keys() (#P22)
                var tmpData = JSON.clone(data);
                var dataKeys = Object.keys(tmpData);
                // #B945 — the path can already hold a query string: a getRoute() url carries
                // the values its own url does not (a forward's static param, a validator rule's
                // data), and a caller may write one. The keys it holds are read here so the
                // data below joins that query string instead of opening a second `?` — which a
                // standard parser reads as part of the previous value (`?k=v?x=1` gives
                // `k = 'v?x=1'`) — and so a key the path already holds is not appended again:
                // the path's value travels, and a forward route's static param stays static.
                var _pathQueryAt = ( typeof(options.path) == 'string' ) ? options.path.indexOf('?') : -1;
                var _pathKeys = Object.create(null);
                if ( _pathQueryAt > -1 ) {
                    var _pathPairs = options.path.substring(_pathQueryAt + 1).split('&');
                    for (var pi = 0; pi < _pathPairs.length; ++pi) {
                        var _pathKey = _pathPairs[pi].split('=')[0];
                        if ( !_pathKey ) {
                            continue;
                        }
                        try {
                            _pathKey = decodeURIComponent(_pathKey);
                        } catch (_keyDecodeErr) {
                            // a malformed escape: the key is compared as written
                        }
                        _pathKeys[_pathKey] = true;
                    }
                }
                for (var di = 0; di < dataKeys.length; ++di) {
                    var d = dataKeys[di];
                    if ( _pathKeys[d] === true ) {
                        continue;
                    }
                    if ( typeof(tmpData[d]) == 'object') {
                        tmpData[d] = JSON.stringify(tmpData[d]);
                    }
                    queryData += d + '=' + encodeRFC5987ValueChars(tmpData[d]) + '&';
                }

                queryData = queryData.substring(0, queryData.length-1);
                queryData = queryData.replace(/\s/g, '%20');

                // was: options.path += queryData;
                if ( queryData.length > 1 ) {
                    if ( _pathQueryAt > -1 ) {
                        options.path += ( /[?&]$/.test(options.path) ? '' : '&' ) + queryData.substring(1);
                    } else {
                        options.path += queryData;
                    }
                }
                // #B945 — a GET, HEAD or DELETE keeps its data in the query string only. The
                // same `?k=v` string also went out as its body, under the json label set further
                // down, and a receiver reads it nowhere: gina fills `req.get` and `req.delete`
                // from the query string. A PUT, POST or PATCH sent under another content type
                // keeps the body it had.
                if ( !/^(put|post|patch)$/i.test(options.method) ) {
                    queryData = '';
                }
            }

        } else {
            queryData = ''
        }


        // #B489 — a raw body keeps the caller's own label; the forcing below belongs to
        // the data-encoded path, whose wire form really is json (or the MSIE text/plain).
        if ( !hasRawBody ) {
            // Internet Explorer override
            if ( local.req != null && /msie/i.test(local.req.headers['user-agent']) ) {
                options.headers['content-type'] = 'text/plain';
            } else {
                options.headers['content-type'] = local.options.conf.server.coreConfiguration.mime['json'];
            }
        } else if ( !hasRawBodyCT ) {
            options.headers['content-type'] = 'application/octet-stream'; // #B489 — unlabelled raw bytes
        }

        // if ( typeof(local.req.headers.cookie) == 'undefined' && typeof(local.res._headers['set-cookie']) != 'undefined' ) { // useful for CORS : forward cookies from the original request
        //     //options.headers.cookie = local.req.headers.cookie;
        //     var originalResponseCookies = local.res._headers['set-cookie'];
        //     options.headers.cookie = [];
        //     for (var c = 0, cLen = originalResponseCookies.length; c < cLen; ++c) {
        //         options.headers.cookie.push(originalResponseCookies[c])
        //     }
        // }

        // adding gina headers
        if ( local.req != null && typeof(local.req.ginaHeaders) != 'undefined' ) {
            // replaced: for...in — use Object.keys() + cache property ref (#P22, #P24)
            var formHeaders = local.req.ginaHeaders.form;
            var formKeys = Object.keys(formHeaders);
            for (var fi = 0; fi < formKeys.length; ++fi) {
                var h = formKeys[fi];
                var k = h.charAt(0).toUpperCase() + h.substring(1);
                options.headers['X-Gina-Form-' + k] = formHeaders[h];
            }
        }

        var ctx             = getContext()
            , protocol      = null
            , scheme        = null
            // #B65 — prefer THIS request's proxy classification (per-request slot) over
            // the sticky worker-global latch, so the internal-call forward reflects the
            // triggering request; fall back to the global for req-less callers.
            , isProxyHost   = ( local.req && typeof(local.req._ginaIsProxyHost) != 'undefined' ) ? local.req._ginaIsProxyHost : ( getContext('isProxyHost') || false )
            , bundle        = null
            , webroot       = options.webroot || ctx.gina.config.envConf[ctx.bundle][ctx.env].server.webroot;// bundle servers's webroot by default
        ;
        // cleanup options.path
        if (/\:\/\//.test(options.path)) {

            var hArr    = options.path.split(/^(https|http)\:\/\//);
            var domain  = hArr[1] +'://';
            var host    = hArr[2].split(/\//)[0];
            var port    = parseInt(host.split(/\:/)[1] || 80);

            options.port = port;
            options.host = domain + host.replace(':'+port, '');
            options.path = options.path
                                .replace(options.host, '')
                                .replace(':'+port, '');
        }

        // if ( typeof(options.protocol) == 'undefined' ) {
        //     options.protocol = ctx.gina.config.envConf[ctx.bundle][ctx.env].server.protocol;
        // }

        // retrieve protocol & scheme: if empty, take the bundles protocol
        protocol    = options.protocol || ctx.gina.config.envConf[ctx.bundle][ctx.env].server.protocol;// bundle servers's protocol by default
        protocol    = protocol.match(/[.a-z 0-9]+/ig)[0];
        scheme      = options.scheme || ctx.gina.config.envConf[ctx.bundle][ctx.env].server.scheme;// bundle servers's scheme by default
        scheme      = scheme.match(/[a-z 0-9]+/ig)[0];

        // retrieve credentials
        if ( typeof(options.ca) == 'undefined' || ! options.ca ) {
            options.ca  = ctx.gina.config.envConf[ctx.bundle][ctx.env].server.credentials.ca;
        }

        //retrieving dynamic host, hostname & port
        if ( /\@/.test(options.hostname) ) {

            bundle              = ( options.hostname.replace(/(.*)\:\/\//, '') ).split(/\@/)[0];
            // No shorcut possible because conf.hostname might differ from user inputs
            options.host        = ctx.gina.config.envConf[bundle][ctx.env].host.replace(/(.*)\:\/\//, '').replace(/\:\d+/, '');
            options.hostname    = ctx.gina.config.envConf[bundle][ctx.env].hostname;
            options.port        = ctx.gina.config.envConf[bundle][ctx.env].server.port;
            options.protocol    = options.protocol ||  ctx.gina.config.envConf[bundle][ctx.env].server.protocol;
            options.scheme      = ctx.gina.config.envConf[bundle][ctx.env].server.scheme;

            // retrieve credentials
            if ( typeof(options.ca) == 'undefined' || ! options.ca ) {
                options.ca = ctx.gina.config.envConf[bundle][ctx.env].server.credentials.ca;
            }
        }

        if ( typeof(options.protocol) == 'undefined' ) {
            options.protocol = protocol
        }
        if ( typeof(options.scheme) == 'undefined' ) {
            options.scheme = scheme
        }

        // reformating scheme
        if( !/\:$/.test(options.scheme) ) {
            options.scheme += ':';
        }

        if (isProxyHost) {
            // #B65 — forward THIS request's proxied host (per-request slot), falling back
            // to the worker-global for req-less callers (released-response / ws-query).
            // X-Forwarded-Host
            options.headers['x-forwarded-host'] = ( local.req && local.req._ginaProxyHost ) ? local.req._ginaProxyHost : process.gina.PROXY_HOST;
            // X-Forwarded-Proto
            options.headers['x-forwarded-proto'] = process.gina.PROXY_SCHEME;
        }

        // #H12 — RFC 9218 Priority on the outbound call. ONE site covers both
        // transports and every retry (options.headers travels into browser.request()
        // on HTTP/1 and into the HTTP/2 header fold alike) and self.forward(), which
        // delegates here. Four rungs, first hit wins: a caller-set header (any casing)
        // is left alone; `priority: false` sends nothing; an explicit `priority` option
        // is normalized and never falls through; a PRESENT inbound header propagates —
        // RFC 9218 is end-to-end, so a sub-request made on behalf of a `u=0` page is
        // itself `u=0`. local.req is null-guarded like every forward in this function
        // (a released response, #B31).
        var _prioHeader = lib.priority.resolveOutbound({
            headers : options.headers,
            option  : _prioOption,
            inbound : ( local.req != null ) ? local.req.priority : null
        });
        if ( _prioHeader ) {
            if ( !options.headers ) { options.headers = {}; }
            options.headers['priority'] = _prioHeader;
        }

        // #QI — propagate Inspector profiling to the target bundle so it
        // captures queries and timeline entries for cross-bundle propagation.
        // #INS10 — also propagate to the target bundle during a prod instrumentation window.
        if ((process.gina && process.gina._inspectorWindowUntil > Date.now()) || (_isDev && process.gina._inspectorActive)) {
            options.headers['x-gina-inspector'] = 'true';
        }

        if ( ctx.gina.config.envConf[ctx.bundle][ctx.env].server.resolvers.length > 0 ) {
            var resolversColl = new Collection(ctx.gina.config.envConf[ctx.bundle][ctx.env].server.resolvers);
            options.nameservers = resolversColl.findOne({ scope: process.env.NODE_SCOPE}).nameservers;
            resolversColl = null;
        }

        try {
            options.queryData = queryData;

            // #FI — save target bundle name before clearing (for Flow label)
            if (_isDev && bundle) {
                options._targetBundle = bundle;
            }
            bundle = null;

            // TODO - Add preferred communication method option: cCurl or HTTP
            // return handleCurlRequest(options, callback);

            var protocolVersion = ~~options.protocol.match(/\/(.*)$/)[1].replace(/\.\d+/, '');
            var httpLib =  options.protocol.match(/^(.*)\//)[1] + ( (protocolVersion >= 2) ? protocolVersion : '' );
            if ( !/http2/.test(httpLib) && /https/.test(options.scheme) ) {
                httpLib += 's';
            }

            // #MS5 — per-authority circuit breaker (opt-in: settings.json
            // `server.query.circuitBreaker`, boot-resolved onto the engine
            // instance by server.js `start()`). Gating happens HERE, above the
            // protocol dispatch, so an open circuit rejects before any
            // connection, retry or pre-flight machinery runs: the #B34/#B52/#B53
            // invariants inside the handlers are untouched, and retries can
            // never hammer an open circuit.
            var _cbConf = self.serverInstance && self.serverInstance._queryCircuitBreaker;
            if ( _cbConf && _cbConf.enabled ) {
                var _cbAuthority = options.hostname + ':' + options.port;
                var _cbEntry     = _getCircuitEntry(_cbAuthority);
                var _cbGate      = _circuitAdmit(_cbEntry, _cbConf, isCritical);
                if ( !_cbGate.admitted ) {
                    var _cbErr = new GinaCircuitOpenError(_cbAuthority, _cbGate.retryAfterMs);
                    if (!isCritical) {
                        // mirror the H3 `_swallowIfNonCritical` contract: log-only, no callback
                        console.warn('[QUERY][circuit-open][non-critical] swallowed '+ (options.method || '') +' '+ (options.path || '') +' to '+ _cbAuthority);
                        return _handle;
                    }
                    try {
                        _ownAsyncCbRejection(callback(_cbErr));
                    } catch (_syncCbErr) {
                        _ownSyncCbThrow(_syncCbErr);
                    }
                    return _handle;
                }
                // every admitted query records its outcome: since #B475 `callback` is
                // always a function here (the fluent form rides the per-call channel),
                // so a half-open probe is observable in both forms and nothing has to
                // release the slot early
                var _cbOriginalCallback = callback;
                var _cbSettled = false;
                callback = function onCircuitObservedOutcome(err) {
                    if (!_cbSettled) { // record once, whatever the terminal
                        _cbSettled = true;
                        _circuitRecord(_cbEntry, _cbConf, _cbGate.probe, err);
                    }
                    return _cbOriginalCallback.apply(this, arguments);
                };
            }

            browser = require(''+ httpLib);
            // #FI — capture query call start time for Flow timeline
            if (_isDev && local._timeline) {
                options._timelineStart = Date.now();
            }
            if ( /http2/.test(httpLib) ) {
                handleHTTP2ClientRequest(browser, options, callback, 0, isCritical);
            } else {
                handleHTTP1ClientRequest(browser, options, callback);
            }
            return _handle;

        } catch(err) {
            try {
                _ownAsyncCbRejection(callback(err))
            } catch (_syncCbErr) {
                _ownSyncCbThrow(_syncCbErr);
            }
            return _handle;
        }
    }

    // var handleCurlRequest = async function(opt, callback) {

    //     var body = null;
    //     // https://docs.couchbase.com/server/current/n1ql-rest-query/index.html#Request
    //     var cmd = [
    //         '$(which curl)'
    //     ];

    //     if (!opt.rejectUnauthorized) {
    //         // (SSL) This option explicitly allows curl to perform "insecure" SSL connections and transfers
    //         // same as --insecure
    //         cmd.splice(1,0,'-k');
    //     }

    //     // method
    //     if ( !/get/i.test(opt.method) ) {
    //         cmd.splice(1,0,'-X '+ opt.method.toUpperCase() );
    //     }


    //     if ( /(post|put)/i.test(opt.method) && opt.queryData.length > 0) {
    //         cmd.push('-d '+ opt.queryData );
    //         body = Buffer.from(opt.queryData);
    //         opt.headers['content-length'] = body.length;
    //     } else if (
    //         /get/i.test(opt.method)
    //         && typeof(opt.headers['content-length']) != 'undefined'
    //     ) {
    //         delete opt.headers['content-length'];
    //     }

    //     if ( opt.headers.count() > 0) {
    //         for (let h in opt.headers) {
    //             cmd.splice(1,0,'-H "'+ h +': '+ opt.headers[h] +'"');
    //         }
    //     }

    //     // resolvers
    //     if (opt.nameservers) {
    //         resolver.setServers(opt.nameservers);
    //         await resolver
    //             .resolve4(opt.host)
    //             .catch( function onResolverErr(e) {
    //                 var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
    //                 var msg = 'Could not resolve with these `settings.server.resolvers`:\n'+ opt.nameservers.toString() +'\n' + e.stack+ '\nController Query Exception while catching back.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r';
    //                 var exception = new Error(msg);
    //                 exception.status = 500;
    //                 return self.throwError(exception);
    //             })
    //             .then( function onResolved(ips) {
    //                 if ( typeof(ips) == 'undefined' || !Array.isArray(ips) || !ips.length ) {
    //                     var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
    //                     var e = new Error('`Unable to resolve ${opt.host}`');
    //                     var msg = 'Please check`settings.server.resolvers`:\n'+ opt.nameservers.toString() +'\n'+ e.stack + 'Controller Query Exception while catching back.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r';
    //                     var exception = new Error(msg);
    //                     exception.status = 500;
    //                     return self.throwError(exception);
    //                 }
    //                 for (let i=0, len=ips.length; i<len; i++) {
    //                     // e.g.: --resolve www.example.com:443:127.0.0.1
    //                     cmd.push('--resolve '+ opt.host +':'+ opt.port +':'+ ips[i]);
    //                 }
    //             });
    //     }




    //     cmd.push('-v "'+ opt.hostname + opt.path +'"');

    //     // Default maxBuffer is 200KB (=> 1024 * 200)
    //     // Setting it to 10MB - preventing: stdout maxBuffer length exceeded
    //     var maxBuffer = (1024 * 1024 * 10);
    //     exec(cmd.join(' '), { maxBuffer: maxBuffer }, function onResult(err, dataStr, infos) {
    //         var error = null;
    //         if (err) {
    //             try {
    //                 // by default
    //                 error = new Error('[ CONTROLLER ][ CURL#query ] request aborted\n'+ err.stack);
    //                 if (
    //                     typeof(err.message) != 'undefined'
    //                     && /Failed to connect/i.test(err.message)
    //                 ) {
    //                     var port = getContext('gina').ports[opt.protocol][opt.scheme.replace(/\:/, '')][ opt.port ];
    //                     error.accessPoint = port;
    //                     error.message = 'Could not connect to [ ' + error.accessPoint + ' ].\nThe `'+port.split(/\@/)[0]+'` bundle is offline or unreachable.\n';
    //                 }
    //                 console.error(error.stack);
    //                 if ( typeof(callback) != 'undefined' ) {
    //                     callback(error)
    //                 } else {
    //                     self.emit('query#complete', error)
    //                 }
    //             } catch (e) {
    //                 // console.error(e.stack);
    //                 var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
    //                 var msg = 'Controller Query Exception while catching back.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r' + e.stack;
    //                 var exception = new Error(msg);
    //                 exception.status = 500;
    //                 self.throwError(exception);
    //             }
    //             return;
    //         }


    //         try {
    //             let data = JSON.parse(dataStr);
    //             if ( typeof(data) == 'undefined' ) {
    //                 data = {}
    //             }
    //             if ( typeof(callback) != 'undefined' ) {
    //                 callback(err, data)
    //             } else {
    //                 self.emit('query#complete', err, data)
    //             }
    //         } catch (e) {
    //             // _err.stack = '[ CONTROLLER ][ CURL#query ] onCallbackError: '+ e.stack;
    //             // console.error(e.stack);
    //             var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
    //             var msg = 'Controller Query Exception while catching back.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r' + e.stack;
    //             var exception = new Error(msg);
    //             exception.status = 500;
    //             self.throwError(exception);
    //             return;
    //         }
    //     });
    // }

    // var handleHTTP1ClientRequestv2 = function (browser, options, callback) {
    //     var agent = new browser.Agent({ keepAlive: true });
    //     var options = {
    //         host: options.host,
    //         port: options.port,
    //         path: options.path,
    //         method: 'GET',
    //         agent: agent
    //     };

    //     var req = browser.request(options, function(res) {
    //         var str = "";
    //         var err = false;
    //         res.on('data', function (chunk) {
    //             str += chunk;
    //         });
    //         res.on('end', function () {
    //             // done
    //             return callback( err, data );
    //         });
    //     });
    //     req.write('');
    //     req.end();
    //     req.on('error', function(error) {
    //         err = error
    //     });
    // };

    /**
     * Error surfaced by `query()` when the target authority's circuit is OPEN (#MS5).
     *
     * Minted ABOVE the HTTP/1.x / HTTP/2 dispatch — before any connection attempt,
     * retry or pre-flight PING runs — so it applies identically to both client
     * paths. The field shape mirrors `GinaHttp2Error` (`code`, `retryable`,
     * `status`, `retryCount`) so machine consumers can switch on `code` without
     * caring which transport would have been used; the name is protocol-neutral
     * on purpose.
     *
     * @constructor
     * @param {string} authority    - `hostname:port` whose circuit is open
     * @param {number} retryAfterMs - Milliseconds until the next half-open probe may be admitted (0 = a probe slot is free now)
     */
    function GinaCircuitOpenError(authority, retryAfterMs) {
        Error.call(this);
        this.name    = 'GinaCircuitOpenError';
        this.message = 'Controller::query() circuit is OPEN for [ '+ authority +' ] — failing fast'+ ( retryAfterMs > 0 ? ' (next probe allowed in '+ retryAfterMs +'ms)' : '' );
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, GinaCircuitOpenError);
        } else {
            this.stack = (new Error(this.message)).stack;
        }
        this.code         = 'CIRCUIT_OPEN';
        this.retryable    = false;
        this.status       = 503;
        this.retryCount   = 0;
        this.authority    = authority;
        this.retryAfterMs = retryAfterMs;
    }
    GinaCircuitOpenError.prototype             = Object.create(Error.prototype);
    GinaCircuitOpenError.prototype.constructor = GinaCircuitOpenError;

    /**
     * Transport-failure classifier for the #MS5 circuit breaker.
     *
     * Counts ONLY errors that indicate the upstream (or the path to it) is
     * unhealthy: every `GinaHttp2Error` (all of its codes are transport-class —
     * post-#B34 an application response, whatever its status, flows through the
     * SUCCESS terminus as data, never as `err`) plus the HTTP/1.x socket-level
     * codes, checked on `err.code` and `err.cause.code` (the HTTP/1.x error path
     * annotates both shapes). Anything else — a caller bug surfacing through the
     * sync dispatch `catch`, a malformed option, an app-level error — is NEUTRAL:
     * it neither trips nor resets the circuit, because it says nothing about
     * upstream health.
     *
     * @inner
     * @param   {*} err - Whatever the client path surfaced to the query callback
     * @returns {boolean} `true` when the error counts toward opening the circuit
     */
    var _CB_TRANSPORT_CODES = /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|EHOSTUNREACH|ENETUNREACH)$/;
    var _isCircuitTransportFailure = function(err) {
        if (!err) return false;
        if (err.name === 'GinaHttp2Error') return true;
        var code = err.code || (err.cause && err.cause.code);
        return _CB_TRANSPORT_CODES.test(String(code || ''));
    };

    /**
     * Lazily fetch (or mint) the per-authority breaker entry (#MS5).
     *
     * State lives on the SERVER instance — the same home as `_http2Sessions` —
     * because dev mode re-requires this module per request (see the #B52 note):
     * module- or controller-level state would reset on every hot-reload, while
     * instance state survives reloads and dies on restart, which is exactly the
     * lifetime circuit state wants. Entries are keyed per distinct
     * `hostname:port`; query targets come from bundle config and app code (a
     * trusted surface), so cardinality is not attacker-controlled.
     *
     * @inner
     * @param   {string} authority - `hostname:port`
     * @returns {object} `{ state, consecutiveFailures, openedAt, probeInFlight }`
     */
    var _getCircuitEntry = function(authority) {
        if (!self.serverInstance._queryCircuitBreakers) {
            self.serverInstance._queryCircuitBreakers = {};
        }
        var registry = self.serverInstance._queryCircuitBreakers;
        if (!registry[authority]) {
            registry[authority] = { state: 'closed', consecutiveFailures: 0, openedAt: 0, probeInFlight: false };
        }
        return registry[authority];
    };

    /**
     * Admission decision for one outgoing query under the #MS5 breaker.
     *
     * Runs the lazy OPEN → HALF-OPEN transition first (the breaker owns NO
     * timers: elapsed time is computed on access), then answers:
     *
     *  - CLOSED            → admit
     *  - OPEN, cooling     → reject, reporting the remaining cooldown
     *  - OPEN, cooled down → become HALF-OPEN and fall through
     *  - HALF-OPEN         → admit exactly ONE probe, and only for a CRITICAL
     *    request: a non-critical failure is swallowed by `_swallowIfNonCritical`
     *    (its callback never fires), so a non-critical probe could never report
     *    back and would wedge `probeInFlight` forever. Everything else is
     *    rejected until the probe settles.
     *
     * @inner
     * @param   {object}  entry      - Breaker entry from `_getCircuitEntry()`
     * @param   {object}  conf       - Resolved policy (`failureThreshold`, `cooldownMs`)
     * @param   {boolean} isCritical - The query's H3 criticality flag
     * @returns {object}  `{ admitted, probe, retryAfterMs }`
     */
    var _circuitAdmit = function(entry, conf, isCritical) {
        if (entry.state === 'open') {
            var elapsed = Date.now() - entry.openedAt;
            if (elapsed < conf.cooldownMs) {
                return { admitted: false, probe: false, retryAfterMs: conf.cooldownMs - elapsed };
            }
            entry.state = 'half-open';
            entry.probeInFlight = false;
        }
        if (entry.state === 'half-open') {
            if (entry.probeInFlight || !isCritical) {
                return { admitted: false, probe: false, retryAfterMs: 0 };
            }
            entry.probeInFlight = true;
            return { admitted: true, probe: true, retryAfterMs: 0 };
        }
        return { admitted: true, probe: false, retryAfterMs: 0 };
    };

    /**
     * Record one settled query outcome against its authority's circuit (#MS5).
     *
     *  - success             → CLOSED, counter reset (a settling probe closes the circuit)
     *  - transport failure   → counter + 1; reaching `failureThreshold` — or failing
     *                          the half-open probe — re-opens with a fresh cooldown
     *  - neutral (non-transport) error → releases a probe slot but otherwise
     *    changes nothing (see `_isCircuitTransportFailure`)
     *
     * @inner
     * @param {object}  entry   - Breaker entry
     * @param {object}  conf    - Resolved policy
     * @param {boolean} isProbe - Whether this outcome settles the half-open probe
     * @param {*}       err     - The callback's error argument (`false` on success — see §9's sentinel)
     */
    var _circuitRecord = function(entry, conf, isProbe, err) {
        if (isProbe) {
            entry.probeInFlight = false;
        }
        if (!err) {
            entry.state = 'closed';
            entry.consecutiveFailures = 0;
            return;
        }
        if ( !_isCircuitTransportFailure(err) ) {
            return; // neutral — caller bug or app-level error
        }
        entry.consecutiveFailures++;
        if (isProbe || entry.consecutiveFailures >= conf.failureThreshold) {
            entry.state = 'open';
            entry.openedAt = Date.now();
        }
    };

    /**
     * #B53 — Idempotency guard for inter-bundle client retries.
     *
     * A transient failure can land AFTER the upstream bundle already executed its handler
     * (stream timeout, ECONNRESET, GOAWAY premature-close, proxy 502) — only the response is
     * lost, not the side effect. Auto-retrying then silently re-executes the request, so a
     * non-idempotent POST/PUT/PATCH/DELETE runs twice. Both client paths
     * (handleHTTP1ClientRequest / handleHTTP2ClientRequest) therefore re-send on a transient
     * failure only when replay is safe.
     *
     * Idempotency (PUT/DELETE) is a transport property, not a side-effect property — a PUT or
     * DELETE fronting a side-effecting handler is still unsafe to replay — so by default only
     * the HTTP "safe" methods (no side effects, idempotent) auto-retry. A caller that owns a
     * genuinely replay-safe non-safe endpoint opts in per-call with `retryUnsafe: true`.
     *
     * @inner
     * @param   {string}  method        - HTTP method, any case (HTTP/2 `:method` is already upper-cased).
     * @param   {boolean} [retryUnsafe] - When strictly `true`, allow re-sending any method.
     * @returns {boolean} `true` when the request may be safely re-sent on a transient failure.
     *
     * @example
     * isRetryableMethod('GET');         // → true  (safe method)
     * isRetryableMethod('post');        // → false (non-idempotent, not opted in)
     * isRetryableMethod('POST', true);  // → true  (caller affirmed replay-safety)
     */
    var SAFE_HTTP_METHODS = { GET: true, HEAD: true, OPTIONS: true, TRACE: true };
    var isRetryableMethod = function(method, retryUnsafe) {
        if (retryUnsafe === true) { return true; }
        return SAFE_HTTP_METHODS[ String(method || '').toUpperCase() ] === true;
    };

    // #P44 — cap on cached HTTP/1.x agents per process (all upstreams together), the same
    // bound as the HTTP/2 session cache. Inter-bundle traffic reaches a handful of upstreams
    // and never meets it; a caller querying many distinct hosts is bounded by it.
    var H1_AGENT_MAX = 50;
    // Options that decide WHERE and HOW a socket connects. Baked into each upstream's agent,
    // exactly as the per-call `new browser.Agent(options)` this replaces baked them: in Node's
    // `createSocket` the agent's own options win over the request's, and gina's
    // `options.hostname` holds the full configured URL (`scheme://host:port`), so the socket
    // reaches the right upstream only because the agent carries the bare `host`.
    var H1_AGENT_SOCKET_KEYS = [
        'protocol', 'host', 'port', 'localAddress', 'family', 'socketPath',
        'ca', 'cert', 'key', 'pfx', 'passphrase', 'rejectUnauthorized', 'servername',
        'ciphers', 'secureProtocol', 'minVersion', 'maxVersion'
    ];

    /**
     * #P44 — one keep-alive Agent per UPSTREAM, cached on the engine instance
     * (`self.serverInstance._h1Agents`, a Map) and reused across `self.query()` HTTP/1.x
     * calls. Before, a fresh `new browser.Agent(options)` was built per call and discarded,
     * so its keep-alive never helped: every hop opened a new TCP connection and left it in
     * TIME_WAIT (500 calls measured 500 connections).
     *
     * One agent per upstream, never one shared across upstreams: the agent carries that
     * upstream's socket options (`H1_AGENT_SOCKET_KEYS` — the bare `host`, gina's
     * transport-version `protocol`, the TLS material), because Node lets the agent's options
     * win when it opens a socket. The key is Node's own pool key (`getName`: host, port, TLS)
     * plus the protocol and the pool settings, so two upstreams — or one host reached with two
     * CAs — never share an agent. Per-request fields (path, method, headers, body) are never
     * baked, so a long-lived agent holds no request data.
     *
     * The cache lives on the engine instance so it survives dev-mode per-request hot-reload
     * of this module (the HTTP/2 session cache has the same home). It is LRU, capped at
     * `H1_AGENT_MAX`; an evicted agent is retired gracefully — its idle sockets close now,
     * a request still in flight on it completes, and its socket is then closed rather than
     * pooled. A caller's own `options.agent` is ignored, as the per-call code ignored it:
     * gina's transport-version `protocol` (`'http/1.1'`) only matches an agent built from
     * these options, so any other agent would fail the call with `ERR_INVALID_PROTOCOL`.
     *
     * @inner
     * @param {object} browser - HTTP/1.x client module (node:http or node:https)
     * @param {object} options - Request options, after `query()` resolved the upstream
     * @returns {object} the upstream's cached http(s) Agent
     */
    var _getSharedHttp1Agent = function(browser, options) {
        var inst = self.serverInstance;
        if (!(inst._h1Agents instanceof Map)) {
            inst._h1Agents = new Map();
        }
        var baked = {
            keepAlive      : true,
            keepAliveMsecs : (typeof options.keepAliveMsecs === 'number') ? options.keepAliveMsecs : 1000,
            maxSockets     : (typeof options.maxSockets     === 'number') ? options.maxSockets     : 100,
            maxFreeSockets : (typeof options.maxFreeSockets === 'number') ? options.maxFreeSockets : 10,
            scheduling     : 'lifo'
        };
        for (var ki = 0; ki < H1_AGENT_SOCKET_KEYS.length; ++ki) {
            var sk = H1_AGENT_SOCKET_KEYS[ki];
            if (typeof options[sk] !== 'undefined') {
                baked[sk] = options[sk];
            }
        }
        var key = ((browser.globalAgent && browser.globalAgent.protocol) || '')
            + '|' + (baked.protocol || '')
            + '|' + baked.keepAliveMsecs + '|' + baked.maxSockets + '|' + baked.maxFreeSockets
            + '|' + browser.Agent.prototype.getName.call(browser.globalAgent, baked);
        var agent = inst._h1Agents.get(key);
        if (agent) {
            // LRU touch: a busy upstream is never the one evicted
            inst._h1Agents.delete(key);
            inst._h1Agents.set(key, agent);
            return agent;
        }
        if (inst._h1Agents.size >= H1_AGENT_MAX) {
            var oldestKey = inst._h1Agents.keys().next().value;
            var evicted   = inst._h1Agents.get(oldestKey);
            inst._h1Agents.delete(oldestKey);
            // Retire gracefully: a socket freed from now on is closed, not pooled, and the
            // idle ones close now. Requests already in flight on it are untouched.
            evicted.keepSocketAlive = function() { return false; };
            var freeKeys = Object.keys(evicted.freeSockets);
            for (var fi = 0; fi < freeKeys.length; ++fi) {
                var idle = evicted.freeSockets[freeKeys[fi]].slice();
                for (var si = 0; si < idle.length; ++si) {
                    idle[si].destroy();
                }
            }
        }
        agent = new browser.Agent(baked);
        inst._h1Agents.set(key, agent);
        return agent;
    };

    // #B633 — cap on cached CA files per process, the same bound as the agent cache. The CA
    // paths a bundle uses come from its configuration and are a handful in practice.
    var QUERY_CA_MAX = 50;

    /**
     * #B633 — the CA bundle at `caPath`, read from disk only when the file changed.
     *
     * Every https `self.query()` used to re-read its CA file: `query()` clones its options per
     * call, so `options.ca` starts as a path each time — ~25 µs per call, and on HTTP/2 even
     * when a cached session made the CA unnecessary. The read Buffer is now cached on the
     * engine instance (`self.serverInstance._caCache`, a Map keyed by path, LRU-capped at
     * `QUERY_CA_MAX`) and revalidated with one `fs.statSync` per call: the same inode, size,
     * modification time and change time return the cached Buffer, any difference reads the
     * file again. A CA rotated on disk — a Kubernetes Secret volume update replaces the file —
     * is therefore still used by the next call, as before. A stat that fails falls back to the
     * plain read, so a missing or unreadable file throws exactly the error it threw before;
     * nothing is cached for it.
     *
     * @inner
     * @param {string} caPath - Path to the CA bundle file
     * @returns {Buffer} the file's content — the same Buffer while the file is unchanged
     */
    var _readQueryCa = function(caPath) {
        var st;
        try {
            st = fs.statSync(caPath);
        } catch (statErr) {
            return fs.readFileSync(caPath); // the pre-#B633 read, and its error, unchanged
        }
        var inst = self.serverInstance;
        if (!(inst._caCache instanceof Map)) {
            inst._caCache = new Map();
        }
        var hit = inst._caCache.get(caPath);
        if (
            hit
            && hit.ino === st.ino && hit.size === st.size
            && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs
        ) {
            // LRU touch: a CA in use is never the one evicted
            inst._caCache.delete(caPath);
            inst._caCache.set(caPath, hit);
            return hit.buf;
        }
        var buf = fs.readFileSync(caPath);
        inst._caCache.delete(caPath);
        if (inst._caCache.size >= QUERY_CA_MAX) {
            inst._caCache.delete(inst._caCache.keys().next().value);
        }
        inst._caCache.set(caPath, { buf: buf, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
        return buf;
    };

    /**
     * HTTP/1.x client request handler with the #B53 idempotency-gated retry.
     *
     * Sends an HTTP/1.x request to an upstream (inter-bundle `self.query()`) and
     * re-sends on a connection failure while `retryCount` stays under
     * `min(options.maxRetry, 10)` and `isRetryableMethod` allows the replay, with a
     * linear 500 ms × attempt backoff. Every terminal — transport error, ALPN
     * mismatch, unparsable body, non-2xx, success — delivers through `callback`;
     * nothing is emitted here (the `query#complete` fallback belongs to `query()`).
     * A non-2xx is the body's `status` or, for a 4xx or 5xx whose body carries
     * none, the response's status when the status-code map knows it (#B984).
     * An attempt that reaches `options.requestTimeout` fails with a native `Error`
     * coded `ETIMEDOUT`, `status` 503 and `retryCount` (the attempt it was on),
     * message « [HTTP1] No response from <hostname> after <time> », whether or not
     * the response had started (#B969); it goes through the same re-send rule.
     *
     * @inner
     * @param {object}   browser         - HTTP/1.x client module (node:http or node:https)
     * @param {object}   options         - Request options (host, port, path, method, headers, …)
     * @param {function} callback        - Node-style callback — always supplied by `query()` since #B475 (the per-call channel behind the fluent handle)
     * @param {number}   [retryCount=0]  - Current retry attempt (0 = first try)
     */
    var handleHTTP1ClientRequest = function(browser, options, callback, retryCount = 0) {


        // [HTTP1] For your Nginx Ingress service host, you should add :
        // # BO - Specific headers for Gina
		// proxy_set_header X-Client-IP $remote_addr;
		// proxy_set_header X-Ingress-IP $server_addr
		// proxy_set_header X-Forwarded-For $remote_addr;
		// # EO - Specific headers for Gina
        if ( local.req != null && typeof(local.req.headers['x-client-ip']) != 'undefined' && local.req.headers['x-client-ip'] != options.headers['x-client-ip'] ) {
            options.headers['x-client-ip'] = local.req.headers['x-client-ip']
        }

        if ( local.req != null && typeof(local.req.headers['x-ingress-ip']) != 'undefined' && local.req.headers['x-ingress-ip'] != options.headers['x-ingress-ip'] ) {
            options.headers['x-ingress-ip'] = local.req.headers['x-ingress-ip']
        }

        // MS1 — forward the always-on correlation id (sanitised req._ginaReqId);
        // a caller-set x-request-id always wins.
        if ( local.req != null && local.req._ginaReqId && typeof(options.headers['x-request-id']) == 'undefined' ) {
            options.headers['x-request-id'] = local.req._ginaReqId;
        }

        if ( /https/.test(options.scheme) && typeof(options.ca) == 'undefined' ) {
            console.warn('[ CONTROLLER ][ HTTPS/1.1#query ] options.ca not found !');
        }
        else if ( /https/.test(options.scheme) ) {
            try {
                if ( !/-----BEGIN/.test(options.ca) ) {
                    options.ca = _readQueryCa(options.ca); // #B633 — re-read only when the file changed
                }
            } catch(err) {
                try {
                    return _ownAsyncCbRejection(callback(err))
                } catch (_syncCbErr) {
                    return _ownSyncCbThrow(_syncCbErr);
                }
            }
        }
        if ( retryCount > 0 && typeof(options.queryData) == 'undefined' && Buffer.isBuffer(options._body) ) {
            options.queryData = options._body; // #B494 — restore the stashed body: the first attempt deleted queryData
        }
        let body = "";
        if (options.queryData) {
            // Convert into Buffer to properly handle UTF-8
            body = Buffer.isBuffer(options.queryData)
                ? options.queryData
                : Buffer.from(typeof options.queryData === 'string' ? options.queryData : JSON.stringify(options.queryData));

            options.headers['content-length'] = body.length;
            options.queryData = body;
            options._body = body; // #B494 — stash (mirrors the HTTP/2 handler) so a retry re-sends the same body
        } else {
            options.headers['content-length'] = 0;
        }
        delete options.queryData;


        // Shared Agent — reuse this upstream's cached keep-alive Agent instead of building a
        // fresh one per call (#P44); it carries the same socket options the per-call agent did.
        options.agent = _getSharedHttp1Agent(browser, options);

        const req = browser.request(options, function(res) {

            res.setEncoding('utf8');

            // upgrade response headers to handler
            if ( typeof(res.headers['access-control-allow-credentials']) != 'undefined' ) {
                local.options.withCredentials = res.headers['access-control-allow-credentials'];
            }

            let data = '';
            res.on('data', function onData (chunk) {
                data += chunk;
            });

            res.on('end', function onEnd(err) {
                // exceptions filter
                if ( typeof(data) == 'string' && /^Unknown ALPN Protocol/.test(data) ) {
                    err = {
                        status: 500,
                        error: new Error(data)
                    };

                    try {
                        return _ownAsyncCbRejection(callback(err))
                    } catch (_syncCbErr) {
                        return _ownSyncCbThrow(_syncCbErr);
                    }
                }

                if ( typeof(data) == 'string' && /^(\{|%7B|\[{)|\[\]/.test(data) ) {
                    try {
                        data = JSON.parse(data)
                    } catch (err) {
                        data = {
                            status    : 500,
                            error     : err
                        };
                        console.error(err);
                    }
                }

                try {
                    // #B984 — a 4xx / 5xx answer whose body carries no gina `status` (an empty body, text, JSON
                    // without `status`, the HTML page a proxy answers with itself) is an error carrying the
                    // response's status when gina's status-code map knows it: `error` is the map's label,
                    // `message` the body text, the JSON text or the label. Up to 0.7.6 only the body's `status`
                    // was read, so such an answer reached the callback as a success. A body carrying `status`
                    // still decides, and a status the map does not know (599) is delivered as before.
                    var _statusLabel = local.options.conf.server.coreConfiguration.statusCodes[res.statusCode];
                    if ( /^[45]\d\d$/.test(String(res.statusCode)) && typeof(_statusLabel) != 'undefined' && !( data && typeof(data) == 'object' && typeof(data.status) != 'undefined' ) ) {
                        data = { status: +res.statusCode, error: _statusLabel, message: (typeof(data) == 'string' ? data : JSON.stringify(data)) || _statusLabel };
                    }
                    if ( data.status && !/^2/.test(data.status) && typeof(local.options.conf.server.coreConfiguration.statusCodes[data.status]) != 'undefined' ) {
                        // replaced: self.throwError(data) — throwError() bypasses the callback,
                        // preventing controllers from implementing graceful degradation (e.g. degraded
                        // mode when a non-critical upstream service fails). Pass the error to the
                        // callback so the caller decides whether to degrade or surface it. (#Q1)
                        return _ownAsyncCbRejection(callback(data));
                    }

                    return _ownAsyncCbRejection(callback( false, data ));
                } catch (e) {
                    var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
                    var msg = 'Controller Query Exception while catching back.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r' + e.stack;
                    var exception = new Error(msg);
                    exception.status = 500;

                    return self.throwError(exception);
                }
            })
        });


        //starting from from >0.10.15
        req.on('error', function onError(err) {

            // If conn is down (ECONNRESET, ETIMEDOUT),retry
            // #B53 — but only re-send when replay is safe: a safe method, or a caller that opted
            // in via options.retryUnsafe. This handler also fires for post-send failures (the
            // requestTimeout below calls req.destroy() after the body is written), so an unguarded
            // retry would silently re-execute a non-idempotent request.
            if (retryCount < Math.min(options.maxRetry, 10) && isRetryableMethod(options.method, options.retryUnsafe)) {
                const delay = 500 * (retryCount + 1); // Délai progressif
                return setTimeout(() => handleHTTP1ClientRequest(browser, options, callback, retryCount + 1), delay);
            }

            if (
                typeof(err.code) != 'undefined' && /ECONNREFUSED|ECONNRESET/.test(err.code)
                || typeof(err.cause) != 'undefined' && typeof(err.cause.code) != 'undefined' &&  /ECONNREFUSED|ECONNRESET/.test(err.cause.code)
            ) {

                var port = getContext('gina').ports[options.protocol][options.scheme.replace(/\:/, '')][ options.port ];//err.port || err.cause.port
                if ( typeof(port) != 'undefined' ) {
                    err.accessPoint = port;
                    err.message = '`Controller::query()` could not connect to [ ' + err.accessPoint + ' ] using port '+options.port+'.\n';
                }
            }


            console.error(err.stack||err.message);
            // you can get here if :
            //  - you are trying to query using: `enctype="multipart/form-data"`
            //  -
            try {
                return _ownAsyncCbRejection(callback(err))
            } catch (_syncCbErr) {
                return _ownSyncCbThrow(_syncCbErr);
            }
        });

        // #B969 — a timeout fails with its own error, whether or not the response had started. A bare
        // req.destroy() failed it like a reset connection (« socket hang up », ECONNRESET, which the
        // rewrite above turns into « could not connect » for a bundle port), and once the response
        // headers had arrived it emitted no error at all, so the call never called back. ETIMEDOUT is a
        // transport code the #MS5 breaker counts; status 503 and the label as an HTTP/2 timeout (#B967);
        // `retryCount` is the attempt it was on. The re-send rule above is unchanged.
        // replaced: req.destroy(); // Will trigger 'error' event
        var _requestTimeout = parseTimeout(options.requestTimeout);
        req.setTimeout(_requestTimeout, () => {
            var _tLabel = _requestTimeout > 1000 ? (_requestTimeout / 1000) + 's' : _requestTimeout + 'ms';
            var _timeoutErr = new Error('[HTTP1] No response from '+ (options.hostname || options.host) +' after '+ _tLabel);
            _timeoutErr.code       = 'ETIMEDOUT';
            _timeoutErr.status     = 503;
            _timeoutErr.retryCount = retryCount;
            req.destroy(_timeoutErr); // emits 'error' with it, also once the response has started
        });


        if (req) { // don't touch this please

            if (req.write) req.write(body);
            if (req.end) req.end();
        }

        // #B475 — no per-transport {onComplete} facade here any more: query()
        // mints ONE per-call channel for the fluent form and returns the handle
        // itself, so this handler always receives a callback.

    }

    /**
     * Typed HTTP/2 client error — H4.
     * All HTTP/2 failure modes (GOAWAY, timeout, stream error, premature close, 502,
     * pre-flight PING failure) surface as GinaHttp2Error instances, giving callers
     * machine-readable `code`, `retryable`, `status`, and `retryCount` fields
     * without having to inspect message strings or embedded status objects.
     *
     * @constructor
     * @param {string}  message            - Human-readable error description
     * @param {object}  opts
     * @param {string}  opts.code          - PREMATURE_CLOSE | TIMEOUT | STREAM_ERROR | ECONNRESET | ECONNREFUSED | BAD_GATEWAY | PREFLIGHT_TIMEOUT | PREFLIGHT_FAILED
     * @param {boolean} opts.retryable     - true when further retries are still possible
     * @param {number}  opts.status        - HTTP status to surface to the caller (502, 503, 500…)
     * @param {number}  opts.retryCount    - number of retries already attempted (0 = original request failed)
     */
    function GinaHttp2Error(message, opts) {
        Error.call(this);
        this.name    = 'GinaHttp2Error';
        this.message = message;
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, GinaHttp2Error);
        } else {
            this.stack = (new Error(message)).stack;
        }
        opts             = opts || {};
        this.code        = opts.code        || 'UNKNOWN';
        this.retryable   = typeof opts.retryable  === 'boolean' ? opts.retryable  : false;
        this.status      = opts.status      || 500;
        this.retryCount  = typeof opts.retryCount === 'number' ? opts.retryCount : 0;
        // Backward compatibility: retriedOnce is derived from retryCount
        this.retriedOnce = this.retryCount > 0;
    }
    GinaHttp2Error.prototype             = Object.create(Error.prototype);
    GinaHttp2Error.prototype.constructor = GinaHttp2Error;

    // Maps native Node.js error codes to GinaHttp2Error.code values.
    var _http2ErrCodeMap = {
        'ERR_HTTP2_STREAM_ERROR'  : 'STREAM_ERROR',
        'ERR_HTTP2_SESSION_ERROR' : 'STREAM_ERROR',
        'ECONNRESET'              : 'ECONNRESET',
        'ECONNREFUSED'            : 'ECONNREFUSED'
    };

    /**
     * HTTP/2 client request handler with retry, backoff, and pre-flight PING.
     *
     * Sends an HTTP/2 request to an upstream bundle (inter-bundle `self.query()`).
     * Caches sessions per-authority. Validates session freshness via pre-flight PING
     * before sending on a cached session whose last PONG is older than HTTP2_PREFLIGHT_STALE_MS.
     * Retries up to HTTP2_MAX_RETRIES times on transient failures (stream error, premature
     * close, 502, pre-flight failure) with HTTP2_RETRY_DELAY_MS backoff on 2nd+ retry.
     * ECONNREFUSED is never retried, and neither is a stream timeout (#B967): the call fails
     * TIMEOUT at `requestTimeout` and only its stream is cancelled (RST_STREAM CANCEL); a
     * connected session is kept and marked stale, so the next call's pre-flight PING proves
     * or evicts it, and a session that never finished connecting is evicted and destroyed.
     * A retry never destroys a session that other streams still use (#B968, #B628, #B982):
     * a premature close, a 502 or a stream reset evicts the session from the cache, and the
     * eviction's cleanup closes it gracefully, so its other streams finish; a session error or
     * a connection reset (the session itself is gone) still destroys it. A stream that ends
     * without its complete response (no response headers, a body shorter than its
     * content-length, any body on a session gina tore down itself, or an empty body on a stream
     * cancelled under it, #B985) follows the premature-close rule; a body with no
     * content-length cut by a FIN or a reset is taken as received (#B1004). A call that was
     * never sent (its stream still pending,
     * or its session never connected) is re-sent for any method (#B981), and a session that
     * failed to connect on its own (a refused connection, a failed TLS handshake) answers with
     * that error, typed as the stream-error path types it, and is never re-sent.
     * A JSON-shaped response body is parsed and delivered as
     * it came, exactly like the HTTP/1.1 handler does: no `status` is added to a body that has
     * none (#P47 F6). As on HTTP/1.1, a 4xx or 5xx whose body carries no `status` is an error
     * carrying the response's status when the status-code map knows it (#B984); an empty one
     * is no longer delivered as `{ status: 200, empty: true }`.
     *
     * @inner
     * @param {object}   browser     - HTTP/2 client module (node:http2)
     * @param {object}   options     - Request options (:authority, :method, :path, :scheme, headers, etc.)
     * @param {function} callback    - Node-style callback — always supplied by `query()` since #B475 (the per-call channel behind the fluent handle); every terminal delivers through it and nothing is emitted here
     * @param {number}   [retryCount=0] - Current retry attempt (0 = first try)
     * @param {boolean}  [isCritical=true] - When false, errors are swallowed silently (H3)
     */
    var handleHTTP2ClientRequest = function(browser, options, callback, retryCount = 0, isCritical = true) {

        var HTTP2_SESSION_MAX = 50;           // max concurrent HTTP/2 sessions in cache — server.js caps server.query.http2SessionPool at this value (#P43)
        var HTTP2_MAX_RETRIES = 2;            // total retry attempts (original + 2 retries = 3 tries)
        var HTTP2_RETRY_DELAY_MS = 500;       // delay before 2nd+ retry (backoff)
        var HTTP2_PREFLIGHT_STALE_MS = 3000;  // session stale if last PONG > 3s ago
        var HTTP2_PREFLIGHT_DEADLINE_MS = 1500; // pre-flight PING timeout
        var HTTP2_KEEPALIVE_MS = 5000;          // keepalive PING cadence on a cached session
        var HTTP2_KEEPALIVE_DEADLINE_MS = 3000; // no PONG within this after a keepalive PING => the session is dead

        // H3: non-critical error helper. When isCritical is false, errors are swallowed
        // (log-only) instead of propagating to the caller. Returns true when swallowed
        // so call sites can `return _swallowIfNonCritical(err)` and stop processing.
        var _swallowIfNonCritical = function(err) {
            if (isCritical) return false;
            console.warn('[HTTP2][non-critical] swallowed error on '+ (options[':method'] || '') +' '+ (options[':path'] || '') +': '+ (err && err.message || err));
            return true;
        };

        //cleanup
        options[':authority'] = options.hostname;

        if ( typeof(options[':path']) == 'undefined' ) {
            options[':path'] = options.path;
            delete options.path;
        }
        if ( typeof(options[':method']) == 'undefined' ) {
            options[':method'] = options.method.toUpperCase();
            delete options.method;
        }

        if ( typeof(options[':scheme']) == 'undefined' ) {
            options[':scheme'] = options.scheme;
        }

        if ( typeof(options[':hostname']) == 'undefined' ) {
            options[':hostname'] = options.hostname;
        }
        if (
            typeof(options[':port']) == 'undefined'
            && typeof(options.port) != 'undefined'
            && options.port
        ) {
            options[':port'] = options.port;
            options[':hostname'] = options.host;
        }
        delete options.host;

        if ( /https/.test(options.scheme) && typeof(options.ca) == 'undefined' ) {
            console.warn('[ CONTROLLER ][ HTTP/2.0#query ] options.ca not found !');
        }
        else if ( /https/.test(options.scheme) ) {
            try {
                if ( !/-----BEGIN/.test(options.ca) ) {
                    options.ca = _readQueryCa(options.ca); // #B633 — re-read only when the file changed
                }
            } catch(err) {
                try {
                    return _ownAsyncCbRejection(callback(err))
                } catch (_syncCbErr) {
                    return _ownSyncCbThrow(_syncCbErr);
                }
            }
        }


        var body = options.queryData
            ? Buffer.from(options.queryData)
            : Buffer.alloc(0);
        options.headers['content-length'] = body.length;
        options._body = body; // stash before deleting queryData so retries can reuse it
        delete options.queryData;


        options.settings = {
            // Prevents the NGHTTP2_PROTOCOL_ERROR on long URLs (UUIDs)
            maxHeaderListSize: 65535,
            maxConcurrentStreams: 100,
            enablePush: false
        }

        let authority = options.hostname;
        cache.from(self.serverInstance._cached);
        // #P43 — per-authority session pool. Default 1 keeps the single key every
        // consumer and test knows; N > 1 spreads this caller's calls over N sessions
        // round-robin — on a k8s Service, which balances per CONNECTION (L4), that is
        // N replicas instead of the one the first connection landed on. Resolved once
        // at engine start from `server.query.http2SessionPool` (server.js, the #MS5 shape).
        var _poolSize = (self.serverInstance._h2SessionPool > 1) ? ~~self.serverInstance._h2SessionPool : 1;
        var _poolSlot = 0;
        if (_poolSize > 1) {
            if (!self.serverInstance._h2PoolCursor) { self.serverInstance._h2PoolCursor = {}; }
            _poolSlot = (self.serverInstance._h2PoolCursor[authority] || 0) % _poolSize;
            self.serverInstance._h2PoolCursor[authority] = _poolSlot + 1;
        }
        let sessKey = "http2session:"+ authority + (_poolSlot > 0 ? '#' + _poolSlot : '');
        let requestId = `${options[':method']}:${options[':path']}:${Date.now()}`; // For debugging

        // Session key tracker — stored on server instance (same scope as cache)
        if (!self.serverInstance._http2Sessions) {
            self.serverInstance._http2Sessions = [];
        }

        // #B625 — identity check before ANY eviction. Every listener and retry branch
        // below evicts by KEY, and a dead session's asynchronous 'close' / 'error' /
        // 'goaway' (or the retry of an older attempt) must never remove the live session
        // a later attempt cached under the same key — that was the orphan leak (audit
        // F3: 148 + 160 ESTABLISHED sessions still open 186 s after a run, in no cache,
        // keepalive ticking). Reads the raw engine Map (lib/cache stores `{value}`
        // wrappers) so the check neither re-stamps the LRU clock nor depends on the
        // module-level from() pointer.
        var _isCached = function _isCached(key, session) {
            var _map = self.serverInstance._cached;
            var _entry = (_map && typeof _map.get === 'function') ? _map.get(key) : undefined;
            if (!_entry) { return false; }
            return (_entry === session) || (_entry.value === session);
        };

        let client = cache.get(sessKey);
        // Checking client status: is closed or being closed
        // Note: client.connecting === false means the session is ESTABLISHED (connected), not stale.
        // Only evict sessions that are actually closed or destroyed.
        if (client && (client.closed || client.destroyed)) {
            client = null;
            cache.delete(sessKey);
            var _staleIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
            if (_staleIdx !== -1) self.serverInstance._http2Sessions.splice(_staleIdx, 1);
            _staleIdx = null;
        }

        var _pingInterval = null; // keepalive interval — scoped here so all handlers below can reference it

        if (!client || client.destroyed || client.closed) {

            // Evict the oldest session if the cache has reached its limit
            if (self.serverInstance._http2Sessions.length >= HTTP2_SESSION_MAX) {
                var _evictKey    = self.serverInstance._http2Sessions.shift();
                // #B625 — through cache.delete() so the entry's cleanup runs: the evicted
                // session's keepalive stops and it drains gracefully (close(), not the
                // destroy() this used to do — an in-flight call on it still gets its answer).
                cache.delete(_evictKey);
                console.warn('[HTTP2] Session cache limit ('+ HTTP2_SESSION_MAX +') reached. Evicted oldest session: '+ _evictKey);
                _evictKey    = null;
            }

            client = browser.connect(authority, options);
            // #B967 — the stream timeout tells a session that never connected by its 'connect' event:
            // Bun reports client.connecting false before the TLS handshake completes (measured on
            // 1.2.21, 1.3.14 and 1.4.2), while Node and Bun emit 'connect' only once the session is connected
            client._ginaConnected = false;
            client.once('connect', function onSessionConnected() { client._ginaConnected = true; });
            client._lastPongAt = Date.now(); // session just connected — inherently validated

            // Optional but recommended on M4/Orbstack
            client.setTimeout(0); // disable the default timeout to keep session active

            // #B625 — the cache owns "this session lost its slot": lib/cache runs the
            // cleanup registered with set() on replace, LRU eviction, TTL expiry and
            // delete alike. Stop the keepalive, drop the tracker entry and drain the
            // session gracefully — close() lets in-flight streams finish and admits no
            // new one; a session already closed or destroyed needs nothing. Never
            // destroy() here: that is the retry paths' verdict on a session they measured dead.
            var _onSessionEvicted = function _onSessionEvicted() {
                if (client._ginaKeepalive) { clearInterval(client._ginaKeepalive); client._ginaKeepalive = null; }
                _pingInterval = null;
                var _evIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                if (_evIdx !== -1) self.serverInstance._http2Sessions.splice(_evIdx, 1);
                try { if (!client.closed && !client.destroyed) { client.close(); } } catch (_closeErr) {}
            };

            client.on('error', (error) => {
                // #B981 — record the error that ended this session BEFORE it connected (a refused connection, a failed
                // TLS handshake). On Bun 1.2 / 1.3 its streams then end without a response, and 'connect' may still fire
                // after this event (measured after a failed handshake), so the state is captured here for the shared
                // handler (_onStreamIncomplete) to read; Node and Bun 1.4 cancel those streams with this error as the
                // cause instead. Query-path sessions only: the flag is set where they are created, and the boot
                // warmup's sessions carry none.
                if (client._ginaConnected === false) { client._ginaConnectError = error; }
                // #H9 — the whole listener body is wrapped in try/catch so that a throw
                // from enhancement (undefined options.protocol/scheme), cache mutation,
                // or self.throwError cannot escape an 'error' event and become an
                // uncaughtException that crashes the bundle.
                try {
                    if (_pingInterval) { clearInterval(_pingInterval); _pingInterval = null; }
                    try { console.error( '`'+ (options && options[':path']) +'` : '+ (error && (error.stack || error.message) || error)); } catch (_logErr) {}
                    try {
                        // #B625 — only OUR entry: a later attempt may have cached a live
                        // replacement under this key, and this listener belongs to the
                        // session that just failed, not to it.
                        if (_isCached(sessKey, client)) {
                            cache.delete(sessKey);
                            var _errIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                            if (_errIdx !== -1) self.serverInstance._http2Sessions.splice(_errIdx, 1);
                            _errIdx = null;
                        }
                    } catch (_cleanupErr) {
                        console.error('[HTTP2] Session cleanup failed in error handler: ' + (_cleanupErr.stack || _cleanupErr.message));
                    }
                    if (
                        error && (
                            (typeof(error.cause) != 'undefined' && typeof(error.cause.code) != 'undefined' && /ECONNREFUSED|ECONNRESET/.test(error.cause.code))
                            || /ECONNREFUSED|ECONNRESET/.test(error.code)
                        )
                    ) {
                        // #H9 — safe-navigate the port lookup; callers sometimes pass a bare
                        // hostname so options.protocol/options.scheme are undefined and the
                        // original `ports[undefined][undefined.replace(...)]` chain threw a
                        // TypeError from inside this error listener.
                        try {
                            var _ginaCtx = (typeof getContext === 'function') ? getContext('gina') : null;
                            var _portsMap = (_ginaCtx && _ginaCtx.ports && options && options.protocol)
                                ? _ginaCtx.ports[options.protocol] : null;
                            var _schemeKey = (options && options.scheme && typeof options.scheme.replace === 'function')
                                ? options.scheme.replace(/\:/, '') : null;
                            var _schemeMap = (_portsMap && _schemeKey) ? _portsMap[_schemeKey] : null;
                            var port = (_schemeMap && options) ? _schemeMap[options.port] : undefined;
                            if ( typeof(port) != 'undefined' && port !== null ) {
                                error.accessPoint = port;
                                var _bundleName = (typeof port === 'string') ? port.split(/\@/)[0] : String(port);
                                error.message = 'Could not connect to [ ' + error.accessPoint + ' ].\nThe `'+ _bundleName +'` bundle is offline or unreachable.\n';
                            }
                        } catch (_enhErr) {
                            console.error('[HTTP2] Error while enhancing connect-error message: ' + (_enhErr.stack || _enhErr.message));
                        }
                    }
                    // #B403 — the session-level answer is RETIRED: every live stream on a
                    // failing session self-delivers through its own handlers (request
                    // 'error' / 'close' / 'end' typed terminals), so this throwError only
                    // raced the app callback's own response for the SAME failure — and on
                    // a REUSED session this closure's local/req belong to the CREATING
                    // query, so it could answer with a stale request's context. Session
                    // cleanup and the error log above stay; request notification is owned
                    // by the stream-level deliveries.
                    // // local.req/res may be null when the error fires outside a request context
                    // // (background socket event) — log and return instead of crashing
                    // if (!local.req || !local.res) {
                    // console.error('[HTTP2] Session error outside request context — cannot send error response.\n' + (error && (error.stack || error.message) || error));
                    // return;
                    // }
                    // try {
                    // self.throwError(error);
                    // } catch (_throwErr) {
                    // console.error('[HTTP2] self.throwError failed in error handler: ' + (_throwErr.stack || _throwErr.message));
                    // }
                } catch (_handlerErr) {
                    // Last-resort swallow — throwing from an 'error' listener crashes the
                    // process. Log and return so the session failure stays contained.
                    try { console.error('[HTTP2] Uncaught failure inside error listener: ' + (_handlerErr.stack || _handlerErr.message)); } catch (_) {}
                }
                return;
            });

            client.on('close', () => {
                if (_pingInterval) { clearInterval(_pingInterval); _pingInterval = null; }
                client._ginaKeepalive = null;
                // #B625 — this 'close' runs asynchronously, often AFTER a retry has already
                // cached a fresh session under the same key; evicting by key alone took that
                // replacement with it (the audit's orphan leak, F3). Only our own entry goes.
                if (!_isCached(sessKey, client)) { return; }
                console.log('[CLIENT] Session expired or closed by server. Removing from cache.');
                cache.delete(sessKey);
                var _closeIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                if (_closeIdx !== -1) self.serverInstance._http2Sessions.splice(_closeIdx, 1);
                _closeIdx = null;
            });

            client.on('goaway', (errorCode, lastStreamID) => {
                // #H5 — log GOAWAY details for upstream connection debugging
                console.warn('[http2] GOAWAY received — errorCode: ' + errorCode + ', lastStreamID: ' + lastStreamID + ', session: ' + sessKey);
                if (_pingInterval) { clearInterval(_pingInterval); _pingInterval = null; }
                client._ginaKeepalive = null;
                if (!_isCached(sessKey, client)) { return; } // #B625 — never a later attempt's session
                cache.delete(sessKey);
                var _goawayIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                if (_goawayIdx !== -1) self.serverInstance._http2Sessions.splice(_goawayIdx, 1);
                _goawayIdx = null;
            });

            cache.set(sessKey, client, _onSessionEvicted); // #B625 — drains a session evicted by replace / LRU / the cap / delete
            self.serverInstance._http2Sessions.push(sessKey);

            // Proactive keepalive: send HTTP/2 PING frames to prevent OrbStack ARM64 (and
            // any network layer) from silently dropping idle TCP connections. PING is the
            // application-level mechanism designed for exactly this — no socket manipulation.
            //
            // Two-layer detection:
            //   1. client.ping() callback — fires immediately if the server replies (fast path)
            //   2. _pingDeadline setTimeout — fires if PONG never arrives (silent TCP drop:
            //      kernel won't know the connection is dead without TCP keepalive probes,
            //      so the PONG callback becomes a ghost listener). The deadline evicts the
            //      dead session proactively so the next request uses a fresh connection
            //      instead of waiting for the 10s stream timeout.
            _pingInterval = client._ginaKeepalive = setInterval(function onHttp2Ping() {
                if (!client || client.destroyed || client.closed) {
                    clearInterval(_pingInterval);
                    _pingInterval = null; client._ginaKeepalive = null;
                    return;
                }
                var _pingDeadline = setTimeout(function onPingDeadline() {
                    // PONG never arrived within the deadline — connection is silently dead
                    clearInterval(_pingInterval);
                    _pingInterval = null; client._ginaKeepalive = null;
                    console.warn('[HTTP2] PING timeout — evicting dead session proactively: '+ sessKey);
                    if (!client.destroyed) { client._ginaTornDown = true; client.destroy(); }
                    if (_isCached(sessKey, client)) { // #B625
                        cache.delete(sessKey);
                        var _pingDeadErrIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                        if (_pingDeadErrIdx !== -1) self.serverInstance._http2Sessions.splice(_pingDeadErrIdx, 1);
                        _pingDeadErrIdx = null;
                    }
                }, HTTP2_KEEPALIVE_DEADLINE_MS);
                var _onKeepalivePong = function(err) {
                    clearTimeout(_pingDeadline); // PONG arrived — cancel the deadline
                    if (err) {
                        // #B627 — a CANCELLED ping says nothing about the peer: node cancels a
                        // ping past its outstanding limit (10) at once, and every pending ping
                        // when the session is torn down. Skip this tick; a dead session is
                        // caught by the deadline above or by the destroyed/closed check.
                        if (err.code === 'ERR_HTTP2_PING_CANCEL') { return; }
                        clearInterval(_pingInterval);
                        _pingInterval = null; client._ginaKeepalive = null;
                        console.warn('[HTTP2] PING failed — evicting dead session proactively: '+ sessKey);
                        if (!client.destroyed) { client._ginaTornDown = true; client.destroy(); }
                        if (_isCached(sessKey, client)) { // #B625
                            cache.delete(sessKey);
                            var _pingErrIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                            if (_pingErrIdx !== -1) self.serverInstance._http2Sessions.splice(_pingErrIdx, 1);
                            _pingErrIdx = null;
                        }
                    } else {
                        client._lastPongAt = Date.now(); // track for pre-flight freshness check
                    }
                };
                try {
                    client.ping(_onKeepalivePong);
                } catch (_keepaliveThrow) {
                    // Bun <= 1.3 throws a cancelled ping synchronously (node calls back) — same handling,
                    // never an uncaught throw out of this interval.
                    _onKeepalivePong(_keepaliveThrow);
                }
            }, HTTP2_KEEPALIVE_MS);
        }


        const {
            HTTP2_HEADER_PROTOCOL,
            HTTP2_HEADER_SCHEME,
            HTTP2_HEADER_AUTHORITY,
            HTTP2_HEADER_PATH,
            HTTP2_HEADER_METHOD,
            HTTP2_HEADER_STATUS
        } = browser.constants;


        // #B33 — every retry re-entry (setTimeout → handleHTTP2ClientRequest) re-executes
        // these forwards, and a terminal exit (e.g. redirect-then-continue) may have
        // released local.req in between: each forward is null-guarded with query()'s own
        // idiom. Skipping a forward on a released request is a no-op, not a behavior
        // change — options.headers already carries the attempt-1 values (the same options
        // object travels through every retry).
        if ( local.req != null && typeof(local.req.headers['x-requested-with']) != 'undefined' ) {
            options.headers['x-requested-with'] = local.req.headers['x-requested-with']
        }

        if ( local.req != null && typeof(local.req.headers['access-control-allow-credentials']) != 'undefined' ) {
            options.headers['access-control-allow-credentials'] = local.req.headers['access-control-allow-credentials']
        }

        // #FORMCT2 — never clobber an `application/json` outbound Content-Type with the
        // INCOMING request's. query() serializes the inter-bundle body as raw JSON
        // (queryData = JSON.stringify) and labels it application/json; forwarding the
        // incoming CT here re-labels that JSON body (e.g. as urlencoded when the browser
        // request was a plain form POST — canonical case: a haltedRequest resume), and the
        // receiving bundle's urlencoded parse then corrupts `+`/`%XX` inside JSON string
        // values (same corruption #FORMCT fixed in the browser validator). The forward is
        // kept for non-JSON outbound bodies (e.g. the MSIE text/plain override).
        if ( local.req != null && typeof(local.req.headers['content-type']) != 'undefined' && local.req.headers['content-type'] != options.headers['content-type'] && !/application\/json/i.test(options.headers['content-type']) && !options._rawBody ) {
            options.headers['content-type'] = local.req.headers['content-type']
        }

        // [HTTP2] For your Nginx Ingress service host, you should add :
        // # BO - Specific headers for Gina
		// proxy_set_header X-Client-IP $remote_addr;
		// proxy_set_header X-Ingress-IP $server_addr
		// proxy_set_header X-Forwarded-For $remote_addr;
		// # EO - Specific headers for Gina
        if ( local.req != null && typeof(local.req.headers['x-client-ip']) != 'undefined' && local.req.headers['x-client-ip'] != options.headers['x-client-ip'] ) {
            options.headers['x-client-ip'] = local.req.headers['x-client-ip']
        }

        if ( local.req != null && typeof(local.req.headers['x-ingress-ip']) != 'undefined' && local.req.headers['x-ingress-ip'] != options.headers['x-ingress-ip'] ) {
            options.headers['x-ingress-ip'] = local.req.headers['x-ingress-ip']
        }

        // MS1 — forward the always-on correlation id (sanitised req._ginaReqId);
        // a caller-set x-request-id always wins.
        if ( local.req != null && local.req._ginaReqId && typeof(options.headers['x-request-id']) == 'undefined' ) {
            options.headers['x-request-id'] = local.req._ginaReqId;
        }

        // replaced: delete operator + for...in + forEach-delete — build filtered object in one pass (#P20, #P22)
        var headers = merge({
            [HTTP2_HEADER_METHOD]: options[':method'],
            [HTTP2_HEADER_PATH]: options[':path']
        }, options.headers);

        // merging with user options — filter out pseudo-headers, `headers` key, content-length, and null/undefined
        var optKeys = Object.keys(options);
        for (var oi = 0; oi < optKeys.length; ++oi) {
            var o = optKeys[oi];
            if (
                o.charAt(0) !== ':'
                && o !== 'headers'
                && typeof(headers[o]) == 'undefined'
            ) {
                headers[o] = options[o];
            }
        }
        // 2. CRUCIAL SECURITY: Remove manual content-length for HTTP/2
        // Node.js will calculate it automatically and correctly with req.end(body)
        // Strict sanitization for HTTP/2:
        //   - Remove content-length (auto-computed by Node.js)
        //   - Remove Buffer-valued entries (e.g. _body — the request body stash): sending a
        //     166KB Buffer as a header value exceeds maxHeaderListSize (64KB) and causes
        //     nghttp2 to refuse the stream client-side with NGHTTP2_REFUSED_STREAM
        //   - Remove known TLS/connection config keys that leaked in from the options object
        //     and are not valid HTTP headers
        //   - Remove undefined/null values
        var _NON_HTTP_OPTS = new Set([
            'auth', // #B465 belt — minted into Authorization pre-dispatch, never a header itself
            '_body', '_rawBody', '_comment', 'ca', 'hostname', 'host', 'port',
            'requestTimeout', 'keepAlive', 'maxSockets', 'keepAliveMsecs', 'maxFreeSockets',
            'rejectUnauthorized', 'maxRetry', 'retryUnsafe', 'agent', 'protocol', 'scheme',
            'nameservers', 'settings', 'webroot', 'queryData', 'method', 'path'
        ]);
        var headerKeys = Object.keys(headers);
        var cleanHeaders = {};
        for (var hi = 0; hi < headerKeys.length; ++hi) {
            var hk = headerKeys[hi];
            if (
                hk !== 'content-length' && hk !== 'Content-Length'
                && headers[hk] !== undefined && headers[hk] !== null
                && !Buffer.isBuffer(headers[hk])
                && !_NON_HTTP_OPTS.has(hk)
            ) {
                cleanHeaders[hk] = headers[hk];
            }
        }
        headers = cleanHeaders;


        // ─────────────────────────────────────────────────────────────
        // Pre-flight PING — validate cached sessions before use
        //
        // OrbStack (and other Docker networking layers) can silently drop
        // TCP connections between PING intervals. A request sent on a dead
        // session is buffered in the kernel socket and never delivered.
        //
        // Before creating a stream, check if the session was validated by
        // a successful PONG within the last HTTP2_PREFLIGHT_STALE_MS. If
        // not, send a PING and wait up to HTTP2_PREFLIGHT_DEADLINE_MS for
        // a response. On failure: evict the session and retry with a fresh
        // connection.
        //
        // New sessions skip this — _lastPongAt is set to Date.now() at
        // connection time, so they're inherently fresh.
        // ─────────────────────────────────────────────────────────────
        var _sendRequest = function _sendRequest() {

        // #B612 — a session that died between the cache read and this send (a GOAWAY that
        // landed during the pre-flight window, a keepalive eviction, a drain) makes
        // request() THROW synchronously — ERR_HTTP2_INVALID_SESSION on a destroyed session,
        // ERR_HTTP2_GOAWAY_SESSION on a closed one (measured on node v25.3.0; Node 24, Node 26
        // and Bun 1.4 return a stream that errors instead: onQueryError, #B1054). No HEADERS
        // frame was sent, so a retry on a fresh session is replay-safe for EVERY method
        // (the pre-flight PING precedent, deliberately not gated on isRetryableMethod).
        // Unguarded, the throw escaped: on the first attempt as an untyped error through
        // query()'s own try, on a retry re-entry as an uncaughtException out of the
        // listener or timer it ran in.
        var req;
        try {
            req = client.request(headers);
        } catch (_reqErr) {
            if (_isCached(sessKey, client)) { // #B625 — only our entry
                cache.delete(sessKey);
                var _rqIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                if (_rqIdx !== -1) self.serverInstance._http2Sessions.splice(_rqIdx, 1);
                _rqIdx = null;
            }
            try { if (!client.destroyed) { client._ginaTornDown = true; client.destroy(); } } catch (_destroyErr) {}
            if (retryCount < HTTP2_MAX_RETRIES) {
                console.warn('[HTTP2][RETRYING] Session '+ sessKey +' was gone before the request was sent ('+ (_reqErr && _reqErr.code || _reqErr) +') — retry '+ (retryCount + 1) +'/'+ HTTP2_MAX_RETRIES +' on a fresh session');
                options.queryData = options._body || body;
                var _rqNext = retryCount + 1;
                if (_rqNext > 1) {
                    return setTimeout(function() {
                        handleHTTP2ClientRequest(browser, options, callback, _rqNext, isCritical);
                    }, HTTP2_RETRY_DELAY_MS);
                }
                return handleHTTP2ClientRequest(browser, options, callback, _rqNext, isCritical);
            }
            var _sessGoneErr = new GinaHttp2Error('[HTTP2] Session to '+ authority +' was gone before the request could be sent ('+ (_reqErr && _reqErr.code || _reqErr) +'; exhausted '+ HTTP2_MAX_RETRIES +' retries)', {
                code       : _http2ErrCodeMap[_reqErr && _reqErr.code] || 'STREAM_ERROR',
                retryable  : false,
                status     : 503,
                retryCount : retryCount
            });
            _sessGoneErr.cause = _reqErr;
            // H3: if non-critical, swallow and return (no stream exists — nothing to finalize)
            if (_swallowIfNonCritical(_sessGoneErr)) return;
            try {
                return _ownAsyncCbRejection(callback(_sessGoneErr));
            } catch (_syncCbErr) {
                return _ownSyncCbThrow(_syncCbErr);
            }
        }

        // #B971 — on Bun the req.setTimeout() calls below are this stream's own timer, not the session's
        if (_RUNTIME_IS_BUN) { _ownBunStreamTimeout(req, client); }

        let isFinished  = false;
        let data        = '';
        let httpStatus  = null; // captured from the HTTP/2 HEADERS frame (:status pseudo-header)
        // #B985 — the response's content-length, compared at `end` with the bytes received
        let declaredLength = null;
        const chunks    = []; // collect Buffer chunks — avoids peak-memory doubling from string concat

        // #B52 — release the settled outbound stream so the cached HTTP/2 session stops
        // retaining it (and, through the per-request controller it captures, the large
        // per-request `options.conf` clone made in router.js). Idempotent; invoked at every
        // NON-retry terminal below (retry paths client.destroy() the session, which tears the
        // old stream down). Never throws — cleanup must not break the response path.
        // #B613 — the release is the timeout cancel + the listener drop, NOT a close(). At
        // the `end` terminal `req.closed` is still false (measured on node v25.3.0: false on
        // 3,000/3,000 completed streams), so the `req.close()` this helper used to run put an
        // RST_STREAM(NO_ERROR) on the wire after EVERY completed response — and nghttp2 >= 1.57
        // on the target counts those frames against its CVE-2023-44487 reset rate limit
        // (1,000 burst, then 33/s): the cached session was GOAWAY'd with INTERNAL_ERROR after
        // ~1,000 calls, silently on the server side. A settled stream closes itself within
        // milliseconds of `end` (the listener drop alone releases it — measured); an errored
        // one is torn down by its own error or by the session destroy the retry paths run,
        // and a timed-out one by the RST_STREAM(CANCEL) the timeout handler sends right after
        // this release (#B967), so nothing here needs a close.
        // replaced: try { if (!req.closed && !req.destroyed) { req.close(); } } catch (e) {}
        // #B1052 — the listeners stay on Bun: since 1.4.0 its client counts a request against the peer's stream limit
        // until a `close` listener of its own on this stream runs, so dropping the listeners kept the count from
        // falling and the session stopped sending at the limit (256 calls against an Isaac upstream's default). The
        // handlers that settle the call read isFinished, so an event after the release finds nothing to do.
        var _finalized = false;
        var _finalizeStream = function _finalizeStream() {
            if (_finalized) { return; }
            _finalized = true;
            try { req.setTimeout(0); } catch (e) {}
            if (!_RUNTIME_IS_BUN) { try { req.removeAllListeners(); } catch (e) {} }
        };

        // Capture the HTTP/2 response status code from the HEADERS frame.
        // Without this, the :status pseudo-header is never read and nginx-level errors
        // (e.g. 502 Bad Gateway) are indistinguishable from JSON parse failures.
        req.on('response', function onResponseHeaders(respHeaders) {
            httpStatus = +respHeaders[':status'] || null;
            var _cl = respHeaders['content-length'];
            if (Array.isArray(_cl)) { _cl = _cl[0]; }
            declaredLength = (typeof(_cl) == 'string' && /^\d+$/.test(_cl.trim())) ? parseInt(_cl, 10) : ((typeof(_cl) == 'number' && _cl >= 0) ? _cl : null);
            // #B627 — a response is proof of life: a busy session never goes stale, so it
            // never pre-flight-pings (the keepalive's 5 s cadence against the 3 s stale
            // threshold used to make ~40% of calls ping first — audit F2).
            client._lastPongAt = Date.now();
        });

        // Stream-level timeout — mirrors the HTTP/1 path (handleHTTP1ClientRequest line ~2744).
        // Without this, a stream that receives no events hangs indefinitely (OrbStack ARM64
        // silently drops idle inter-container TCP connections without RST or FIN).
        // #B967 — a timeout fails this call with TIMEOUT and is never re-sent: a timed-out
        // stream is no proof of a dead connection (measured: the re-send ran mostly against a
        // live but slow upstream, which then ran the action again), and the session destroy
        // that preceded it failed every sibling stream on the session (#B628). A connected
        // session is kept and marked stale, so the next call's pre-flight PING proves it or
        // evicts it (the keepalive PING finds a dead one too); a session that never finished
        // connecting carried nothing out and is evicted and destroyed (a graceful close would
        // wait forever for a connection that never came), so the next call opens a fresh one.
        // replaced: evict the session + client.destroy(), then re-send a safe method (or a
        //   retryUnsafe call) up to HTTP2_MAX_RETRIES, the second retry after HTTP2_RETRY_DELAY_MS
        var _streamTimeout = parseTimeout(options.requestTimeout) || 10000;
        req.setTimeout(_streamTimeout, function onStreamTimeout() {
            if (isFinished) return;
            isFinished = true;
            var _tLabel = _streamTimeout > 1000 ? (_streamTimeout / 1000) + 's' : _streamTimeout + 'ms';
            // a session without the flag (the boot warmup's) falls back to client.connecting
            if (client._ginaConnected === false || (client._ginaConnected === undefined && client.connecting)) {
                console.warn('[HTTP2] Stream timeout ('+ _tLabel +') on '+ options[':method'] +' '+ options[':path'] +' — the session never connected: evicting it, no re-send');
                if (_isCached(sessKey, client)) { cache.delete(sessKey); } // #B625 — only our entry
                if (!client.destroyed) { client._ginaTornDown = true; client.destroy(); } // no error arg — suppresses session 'error' event
            } else {
                console.warn('[HTTP2] Stream timeout ('+ _tLabel +') on '+ options[':method'] +' '+ options[':path'] +' — cancelling this stream, no re-send');
                // stale: the next call PINGs the session first (HTTP2_PREFLIGHT_STALE_MS)
                client._lastPongAt = Date.now() - HTTP2_PREFLIGHT_STALE_MS - 1;
            }
            // RST_STREAM(CANCEL) for this stream only (a pending one just leaves the queue); its
            // stream error comes after _finalizeStream() dropped the listeners, so a no-op takes it
            var _cancelStream = function _cancelStream() {
                try { req.on('error', function onCancelledStreamError() {}); } catch (e) {}
                try { if (!req.closed && !req.destroyed) { req.close(browser.constants.NGHTTP2_CANCEL); } } catch (e) {}
            };
            var _timeoutMsg = '[HTTP2] No response from '+ options[':authority'] +' after '+ _tLabel;
            var _timeoutErr = new GinaHttp2Error(_timeoutMsg, { code: 'TIMEOUT', retryable: false, status: 503, retryCount: retryCount });
            // #B52 — release the settled stream (covers both the swallow-return and the callback below)
            _finalizeStream();
            _cancelStream();
            // H3: if non-critical, swallow and return
            if (_swallowIfNonCritical(_timeoutErr)) return;
            try {
                _ownAsyncCbRejection(callback(_timeoutErr));
            } catch (_syncCbErr) {
                _ownSyncCbThrow(_syncCbErr);
            }
        });

        req.on('data', function onQueryDataChunk(chunk) {
            chunks.push(chunk);
        });

        req.on('error', function onQueryError(error) {
            // 1. Multiplexing Safety: prevent double callback/emit if stream ends & errors simultaneously
            if (isFinished) return;

             // --- CRITICAL FIXES FOR PRODUCTION ---
            // A. Error object name: using 'error' (from function arg) instead of 'err'
            const errorCode = error.code || (error.cause ? error.cause.code : null);

            // #B630 / #B631 — a request the peer or the runtime REFUSED before processing
            // it is replay-safe for ANY method, so it is retried ahead of the #B53 gate:
            // RFC 9113 §8.7 defines REFUSED_STREAM as closed "prior to any processing
            // having occurred" — nghttp2 sends it for a stream a closing session will not
            // take (rstCode 7), and a server at its stream limit does the same — and
            // ERR_HTTP2_GOAWAY_SESSION is the runtime refusing to create the stream at all
            // after a GOAWAY (an asynchronous stream error on node 24 / 26 and Bun 1.4;
            // node 22 / 25 throw it synchronously into the #B612 catch above instead).
            // Measured 2026-09-24: a call whose pre-flight PING crosses the server's
            // graceful idle close (#B619) meets exactly this, and a POST failed unretried
            // although nothing was processed. The session is NOT destroyed here: one
            // closing on a GOAWAY is dropped by the cache read on re-entry (its own
            // goaway/close listeners evict it), one that merely refused a stream is
            // healthy and reused. The refused stream is already destroyed by the reset
            // and its timer cleared with it (measured), so there is nothing to release.
            // #B981 — the third case: a stream cancelled while still PENDING (never
            // submitted, no stream id) by our own session destroy, which passes no error,
            // so the cancel has no cause (the stream timeout's destroy of a session that
            // never connected, the keepalive's deadline). A cancel WITH a cause comes from
            // a session that failed on its own (a refused connection, a failed handshake:
            // Node and Bun 1.4 give its pending streams that error as the cause); it takes
            // the generic terminal below, typed ECONNREFUSED or STREAM_ERROR, never retried.
            // #B1054 — the fourth case: a stream created on a session already destroyed, nothing sent. Node 22 and 25
            // throw it into the #B612 catch above; Node 24, Node 26 and Bun 1.4 return a stream that errors with this
            // code. A pre-flight PING cancelled by the keepalive deadline's destroy sends the call anyway (#B627) and
            // lands here.
            var _neverProcessed = (errorCode === 'ERR_HTTP2_GOAWAY_SESSION')
                || (errorCode === 'ERR_HTTP2_INVALID_SESSION')
                || (errorCode === 'ERR_HTTP2_STREAM_ERROR' && req.rstCode === 7 /* NGHTTP2_REFUSED_STREAM */)
                || (errorCode === 'ERR_HTTP2_STREAM_CANCEL' && req.pending === true && !error.cause); // #B981 — never submitted, cancelled by our own destroy
            if (retryCount < HTTP2_MAX_RETRIES && _neverProcessed) {
                isFinished = true;
                options.queryData = options._body; // restore body for retry
                var _npNext = retryCount + 1;
                console.warn('[HTTP2][RETRYING] Request on '+ options[':path'] +' was refused before it was processed ('+ (errorCode === 'ERR_HTTP2_STREAM_ERROR' ? 'REFUSED_STREAM' : errorCode) +') — retry '+ _npNext +'/'+ HTTP2_MAX_RETRIES +', any method');
                if (_npNext > 1) {
                    return setTimeout(function() {
                        handleHTTP2ClientRequest(browser, options, callback, _npNext, isCritical);
                    }, HTTP2_RETRY_DELAY_MS);
                }
                return handleHTTP2ClientRequest(browser, options, callback, _npNext, isCritical);
            }

            // #B968 — an OPEN stream cancelled by our own session destroy (a cancel with no cause): Bun 1.4 reports it
            // this way, while Node and Bun 1.2 / 1.3 end such a stream without a response (onEnd below). Either way the
            // stream ended without its response, and the shared handler decides: re-sent or PREMATURE_CLOSE.
            if (errorCode === 'ERR_HTTP2_STREAM_CANCEL' && !error.cause) {
                isFinished = true;
                return _onStreamIncomplete();
            }

            // If the session closed exactly when we sent the request (Race Condition)
            // Retry with a fresh connection (up to HTTP2_MAX_RETRIES, with backoff)
            // #B612 — a server GOAWAY (ENHANCE_YOUR_CALM from a rapid-reset guard,
            // INTERNAL_ERROR from nghttp2's own reset limiter, NO_ERROR on a drain) fails
            // every in-flight stream with ERR_HTTP2_SESSION_ERROR "Session closed with error
            // code N" (measured on node v25.3.0) — the response is lost exactly as on a stream
            // error, so the same safe-method / retryUnsafe rule (#B53) applies. It was not in
            // this whitelist: 1,990 such errors produced 24 retries on the bundle-to-bundle
            // scene (audit 2026-09-24), every other one a 500 to the caller.
            if (retryCount < HTTP2_MAX_RETRIES && (errorCode === 'ERR_HTTP2_STREAM_ERROR' || errorCode === 'ERR_HTTP2_SESSION_ERROR' || errorCode === 'ECONNRESET') && isRetryableMethod(options[':method'], options.retryUnsafe)) {
                isFinished = true; // Mark current attempt as done
                if (_isCached(sessKey, client)) { // #B625 — only our entry
                    cache.delete(sessKey);
                    // #B612 — drop the tracker entry too, as every other retry branch does: without
                    // it the key sat twice in _http2Sessions until the dead session's own close
                    // listener spliced one copy, and the HTTP2_SESSION_MAX shift() could then
                    // destroy the fresh replacement instead of a stale entry.
                    var _eIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                    if (_eIdx !== -1) self.serverInstance._http2Sessions.splice(_eIdx, 1);
                    _eIdx = null;
                }
                // #B982 — ERR_HTTP2_STREAM_ERROR is the upstream resetting THIS stream: the session is evicted above
                // (its cleanup closes it gracefully, so the other streams on it finish) and kept alive here. A session
                // error or a connection reset means the session itself is gone, and it is torn down as before.
                if (errorCode !== 'ERR_HTTP2_STREAM_ERROR' && !client.destroyed) { client._ginaTornDown = true; client.destroy(); }
                options.queryData = options._body; // restore body for retry
                var _eNext = retryCount + 1;
                console.warn('[HTTP2][RETRYING] Stream failed on '+ options[':path'] +' ('+ errorCode +') — retry '+ _eNext +'/'+ HTTP2_MAX_RETRIES);
                if (_eNext > 1) {
                    return setTimeout(function() {
                        handleHTTP2ClientRequest(browser, options, callback, _eNext, isCritical);
                    }, HTTP2_RETRY_DELAY_MS);
                }
                return handleHTTP2ClientRequest(browser, options, callback, _eNext, isCritical);
            }

            isFinished = true;

            // 2. Connection error handling (ECONNREFUSED, ECONNRESET, etc.)
            const isConnError = (
                (error.cause && error.cause.code && /ECONNREFUSED|ECONNRESET/.test(error.cause.code)) ||
                (error.code && /ECONNREFUSED|ECONNRESET/.test(error.code))
            );

            if (isConnError) {
                // Attempt to find the human-readable port/access point from Gina context
                try {
                    const ginaContext = getContext('gina');
                    const schemeKey = options.scheme ? options.scheme.replace(/\:/, '') : options.protocol;
                    const portInfo = ginaContext.ports[options.protocol][schemeKey][options.port];

                    if (typeof portInfo !== 'undefined') {
                        error.accessPoint = portInfo;
                        error.message = `[HTTP2] Could not connect to [ ${error.accessPoint} ].\n${error.message}`;
                    }
                } catch (e) {
                    // Context might be missing, we just log the raw error
                    console.error(`[HTTP2] Context lookup failed during error handling: ${e.message}`);
                }
            }

            // 3. English logging
            console.error(`[HTTP2] Stream Error on ${options[':method']} ${options[':path']}:`);
            console.error(error.stack || error.message);

            // 4. Response handling (H4: wrap native error in GinaHttp2Error for typed callers)
            // you can get here if :
            //  - you are trying to query using: `enctype="multipart/form-data"`
            //  - server responded with an error
            var _nativeCode  = errorCode;
            var _ginaErrCode = _http2ErrCodeMap[_nativeCode] || (isConnError ? 'ECONNREFUSED' : 'STREAM_ERROR');
            var _ginaStatus  = isConnError ? 503 : 500;
            var _ginaErr = new GinaHttp2Error(error.message, {
                code       : _ginaErrCode,
                retryable  : retryCount < HTTP2_MAX_RETRIES,
                status     : _ginaStatus,
                retryCount : retryCount
            });
            _ginaErr.cause = error; // preserve original Node error (stack, syscall, etc.)
            if (isConnError && error.accessPoint) { _ginaErr.accessPoint = error.accessPoint; }

            // #B52 — release the settled stream (covers both the swallow-return and the callback below)
            _finalizeStream();
            // H3: if non-critical, swallow and return
            if (_swallowIfNonCritical(_ginaErr)) return;
            try {
                _ownAsyncCbRejection(callback(_ginaErr));
            } catch (_syncCbErr) {
                _ownSyncCbThrow(_syncCbErr);
            }

            // Note: The 'client' session remains in the Map so other parallel requests
            // on the same session can continue unless the entire session is destroyed.
        });


        // req.on('close', function onQueryClosed() {
        //     console.warn('Request stream closed.');
        // });
        // H1 fix: stream closing before 'end' left requests hanging indefinitely
        // (no callback, no query#complete). Now retries with a fresh session on
        // premature close — covers GOAWAY race, server timeout, and network reset.
        // Retries up to HTTP2_MAX_RETRIES times with backoff.
        /**
         * One handler for every stream that ended without its complete response (#B968, #B981), whichever
         * event says so: `close` before `end` (H1); `end` with no response headers, with a body shorter than
         * its content-length, on a session gina tore down itself, or with an empty body on a stream cancelled
         * under it (onEnd below, #B985); and an open stream cancelled by our own session destroy (Bun 1.4,
         * onQueryError above). In order:
         * 1. the session failed to connect on its own (`client._ginaConnectError`, recorded by its `error`
         *    listener before `connect`): that error is the answer, typed ECONNREFUSED (503) for a refused or
         *    reset connection and STREAM_ERROR (500) otherwise, and the call is never re-sent;
         * 2. nothing was sent (the stream is still pending, or its session never connected): re-sent for any
         *    method within HTTP2_MAX_RETRIES, with nothing to evict;
         * 3. else a safe method, or a `retryUnsafe` call, is re-sent on a fresh session: this one is evicted,
         *    and the eviction's cleanup closes it gracefully, so its other streams still finish (#B628's class);
         * 4. else the call fails PREMATURE_CLOSE (503).
         * Terminals 1 and 4 release the settled stream (#B52) and deliver through the one swallow / callback
         * sequence; the re-sends release nothing, as every retry branch of this handler.
         *
         * @inner
         * @private
         * @returns {void}
         */
        var _onStreamIncomplete = function _onStreamIncomplete() {
            var _incompleteErr;
            // #B981 — the session failed to connect on its own (its 'error' fired before 'connect': a refused connection,
            // a failed TLS handshake). Bun 1.2 / 1.3 then end its streams without a response, so that error is the answer,
            // typed as the stream error path types it on Node and Bun 1.4 (a cancel whose cause it is), and never re-sent:
            // re-sent from here, a call to a dead port never settled on Bun 1.2 / 1.3 (measured: it hung until its timeout).
            var _connectErr = client._ginaConnectError || null;
            if (_connectErr) {
                var _refused = /ECONNREFUSED|ECONNRESET/.test(String(_connectErr.code));
                _incompleteErr = new GinaHttp2Error('[HTTP2] '+ _connectErr.message, {
                    code       : _refused ? 'ECONNREFUSED' : 'STREAM_ERROR',
                    retryable  : retryCount < HTTP2_MAX_RETRIES,
                    status     : _refused ? 503 : 500,
                    retryCount : retryCount
                });
                _incompleteErr.cause = _connectErr;
                if (_connectErr.accessPoint) { _incompleteErr.accessPoint = _connectErr.accessPoint; }
            } else {
                // #B981 — nothing was sent: the stream is still pending, or its session never connected (our own
                // destroy: the stream timeout's, the keepalive's) — replay-safe for ANY method, nothing to evict
                if (retryCount < HTTP2_MAX_RETRIES && (req.pending === true || client._ginaConnected === false)) {
                    options.queryData = options._body;
                    var _nsNext = retryCount + 1;
                    console.warn('[HTTP2][RETRYING] Request on '+ options[':path'] +' was never sent (its session never connected) — retry '+ _nsNext +'/'+ HTTP2_MAX_RETRIES +', any method');
                    if (_nsNext > 1) {
                        return setTimeout(function() {
                            handleHTTP2ClientRequest(browser, options, callback, _nsNext, isCritical);
                        }, HTTP2_RETRY_DELAY_MS);
                    }
                    return handleHTTP2ClientRequest(browser, options, callback, _nsNext, isCritical);
                }
                console.warn('[HTTP2] Premature stream close on '+ options[':method'] +' '+ options[':path'] +' — no complete response: its session was destroyed, or the stream was reset (attempt '+ (retryCount + 1) +'/'+ (HTTP2_MAX_RETRIES + 1) +')');
                // #B53 — only re-send non-idempotent methods when the caller opted in (replay-safe).
                if (retryCount < HTTP2_MAX_RETRIES && isRetryableMethod(options[':method'], options.retryUnsafe)) {
                    // #B968 — evicted, never destroyed: the eviction's cleanup closes the session gracefully, so the other
                    // streams in flight on it still finish (a destroy failed them all, the #B628 class)
                    if (_isCached(sessKey, client)) { // #B625 — only our entry
                        cache.delete(sessKey);
                        var _cIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                        if (_cIdx !== -1) self.serverInstance._http2Sessions.splice(_cIdx, 1);
                    }
                    // (until 0.7.6 this retry also tore the session down, which failed every other stream on it)
                    options.queryData = options._body;
                    var _cNext = retryCount + 1;
                    if (_cNext > 1) {
                        return setTimeout(function() {
                            handleHTTP2ClientRequest(browser, options, callback, _cNext, isCritical);
                        }, HTTP2_RETRY_DELAY_MS);
                    }
                    return handleHTTP2ClientRequest(browser, options, callback, _cNext, isCritical);
                }
                // H4: typed GinaHttp2Error — callers can check err.code === 'PREMATURE_CLOSE'
                _incompleteErr = new GinaHttp2Error('[HTTP2] Stream closed before response was complete (GOAWAY / session timeout / network reset)', {
                    code       : 'PREMATURE_CLOSE',
                    retryable  : false,
                    status     : 503,
                    retryCount : retryCount
                });
            }
            // #B52 — release the settled stream (covers both the swallow-return and the callback below)
            _finalizeStream();
            // H3: if non-critical, swallow and return
            if (_swallowIfNonCritical(_incompleteErr)) return;
            try {
                _ownAsyncCbRejection(callback(_incompleteErr));
            } catch (_syncCbErr) {
                _ownSyncCbThrow(_syncCbErr);
            }
        };
        req.on('close', function onQueryClosed() {
            if (isFinished) return;
            isFinished = true;
            _onStreamIncomplete();
        });

        req.on('end', function onEnd() {
            // 1. Prevention: Ensure the logic only runs once per request
            if (isFinished) return;
            isFinished = true;

            // Assemble chunks into a single string — one allocation, one conversion
            var _bodyBuf = Buffer.concat(chunks);
            data = _bodyBuf.toString();

            // 2. Guard Clause: a stream that ended without its complete response, then an empty response
            // #B968 — no response headers is not a response: the shared handler re-sends or fails it. The stream's
            // own `destroyed` is not read: Bun 1.2 / 1.3 set it at every normal end, which turned every empty body
            // (HEAD, 204, an empty 404) into a 500.
            // #B985 — nor is a body cut short: one shorter than the response's content-length (bytes; a HEAD, a 204
            // or a 304 declares a length it never sends), any body on a session gina tore down itself (the flag set
            // at each of its destroy sites, the boot warmup's included), and an empty body on a stream cancelled
            // under it (`rstCode` > 0). The session's `destroyed` is no longer read: on Bun 1.2 / 1.3 it also reads
            // true when a complete response ends while the session closes gracefully. `rstCode` is not read for a
            // non-empty body: on Bun 1.2.21 a complete body followed by a close reads 8 too, racily. So a body with
            // no content-length cut by a FIN or a reset is still taken as received (#B1004).
            var _shortBody = declaredLength !== null && _bodyBuf.length < declaredLength && !/^head$/i.test(options[':method']) && httpStatus !== 204 && httpStatus !== 304;
            if (httpStatus === null || _shortBody || client._ginaTornDown === true || ((!data || data.trim() === "") && req.rstCode > 0)) {
                return _onStreamIncomplete();
            }
            if (!data || data.trim() === "") {
                if (/^[45]\d\d$/.test(String(httpStatus)) && typeof local.options.conf.server.coreConfiguration.statusCodes[httpStatus] !== 'undefined') {
                    // #B984 — an empty 4xx / 5xx that gina's status-code map knows is no success: it stays
                    // empty and the status line decides below (up to 0.7.6 it was stamped as the success here)
                    data = '';
                } else {
                    // Might be a 204 No Content, but usually the upstream bundle should return {}
                    console.warn('[HTTP2] Empty response received');
                    data = { status: 200, empty: true };
                }
            }

            // H2 fix: 502 from nginx means the upstream bundle was unreachable (idle TCP
            // drop between nginx and the bundle — transient on OrbStack ARM64 and in
            // production after a keepalive expiry). Retry after a short delay to give
            // nginx time to reconnect to the bundle before surfacing the error to the caller.
            if (httpStatus === 502 && retryCount < HTTP2_MAX_RETRIES && isRetryableMethod(options[':method'], options.retryUnsafe)) {
                var _502Next = retryCount + 1;
                console.warn('[HTTP2][RETRYING] 502 from '+ options[':authority'] + options[':path'] +' — retry '+ _502Next +'/'+ HTTP2_MAX_RETRIES +' in 2s');
                setTimeout(function onHttp2RetryAfter502() {
                    // #B628 (its 502 half) — evicted, not torn down: the eviction's cleanup closes the session
                    // gracefully, so the other streams in flight on it still answer (before 0.7.6 they all failed)
                    if (_isCached(sessKey, client)) { // #B625 — only our entry
                        cache.delete(sessKey);
                        var _rIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                        if (_rIdx !== -1) self.serverInstance._http2Sessions.splice(_rIdx, 1);
                    }
                    options.queryData = options._body;
                    handleHTTP2ClientRequest(browser, options, callback, _502Next, isCritical);
                }, 2000);
                return;
            } else if (httpStatus === 502) {
                // #B34 — all retries exhausted on a 502: surface it as an error instead of
                // falling through to the success path (which silently delivered the 502 body
                // to the caller as `callback(false, data)` / `query#complete(false, data)`,
                // and for a JSON-shaped body even logged "switching to 200" and forced
                // data.status = 200). Mirrors the timeout / stream-error / premature-close
                // exhaustion branches; status 502 is the truthful upstream status (the
                // GinaHttp2Error JSDoc already lists code BAD_GATEWAY / status 502).
                var _badGatewayErr = new GinaHttp2Error('[HTTP2] 502 Bad Gateway from '+ options[':authority'] + options[':path'] +' (exhausted '+ HTTP2_MAX_RETRIES +' retries)', {
                    code       : 'BAD_GATEWAY',
                    retryable  : false,
                    status     : 502,
                    retryCount : retryCount
                });
                // #B52 — release the settled stream (covers both the swallow-return and the callback below)
                _finalizeStream();
                // H3: if non-critical, swallow and return
                if (_swallowIfNonCritical(_badGatewayErr)) return;
                try {
                    _ownAsyncCbRejection(callback(_badGatewayErr));
                } catch (_syncCbErr) {
                    _ownSyncCbThrow(_syncCbErr);
                }
                return;
            }

            // #B52 — release the settled stream before the remaining onEnd terminals
            // (ALPN-mismatch, non-2xx callback, throwError, success callback)
            _finalizeStream();

            // 3. Exception filter for ALPN or protocol mismatches
            if (typeof data === 'string' && /^Unknown ALPN Protocol/.test(data)) {
                const err = { status: 500, error: new Error(data) };
                try {
                    return _ownAsyncCbRejection(callback(err));
                } catch (_syncCbErr) {
                    return _ownSyncCbThrow(_syncCbErr);
                }
            }

            // 4. Data Parsing & Validation
            if (typeof data === 'string' && /^(\{|%7B|\[{)|\[\]/.test(data)) {
                try {
                    data = JSON.parse(data);
                    // #P47 F6 — the parsed body is delivered as it came, like the HTTP/1.1
                    // client does. A body without `status` used to be logged ("Response status
                    // code is undefined: switching to 200") and stamped `data.status = 200` on
                    // every call: the same upstream answer then reached an HTTP/2 caller with
                    // one key more than an HTTP/1.1 caller, `self.forward()` relayed that key
                    // into the end client's body, and on a JSON string body (`"[]"`) the stamp
                    // threw in strict mode and turned the success into a 500. The branch below
                    // already reads an absent `status` as success, so nothing depended on it.
                    // replaced: if (typeof data.status === 'undefined') {
                    // replaced:     const currentRule = local.options.rule || local.req.routing.rule;
                    // replaced:     console.warn(`[${currentRule}] Response status code is undefined: switching to 200`);
                    // replaced:     data.status = 200;
                    // replaced: }
                } catch (err) {
                    data = { status: 500, error: err };
                    console.error('[HTTP2] JSON Parse Error:', err);
                }
            } else if (!data && req.aborted && req.destroyed) {
                data = { status: 500, error: new Error('Request aborted') };
            }

            try {
                // #B984 — the HTTP/1.1 handler's rule: a 4xx / 5xx answer whose body carries no gina `status`
                // becomes `{ status, error, message }` from the status line when gina's status-code map knows
                // the status, and the body-status decision below delivers it. A body carrying `status` still
                // decides; a 502 never gets here (retried above, then BAD_GATEWAY). Placed above the redirect
                // intercept, so the decision block after `Error code handling` stays as it was.
                var _statusLabel = local.options.conf.server.coreConfiguration.statusCodes[httpStatus];
                if (/^[45]\d\d$/.test(String(httpStatus)) && typeof _statusLabel !== 'undefined' && !(data && typeof data === 'object' && typeof data.status !== 'undefined')) {
                    data = { status: httpStatus, error: _statusLabel, message: (typeof data === 'string' ? data : JSON.stringify(data)) || _statusLabel };
                }
                // Intercepting fallback redirect (3xx)
                // #B33 — local.res may be null when the response lands after a terminal
                // exit released the triplet; skip the intercept and fall through to the
                // non-2xx handling (whose throwError no-ops on a released response).
                if (local.res != null && data.status && /^3/.test(data.status) && typeof data.headers !== 'undefined') {
                    local.res.writeHead(data.status, data.headers);
                    return local.res.end();
                }

                // Error code handling (non-2xx)
                const statusCodes = local.options.conf.server.coreConfiguration.statusCodes;
                if (data.status && !/^2/.test(data.status) && typeof statusCodes[data.status] !== 'undefined') {
                    // #B405 — finishing the #Q1 migration on this transport:
                    // throwError() bypasses the callback, preventing graceful
                    // degradation, and left a promisified query permanently
                    // unsettled on any non-5xx status. Every non-2xx now goes
                    // to the callback so the caller decides — the HTTP/1.1
                    // contract (see the #Q1 comment there).
                    // replaced: if (/^5/.test(data.status)) {
                    // replaced:     (the same wrapped callback(data) delivery — 5xx-only)
                    // replaced: } else {
                    // replaced:     self.throwError(data);
                    // replaced:     return;
                    // replaced: }
                    return _ownAsyncCbRejection(callback(data));
                } else {
                    // Success path
                    if (self && self.isHaltedRequest() && typeof local.onHaltedRequestResumed !== 'undefined') {
                        local.onHaltedRequestResumed(false);
                    }
                    // #QI — extract upstream query log from the response and
                    // merge into the current request's log. This surfaces
                    // upstream-bundle queries in the calling bundle's Inspector automatically.
                    // #INS10 — extract + strip the upstream query sidecar during a prod window too.
                    if (((process.gina && process.gina._inspectorWindowUntil > Date.now()) || _isDev) && data && data.__ginaQueries && local._queryLog) {
                        for (var _qi = 0; _qi < data.__ginaQueries.length; _qi++) {
                            local._queryLog.push(data.__ginaQueries[_qi]);
                        }
                        delete data.__ginaQueries;
                    }
                    // #FI — record query call duration and merge upstream timeline
                    // #INS10 — also during a prod instrumentation window.
                    if (((process.gina && process.gina._inspectorWindowUntil > Date.now()) || _isDev) && local._timeline) {
                        if (options._timelineStart) {
                            local._timeline.entries.push({
                                label: options._targetBundle ? ('query \u2192 ' + options._targetBundle) : 'query',
                                cat: 'io',
                                startMs: options._timelineStart, endMs: Date.now(),
                                durationMs: Date.now() - options._timelineStart,
                                detail: (options.hostname || '') + (options.path || '')
                            });
                        }
                        if (data && data.__ginaFlow && Array.isArray(data.__ginaFlow)) {
                            for (var _fi = 0; _fi < data.__ginaFlow.length; _fi++) {
                                data.__ginaFlow[_fi].origin = data.__ginaFlow[_fi].origin || (options.hostname || '');
                                local._timeline.entries.push(data.__ginaFlow[_fi]);
                            }
                            delete data.__ginaFlow;
                        }
                    }
                    return _ownAsyncCbRejection(callback(false, data));
                }
            } catch (e) {
                const infos = local.options;
                const controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
                const msg = `Controller Query Exception while catching back.\nBundle: ${infos.bundle}\nController: ${controllerName}\nControl: ${infos.control}\n${e.stack}`;
                const exception = new Error(msg);
                exception.status = 500;
                self.throwError(exception);
                return;
            }

            // IMPORTANT: client (session) is NOT closed here to allow multiplexing
        });

        // req.on('end', function onEnd() {
        //     // exceptions filter
        //     if ( typeof(data) == 'string' && /^Unknown ALPN Protocol/.test(data) ) {
        //         var err = {
        //             status: 500,
        //             error: new Error(data)
        //         };

        //         if ( typeof(callback) != 'undefined' ) {
        //             callback(err)
        //         } else {
        //             self.emit('query#complete', err)
        //         }

        //         return
        //     }

        //     //Only when needed.
        //     if ( typeof(callback) != 'undefined' ) {
        //         if ( typeof(data) == 'string' && /^(\{|%7B|\[{)|\[\]/.test(data) ) {
        //             try {
        //                 data = JSON.parse(data);
        //                 // just in case
        //                 if ( typeof(data.status) == 'undefined' ) {
        //                     var currentRule = local.options.rule || local.req.routing.rule;
        //                     console.warn( '['+ currentRule +'] ' + 'Response status code is `undefined`: switching to `200`');
        //                     data.status = 200;
        //                 }
        //             } catch (err) {
        //                 data = {
        //                     status    : 500,
        //                     error     : err
        //                 }
        //                 console.error(err);
        //             }
        //         } else if ( !data && this.aborted && this.destroyed) {
        //             data = {
        //                 status    : 500,
        //                 error     : new Error('request aborted')
        //             }
        //         }
        //         //console.debug(options[':method']+ ' ['+ (data.status || 200) +'] '+ options[':path']);
        //         try {
        //             // intercepting fallback redirect
        //             if ( data.status && /^3/.test(data.status) && typeof(data.headers) != 'undefined' ) {
        //                 local.res.writeHead(data.status, data.headers);
        //                 return local.res.end();
        //             }

        //             if ( data.status && !/^2/.test(data.status) && typeof(local.options.conf.server.coreConfiguration.statusCodes[data.status]) != 'undefined' ) {
        //                     if ( /^5/.test(data.status)  ) {
        //                         return callback(data)
        //                     } else {
        //                         self.throwError(data);
        //                         return;
        //                     }
        //             } else {
        //                 // required when control is used in an halted state
        //                 // Ref.: resumeRequest()
        //                 if ( self && self.isHaltedRequest() && typeof(local.onHaltedRequestResumed) != 'undefined' ) {
        //                     local.onHaltedRequestResumed(false);
        //                 }
        //                 return callback( false, data )
        //             }

        //         } catch (e) {
        //             var infos = local.options, controllerName = infos.controller.substring(infos.controller.lastIndexOf('/'));
        //             var msg = 'Controller Query Exception while catching back.\nBundle: '+ infos.bundle +'\nController File: /controllers'+ controllerName +'\nControl: this.'+ infos.control +'(...)\n\r' + e.stack;
        //             var exception = new Error(msg);
        //             exception.status = 500;
        //             self.throwError(exception);
        //             return;
        //         }

        //     } else {
        //         if ( typeof(data) == 'string' && /^(\{|%7B|\[{)|\[\]/.test(data) ) {
        //             try {
        //                 data = JSON.parse(data)
        //             } catch (e) {
        //                 data = {
        //                     status    : 500,
        //                     error     : data
        //                 }
        //                 self.emit('query#complete', data)
        //             }
        //         }

        //         // intercepting fallback redirect
        //         if ( data.status && /^3/.test(data.status) && typeof(data.headers) != 'undefined' ) {
        //             self.removeAllListeners(['query#complete']);
        //             local.res.writeHead(data.status, data.headers);
        //             return local.res.end();
        //         }

        //         if ( data.status && !/^2/.test(data.status) && typeof(local.options.conf.server.coreConfiguration.statusCodes[data.status]) != 'undefined' ) {
        //             self.emit('query#complete', data)
        //         } else {
        //             // required when control is used in an halted state
        //             // Ref.: resumeRequest()
        //             if ( self.isHaltedRequest() && typeof(local.onHaltedRequestResumed) != 'undefined' ) {
        //                 local.onHaltedRequestResumed(false);
        //             }
        //             self.emit('query#complete', false, data)
        //         }
        //     }

        //     // IMPORTANT, DO not close the client since it is being reused
        // });


        if (
            body && (/^post$/i.test(headers[':method'])
            || /^put$/i.test(headers[':method'])
            || /^patch$/i.test(headers[':method']) )
        ) {
            if (!req.destroyed && !req.closed) {
                // req.write(body, (err) => {
                //     if (err) console.error('[CONTROLLER][handleHTTP2] Write error:', err);
                //     // Closing on write success
                //     req.end();
                // });
                req.end(body);
            }
        } else {
            if (!req.destroyed && !req.closed) {
                req.end();
            }
        }

        }; // EO _sendRequest

        // Pre-flight PING: check if the cached session needs validation
        var _staleSince = Date.now() - (client._lastPongAt || 0);
        if (_staleSince > HTTP2_PREFLIGHT_STALE_MS && !client.destroyed && !client.closed) {
            var _pfDone = false;
            // The two per-caller outcomes, unchanged in shape: each caller keeps its own
            // retry budget, its own callback and its own typed terminal.
            var _onPreflightDeadline = function onPreflightDeadline() {
                if (_pfDone) return;
                _pfDone = true;
                console.warn('[HTTP2] Pre-flight PING timeout ('+ HTTP2_PREFLIGHT_DEADLINE_MS +'ms) — session stale for '+ _staleSince +'ms, evicting: '+ sessKey);
                if (_isCached(sessKey, client)) { // #B625 — N waiters evict once, never a later attempt's session
                    cache.delete(sessKey);
                    var _pfIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                    if (_pfIdx !== -1) self.serverInstance._http2Sessions.splice(_pfIdx, 1);
                }
                if (!client.destroyed) { client._ginaTornDown = true; client.destroy(); }
                if (retryCount < HTTP2_MAX_RETRIES) {
                    options.queryData = options._body || body;
                    var _pfNext = retryCount + 1;
                    if (_pfNext > 1) {
                        return setTimeout(function() {
                            handleHTTP2ClientRequest(browser, options, callback, _pfNext, isCritical);
                        }, HTTP2_RETRY_DELAY_MS);
                    }
                    return handleHTTP2ClientRequest(browser, options, callback, _pfNext, isCritical);
                }
                var _pfErr = new GinaHttp2Error('[HTTP2] Pre-flight PING failed — no response from '+ authority +' after '+ HTTP2_PREFLIGHT_DEADLINE_MS +'ms', {
                    code: 'PREFLIGHT_TIMEOUT', retryable: false, status: 503, retryCount: retryCount
                });
                if (_swallowIfNonCritical(_pfErr)) return;
                try {
                    return _ownAsyncCbRejection(callback(_pfErr));
                } catch (_syncCbErr) {
                    return _ownSyncCbThrow(_syncCbErr);
                }
            };
            var _onPreflightPong = function onPreflightPong(err) {
                if (_pfDone) return;
                _pfDone = true;
                if (err) {
                    // #B627 — a CANCELLED ping is inconclusive, never a dead session: node
                    // cancels a ping past its outstanding limit at once, and every pending
                    // ping when a session is torn down. Send anyway — on a session that IS
                    // gone, request() throws and the #B612 catch retries on a fresh one.
                    if (err.code === 'ERR_HTTP2_PING_CANCEL') { return _sendRequest(); }
                    console.warn('[HTTP2] Pre-flight PING error — evicting session: '+ sessKey +' ('+ (err.message || err) +')');
                    if (_isCached(sessKey, client)) { // #B625
                        cache.delete(sessKey);
                        var _pfEIdx = self.serverInstance._http2Sessions.indexOf(sessKey);
                        if (_pfEIdx !== -1) self.serverInstance._http2Sessions.splice(_pfEIdx, 1);
                    }
                    if (!client.destroyed) { client._ginaTornDown = true; client.destroy(); }
                    if (retryCount < HTTP2_MAX_RETRIES) {
                        options.queryData = options._body || body;
                        var _pfENext = retryCount + 1;
                        if (_pfENext > 1) {
                            return setTimeout(function() {
                                handleHTTP2ClientRequest(browser, options, callback, _pfENext, isCritical);
                            }, HTTP2_RETRY_DELAY_MS);
                        }
                        return handleHTTP2ClientRequest(browser, options, callback, _pfENext, isCritical);
                    }
                    var _pfErr2 = new GinaHttp2Error('[HTTP2] Pre-flight PING failed on '+ authority +': '+ (err.message || err), {
                        code: 'PREFLIGHT_FAILED', retryable: false, status: 503, retryCount: retryCount
                    });
                    if (_swallowIfNonCritical(_pfErr2)) return;
                    try {
                        return _ownAsyncCbRejection(callback(_pfErr2));
                    } catch (_syncCbErr) {
                        return _ownSyncCbThrow(_syncCbErr);
                    }
                }
                // PONG received — session confirmed alive
                client._lastPongAt = Date.now();
                _sendRequest();
            };
            // #B627 — ONE pre-flight PING per session. The first caller to find it stale
            // pings and arms the deadline; every caller arriving before the PONG joins the
            // session's waiter list and is settled by that same PONG (or its failure).
            // Before this each caller pinged with its own deadline: node cancels every
            // ping past its outstanding limit (10) with ERR_HTTP2_PING_CANCEL, which was
            // read as a dead session — 22 healthy-session evictions at c=50 (audit F2).
            var _pfWaiter = { pong: _onPreflightPong, deadline: _onPreflightDeadline };
            if (client._ginaPreflight) {
                client._ginaPreflight.waiters.push(_pfWaiter);
            } else {
                var _pf = client._ginaPreflight = { waiters: [_pfWaiter] };
                var _pfSettled = false;
                var _pfSharedDeadline = setTimeout(function onSharedPreflightDeadline() {
                    if (_pfSettled) return;
                    _pfSettled = true;
                    if (client._ginaPreflight === _pf) { client._ginaPreflight = null; }
                    var _ws = _pf.waiters.splice(0);
                    for (var _wi = 0; _wi < _ws.length; _wi++) { _ws[_wi].deadline(); }
                }, HTTP2_PREFLIGHT_DEADLINE_MS);
                var _pfSettle = function onSharedPreflightPong(pingErr) {
                    if (_pfSettled) return;
                    _pfSettled = true;
                    clearTimeout(_pfSharedDeadline);
                    if (client._ginaPreflight === _pf) { client._ginaPreflight = null; }
                    var _ws = _pf.waiters.splice(0);
                    for (var _wi = 0; _wi < _ws.length; _wi++) { _ws[_wi].pong(pingErr); }
                };
                try {
                    client.ping(_pfSettle);
                } catch (_pfThrow) {
                    // A ping that never went out: Bun <= 1.3 THROWS a cancelled ping synchronously
                    // (node calls back with it) — settle the waiters with it, never throw out of query().
                    _pfSettle(_pfThrow);
                }
            }
        } else {
            // Session is fresh (validated within HTTP2_PREFLIGHT_STALE_MS) — proceed immediately
            _sendRequest();
        }

        // #B475 — no per-transport {onComplete} facade here any more: query()
        // mints ONE per-call channel for the fluent form and returns the handle
        // itself, so this handler always receives a callback.

    }


    /**
     * forward404Unless
     *
     * @param {boolean} condition
     * @param {object} req
     * @param {object} res
     *
     * @callback [ next ]
     * @param {string | boolean} err
     *
     * @returns {string | boolean} err
     * */
    this.forward404Unless = function(condition, req, res, next) {
        var pathname = req.url;

        if (!condition) {
            self.throwError(res, 404, 'Page not found\n' + pathname);
            var err = new Error('Page not found\n' + pathname);
            if ( typeof(next) != 'undefined')
                next(err)
            else
                return err
        } else {
            if ( typeof(next) != 'undefined' )
                next(false)
            else
                return false
        }
    }

    /**
     * Get all Params
     * @param {object} req
     *
     * @returns {object} params
     * */
    var getParams = function(req) {

        req.getParams = function() {
            // Clone
            var params = JSON.clone(req.params);
            switch( req.method.toLowerCase() ) {
                case 'get':
                    params = merge(params, req.get, true);
                    break;

                case 'post':
                    params = merge(params, req.post, true);
                    break;

                case 'put':
                    params = merge(params, req.put, true);
                    break;

                case 'delete':
                    params = merge(params, req.delete, true);
                    break;

                case 'patch':
                    params = merge(params, req.patch, true);
                    break;

                case 'head':
                    params = merge(params, req.head, true);
                    break;
            }

            return params
        }

        req.getParam = function(name) {

            var param   = null;
            switch( req.method.toLowerCase() ) {
                case 'get':
                    param = req.get[name];
                    break;

                case 'post':
                    param = req.post[name];
                    break;

                case 'put':
                    param= req.put[name];
                    break;

                case 'delete':
                    param = req.delete[name];
                    break;

                case 'patch':
                    param = req.patch[name];
                    break;

                case 'head':
                    param = req.head[name];
                    break;
            }

            return param
        }
    }

    /**
     * Forwards the current request to another route — on this bundle or on a
     * sibling bundle of the same project — and relays the answer.
     *
     * Declarative: a route names `forward` as its `control` and the target in
     * `param.url`, as `<rule>` for the current bundle or `<rule>@<bundle>` for a
     * sibling (the reference form `redirect()` and `getRoute()` accept; a
     * `/<env>` suffix is honoured). Every other non-reserved key of `param` is a
     * placeholder value for the target route, read from the captured URL
     * parameters when the incoming URL provided it and taken as a static value
     * otherwise.
     *
     * The upstream call goes through `query()`: a `<bundle>@…` hostname is
     * resolved from the environment configuration (host, port, protocol,
     * scheme), and the incoming request's data (`req[method]`) travels as the
     * body or the query string. An object answer is relayed with `renderJSON()`;
     * a string answer is relayed verbatim with `renderTEXT()`, so a non-JSON
     * upstream body is never re-encoded. A non-2xx status, a transport failure
     * or an unknown target route is answered through `throwError()`.
     *
     * `multipart/form-data` IS relayed (#B489): the parsed text fields and the
     * staged `req.files` are re-encoded into one multipart body under a fresh
     * boundary and sent verbatim, so uploads reach the target. The body is
     * buffered, hence bounded — by the source bundle's `upload.maxFieldsSize`
     * when that cap is configured, else by a 16 MB default; a breach answers
     * 413. Files need a body-carrying method: relaying them under a method that
     * carries no body answers 400. Staged files are read, never deleted — the
     * source's own cleanup timer still owns them.
     *
     * Reserved `param` keys (never forwarded as placeholders): `url`,
     * `urlIndex`, `control`, `file`, `title`, `bundle`, `project`, `hostname`,
     * `port`, `path`, `method`. `hostname`/`port`/`path` address a raw host
     * instead of a bundle; `method` overrides the forwarded HTTP method.
     *
     * @param {object}   req
     * @param {object}   res
     * @param {function} next
     * @returns {void}
     *
     * @example
     * // routing.json — GET /v1/orders on this bundle serves a sibling bundle's answer
     * "orders-facade": {
     *   "url": "/v1/orders",
     *   "method": "GET",
     *   "param": { "control": "forward", "url": "orders-list@api" }
     * }
     *
     * @example
     * // routing.json — the captured :id feeds the target route's :id
     * "invoice-relay": {
     *   "url": "/legacy/invoice/:id",
     *   "param": { "control": "forward", "url": "invoice-get@api", "id": ":id" }
     * }
     *
     * @example
     * // routing.json — an upload POSTed here is re-encoded and relayed to the
     * // sibling bundle, files included (#B489)
     * "upload-relay": {
     *   "url": "/upload",
     *   "method": "POST",
     *   "param": { "control": "forward", "url": "upload-receive@api" }
     * }
     */
    this.forward = function(req, res, next) {
        var route = req.routing;
        if ( typeof(route.param.url) == 'undefined' || /^(null|\s*)$/.test(route.param.url) ) {
            self.throwError( new Error('`route.param.url` must be defined in your route: `'+ route.rule +'`') );
            return;
        }

        // #B488 — placeholder VALUES come from the incoming request; the routing
        // declaration only says which keys exist.
        var param = {};
        for (let p in route.param) {
            if ( /^(url|urlIndex|control|file|title|bundle|project|hostname|port|path|method)$/.test(p) ) {
                continue;
            }
            param[p] = ( req.params && typeof(req.params[p]) != 'undefined' ) ? req.params[p] : route.param[p];
        }

        // #B488 — an unknown rule or bundle throws inside the routing helper;
        // answer it as a framework error instead of letting it escape the action.
        var routeObj = null;
        try {
            routeObj = ( typeof(route.param.urlIndex) != 'undefined' )
                ? lib.routing.getRoute(route.param.url, param, route.param.urlIndex)
                : lib.routing.getRoute(route.param.url, param);
        } catch (routeErr) {
            self.throwError(routeErr);
            return;
        }
        if ( !routeObj || typeof(routeObj.url) != 'string' ) {
            self.throwError( new Error('forward: no url resolved for target route `'+ route.param.url +'`') );
            return;
        }

        var project = local.options.conf.projectName;
        if ( typeof(route.param.project) != 'undefined' && !/^(null|\s*)$/.test(route.param.project) ) {
            project = route.param.project;
        }

        var opt = {};
        if ( /\@/.test(route.param.url) || typeof(route.param.hostname) == 'undefined' ) {
            // `<rule>@<bundle>[/<env>]`, or a bare `<rule>` of this bundle. query()
            // resolves a `<bundle>@…` hostname from the environment configuration,
            // port included, and the resolved route url already carries the
            // target's webroot — it IS the path (#B488: it used to be discarded).
            var targetedBundle = ( /\@/.test(route.param.url) )
                ? route.param.url.substring(route.param.url.lastIndexOf('@') + 1).replace(/\/.*$/, '')
                : local.options.conf.bundle;
            opt.hostname = targetedBundle +'@'+ project;
            opt.path     = routeObj.url;
        } else {
            // a raw host declared in the route
            opt.hostname = route.param.hostname;
            if ( typeof(route.param.port) != 'undefined' ) {
                opt.port = route.param.port;
            }
            opt.path     = route.param.path || routeObj.url;
        }

        opt.method = ( typeof(route.param.method) != 'undefined' )
            ? route.param.method.toLowerCase()
            : req.method.toLowerCase();

        var settings = self.getConfig('settings');
        if ( settings && settings.server && settings.server.credentials && settings.server.credentials.ca ) {
            opt.ca = settings.server.credentials.ca;
        }
        if ( self.isCacheless() || self.isLocalScope() ) {
            opt.rejectUnauthorized = false;
        }

        var obj = req[ req.method.toLowerCase() ];

        // #B489 — relay a parsed multipart request AS multipart. Without this, query()
        // JSON-encodes `data`, so the target received the nested text fields as JSON and
        // `req.files` never travelled at all.
        if ( Array.isArray(req.files) && req.files.length > 0 ) {
            if ( !/^(post|put|patch)$/.test(opt.method) ) {
                self.throwError(400, new Error('forward: cannot relay '+ req.files.length +' uploaded file(s) with method `'+ opt.method +'` — files need a body-carrying method (post, put or patch)'));
                return;
            }
            // The source's own cap when the parser stamped a usable one, else a hard
            // default: `upload.maxFieldsSize` is disabled when unset / 0 / invalid, and
            // even when set it compares a content-length header a chunked request never
            // sends — so it cannot be relied on to bound what we are about to buffer.
            var relayCap = ( typeof(req.uploadMaxSize) == 'number' && isFinite(req.uploadMaxSize) && req.uploadMaxSize > 0 )
                ? req.uploadMaxSize
                : (16 * 1024 * 1024);
            var enc = null;
            try {
                enc = lib.multipart.encode({ fields: obj, files: req.files }, { maxSize: relayCap });
            } catch (encErr) {
                // Over the cap is the caller's problem; a staged file we cannot read
                // (already swept, never flushed) is ours. Neither may escape the action.
                self.throwError(( encErr && encErr.code == 'MULTIPART_TOO_LARGE' ) ? 413 : 500, encErr);
                return;
            }
            opt.headers = opt.headers || {};
            opt.headers['content-type'] = enc.contentType;
            opt.body = enc.body;   // #B489 — query()'s raw-body pass-through
            obj = {};              // the fields are in the body now; a non-empty data would be refused
        }

        self.query(opt, obj, function onForward(err, result) {
            if (err) {
                self.throwError(err);
                return;
            }
            // #B488 — a string is a non-JSON upstream body: relay the bytes as
            // they are rather than re-encoding them as a JSON string.
            if ( typeof(result) == 'string' ) {
                self.renderTEXT(result);
                return;
            }
            self.renderJSON(result);
        });
    }


    /**
     * Get config
     *
     * Returns the bundle configuration — the whole per-request conf, or one
     * config file's content by name. Since #P40 the result is a per-call
     * COPY-ON-WRITE VIEW (`lib/conf-view`) rather than a deep clone: reads pass
     * through to the shared configuration at no copy cost, a write lands in the
     * view's private overlay (never in the live configuration, never visible to
     * another call), and the first enumeration of a node (`Object.keys`,
     * `JSON.stringify`, `for…in`, spread, `JSON.clone`) materialises that
     * subtree once into a private plain copy. Three things a deep clone allowed
     * do not work on an un-enumerated view: `structuredClone(result)` throws a
     * `DataCloneError`, `Object.freeze` / `seal` on a node you have not
     * enumerated throws a `TypeError`, and `console.log` / `util.inspect` show
     * the shared values rather than your writes (property reads and
     * `JSON.stringify` are truthful). `settings.json > controller.getConfig.mode`
     * set to `"clone"` restores the deep clone for the bundle. Both forms
     * resolve `hostname` / `host` against this request's proxy classification
     * (#B66) — a write that lands in the overlay too.
     *
     * @param {string} [name] - Conf name without extension (`'app'`, `'settings'`, …); omit for the whole conf.
     * @returns {object|undefined} the view (or clone) — `undefined` for an unknown `name`
     *
     * @example
     * var app = self.getConfig('app');   // a private view of config/app.json
     * app.proxy.api.port = 8443;         // your write; the live configuration is untouched
     * var conf = self.getConfig();       // the whole conf: conf.settings === conf.content.settings
     * @example
     * // settings.json — the opt-out, per bundle
     * { "controller": { "getConfig": { "mode": "clone" } } }
     * */
    this.getConfig = function(name) {
        var tmp = null;
        // #P40 — `view` (the default) is a per-call copy-on-write view over the
        // per-request conf; `clone` (settings.json > controller.getConfig.mode) is
        // the deep copy this method used to hand back, kept as the opt-out for the
        // three shapes a view cannot serve (structuredClone, freeze before
        // enumerating, inspect). Read per call: the conf is per request and the
        // check is a few property reads.
        var _cSettings  = ( local.options && local.options.conf && local.options.conf.content ) ? local.options.conf.content.settings : null;
        var _cloneMode  = ( _cSettings && _cSettings.controller && _cSettings.controller.getConfig && _cSettings.controller.getConfig.mode == 'clone' ) ? true : false;
        if ( typeof(name) != 'undefined' ) {
            try {
                tmp = ( _cloneMode ) ? JSON.clone(local.options.conf.content[name]) : lib.confView.create(local.options.conf.content[name]);
            } catch (err) {
                return undefined;
            }
        } else {
            tmp = ( _cloneMode ) ? JSON.clone(local.options.conf) : lib.confView.create(local.options.conf);
        }

        // #B66 S2b — prefer THIS request's per-request proxy classification (the
        // #B65 slots on local.req) over the sticky worker-global latch, so a mixed
        // proxied+direct worker (or a concurrent request to a different public host)
        // resolves the host for the request in hand, not the last-proxied global.
        // getConfig is reachable req-less (ws-query, released-response, the async
        // health probe) AND under the Express engine (which never sets the slots),
        // so the worker-global stays the fallback whenever the slot is absent.
        var _isProxyHost   = ( local.req && typeof(local.req._ginaIsProxyHost) != 'undefined' ) ? local.req._ginaIsProxyHost : ( getContext('isProxyHost') || false );
        var _proxyHostname = ( local.req && local.req._ginaProxyHostname ) ? local.req._ginaProxyHostname : process.gina.PROXY_HOSTNAME;
        var _proxyHost     = ( local.req && local.req._ginaProxyHost )     ? local.req._ginaProxyHost     : process.gina.PROXY_HOST;
        if (
            _isProxyHost
            && typeof(tmp.hostname) != 'undefined'
            && typeof(_proxyHostname) != 'undefined'
        ) {
            tmp.hostname    = _proxyHostname;
            tmp.host        = _proxyHost;
        }
        return tmp;
    }

    /**
     * Resolve the locale-DB fallback language (#B100), shared by the setOptions
     * locale bridge and `getLocales()`. `region.isoShort` (the schema key,
     * ISO 639-1) wins; the legacy schema-invalid `region.shortCode` is still
     * honoured for hand-authored configs; `en` is the final default. Never
     * throws — every level is existence-guarded.
     *
     * @inner
     * @param {object} conf - resolved bundle conf (`local.options.conf`)
     * @returns {string} fallback language code, lowercase
     */
    var getLocaleFallbackLang = function(conf) {
        var _region = ( conf && conf.content && conf.content.settings && conf.content.settings.region ) ? conf.content.settings.region : null;
        if ( _region ) {
            if ( typeof(_region.isoShort) == 'string' && _region.isoShort.length > 0 ) {
                return _region.isoShort.toLowerCase();
            }
            if ( typeof(_region.shortCode) == 'string' && _region.shortCode.length > 0 ) {
                return _region.shortCode.toLowerCase();
            }
        }
        return 'en';
    };

    /**
     * Get locales
     * Will take only supported lang
     *
     * @param {string} [shortCountryCode] - language code of the region set to load, e.g. `fr`; defaults to the request's resolved language
     *
     * @returns {object} locales
     * */
    this.getLocales = function (shortCountryCode) {

        // `|| []` — a bundle without views never runs the setOptions locale
        // bridge, so `conf.locales` can be undefined; the projection below
        // must degrade to an empty list instead of throwing
        var userLocales = local.options.conf.locales || [];

        if ( typeof(shortCountryCode) != 'undefined' ) {
            shortCountryCode = shortCountryCode.toLowerCase();
            // #P39 — memoized language index (was: a per-call Collection deep-
            // copying every region set). The rows handed on are shared and
            // pristine; the only consumer below is the getCountries projection,
            // which builds fresh output rows and never writes into its input.
            var localesIdx = _resolveLocalesIndex();

            try {
                userLocales = localesIdx[shortCountryCode].content
            } catch (err) {
                // #B100 — same guarded fallback as the setOptions locale bridge.
                var _fallbackLang    = getLocaleFallbackLang(local.options.conf);
                console.warn('language code `'+ shortCountryCode +'` not handled to setup locales: replacing by `'+ _fallbackLang +'`');
                var _fallbackLocales = localesIdx[_fallbackLang] || localesIdx['en'];
                userLocales = ( _fallbackLocales && _fallbackLocales.content ) ? _fallbackLocales.content : [];
            }
        }


        /**
         * Get countries list
         *
         * Each row always carries `isoShort`, `isoLong`, `countryName`
         * (the localized short name for the resolved language) and
         * `officialStateName` (the long official form when the source data
         * provides one). Passing a valid extra field name adds that field
         * to every returned row.
         *
         * @param {string} [code] - extra field to project on each row, e.g.: `capital`, `continent`, `tld`
         *
         * @returns {object} countries - countries code & value list
         *
         * @example
         * // rows for the request's resolved language
         * var countries = self.getLocales().getCountries();
         * // rows extended with the capital city
         * var withCapitals = self.getLocales().getCountries('capital');
         * */
        var getCountries = function (code) {
            // was: `cde` defaulted to 'countryName', could be reassigned from
            // `code`, and was then never read — the documented projection
            // argument had no effect (gina-io/gina#50). A valid `code` now
            // extends the projection; the 4 historical fields stay untouched.
            // The `userLocales.length > 0` guard keeps an empty locale set
            // from throwing on the `userLocales[0]` probe.
            var list = [], cde = null;

            if ( typeof(code) != 'undefined' && userLocales.length > 0 && typeof(userLocales[0][code]) == 'string' ) {
                cde = code
            } else if ( typeof(code) != 'undefined' ) {
                console.warn('`'+ code +'` not supported : sticking with the default countries projection')
            }


            for ( let i = 0, len = userLocales.length; i< len; ++i ) {
                list[ i ] = {
                    isoShort: userLocales[i].isoShort,
                    isoLong: userLocales[i].isoLong,
                    countryName: userLocales[i].countryName,
                    officialStateName: userLocales[i].officialStateName
                };
                if (cde) {
                    list[ i ][ cde ] = userLocales[i][ cde ]
                }
            }

            return list
        }

        return {
            'getCountries': getCountries
            // TODO - getCurrencies()
        }
    }

    /**
     * Get forms rules
     *
     *
     * @returns {object} rules
     *
     * */
    this.getFormsRules = function () {
        // #B35 — released-response guard: no form rules to resolve on a released request
        // (reading the request's gina headers would crash the bundle).
        if ( local.req == null ) {
            return {};
        }
        var bundle  = local.options.conf.bundle; // by default
        var form    = null;
        var rule    = null;
        var isGettingRulesFromAnotherBundle = false;
        var rules   = {};
        if ( typeof(local.req.ginaHeaders) != 'undefined' && typeof(local.req.ginaHeaders.form) != 'undefined' ) {
            form = local.req.ginaHeaders.form;
            if ( typeof(form.rule) != 'undefined' ) {
                var ruleInfos = form.rule.split(/\@/);
                rule = ruleInfos[0];
                // rules might be located in another bundle
                if (ruleInfos[1] && ruleInfos[1] != '' && ruleInfos[1] != bundle) {
                    bundle = ruleInfos[1];
                    isGettingRulesFromAnotherBundle = true;
                }
            }
        }

        if ( form && typeof(form.id) != 'undefined' ) {
            try {
                if (isGettingRulesFromAnotherBundle) {
                    rules = JSON.clone(getConfig()[bundle][local.options.conf.env].content.forms.rules[form.id]) || null;
                } else {
                    rules = JSON.clone(local.options.conf.content.forms).rules[form.id] || null;
                }

                if (!rules) {
                    rules = {};
                    console.warn('[CONTROLLER]['+ local.options.conf.bundle +'][Backend validation] did not find matching rules for form.id `'+ form.id +'` for  `'+ bundle+' bundle`. Do not Panic if you did not defined any.')
                }
            } catch (ruleErr) {
                self.throwError(ruleErr);
                return;
            }
        }

        return rules;
    }

    /**
     * Push a Server-Sent Events payload to connected clients.
     *
     * The recipient is decided SERVER-side and can never be chosen by the
     * request body (#B364): an explicit `option.sessionID` wins, else the
     * payload goes to the caller's own session. With neither — and without an
     * explicit broadcast — this is a no-op that warns, because a push with no
     * resolvable recipient is a bug, and the previous fail-OPEN answer to it
     * was to send to everybody.
     *
     * Reaching every connected client requires `option.broadcast === true`,
     * supplied by your code rather than inferred from a missing value.
     *
     * The channel itself is an isaac-engine facility. On the express engine there
     * is none, so a push sends nothing, warns, and reports
     * `PUSH_CHANNEL_NOT_CONFIGURED` to a supplied callback rather than failing the
     * request (#B371) — a structural condition, identical on every call.
     *
     * @param {object|null}  payload             - Data to push; falls back to `req[method].payload` when `null`
     * @param {object}       [option]            - Push options, also forwarded to the transport (e.g. `{ compress: true }`)
     * @param {string}       [option.sessionID]  - Explicit recipient session id; defaults to the caller's own session
     * @param {boolean}      [option.broadcast]  - `true` (strictly) to reach every connected client
     * @param {string}       [option.section]    - Section stamped onto the payload; falls back to `req[method].section`
     * @param {function}     [callback]          - `callback(err, result)`; receives a
     *                                             `PUSH_CHANNEL_NOT_CONFIGURED` error when this
     *                                             server instance has no engine.io channel
     * @returns {void}
     *
     * @example
     * // to the caller's own session
     * self.push({ event: 'saved' });
     *
     * @example
     * // to a specific session your code selected
     * self.push({ event: 'invited' }, { sessionID: invitee.sessionId });
     *
     * @example
     * // to everyone — deliberate, never implicit
     * self.push({ event: 'maintenance' }, { broadcast: true });
     */
    this.push = function(payload, option, callback) {

        // #B38 — released-response guard (see #B31): push is a fire-and-forget send
        // over the SSE/engine.io clients; on a released request (per-request refs nulled by
        // a terminal exit) a no-op return is correct — the response this request would have
        // pushed to is already gone. Live requests are unaffected (guard skipped).
        if ( local.req == null ) {
            return;
        }

        var req = local.req, res = local.res;
        var method  = req.method.toLowerCase();

        // #B371 — the push channel is an isaac-engine facility: `serverInstance.eio`
        // is attached there and nowhere else, so on the express engine the client
        // lookup further down dereferenced `undefined` and surfaced as an opaque
        // TypeError-derived 500 that named neither push nor the missing channel.
        // Refuse by name instead, the way the out-of-request sibling does
        // (`lib/push` → PUSH_CHANNEL_NOT_CONFIGURED): warn, tell a caller that
        // passed a callback, and send nothing. This is a structural, process-wide
        // condition — unlike the per-call no-recipient case below — so it can
        // never resolve on a later call and is reported the same way every time.
        if ( self.serverInstance == null || self.serverInstance.eio == null ) {
            console.warn('[CONTROLLER][ push ] no engine.io channel on this server instance, so nothing was sent. The push channel needs the isaac engine with `settings.json > server.ioServer.integrationMode: "attach"`; the express engine has no `eio`.');
            if ( typeof(callback) == 'function' ) {
                var noChannelErr  = new Error('no engine.io channel on this server instance. The push channel needs the isaac engine with `settings.json > server.ioServer.integrationMode: "attach"`; the express engine has no `eio`.');
                noChannelErr.code = 'PUSH_CHANNEL_NOT_CONFIGURED';
                callback(noChannelErr);
            }
            return;
        }

        // #B364 — the recipient is NEVER read from the request body. It used to be
        // (`req[method].sessionID`), which let a caller aim a push at any session by
        // sending an id — and, when the id was absent, at EVERY connected client.
        // Order: explicit server-supplied id → the caller's own session → nothing.
        var broadcast = ( option != null && option.broadcast === true );
        var sessionId = null;
        if ( option != null && typeof(option.sessionID) == 'string' && option.sessionID !== '' ) {
            sessionId = option.sessionID;
        } else if ( typeof(req.sessionID) != 'undefined' && req.sessionID ) {
            sessionId = req.sessionID;
        } else if ( req.session != null && typeof(req.session.id) != 'undefined' && req.session.id ) {
            sessionId = req.session.id;
        }

        // Fail CLOSED: no recipient and no explicit broadcast sends nothing at all.
        if ( !broadcast && !sessionId ) {
            console.warn('[CONTROLLER][ push ] no recipient: the request has no session and no `option.sessionID` was given, so nothing was sent. Pass `{ sessionID: <id> }` to target a session, or `{ broadcast: true }` to reach every connected client.');
            return;
        }

        // retrieve section if existing — an explicit option wins over the request
        var section = null;
        if ( option != null && typeof(option.section) != 'undefined' ) {
            section = option.section;
        } else if ( typeof(req[method].section) != 'undefined' ) {
            section = req[method].section;
        }

        if (!payload) {
            payload     = null;
            if ( typeof(req[method]) != 'undefined' && typeof(req[method].payload) != 'undefined' ) {
                if ( typeof(payload) == 'string' ) {
                    payload = decodeURIComponent(req[method].payload);
                    payload = JSON.parse(payload);
                    if ( section && typeof(payload.section) == 'undefined' ) {
                      payload.section = section
                    }
                    payload = JSON.stringify(payload)
                } else {
                    if ( section && typeof(req[method].payload.section) == 'undefined' ) {
                      req[method].payload.section = section
                    }
                    payload =  JSON.stringify(req[method].payload)
                }
            }
        } else if ( typeof(payload) == 'object' ) {
            if ( section && typeof(payload.section) == 'undefined' ) {
              payload.section = section
            }
            payload = JSON.stringify(payload)
        }

        try {
            var clients = null;
            clients = self.serverInstance.eio.clients;
            if ( clients ) {
                for (let s in clients) {
                    // #B364 — was `!clients[s].constructor.name == 'Socket'`, which parses
                    // as `(!name) == 'Socket'` and is therefore always false: the guard
                    // never once skipped a non-socket entry.
                    if ( clients[s].constructor.name !== 'Socket' ) {
                        continue;
                    }

                    if (
                        // every client, only when the caller asked for it
                        broadcast
                        ||
                        // otherwise the resolved session, and nothing else
                        (
                            typeof(clients[s].sessionId) != 'undefined'
                            && clients[s].sessionId == sessionId
                        )
                    ) {
                        // #B364 — was `options`: SuperController's own constructor
                        // parameter, in scope here by closure, where the caller's
                        // `option` was meant. It resolved, so nothing threw and the
                        // packet WAS sent — carrying the controller's options in
                        // place of the caller's, which never reached the transport.
                        clients[s].sendPacket("message", payload, option, callback);
                    }
                }
            }

            // res.end();
        } catch(err) {
            self.throwError(err);
            return;
        }
    }

    var getSession = function() {
        var session = null;
        // #B33 — local.req is null after a terminal exit released the triplet; callers
        // like isHaltedRequest() run from HTTP/2 response handlers that can fire on a
        // released request (retry/late-response paths). No session on a released request.
        if ( local.req == null ) {
            return null;
        }
        if ( typeof(local.req.session) != 'undefined') {
            session = local.req.session;
        }
        // passport override
        if (!session && typeof(local.req.session) != 'undefined' && typeof(local.req.session.user) != 'undefined') {
            session = local.req.session.user;
        }

        return session;
    }

    /**
     * Returns `true` when the authenticated caller holds `role` (#COMPLY1).
     *
     * The imperative escape hatch, for an action that authorizes mid-logic — the
     * declarative `routing.json` `param.roles` gate covers the whole-route case and
     * should be preferred when it fits (it denies before the action, and before the
     * DTO pipe). Roles are opaque strings: the framework imposes no vocabulary.
     *
     * Delegates to `lib/authz-gate`'s predicate, so "holding a role" means here exactly
     * what it means at the gate — an absent or non-array `user.roles` holds none.
     *
     * The caller is the EFFECTIVE principal: the session user when present, else
     * a #MS3 machine caller the authz gate verified from `Authorization: Bearer`
     * (`req.machineCaller` — its configured `auth.machine.callers.<name>.roles`
     * answer here exactly like a session user's roles).
     *
     * @param {string} role - The role name to test for.
     * @returns {boolean} `false` for an unauthenticated request (and for a released one).
     *
     * @example
     * // Widen a response for privileged callers, inside an otherwise open action:
     * var payload = { title: doc.title };
     * if ( self.hasRole('admin') ) {
     *     payload.auditTrail = doc.auditTrail;
     * }
     * self.renderJSON(payload);
     */
    this.hasRole = function(role) {
        // #B35 — released-response guard (see getSession, #B31/#B33): a terminal exit
        // nulls local.req; a released request carries no session, hence no role. Reading
        // through it would crash the bundle (uncaughtException -> SIGTERM).
        if ( local.req == null ) {
            return false;
        }
        var session = getSession();
        // #MS3 — the effective principal: the session user when present (session
        // wins, mirroring the authz gate's own precedence), else the machine
        // caller the gate stamped on `req.machineCaller` from a verified
        // `Authorization: Bearer` key — so a machine caller's configured roles
        // answer `self.hasRole()` exactly like a signed-in user's.
        var user    = ( session && session.user )
            ? session.user
            : ( ( local.req.machineCaller && typeof(local.req.machineCaller) == 'object' ) ? local.req.machineCaller : null );

        return lib.authzGate.hasAnyRole(user, [ role ]);
    }

    /**
     * #COMPLY2 — Emit one audit-trail record ("who did what to which record
     * when"). Thin pass-through to `lib.audit.write` — a no-op returning
     * `cb(null)` when `settings.json > audit.enabled` is not `true`, so
     * application code never branches on deployment config.
     *
     * Fire-and-forget by default: a write failure is counted + logged
     * server-side, never thrown into the request path. Pass `cb` only when the
     * caller must confirm the write.
     *
     * Unlike `hasRole` above, there is deliberately NO #B35 early-return on a
     * released response (`local.req` nulled at a terminal exit): every
     * request-derived read in the record builder is null-safe, so a late
     * `self.audit()` still lands a DEGRADED record (null `requestId` / `ip` /
     * `rule` / `method`, actor `{key:null, roles:[]}`) — for a compliance
     * trail, present-but-degraded beats dropped.
     *
     * The actor is snapshotted from `req.session.user` (`audit.actorKey`
     * property + a copy of `user.roles` — never the whole user object);
     * `data.actor` overrides the snapshot per call.
     *
     * @param {string}   action - App-defined verb, e.g. `"invoice.delete"`.
     * @param {object}   [data] - `{ resource, meta, actor }` — all optional; other keys are ignored.
     * @param {function(?Error)} [cb] - Optional write confirmation (`cb(null)` on success or when audit is disabled).
     * @returns {void}
     *
     * @example
     *   this.remove = function(req, res, next) {
     *       // ... delete the record ...
     *       self.audit('invoice.delete', { resource: req.params.id });
     *       self.renderJSON({ deleted: true });
     *   };
     */
    this.audit = function(action, data, cb) {
        if ( typeof(data) == 'function' ) {
            cb   = data;
            data = null;
        }
        data = ( data && typeof(data) == 'object' ) ? data : {};

        return lib.audit.write(action, {
            req      : ( local.req != null ) ? local.req : null,
            resource : data.resource,
            meta     : data.meta,
            actor    : data.actor
        }, cb);
    };

    /**
     * Returns `true` when the session (or provided storage object) holds a `haltedRequest`.
     *
     * @param {object} [session] - Defaults to the current `req.session` / `req.session.user`
     * @returns {boolean}
     *
     * @example
     * // Guard a post-login action so it only replays when something was paused:
     * if (self.isHaltedRequest()) { return self.resumeRequest(); }
     */
    this.isHaltedRequest = function(session) {
        // trying to retrieve session since it is optional
        if ( typeof(session) == 'undefined' ) {
            session = getSession();
            // if ( typeof(local.req.session) != 'undefined' && typeof(local.req.session.haltedRequest) != 'undefined' ) {
            //     session = local.req.session;
            // }
            // // passport
            // if (!session && typeof(local.req.session) != 'undefined' && typeof(local.req.session.user) != 'undefined' && typeof(local.req.session.user.haltedRequest) != 'undefined' ) {
            //     session = local.req.session.user;
            // }
            if (
                !session
                ||
                typeof(session) != 'undefined'
                && typeof(session.haltedRequest) == 'undefined'
            ) {
                return false;
            }
        }

        return (typeof(session.haltedRequest) != 'undefined' ) ? true : false;
    }


    local.haltedRequestUrlResumed = false;

    /**
     * Snapshot the current request as a `haltedRequest` and store it in `requestStorage`.
     * Typically called before redirecting to a login page so the original request can be
     * replayed after authentication via `resumeRequest()`. The snapshotted `url` is the
     * byte-exact incoming URL — `req.originalUrl` when the engine preserves it (the isaac
     * engine strips the query string from `req.url` before controllers run; express's own
     * `originalUrl` is native), falling back to `req.url` for requests without it.
     *
     * @param {object} data               - Current action data to preserve
     * @param {object} [requestStorage]   - Storage target; defaults to `req.session`
     * @returns {object} requestStorage   - The updated storage object
     *
     * @example
     * // In an auth-gate middleware, before bouncing an unauthenticated user to login:
     * if (!req.session.user) {
     *     self.pauseRequest(req.get);        // snapshot into req.session.haltedRequest
     *     return self.redirect('/login', true);
     * }
     */
    this.pauseRequest = function(data, requestStorage) {

        // #B38 — released-response guard (see #B31): pauseRequest snapshots the current
        // request before a login redirect; on a released request (per-request refs nulled
        // by a terminal exit) there is nothing to snapshot — a no-op return is correct.
        // Live requests are unaffected (guard skipped while the refs exist).
        if ( local.req == null ) {
            return;
        }

        // saving halted request
        var req             = local.req
            , res           = local.res
            , next          = local.next
            , haltedRequest = {
                // #B219 — the isaac engine strips the query string from req.url before
                // controllers run (the query is parsed into req.get); the byte-exact
                // incoming URL survives on req.originalUrl, stamped as the engine
                // listener's first statement. Express sets originalUrl natively and does
                // not strip. Snapshot the preserved URL so the #B215 byte-exact replay
                // actually carries the query; bare/harness requests without the property
                // keep the historical req.url source.
                // was: url     : req.url,
                url     : req.originalUrl || req.url,
                routing : req.routing,
                method  : req.method.toLowerCase(),
                data    : JSON.clone(data)
            }
        ;

        if (
            typeof(requestStorage) == 'undefined'
            && typeof(req.session) != 'undefined'
        ) {
            requestStorage = req.session;
        }

        if (
            typeof(requestStorage) == 'undefined'
        ) {
            var error = new ApiError('`requestStorage` is required', 424);
            self.throwError(error);
            return;
        }

        var requestParams = {}, i = 0;
        for (var p in req.params) {
            if (i > 0) {
                requestParams[p] = req.params[p];
            }
            ++i;
        }
        // #B546 — shadow-proof own-property count; see the note in setOptions().
        if (ownCount(requestParams) > 0) {
            haltedRequest.params = requestParams;
        }

        requestStorage.haltedRequest = haltedRequest;

        return requestStorage;
    }


    /**
     * Replay a previously paused request (see `pauseRequest()`). Reads the `haltedRequest`
     * snapshot from `requestStorage` (defaulting to `req.session`), restores the original
     * url / method / data / params onto the live request, then re-dispatches it: a GET is
     * replayed by redirecting to the byte-exact halted URL — query string included —
     * whenever a live session exists (#B215; with no live session the URL is recomposed
     * from the route pattern plus the snapshotted params, or the halted data as query
     * params — the composed URL being the data's only travel channel there); a non-GET is
     * re-dispatched in-process to the original controller action (crossing namespaces via
     * `requireController()` when needed). The snapshot is cleared from storage once
     * consumed. For a GET replay, the
     * halted request's extra data rides the session flash channel (`inheritedData`,
     * consumed one-shot by the next routed GET) whenever a live session exists — a custom
     * `requestStorage` with no live session degrades to a plain replay without the data.
     *
     * Requires a `haltedRequest` to have been attached to the session (or to the passed
     * `requestStorage`) beforehand — typically by `pauseRequest()`.
     *
     * @param {object} [requestStorage] - Object holding `haltedRequest`; defaults to `req.session`
     * @returns {void}
     *
     * @example
     * // In a post-login action/middleware, replay whatever the user was reaching for:
     * if (self.isHaltedRequest()) {
     *     return self.resumeRequest();       // reads req.session.haltedRequest and replays it
     * }
     */
    this.resumeRequest = function(requestStorage) {

        if (local.haltedRequestUrlResumed)
            return;

        // #B38 — released-response guard (see #B31): resumeRequest replays a halted
        // request against the live request/response; on a released request (per-request
        // refs nulled by a terminal exit) there is nothing to replay onto — a no-op return
        // is correct. Live requests are unaffected (guard skipped while the refs exist).
        if ( local.req == null ) {
            return;
        }

        var haltedRequest   = null
            , req           = local.req
            , res           = local.res
            , next          = local.next
        ;

        if (
            typeof(requestStorage) == 'undefined'
            && typeof(req.session) != 'undefined'
        ) {
            requestStorage = req.session;
        }

        if (
            typeof(requestStorage) == 'undefined'
            ||
            typeof(requestStorage) != 'undefined'
            && typeof(requestStorage.haltedRequest) == 'undefined'
        ) {
            var error = new ApiError('`requestStorage.haltedRequest` is required', 424);
            self.throwError(error);
            return;
        }
        haltedRequest       = requestStorage.haltedRequest;
        var data            = haltedRequest.data || {};
        // request methods cleanup
        // checkout /framework/{verrsion}/core/template/conf/(settings.json).server.supportedRequestMethods
        var serverSupportedMethods = local.options.conf.server.supportedRequestMethods;
        for (let method in serverSupportedMethods) {
            if (req.method.toLowerCase() == method) {
                data = merge(data, req[method])
            }

            delete req[method];
        }


        var dataAsParams    = {};
        // #B546 — shadow-proof own-property count; see the note in setOptions().
        if (ownCount(data) > 0) {
            dataAsParams = JSON.clone(haltedRequest.data);
        }
        // #B215 — replay the byte-exact halted URL (query string included) whenever a
        // live session exists. The recompose below only carries query keys captured
        // into `req.params` during the original match (keys declared in BOTH the
        // rule's `requirements` AND `param`): a key bound in `param` only substitutes
        // its `:key` placeholders at match-commit yet never reaches req.params, and an
        // undeclared key never does either — so the GET replay arrived query-less,
        // matched anyway, and rendered literal `:key` template paths as a 500. The
        // inheritedData flash cannot heal that: router.js merges it into req.get AFTER
        // matching. `haltedRequest.url` is stamped by every pauseRequest(), so
        // in-flight pre-#B215 snapshots replay correctly too (#B219: since the isaac
        // engine strips the query from req.url before controllers run, pauseRequest
        // snapshots req.originalUrl — pre-#B219 isaac snapshots are path-only and
        // replay exactly as captured). The session-less flow
        // keeps the recompose: with no session the flash cannot carry the halted data,
        // and the composed URL's query params are its only travel channel.
        // was: var url = lib.routing.getRoute(haltedRequest.routing.rule, haltedRequest.params||dataAsParams).url;
        var hasLiveSession  = ( typeof(req.session) != 'undefined' && req.session ) ? true : false;
        var url             = ( hasLiveSession && typeof(haltedRequest.url) != 'undefined' && haltedRequest.url )
                                ? haltedRequest.url
                                : lib.routing.getRoute(haltedRequest.routing.rule, haltedRequest.params||dataAsParams).url;
        var requiredController = self; // by default;
        if ( req.routing.namespace != haltedRequest.routing.namespace ) {
            try {
                requiredController = self.requireController(haltedRequest.routing.namespace, self._options );
            } catch (err) {
                self.throwError(err);
            }
        }
        req.routing     = haltedRequest.routing;
        req.method      = haltedRequest.method;
        req[haltedRequest.method] = data;

        local.haltedRequestUrlResumed = true;
        if ( req.method.toUpperCase() === 'GET' ) {
            if ( typeof(requestStorage.haltedRequest) != 'undefined' ) {
                delete requestStorage.haltedRequest;
            }
            delete requestStorage.haltedRequest;
            delete requestStorage.inheritedData;
            requestStorage.haltedRequestUrlResumed = url;

            // Session carry for the replay (mirrors redirect()'s XHR-branch stash):
            // without it, the plain-XHR and non-XHR replays silently DROPPED the halted
            // request's extra data (only the popin-XHR flavor, which routes through
            // redirect(), carried it). Consumed by router.js on the replayed GET
            // (one-shot merge into `req.get`). A custom `requestStorage` with no live
            // session degrades exactly as before (data dropped).
            if ( ownCount(data) > 0 ) {
                if ( typeof(data.session) != 'undefined' ) {
                    delete data.session;
                }
                var userSession = ( typeof(req.session) != 'undefined' && req.session )
                    ? ( req.session.user || req.session )
                    : null;
                if ( userSession ) {
                    userSession.inheritedData = data;
                }
            }

            if (
                typeof(req.routing.param.isPopinContext) != 'undefined'
                && String(req.routing.param.isPopinContext).toLowerCase() === 'true'
                && self.isXMLRequest()
                ||
                self.isPopinContext()
                && self.isXMLRequest()
            ) {
                // return self.renderJSON({
                //     isXhrRedirect: true,
                //     popin: {
                //         location: url
                //     }
                // })
                self.redirect(url, true);
                return;
            }
            else if (self.isXMLRequest() ) {
                return self.renderJSON({
                    isXhrRedirect: true,
                    location: url
                })
            }

            requiredController.redirect(url, true);

        } else {
            local.onHaltedRequestResumed = function(err) {
                if (!err) {
                    delete requestStorage.haltedRequest;
                    delete requestStorage.inheritedData;
                }
            }
            if ( typeof(next) == 'function' ) {
                console.warn('About to override `next` param');
            }

            try {
                requiredController[req.routing.param.control](req, res, next);
                // consuming it
                local.onHaltedRequestResumed(false);
            } catch(err) {
                console.error('[ BUNDLE ][ '+ local.options.conf.bundle +' ][ Controller ] Could not resume haltedRequest\n' + err.stack );
                self.throwError(err);
            }


        }
    }


    /**
     * Render a custom error page defined in `routing.json` via `req.routing.param.error`.
     * Sets `local.options.isRenderingCustomError = true` so the render pipeline
     * bypasses the normal rendering-stack guard.
     * Stamps `res.statusCode` from the error's `status` — when it is a known
     * status code — before dispatching, so every render delegate serves the
     * custom page with the real HTTP status (#B190).
     * Points `errOptions.template` at the request's own template object and
     * re-seeds its per-response accumulators (`h2Links`, `externalPlugins`)
     * before dispatching, so the error page's `link` preload header and its
     * external-plugin tags are built from the object `getNodeRes()` writes
     * to, and are never doubled by a failure that struck after the failing
     * route's assets were already resolved (#B497).
     *
     * @param {object}   req  - Incoming request (reads `req.routing.param`)
     * @param {object}   res  - Server response
     * @param {function} next - Next middleware callback
     * @returns {void}
     */
    this.renderCustomError = function (req, res, next) {

        // preventing multiple call of self.renderWithoutLayout() when controller is rendering from another required controller
        if (local.options.renderingStack.length > 1) {
            return false;
        }
        local.options.isRenderingCustomError = true;

        //local.options.isWithoutLayout = true;

        var data = null;
        if ( typeof(req.routing.param.error) != 'undefined' ) {
            data = JSON.clone(req.routing.param.error) || {};
            delete req.routing.param.error
        }

        var session = getSession();
        if (session) {
            if (!data) {
                data = {}
            }
            data.session = ( typeof(session.user) != 'undefined' ) ? JSON.clone(session.user) : JSON.clone(session);
        }
        var displayInspector = req.routing.param.displayInspector || false;
        if (req.routing.param.displayInspector) {
            delete req.routing.param.displayInspector
        }
        var isLocalOptionResetNeeded = req.routing.param.isLocalOptionResetNeeded || false;
        var errOptions = null;
        if (isLocalOptionResetNeeded) {
            delete req.routing.param.isLocalOptionResetNeeded;
            var bundleConf = JSON.clone(local.options.conf);
            var bundle = req.routing.bundle;
            var param = req.routing.param;
            var localOptions = {
                // view namespace first
                //namespace       : null,
                control         : param.control,
                //controller      : controllerFile,
                //controller: '<span class="gina-bundle-name">' + bundle +'</span>/controllers/controller.js',
                file: param.file,
                //layout: param.file,
                //bundle          : bundle,//module
                bundlePath      : bundleConf.bundlesPath + '/' + bundle,
                renderingStack  : bundleConf.renderingStack,
                //rootPath        : self.executionPath,
                // We don't want to keep original conf untouched
                //conf            : JSON.clone(conf),
                //template: (routeHasViews) ? bundleConf.content.templates[templateName] : undefined,
                //isUsingTemplate: local.isUsingTemplate,
                //isCacheless: isCacheless,
                path: null //, // user custom path : namespace should be ignored | left blank
                //assets: {}
            };
            errOptions = merge(localOptions, local.options);


        } else if ( typeof(req.routing.param.file) != 'undefined' && req.routing.param.file ) {
            // #B191 — the resolved error template must never depend on the
            // reset flag: the server-side throwError twin (server.js) sets
            // `param.file` but not `isLocalOptionResetNeeded`, and the flag
            // used to ride a SHARED routing object overlapping errors could
            // strip. A falsy read here left errOptions null, so the render
            // delegates fell back to the FAILING route's own `file` and
            // built a bare, un-rooted template path — surfacing an upstream
            // failure as a bogus "check your routing.json" misdirection.
            // `path: null` mirrors the reset branch: custom paths ignore
            // the namespace.
            errOptions = merge({
                file: req.routing.param.file,
                path: null
            }, local.options);
        }
        // #B497 — the render delegates resolve their view config as
        // `errOptions || local.options` and build the final-200 `link` preload
        // header from `localOptions.template.h2Links`, while getNodeRes()
        // accumulates into `local.options.template.h2Links`. lib/merge grafts
        // `template` onto errOptions as a NEW shallow copy (nested arrays
        // shared, scalars copied at merge time), so on a custom-error render
        // the writer and the reader held different objects and the
        // config-declared preloads never reached the error page's header.
        // One request, one response, one template-state object: point the
        // error render at the request's own — exactly what a normal render
        // (errOptions null) already sees.
        if ( errOptions && local.options.template ) {
            errOptions.template = local.options.template;
        }
        // A custom-error render is a SECOND top-level render on the same
        // response, so re-seed the per-response accumulators the router seeds
        // per request (router.js — `h2Links = ''` under http/2,
        // `externalPlugins = []`): an error that strikes AFTER the failing
        // route's setResources() ran (a template compilation error) would
        // otherwise make getNodeRes() append a second copy of every preload
        // to the 200 header and splice every external plugin into the head
        // twice. Under http/1 h2Links is never seeded and stays undefined.
        if ( local.options.template ) {
            if ( typeof(local.options.template.h2Links) == 'string' ) {
                local.options.template.h2Links = '';
            }
            if ( Array.isArray(local.options.template.externalPlugins) ) {
                local.options.template.externalPlugins = [];
            }
        }
        // #B190 — stamp the HTTP status on the response before the render
        // dispatch. The swig and v1 delegates recompute it downstream from
        // the page data, but the nunjucks and the async delegates only read
        // the already-set `res.statusCode || 200` at their write sites — so
        // without this stamp a configured custom error page is served as
        // HTTP 200 there (live-measured 2026-08-01: nunjucks 200 vs swig 500
        // on the same fixture).
        var _eStatusCodes = local.options.conf
            && local.options.conf.server
            && local.options.conf.server.coreConfiguration
            && local.options.conf.server.coreConfiguration.statusCodes
            || null;
        if (
            data
            && data.status
            && res
            && !res.headersSent
            && _eStatusCodes
            && typeof(_eStatusCodes[ data.status ]) != 'undefined'
        ) {
            res.statusCode = data.status;
        }

        delete local.options.namespace;
        self.render(data, displayInspector, errOptions);
    }

    var getResponseProtocol = function (response) {
        // var options =  local.options;
        // var protocolVersion = ~~options.conf.server.protocol.match(/\/(.*)$/)[1].replace(/\.\d+/, '');

        var bundleConf  = options.conf;
        // local.req may be null when called from a background HTTP/2 session error
        var protocol    = (local.req)
            ? 'http/'+ local.req.httpVersion
            : bundleConf.server.protocol; // fall back to configured protocol
        // switching protocol to h2 when possible
        if ( /http\/2/.test(bundleConf.server.protocol) && response && response.stream ) {
            protocol    = bundleConf.server.protocol;
        }

        return protocol;
    }


    /**
     * Throw error — terminates the request with an error response.
     *
     * Response shape depends on the request type:
     *   - XHR / non-templated routes → JSON body `{ status, error, stack? }`
     *   - Templated routes → HTML error page or rendered error template
     *
     * The `stack` field (JSON) and the `<pre class="stack">` block (fallback
     * HTML error page) are emitted only when the active scope is local
     * (`NODE_SCOPE_IS_LOCAL=true`) so the dev toolbar can render server-side
     * stack frames in its data-xhr panel and the fallback HTML page shows the
     * trace inline. Beta, testing, production, and unset scopes strip both to
     * prevent server-internals (file paths, library versions, internal frames)
     * from leaking to API clients or page viewers. Custom error templates
     * dispatched via `renderCustomError` are consumer-owned — what the
     * template renders from `req.params.errorObject` is the consumer's call.
     *
     * #B670 — a stack passed AS the message (`throwError(res, 500, err.stack)`,
     * `throwError(500, err.stack)`, or an errorObj whose `title` / `message` /
     * `error` holds one) is treated like the `stack` field: outside local scope
     * the JSON body, the fallback HTML page and the data a custom error page
     * receives keep only its message line, and the full text goes to the
     * #ERRREF log line below. A caller's `msg` object is cut on a copy.
     *
     * #ERRREF — every JSON error body additionally carries a top-level
     * `ref`: a short incident ref minted per error (or honoured from a
     * relay-safe producer-set `ref` on the error object / msg), present in
     * ALL scopes, and paired server-side with the full error detail plus
     * the request correlation id in ONE error-level log line emitted BEFORE
     * the strip — so what the wire loses stays findable from a user-relayed
     * ref. The HTML surfaces (custom error page `eData.ref` + the inline
     * fallback page) carry the same ref.
     *
     * #B518 — the one-argument form keeps the error's own `message` and a
     * relay-safe `ref`, as the two- and three-argument forms do: a plain
     * object's `message` reaches the JSON body, the fallback page and the
     * #ERRREF line, and a `ref` on a plain object or on an Error is honoured.
     * A `self.query()` error relayed with `return self.throwError(err)` thus
     * answers with the upstream's sentence, under the ref of the upstream's
     * log line. In this form `error` carries the object's own `error`, or its
     * `message` when it has none (an Error's message included); in the two-
     * and three-argument forms it carries the status text.
     *
     * Polymorphic signatures:
     *   - `throwError(err)` — Error instance or errorObj `{status, error, message, ref, ...}`
     *   - `throwError(code, err)` — 2-arg form: HTTP status + Error|string
     *   - `throwError(res, code, msg)` — internal 3-arg form used by the router
     *
     * Structured error payloads: an errorObj carrying `error` plus `fields`
     * (the DTO/validator field map), `flash`, or `errors` (the #FIN3
     * message-validator document-error array) is merged wholesale into the
     * wire body, so those keys ride the JSON envelope alongside
     * `status`/`error`/`ref`.
     *
     * Fallback: an error object carrying `fallback` — a URL string, or a route
     * object from `lib.routing.getRoute()` — is answered by a redirect to it
     * instead of an error response, when the request is an XHR request or the
     * route renders no template. The redirect answers as redirects do: the
     * current route's status (301 by default), a 303 when the method is unsafe
     * (the request switches to GET), and the `isXhrRedirect` JSON for an XHR
     * request that carries params or comes from a popin (#B783: that JSON used
     * to be lost, because the controller was still marked as processing an
     * error when it was written).
     *
     * #CE1 — transient upgrade (opt-in): when the bundle sets
     * `server.transientErrors.enabled: true` and any call argument carries
     * `isTransient === true` (a `lib/connector-error`-stamped datastore
     * error), a resolution that would render 500 renders 503 instead, with
     * a `Retry-After: <server.transientErrors.retryAfter>` header (default
     * 30s) and the user-facing `error` field set to
     * `server.transientErrors.message` (default: the standard 503 status
     * text). Explicit non-500 statuses are never upgraded; `message` and
     * `stack` keep their existing scope semantics, and the #ERRREF pairing
     * line below keeps the full pre-strip detail server-side. Deliberately
     * NOT mirrored in the server-side throwError twin (core/server.js):
     * stamped connector errors surface through controller actions only.
     *
     * Late calls: when throwError fires after a response terminal exit has
     * already released the per-request refs (`local.res` is null — e.g. an
     * entity/query callback resuming after a redirect() sent its 301), the
     * call is logged and ignored instead of crashing the bundle. This holds
     * for every call shape: the 1-arg `throwError(err)` form is caught by the
     * guard after the errorObject build (#B31), and the 2-arg/3-arg forms —
     * whose `res` is already the released `local.res` before that build — are
     * caught by an up-front guard so the HTTP/2 `res.stream` and the
     * errorObject-build `res.error` reads can't deref null first (#B44).
     *
     * HTTP/2 trailers: the fields an action recorded with `self.sendTrailers()`
     * are dropped when throwError() starts, so no answer it gives (a custom
     * error page, a JSON error body) carries them (#B1080).
     *
     * @param {object} [ res ]
     * @param {number} code
     * @param {string} msg
     *
     * @returns {void|boolean} `false` when the call is ignored (nested
     *          rendering stack, or a late call on a released response)
     *
     * @example
     * // relay another bundle's error: its status, message and ref are kept
     * self.query(options, function (err, data) {
     *     if (err) { return self.throwError(err); }
     *     self.renderJSON(data);
     * });
     *
     * @example
     * return self.throwError(404, 'Not found');
     *
     * @example
     * // one error object: its status, its message and a relay-safe ref are kept
     * return self.throwError({ status: 502, message: 'upstream refused', ref: 'ORDER-42' });
     * */
    this.throwError = function(res, code, msg) {
        // #B1080 — an error answer replaces the action's answer: drop the trailer fields the action recorded with self.sendTrailers(), so no answer given here carries them
        local._trailers = null;

        // #CE1 — capture the transient-classified error source (if any)
        // BEFORE the call-shape normalizations below reassign res/code/msg.
        // Only `lib/connector-error.stamp()`ed datastore errors carry
        // `isTransient === true`, so scanning the raw call arguments is an
        // unambiguous, total probe (guarded against hostile getters).
        var _transientSrc = null;
        var _teConf = null;            // resolved lazily, only when a 500 would upgrade
        var _transient503Applied = false;
        try {
            for (var _ti = 0; _ti < arguments.length && _ti < 3; _ti++) {
                if ( arguments[_ti] && typeof(arguments[_ti]) == 'object' && arguments[_ti].isTransient === true ) {
                    _transientSrc = arguments[_ti];
                    break;
                }
            }
        } catch (_teScanErr) {}

        /**
         * #CE1 — opt-in transient upgrade: with `server.transientErrors.enabled`,
         * a transient connector failure that would render as 500 renders as
         * 503 + `Retry-After` instead; any explicit non-500 status is
         * respected. Applied at BOTH status-resolution sites below.
         *
         * @inner
         * @param {number|string} resolvedCode - the status the resolution chain settled on
         * @returns {number|string} 503 when the upgrade applies, else `resolvedCode` unchanged
         */
        var _maybeUpgradeTransient503 = function(resolvedCode) {
            if ( _transientSrc && resolvedCode == 500 ) {
                if (_teConf === null) {
                    _teConf = _getTransientErrorsConf(local.options.conf);
                }
                if (_teConf.enabled) {
                    _transient503Applied = true;
                    return 503;
                }
            }
            return resolvedCode;
        };

        /**
         * #CE1 — an upgraded 503 advertises when to retry. A single early
         * setHeader survives every downstream egress: the JSON writeHead
         * calls merge per-key (Retry-After is never overwritten), the HTML
         * fallback writeHead does the same, and the renderCustomError →
         * render pipeline forwards res.getHeaders() into the HTTP/2 frame
         * (#H8). Idempotent — safe to call at both upgrade sites; no-ops
         * unless the upgrade fired.
         *
         * @inner
         * @param {object} targetRes - the normalized live response
         * @returns {void}
         */
        var _setTransientRetryAfterHeader = function(targetRes) {
            if ( !_transient503Applied || !targetRes || typeof(targetRes.setHeader) != 'function' ) {
                return;
            }
            try {
                targetRes.setHeader('Retry-After', String(_teConf.retryAfter));
            } catch (_teHdrErr) {}
        };

        // 2-arg form (statusCode, Error|string) — without this shift, the
        // downstream Error/string branch coerces code via /^\d{3}$/.test(String(code))
        // and falls back to 500 because `code` holds the Error or string, not
        // the number, and `res` (the number itself) has no .status property.
        // The 2-arg errorObj form (statusCode, errorObj) is intentionally NOT
        // shifted — the existing `else if (arguments.length < 3)` branch below
        // already handles it correctly.
        if ( typeof(res) == 'number' && arguments.length === 2 && (
            arguments[1] instanceof Error
            || typeof(arguments[1]) == 'string'
        )) {
            msg  = arguments[1];
            code = res;
            res  = local.res;
        }

        // #B44 — for the 2-arg `throwError(code, Error|string)` and 3-arg
        // `throwError(local.res, code, msg)` shapes, `res` is already `local.res`
        // here (set by the shift above, or passed by the caller) — which is null
        // when a terminal exit has released the response. The reads below all
        // deref `res` BEFORE the #B31 guard further down: `res.stream` in the
        // protocol branch (HTTP/2 bundles crash there) and `res.error` /
        // `res.stack` / `res.message` / `res.fallback` in the errorObject build
        // (every bundle crashes there). So a released response would crash
        // (uncaughtException → SIGTERM) instead of being ignored. Bail up-front
        // with the same no-op contract as the #B31 guard. A 1-arg shape reaches
        // here with a truthy `res` — either the caller's own Error/errorObj, or
        // the placeholder substituted just below when the payload was falsy
        // (#B560) — so 1-arg calls are unaffected and still reach the #B31 guard
        // after `res` is reassigned to `local.res` at the end of that build.
        // #B560 — a 1-arg call whose PAYLOAD is falsy is NOT a late call. For the
        // `throwError(err)` shape the `res` slot holds the caller's payload, not
        // the response, so '', null, undefined, 0 and false all reached the bail
        // below and were swallowed: the request was never answered, and the only
        // trace was a warning claiming the response had been released — it had
        // not — which then named no error at all, because its interpolation reads
        // `msg`/`code` and never `res`. Normalise such a payload to a minimal
        // errorObj so the build below has something to read and a 500 is actually
        // egressed.
        //
        // Deliberately NOT written as `arguments.length !== 1` on the bail itself:
        // the errorObject build dereferences `res.error` / `res.message` without
        // guarding, so letting a null payload reach it would turn a silent hang
        // into a TypeError crash. Genuine 2-arg/3-arg late calls — where `res` IS
        // an already-released `local.res` — and 0-arg calls are untouched and
        // still bail below.
        if ( arguments.length === 1 && !res ) {
            res = { status: 500 };
        }
        if ( !res ) {
            self.isProcessingError = true;
            var _b44LateError = msg || code;
            var _b44LateErrorStr = '';
            try {
                _b44LateErrorStr = ( _b44LateError && typeof(_b44LateError) == 'object' ) ? JSON.stringify(_b44LateError) : String(_b44LateError || '');
            } catch (_b44JsonErr) {
                _b44LateErrorStr = String(_b44LateError);
            }
            console.warn('[ Controller ] throwError() called after the response was released — ignoring late error: '+ escapeLogDetailKeepFrames(_b44LateErrorStr));
            return false;
        }

        var protocol        = getResponseProtocol(res);
        var stream          = ( /http\/2/.test(protocol) && res.stream ) ? res.stream : null;
        var header          = ( /http\/2/.test(protocol) && res.stream ) ? {} : null;

        self.isProcessingError = true;
        var errorObject = null; // to be returned

        // preventing multiple call of self.throwError() when controller is rendering from another required controller
        if (local.options.renderingStack.length > 1) {
            return false
        }
        var bundleConf = local.options.conf;
        var bundle = bundleConf.bundle;
        // handle error fallback
        // err.fallback must be a valide route object or a url string
        var fallback = null;
        var standardErrorMessage = null;
        if (
            arguments[0] instanceof Error
            || arguments.length == 1 && typeof(res) == 'object'
            || arguments[arguments.length-1] instanceof Error
            || typeof(arguments[arguments.length-1]) == 'string' && !(arguments[0] instanceof Error)
        ) {

            msg    = ( !/^\d+$/.test(code) && typeof(msg) == 'undefined' ) ?  code : msg;
            // Preserve an explicitly passed HTTP status code; fall back to res.status or 500.
            // #B466 — both candidates are validated: an unvalidated res.status
            // reached writeHead() verbatim and threw ERR_HTTP_INVALID_STATUS_CODE
            // on any non-numeric value, i.e. the error page failed exactly when
            // it was needed. Guarding the explicit arm too closes the same hole
            // for a 3-digit-but-invalid code such as "099".
            code    = _isValidHttpStatus(code) ? code : ( res && _isValidHttpStatus(res.status) ) ? res.status : 500;
            // #CE1 — a transient datastore failure resolving to 500 upgrades
            // to 503 when the bundle opted in (explicit non-500 preserved above)
            code    = _maybeUpgradeTransient503(code);

            if ( typeof(statusCodes[code]) != 'undefined' ) {
                standardErrorMessage = statusCodes[code];
            } else {
                console.warn('[ ApiValidator ] statusCode `'+ code +'` not matching any definition in `'+_( getPath('gina').core + '/status.codes')+'`\nPlease contact the Gina dev team to add one if required');
            }

            errorObject = {
                status  : code,
                error   : res.error || res.message || standardErrorMessage
            };

            if ( res instanceof Error || typeof(res.stack) != 'undefined' ) {
                //errorObject.status   = code;
                //errorObject.error    = standardErrorMessage || res.error || res.message;
                errorObject.stack   = res.stack;
                if (res.message && typeof(res.message) == 'string') {
                    errorObject.message = res.message;
                } else if (res.message) {
                    console.warn('[ Controller ] Ignoring message because of the format.\n'+ escapeLogControlChars(res.message))
                }

                // ApiError merge


            } else if ( typeof(arguments[arguments.length-1]) == 'string' ) {
                // formated error
                errorObject.message = arguments[arguments.length-1] || msg
                // errorObject = merge(arguments[arguments.length-1], errorObject)
            } else if (
                arguments[arguments.length-1] instanceof Error
                || typeof(res) == 'object' && typeof(res.stack) != 'undefined'
            ) {
                var _lastArg = arguments[arguments.length-1];
                if (_lastArg instanceof Error) {
                    // Error properties (message, stack) are non-enumerable —
                    // merge() silently drops them. Extract explicitly so they
                    // survive JSON.stringify and reach the client error dialog.
                    if (_lastArg.message) errorObject.message = _lastArg.message;
                    if (_lastArg.stack)   errorObject.stack   = _lastArg.stack;
                    if (!errorObject.error) errorObject.error  = _lastArg.message || standardErrorMessage;
                } else {
                    // #B672 — merge into a copy: the app's object is never written.
                    // was: errorObject = merge(_lastArg, errorObject);
                    errorObject = merge(renderData.copyOwn(_lastArg), errorObject);
                }
            } else if (
                !(arguments[arguments.length-1] instanceof Error)
                && typeof(res) == 'object'
                && typeof(res.error) != 'undefined'
                && typeof(res.fields) != 'undefined'
                ||
                !(arguments[arguments.length-1] instanceof Error)
                && typeof(res) == 'object'
                && typeof(res.error) != 'undefined'
                && typeof(res.flash) != 'undefined'
                ||
                // #FIN3 — a message-validator refusal carries its document
                // errors ARRAY under the sibling top-level key
                !(arguments[arguments.length-1] instanceof Error)
                && typeof(res) == 'object'
                && typeof(res.error) != 'undefined'
                && typeof(res.errors) != 'undefined'
            ) { // ApiError merge
                // #B672 — merge into a copy of the app's object. As the target of the
                // merge, the object itself received `status`, then the incident `ref`, a
                // callsite `stack` and the custom error page's data, so an object reused
                // across requests (a module-level error catalogue) answered a later
                // request with the first request's ref and, carrying a stack, lost its
                // `fields` on the HTML page.
                // was: errorObject = merge(arguments[arguments.length-1], errorObject)
                errorObject = merge(renderData.copyOwn(arguments[arguments.length-1]), errorObject)
            }

            // #B518 — a ONE-argument error object keeps its `message` and its `ref`.
            // The build above keeps only `status` and `error` of a plain object, and
            // only `message` and `stack` of an Error, so a plain object's sentence
            // never reached the body or the log line, and a `ref` on either was
            // replaced by a fresh one. That broke the relay between bundles:
            // `self.query()` hands its callback the upstream's error body as a plain
            // object, and `return self.throwError(err)` answered without the
            // upstream's sentence, under a ref that matched no upstream log line. The
            // two- and three-argument forms already carried both. `error` is left as
            // built. Both values are checked downstream like any other: the ref is
            // honoured only when relay-safe, and a message carrying a stack keeps its
            // first line outside the local scope (#B670). After the ApiError merge
            // above `errorObject` is a copy of the caller's object (#B672), which
            // carries the same `message` and `ref`, so nothing is written there.
            if ( arguments.length == 1 && res && typeof(res) == 'object' ) {
                if ( typeof(errorObject.message) == 'undefined' && typeof(res.message) == 'string' && res.message != '' ) {
                    errorObject.message = res.message;
                }
                if ( typeof(errorObject.ref) == 'undefined' && typeof(res.ref) != 'undefined' ) {
                    errorObject.ref = res.ref;
                }
            }

            if ( typeof(res.fallback) != 'undefined' ) {
                fallback = res.fallback
            }

            res = local.res;

        } else if (arguments.length < 3) {
            msg           = code || null;
            // #B466 — `res` holds the code in this shape, and an invalid SCALAR
            // would reach writeHead() verbatim. An OBJECT is deliberately passed
            // through untouched: the errorObj shape is unpacked at the site-2
            // resolution below (which applies the same guard), and collapsing it
            // here would break the #CE1 transient-503 upgrade that depends on it.
            code          = ( res !== null && typeof(res) == 'object' ) ? res
                          : _isValidHttpStatus(res) ? res
                          : 500;
            res           = local.res;
        }

        var responseHeaders = null;
        // #B31 — a late throwError (an entity/query callback, timer or catch
        // handler resuming after the action already responded) can fire AFTER
        // a terminal exit (redirect()/render*()/a previous throwError) released
        // local.req/res/next. Every call shape above has normalized `res` to
        // local.res by this point, so a null `res` means the response is gone:
        // reading getHeaders off it threw `Cannot read properties of null
        // (reading 'getHeaders')` — an uncaughtException that proc.js escalates
        // to SIGTERM, killing the bundle and every in-flight request with it
        // (same crash class as #B30: fix the throw site, never widen the
        // uncaughtException net). Log the swallowed error so the late failure
        // stays observable, then no-op — same return contract as the
        // renderingStack guard above.
        if ( !res ) {
            res = local.res;
        }
        if ( !res ) {
            var _lateError = errorObject || msg || code;
            var _lateErrorStr = '';
            try {
                _lateErrorStr = ( _lateError && typeof(_lateError) == 'object' ) ? JSON.stringify(_lateError) : String(_lateError || '');
            } catch (_lateJsonErr) {
                _lateErrorStr = String(_lateError);
            }
            console.warn('[ Controller ] throwError() called after the response was released — ignoring late error: '+ escapeLogDetailKeepFrames(_lateErrorStr));
            return false;
        }
        if ( typeof(res.getHeaders) == 'undefined' && typeof(res.stream) != 'undefined' ) {
            responseHeaders = res.stream.sentHeader;
        } else {
            responseHeaders = res.getHeaders() || local.res.getHeaders();
        }
        // var responseHeaders = res.getHeaders() || local.res.getHeaders();
        // #CE1 — first upgrade site fired above: `res` is the normalized live
        // response by this point, so the Retry-After header lands here, ahead
        // of every branch (JSON writeHead trio, HTML fallback, custom pages).
        _setTransientRetryAfterHeader(res);
        var req             = local.req;
        var next            = local.next;
        if (!headersSent()) {
            // DELETE request methods don't normaly use a view,
            // but if we are calling it from a view, we should render the error back to the view
            if ( self.isXMLRequest() || !hasViews() && !/delete/i.test(req.method) || !local.options.isUsingTemplate && !hasViews() || hasViews() && !local.options.isUsingTemplate ) {
                // fallback interception
                if ( fallback ) {
                    // #B783 — the error is not answered here: it is handed to redirect(),
                    // which answers an XHR request (one carrying params, or a popin) through
                    // renderJSON(). renderJSON() writes nothing while the controller is
                    // marked as processing an error, so with the mark still set such a
                    // request was never answered. Clear the mark before the hand-off: from
                    // here on the request is answered by redirect(), not as an error.
                    self.isProcessingError = false;
                    if ( typeof(fallback) == 'string' ){ // string url: user provided
                        return self.redirect( fallback, true )
                    } else {
                        // else, using url from route object
                        // Reminder
                        // Here, we use route.toUrl() intead of
                        // route.url to support x-bundle com
                        // #B152 — re-point the route object's proxy context to THIS
                        // request's #B65 slots before toUrl() (worker-global latch
                        // fallback when slot-less), mirroring the redirect/getUrl sites.
                        if ( req && typeof(req._ginaIsProxyHost) != 'undefined' ) {
                            fallback.isProxyHost = ( req._ginaIsProxyHost === true );
                            if ( fallback.isProxyHost && req._ginaProxyHostname ) {
                                fallback.proxy_hostname = req._ginaProxyHostname;
                            }
                        }
                        return self.redirect( fallback.toUrl() );
                    }
                }

                // allowing this.throwError(err)
                if ( typeof(code) == 'object' && !msg && typeof(code.status) != 'undefined' && typeof(code.error) != 'undefined' ) {
                    msg     = code.error || code.message;
                    // #B466 — same guard as the resolution arms above.
                    code    = _isValidHttpStatus(code.status) ? code.status : 500;
                    // #CE1 — second upgrade site: the 2-arg errorObj shape
                    // resolves its status only here, after the early header
                    // point above — so this site sets its own header too
                    // (idempotent with the first call).
                    code    = _maybeUpgradeTransient503(code);
                    _setTransientRetryAfterHeader(res);
                }
                if ( typeof(statusCodes[code]) != 'undefined' ) {
                    standardErrorMessage = statusCodes[code];
                } else {
                    console.warn('[ ApiValidator ] statusCode `'+ code +'` not matching any definition in `'+_( getPath('gina').core + '/status.codes')+'`\nPlease contact the Gina dev team to add one if required');
                }

                // if ( !local.res.getHeaders()['content-type'] /**!req.headers['content-type'] */  ) {
                //     // Internet Explorer override
                //     if ( typeof(req.headers['user-agent']) != 'undefined' && /msie/i.test(req.headers['user-agent']) ) {
                //         res.writeHead(code, "content-type", "text/plain")
                //     } else {
                //         res.writeHead(code, { 'content-type': bundleConf.server.coreConfiguration.mime['json']} );
                //     }
                // }

                // TODO - test with internet explorer then remove this if working
                if ( typeof(req.headers['user-agent']) != 'undefined' ) {
                    if ( /msie/i.test(req.headers['user-agent']) ) {
                        // #B467 - Node's signature is writeHead(status[, statusMessage][, headers]):
                        // the 3-arg form used here put the mime STRING in the headers slot, so Node
                        // index-keyed it into junk headers ("0","1",...) and emitted NO content-type.
                        // The charset is declared because the body below is JSON.stringify(...) written
                        // via res.end(), i.e. UTF-8 - same form the text-render path already builds.
                        res.writeHead(code, { 'content-type': 'text/plain; charset='+ bundleConf.encoding } );
                    } else {
                        var contentType = ( responseHeaders && responseHeaders['content-type'])
                                         ? responseHeaders['content-type']
                                         : bundleConf.server.coreConfiguration.mime['json']+ '; charset='+ bundleConf.encoding
                        ;
                        res.writeHead(code, { 'content-type': contentType } );
                    }
                } else if ( typeof(responseHeaders['content-type']) != 'undefined' ) {
                    res.writeHead(code, { 'content-type': responseHeaders['content-type']} )
                } else {
                    // #B467 - same 3-arg misuse as the MSIE branch above; the mime expression is
                    // unchanged, only the argument shape is corrected.
                    res.writeHead(code, { 'content-type': bundleConf.server.coreConfiguration.mime['json']+ '; charset='+ bundleConf.encoding } );
                }



                if (!errorObject) {
                    errorObject = {
                        status: code,
                        //errors: msg.error || msg.errors || msg,
                        error: standardErrorMessage || msg.error || msg,
                        message: msg.message || msg,
                        stack: msg.stack
                    }
                }

                // #CE1 — on an upgraded 503 the user-facing `error` field
                // carries the configured (or standard) service-unavailable
                // text instead of the raw datastore error; `message`/`stack`
                // keep their existing scope semantics, and the full detail
                // stays in the #ERRREF pairing line below.
                if ( _transient503Applied && errorObject ) {
                    errorObject.error = _teConf.message || standardErrorMessage || statusCodes['503'];
                }

                // #ERRREF — mint/honour the incident ref + the ONE full-detail
                // pairing line, emitted BEFORE the egress strip below: outside
                // local scope this is the only server-side capture of the full
                // error on this path (the strip used to run with no pre-strip
                // log, so a production API error's stack was lost entirely).
                // The ref rides the wire as a top-level field in ALL scopes and
                // pairs with the request correlation id (#M12b/#COMPLY2). Kept
                // in sync with the server-side throwError twin (core/server.js).
                errorObject.ref = _mintErrorRef(
                    errorObject.ref || ( ( msg && typeof(msg) == 'object' ) ? msg.ref : undefined )
                );
                var _errDetail = errorObject.stack || errorObject.message
                    || ( ( errorObject.error && typeof(errorObject.error) === 'object' ) ? JSON.stringify(errorObject.error) : errorObject.error )
                    || '';
                // #B670 — the egress gate below cuts a stack-bearing title/message/error
                // to its first line outside local scope, so that text must be in this
                // line in full. It already is, unless a hand-built object's own `stack`
                // was logged in its place.
                for (var _dk = 0, _detailKeys = ['title', 'message', 'error']; _dk < _detailKeys.length; ++_dk) {
                    if ( typeof(errorObject[_detailKeys[_dk]]) == 'string' && /\n\s+at\s/.test(errorObject[_detailKeys[_dk]]) && String(_errDetail).indexOf(errorObject[_detailKeys[_dk]]) < 0 ) {
                        _errDetail += '\n'+ errorObject[_detailKeys[_dk]];
                    }
                }
                if ( msg && typeof(msg) == 'object' && msg.cause ) {
                    _errDetail += '\ncaused by: '+ ( msg.cause.stack || msg.cause.message || msg.cause );
                }
                console.error('[ BUNDLE ][ '+ bundleConf.bundle +' ][ Controller ][ ref '+ errorObject.ref +' ][ req '+ ( ( req && req._ginaReqId ) || '-' ) +' ] '+ req.method +' [ '+ ( errorObject.status || res.statusCode ) +' ] '+ req.url + ( _errDetail ? '\n'+ escapeLogDetailKeepFrames(_errDetail) : '' ));

                // Fail-closed: strip server-side stack from the JSON wire outside
                // local scope so file paths, library versions, and internal stack
                // frames don't leak to API clients. Local scope keeps it so the
                // dev toolbar's data-xhr panel can render it (events.js:394 →
                // ginaToolbar.update('data-xhr', XHRData)).
                if (!_isLocalScope && errorObject && errorObject.stack) {
                    delete errorObject.stack;
                }
                // #B670 — a stack passed AS the message (`throwError(res, 500, err.stack)`,
                // the 2-arg form, or an errorObj whose `message` / `error` holds one)
                // carries the frames the gate above strips from the `stack` field.
                // Outside local scope the wire keeps its message line only — the same
                // rule as #B131 on the server-side twin; the pairing line above logged
                // the full text. Written inline: test/core/error-ref.test.js runs this
                // window as extracted bytes, where a module-level helper is out of reach.
                if (!_isLocalScope && errorObject) {
                    for (var _wk = 0, _wireKeys = ['title', 'message', 'error']; _wk < _wireKeys.length; ++_wk) {
                        if ( typeof(errorObject[_wireKeys[_wk]]) == 'string' && /\n\s+at\s/.test(errorObject[_wireKeys[_wk]]) ) {
                            errorObject[_wireKeys[_wk]] = errorObject[_wireKeys[_wk]].split('\n')[0];
                        }
                    }
                }

                var errOutput = null, output = errorObject.toString();
                if ( output == '[object Object]' ) {
                    errOutput = JSON.stringify(errorObject);
                } else {
                    errOutput = JSON.stringify(
                        {
                            status  : errorObject.status,
                            error   : output,
                            stack   : errorObject.stack || null,
                            ref     : errorObject.ref
                        }
                    );
                }

                // #ERRREF — the post-strip wire-mirror log previously emitted
                // here is superseded by the full-detail pairing line above
                // (which carries strictly more: the pre-strip stack + the ref).
                // Release per-request refs — req/res are local copies so res.end() below is unaffected.
                local.req = null;
                local.res = null;
                local.next = null;
                return res.end(errOutput);
            } else {

                // #ERRREF — HTML-branch mint: one ref for the detail log line,
                // the custom error page data (eData), and the inline fallback
                // page. Same mint/honour contract as the JSON branch above.
                var _errRef = _mintErrorRef(
                    ( errorObject && errorObject.ref )
                    || ( ( msg && typeof(msg) == 'object' ) ? msg.ref : undefined )
                );
                if ( errorObject ) {
                    errorObject.ref = _errRef;
                }

                // #CE1 — custom error pages (eData) get the clean
                // service-unavailable text on an upgraded 503; the eData
                // merge below carries it. The inline fallback page keeps
                // rendering the thrown error's own fields, as before.
                if ( _transient503Applied && errorObject ) {
                    errorObject.error = _teConf.message || standardErrorMessage || statusCodes['503'];
                }

                if ( errorObject && errorObject != 'null' && /object/i.test(typeof(errorObject)) ) {
                    // replaced: (errorObject.stack||errorObject.message) — both may be undefined for plain
                    // object errors forwarded from query() (e.g. an upstream non-2xx). Fall back to serializing
                    // errorObject.error so the log always contains the failure reason. (#Q1)
                    // When no stack is present on the error object, capture the throwError callsite so the
                    // log always shows which controller method caused the error. (#Q1)
                    if ( !errorObject.stack ) {
                        try { throw new Error('[throwError] callsite'); } catch(_cs) {
                            errorObject.stack = _cs.stack;
                        }
                    }
                    var _logMsg = errorObject.stack || errorObject.message
                        || (typeof(errorObject.error) === 'object' ? JSON.stringify(errorObject.error) : errorObject.error)
                        || JSON.stringify(errorObject);
                    // #B670 — when the caller passed a stack AS the message, `stack` above is
                    // the throwError callsite: add the error's own text, which is logged
                    // nowhere else and is cut from the page below outside local scope.
                    for (var _lk = 0, _logKeys = ['title', 'message', 'error']; _lk < _logKeys.length; ++_lk) {
                        if ( typeof(errorObject[_logKeys[_lk]]) == 'string' && /\n\s+at\s/.test(errorObject[_logKeys[_lk]]) && String(_logMsg).indexOf(errorObject[_logKeys[_lk]]) < 0 ) {
                            _logMsg += '\n'+ errorObject[_logKeys[_lk]];
                        }
                    }
                    console.error('[ ref '+ _errRef +' ][ req '+ ( ( req && req._ginaReqId ) || '-' ) +' ] '+ req.method +' [ '+ errorObject.status +' ] '+ req.url + '\n'+ escapeLogDetailKeepFrames(_logMsg));
                } else if ( msg && typeof(msg) == 'object' ) {
                    // #B670 — the (res, code, errorObj) shape reaches this branch with no
                    // errorObject, so no line paired the ref the page renders. Log the
                    // caller's own text against it, like the line above.
                    var _msgLog = '';
                    for (var _mk = 0, _msgKeys = ['stack', 'message', 'error', 'title']; _mk < _msgKeys.length; ++_mk) {
                        if ( typeof(msg[_msgKeys[_mk]]) == 'string' && msg[_msgKeys[_mk]] && _msgLog.indexOf(msg[_msgKeys[_mk]]) < 0 ) {
                            _msgLog += ( _msgLog ? '\n' : '' ) + msg[_msgKeys[_mk]];
                        }
                    }
                    console.error('[ ref '+ _errRef +' ][ req '+ ( ( req && req._ginaReqId ) || '-' ) +' ] '+ req.method +' [ '+ code +' ] '+ req.url + ( _msgLog ? '\n'+ escapeLogDetailKeepFrames(_msgLog) : '' ));
                }

                // #B670 — outside local scope the page (the inline fallback page, or a
                // custom error page through `page.data` and `req.params.errorObject`)
                // keeps only the message line of a stack-bearing title/message/error,
                // like the JSON wire; the ref lines above logged the full text.
                // `errorObject` is cut in place, as the JSON branch's stack gate already
                // edits it; the caller's `msg` is replaced by a copy, never written.
                if ( !_isLocalScope ) {
                    var _msgCopy = null;
                    for (var _pk = 0, _pageKeys = ['title', 'message', 'error']; _pk < _pageKeys.length; ++_pk) {
                        if ( errorObject && typeof(errorObject) == 'object' && typeof(errorObject[_pageKeys[_pk]]) == 'string' && /\n\s+at\s/.test(errorObject[_pageKeys[_pk]]) ) {
                            errorObject[_pageKeys[_pk]] = errorObject[_pageKeys[_pk]].split('\n')[0];
                        }
                        if ( msg && typeof(msg) == 'object' && typeof(msg[_pageKeys[_pk]]) == 'string' && /\n\s+at\s/.test(msg[_pageKeys[_pk]]) ) {
                            if ( !_msgCopy ) {
                                _msgCopy = { title: msg.title, error: msg.error, message: msg.message, stack: msg.stack };
                            }
                            _msgCopy[_pageKeys[_pk]] = msg[_pageKeys[_pk]].split('\n')[0];
                        }
                    }
                    if ( _msgCopy ) {
                        msg = _msgCopy;
                    }
                }

                 // intercept none HTML mime types
                 // #B30: controller-side error-path mirror of server.js:4936 — safeDecodeURI so a
                 // malformed-% URL cannot crash the bundle from inside the error handler.
                 // was: var url = decodeURI(local.req.url) /// avoid %20
                 var url                     = safeDecodeURI(local.req.url) /// avoid %20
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
                    if (!ext) {
                        ext = 'html'
                    }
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
                    var eFilename               = null
                        , eData                 = null
                    ;
                    eData = {
                        isRenderingCustomError  : true,
                        bundle                  : bundle,
                        status                  : code || null,
                        //message                 : errorObject.message || msg || null,
                        pathname                : url
                    };

                    if ( errorObject ) {
                        eData = merge(errorObject, eData);
                    }
                    // #ERRREF — the custom error template renders the same ref
                    // the JSON wire carries (idempotent when the merge above
                    // already brought errorObject.ref in).
                    eData.ref = _errRef;

                    if ( typeof(msg) == 'object' ) {
                        if ( typeof(msg.stack) != 'undefined' ) {
                            eData.stack = msg.stack
                        }
                        if ( !eData.message && typeof(msg.message) != 'undefined' ) {
                            eData.message = msg.message
                        }
                    }
                    if (
                        code
                        // See: framework/${version}/core/status.code
                        && typeof(bundleConf.server.coreConfiguration.statusCodes[code]) != 'undefined'
                    ) {
                        eData.title = bundleConf.server.coreConfiguration.statusCodes[code];
                    }
                    // TODO - Remove this if not used
                    // if ( typeof(local.req.routing) != 'undefined' ) {
                    //     eData.routing = local.req.routing;
                    // }

                    if (typeof(bundleConf.content.templates._common.errorFiles[code]) != 'undefined') {
                        eFilename = bundleConf.content.templates._common.errorFiles[code];
                    } else {
                        eFilename = bundleConf.content.templates._common.errorFiles[eCode];
                    }

                    if (!local.options.isRenderingCustomError) {
                        var eRule = 'custom-error-page@'+ bundle;
                        // #B191 — dispatch on a CLONE: the shared routing
                        // entry must not carry per-error state. The stamps
                        // below (and renderCustomError's own param deletes)
                        // used to mutate `bundleConf.content.routing[eRule]`
                        // directly, racing overlapping errors on the shared
                        // object; lib/routing getRoute() already clones for
                        // the server-side twin's dispatch.
                        var routeObj = JSON.clone(bundleConf.content.routing[eRule]);
                        routeObj.rule = eRule;
                        //routeObj.url = decodeURI(local.req.url);/// avoid %20
                        routeObj.param.title = ( typeof(eData.title) != 'undefined' ) ? eData.title : 'Error ' + eData.status;
                        routeObj.param.file = eFilename;
                        routeObj.param.error = eData;
                        routeObj.param.displayInspector = self.isCacheless();
                        routeObj.param.isLocalOptionResetNeeded = true;


                        local.req.routing = routeObj;
                        local.req.params.errorObject = errorObject;
                        return self.renderCustomError(local.req, res, local.next);
                    }

                }

                // if (!errorObject) {
                //     errorObject = {
                //         status: code,
                //         //errors: msg.error || msg.errors || msg,
                //         error: standardErrorMessage || msg.error || msg,
                //         message: msg.message || msg,
                //         stack: msg.stack
                //     }
                // }
                var msgString = '<h1 class="status">Error '+ code +'.</h1>';
                // #ERRREF — the inline fallback page shows the same ref the
                // log line carries, so a viewer can relay it to support.
                msgString += '<pre class="'+ eCode +' ref">ref '+ _errRef +'</pre>';

                console.error('[ BUNDLE ][ '+ local.options.conf.bundle +' ][ Controller ] `this.'+ req.routing.param.control +'(...)` ['+res.statusCode +'] '+ req.url);
                if ( typeof(msg) == 'object' ) {

                    if (msg.title) {
                        // was: msgString += '<pre class="'+ eCode +' title">'+ msg.title +'</pre>';
                        // #B554 — escape: this value is caller-supplied and reached the page as markup.
                        msgString += '<pre class="'+ eCode +' title">'+ _escapeHtml(msg.title) +'</pre>';
                    }

                    if (msg.error) {
                        // was: msgString += '<pre class="'+ eCode +' message">'+ msg.error +'</pre>';
                        // #B554 — escape: this value is caller-supplied and reached the page as markup.
                        msgString += '<pre class="'+ eCode +' message">'+ _escapeHtml(msg.error) +'</pre>';
                    }

                    if (msg.message) {
                        // was: msgString += '<pre class="'+ eCode +' message">'+ msg.message +'</pre>';
                        // #B554 — escape: this value is caller-supplied and reached the page as markup.
                        msgString += '<pre class="'+ eCode +' message">'+ _escapeHtml(msg.message) +'</pre>';
                    }

                    // Fail-closed: render the stack frame only in local scope
                    // so file paths, library versions, and internal frames don't
                    // leak via the fallback HTML error page. Symmetric to the
                    // JSON wire gate (~L5147). Custom error templates dispatched
                    // via renderCustomError at L5266-5281 are consumer-owned.
                    if (msg.stack && _isLocalScope) {

                        // #B672 — trim a local copy: `msg` is the caller's own object (an
                        // Error or a plain object passed as the last argument), and the
                        // trimmed text used to be written back into its `stack` at every call.
                        // was: if (msg.error) { msg.stack = msg.stack.replace(msg.error, '') }
                        // was: if (msg.message) { msg.stack = msg.stack.replace(msg.message, '') }
                        // was: msg.stack = msg.stack.replace('Error:', '').replace(' ', '');
                        var _msgStack = msg.stack;

                        if (msg.error) {
                            _msgStack = _msgStack.replace(msg.error, '')
                        }

                        if (msg.message) {
                            _msgStack = _msgStack.replace(msg.message, '')
                        }

                        _msgStack = _msgStack.replace('Error:', '').replace(' ', '');
                        // was: msgString += '<pre class="'+ eCode +' stack">'+ msg.stack +'</pre>';
                        // #B554 — escape: this value is caller-supplied and reached the page as markup.
                        msgString += '<pre class="'+ eCode +' stack">'+ _escapeHtml(_msgStack) +'</pre>';
                    }

                } else {
                    // Generic error
                    var title = null, message = null, stack = null;;
                    if ( errorObject && typeof(errorObject) != 'undefined' && errorObject && typeof(errorObject.error) != 'undefined' ) {
                        title = errorObject.error;
                        // replaced: direct use — errorObject.error may be a plain object forwarded
                        // from a failed query() call, causing '[object Object]' in the HTML output. (#Q1)
                        if ( title !== null && typeof(title) === 'object' ) {
                            title = title.message || title.error || JSON.stringify(title);
                        }
                    }
                    if (errorObject && typeof(errorObject) != 'undefined' && errorObject  && typeof(errorObject.message) != 'undefined' ) {
                        message = errorObject.message
                    }
                    if (errorObject && typeof(errorObject) != 'undefined' && errorObject  && typeof(errorObject.stack) != 'undefined' ) {
                        stack = errorObject.stack
                    }

                    if (title) {
                        // was: msgString += '<pre class="'+ eCode +' title">'+ title +'</pre>';
                        // #B554 — escape: this value is caller-supplied and reached the page as markup.
                        msgString += '<pre class="'+ eCode +' title">'+ _escapeHtml(title) +'</pre>';
                    }
                    if (message) {
                        // was: msgString += '<pre class="'+ eCode +' message">'+ message +'</pre>';
                        // #B554 — escape: this value is caller-supplied and reached the page as markup.
                        msgString += '<pre class="'+ eCode +' message">'+ _escapeHtml(message) +'</pre>';
                    }
                    // Fail-closed: local scope only — same gate shape as the
                    // msg-shape site above.
                    if (stack && _isLocalScope) {
                        // was: msgString += '<pre class="'+ eCode +' stack">'+ stack +'</pre>';
                        // #B554 — escape: this value is caller-supplied and reached the page as markup.
                        msgString += '<pre class="'+ eCode +' stack">'+ _escapeHtml(stack) +'</pre>';
                    }
                }
                // #B1322 — the type that the table itself lists for this extension, if any (as in core/server.js)
                var _extMime = ( Object.prototype.hasOwnProperty.call(bundleConf.server.coreConfiguration.mime, ext) ) ? bundleConf.server.coreConfiguration.mime[ext] : undefined;
                res.writeHead(code, { 'content-type': _extMime+'; charset='+ bundleConf.encoding } );
                // if ( isHtmlContent && hasCustomErrorFile ) {
                //     res.end(msgString);
                // } else {
                //if ( isHtmlContent && !hasCustomErrorFile ) {
                    // #A11Y3 — wrap the fragment in a conforming document. The wrap is
                    // deliberately here, after the msgString construction block above, so
                    // the body markup (status + incident ref + the local-scope-gated stack)
                    // is unchanged and its characterization tests keep mirroring it.
                    res.end(a11yErrorDocument(code, msgString, req));
                //}
                // Release per-request refs — HTML error path (no custom error file). (#M1)
                local.req  = null;
                local.res  = null;
                local.next = null;

                return;
            }
        } else {
            if (typeof(next) != 'undefined')
                return next();
        }

        if ( stream && /http\/2/.test(protocol) ) {
            return stream.end();
        }

        return res.end();
    }

    // converting references to objects
    // replaced: for...in (both loops) — use Object.keys() + index (#P22)
    var refToObj = function (arr){
        var tmp = null,
            curObj = {},
            obj = {},
            count = 0,
            data = {},
            last = null;
        var arrKeys = Object.keys(arr);
        for (var ri = 0; ri < arrKeys.length; ++ri) {
            var r = arrKeys[ri];
            tmp = r.split(".");
            //Creating structure - Adding sub levels
            for (var oi = 0; oi < tmp.length; ++oi) {
                count++;
                if (last && typeof(obj[last]) == "undefined") {
                    curObj[last] = {};
                    if (count >= tmp.length) {
                        // assigning.
                        // !!! if null or undefined, it will be ignored while extending.
                        curObj[last][tmp[oi]] = (arr[r]) ? arr[r] : "undefined";
                        last = null;
                        count = 0;
                        break
                    } else {
                        curObj[last][tmp[oi]] = {}
                    }
                } else if (tmp.length === 1) { //Just one root var
                    curObj[tmp[oi]] = (arr[r]) ? arr[r] : "undefined";
                    obj = curObj;
                    break
                }
                obj = curObj;
                last = tmp[oi]
            }
            //data = merge(data, obj, true);
            data = merge(obj, data);
            obj = {};
            curObj = {}
        }
        return data
    }

    init()
};

SuperController = inherits(SuperController, EventEmitter);


/**
 * Factory for isolated test instances — **test use only** (#R4).
 *
 * Creates a fresh `SuperController` instance with its own `local` closure,
 * wires it with mock `req`/`res`/`next`/`options` via `setOptions()`, and
 * marks it with `_isTestInstance = true` so it can never be confused with the
 * production singleton.
 *
 * Each call returns an **independent** instance — internal state (req, res, …)
 * is never shared with the production singleton or other test instances.
 *
 * ### Minimal deps shape (for tests that don't render HTML)
 *
 * ```javascript
 * var inst = SuperController.createTestInstance({
 *     req: { method: 'GET', params: {}, get: {}, post: {} },
 *     res: { setHeader: function(){}, end: function(){} },
 *     next: function() {},
 *     options: {
 *         conf: { bundle: 'myBundle', content: { routing: { 'my-rule': {} } } },
 *         rule: 'my-rule',
 *         control: 'myAction'
 *         // template: omit to skip the template/environment setup block
 *     }
 * });
 * inst.myAction(inst._req, inst._res, inst._next);
 * ```
 *
 * @static
 * @param {object}   [deps]          - Dependency overrides. All keys are optional.
 * @param {object}   [deps.req]      - Mock request object
 * @param {object}   [deps.res]      - Mock response object
 * @param {function} [deps.next]     - Mock next-middleware callback
 * @param {object}   [deps.options]  - Controller options (conf, rule, control, …).
 *   Must have at least `conf.content.routing[deps.options.rule]` to avoid a crash
 *   inside `setOptions()`. Omit `template` to skip the full page/environment setup.
 * @returns {SuperController} Fresh isolated instance with its own `local` closure;
 *   no production state is read or written. Each call is fully independent. (#M1)
 */
SuperController.createTestInstance = function(deps) {
    deps = deps || {};

    var _req  = deps.req  || {};
    var _res  = deps.res  || {};
    var _next = deps.next || function() {};

    // Normalise options so setOptions() doesn't crash on missing conf structure.
    // We merge over a safe skeleton; user values take priority.
    var _opts = deps.options || {};
    if (!_opts.conf) {
        _opts.conf = {};
    }
    if (!_opts.conf.content) {
        _opts.conf.content = {};
    }
    if (!_opts.conf.content.routing) {
        _opts.conf.content.routing = {};
    }
    var _rule = _opts.rule || '_test';
    if (!_opts.conf.content.routing[_rule]) {
        _opts.conf.content.routing[_rule] = {};
    }
    if (!_opts.rule) {
        _opts.rule = _rule;
    }

    // Each new SuperController() builds its own isolated local closure via
    // `inherits` (b.apply + cache.apply on a fresh `this`). No static properties
    // are written or read. (#M1)
    var inst = new SuperController(_opts);
    inst._isTestInstance = true;

    inst.setOptions(_req, _res, _next, _opts);

    return inst;
};


module.exports = SuperController