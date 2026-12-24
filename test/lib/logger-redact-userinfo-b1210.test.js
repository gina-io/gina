'use strict';
/**
 * #B1210 — the `userinfo` default of `lib/logger/src/redact.js` (the password of a URL's
 * `user:password@`) started at the URL's scheme: `\b[a-z][a-z0-9+.-]*:\/\/`. In a run such
 * as `a.a.a.` a word boundary stands before every letter, so every letter started a scan
 * that read the rest of the run and found no `://`: the time grew with the square of the
 * length. The access line logs a request's URL, so one long URL held the event loop on
 * each record that carried it. The same `\b` also missed a URL whose scheme follows a digit,
 * an underscore or an encoded byte, and the rule asked for a user, so the password-only form
 * (`redis://:password@host`) was printed. The rule now starts at `://`: the scheme is kept
 * as written, so nothing is lost by not reading it.
 *
 * §01 time — every built-in rule on long runs of repeated units (red before the fix)
 * §02 what is masked — the shapes the old rule missed (red before the fix), and the ones it had
 * §03 what is left alone
 * §04 differential — on generated strings, every span the old rule masked is still masked
 * §05 logger — the real singleton: a long URL on an access line and on a 404 record
 *
 * The time budget is wide on purpose: at this length the old rule took about 1,000 ms and
 * the new one 0.2 ms, so a loaded machine changes neither verdict.
 *
 * Section 05 requires the real lib/logger (GINA_LOG_STDOUT=true is set BEFORE the
 * require, which strips the mq flow; node --test runs each file in its own process).
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var path   = require('path');

var FRAMEWORK  = path.resolve(require('../fw'));
var REDACT_SRC = path.join(FRAMEWORK, 'lib/logger/src/redact.js');
var MAIN_SRC   = path.join(FRAMEWORK, 'lib/logger/src/main.js');
var redact     = require(REDACT_SRC);
var M          = redact.MARKER;

var LENGTH    = 65536;   // what an HTTP/2 header list admits by default
var BUDGET_MS = 150;

/**
 * The built-in set, compiled as the logger compiles a bundle's default block.
 *
 * @inner
 * @returns {object} a compiled redaction state
 */
function defaults() { return redact.compileState([redact.compileBlock()]); }

/**
 * The shortest of three runs, in milliseconds. One run over the budget is enough
 * to measure a slow rule, so a slow arm stops after the first.
 *
 * @inner
 * @param {function} fn
 * @returns {number}
 */
function fastest(fn) {
    var best = Infinity, i, t, d;
    for (i = 0; i < 3; i++) {
        t = process.hrtime.bigint();
        fn();
        d = Number(process.hrtime.bigint() - t) / 1e6;
        if (d < best) { best = d; }
        if (d > BUDGET_MS * 4) { break; }
    }
    return best;
}

// ─── 01 — time ────────────────────────────────────────────────────────────────
describe('#B1210 §01 — every built-in rule stays linear on a long run', function () {
    var UNITS = ['a.', 'a-', 'a+', 'eyJaaaa.', 'a', 'a:', 'a://', '://', '://a:', '://a:b', 'a@', '1a', '%2F', 'http://a:b@'];
    var HEADS = ['', 'x://', 'x://u:', 'Bearer ', 'token=', 'x-api-key '];

    UNITS.forEach(function (unit) {
        it('a run of ' + JSON.stringify(unit), function () {
            var st = defaults();
            HEADS.forEach(function (head) {
                var line = 'GET [404] /' + head + unit.repeat(Math.ceil(LENGTH / unit.length));
                var ms   = fastest(function () { redact.apply(st, line); });
                assert.ok(ms < BUDGET_MS, JSON.stringify(head + unit) + ' took ' + ms.toFixed(1) + ' ms');
            });
        });
    });

    it('a run read twice, because the message holds a visible escape', function () {
        var st   = defaults();
        var line = 'GET [404] /\\n' + 'a.'.repeat(LENGTH / 2);
        assert.ok(redact.decodeView(line) !== null, 'the message has a second reading');
        var ms = fastest(function () { redact.apply(st, line); });
        assert.ok(ms < BUDGET_MS, 'took ' + ms.toFixed(1) + ' ms');
    });
});

// ─── 02 — what is masked ──────────────────────────────────────────────────────
describe('#B1210 §02 — the password of a URL is masked', function () {

    ['1', '_', '%2F', 'x_', '2024'].forEach(function (before) {
        it('when the scheme follows ' + JSON.stringify(before), function () {
            assert.equal(redact.apply(defaults(), 'to ' + before + 'https://bob:hunter2@h/x'), 'to ' + before + 'https://bob:' + M + '@h/x');
        });
    });

    it('when the URL names no user', function () {
        assert.equal(redact.apply(defaults(), 'connecting to redis://:hunter2@cache.internal:6379/0'),
            'connecting to redis://:' + M + '@cache.internal:6379/0');
    });

    it('when the URL names no user, inside a logged object whose value ends with a line feed', function () {
        assert.equal(redact.apply(defaults(), '{"dsn": "a\\nredis://:hunter2@h/0\\n"}'), '{"dsn": "a\\nredis://:' + M + '@h/0\\n"}');
    });

    ['', ' ', '-', '.', '+', '"', '=', '(', 'x.', 'é'].forEach(function (before) {
        it('CONTROL: as before, when the scheme follows ' + JSON.stringify(before), function () {
            assert.equal(redact.apply(defaults(), before + 'https://bob:hunter2@h/x'), before + 'https://bob:' + M + '@h/x');
        });
    });

    it('CONTROL: as before, every URL of a line, and a masked line reads the same again', function () {
        var out = redact.apply(defaults(), 'from mongodb+srv://a:pw1@h1/x to HTTPS://b:p:w2@h2/y');
        assert.equal(out, 'from mongodb+srv://a:' + M + '@h1/x to HTTPS://b:' + M + '@h2/y');
        assert.equal(redact.apply(defaults(), out), out);
    });
});

// ─── 03 — what is left alone ──────────────────────────────────────────────────
describe('#B1210 §03 — a URL without a password is not altered', function () {
    [
        'connected to redis://cache.internal:6379/0 in 12ms',
        'fetch https://example.com:8443/path@v2/file',
        'GET [200] https://bob@example.com/',
        'listening on http://[::1]:3000/ and http://:3000/',
        'GET [200] /search?q=https://h/p?x=a:b@c',
        'mailto:john:doe@example.com',
        'at 10:20:30 user@host ran a://b'
    ].forEach(function (line) {
        it(line, function () { assert.equal(redact.apply(defaults(), line), line); });
    });
});

// ─── 04 — differential ────────────────────────────────────────────────────────
describe('#B1210 §04 — nothing the old rule masked is printed now', function () {
    var OLD    = /(\b[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]+:)[^\/\s@]+@/gi;
    var TOKENS = ['a', 'Z', '1', '.', '-', '+', ':', '/', '//', '://', '@', ' ', '_', '%', 'https://', 'u:p@', '\n', '"', '[', '?', '='];

    /**
     * The spans a rule masks: from the end of its first group to the `@`.
     *
     * @inner
     * @param {RegExp} re
     * @param {string} text
     * @returns {Array<number[]>}
     */
    function masked(re, text) {
        var out = [], m;
        re.lastIndex = 0;
        while ((m = re.exec(text)) !== null) { out.push([m.index + m[1].length, m.index + m[0].length - 1]); }
        return out;
    }

    it('on 100,000 generated strings', function () {
        var rule  = redact.DEFAULT_RULES.filter(function (r) { return r.name === 'userinfo'; })[0];
        var re    = new RegExp(rule.pattern, rule.flags);
        var seed  = 7, seen = 0, wider = 0, i, n, text, before, now;
        var next  = function (max) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % max; };
        for (i = 0; i < 100000; i++) {
            text = '';
            for (n = 3 + next(12); n > 0; n--) { text += TOKENS[next(TOKENS.length)]; }
            before = masked(OLD, text);
            now    = masked(re, text);
            seen  += before.length;
            wider += now.length - before.length;
            before.forEach(function (b) {
                assert.ok(now.some(function (a) { return a[0] <= b[0] && a[1] >= b[1]; }), 'printed now: ' + JSON.stringify(text));
            });
        }
        assert.ok(seen > 1000, 'CONTROL: the old rule fired on the corpus (' + seen + ')');
        assert.ok(wider > 0, 'CONTROL: the corpus holds shapes the old rule missed (' + wider + ')');
    });
});

// ─── 05 — the real logger ─────────────────────────────────────────────────────
describe('#B1210 §05 — the logger does not stall on a long URL', function () {
    var logger, frames = [];

    before(function () {
        process.env.GINA_LOG_STDOUT = 'true';
        logger = require(MAIN_SRC);
        process.on('logger#default', function (p) { frames.push(JSON.parse(p).content); });
        logger.setRedaction(undefined, { group: 'b1210@test', secrets: [] });
    });
    after(function () {
        process.removeAllListeners('logger#default');
        delete process.env.GINA_LOG_STDOUT;
    });

    /**
     * Log one record with stdout held back, and return the time it took.
     *
     * @inner
     * @param {string} level
     * @param {string} message
     * @returns {number} milliseconds
     */
    function timed(level, message) {
        var write = process.stdout.write;
        return fastest(function () {
            process.stdout.write = function () { return true; };
            try { logger[level](message); } finally { process.stdout.write = write; }
        });
    }

    it('CONTROL: the rule is installed on the logger', function () {
        timed('warn', 'b1210-control https://bob:hunter2@h/');
        assert.ok(frames.some(function (c) { return c.indexOf('b1210-control https://bob:' + M + '@h/') > -1; }), 'the frame is masked');
    });

    it('an access line, and a 404 record that names the URL twice', function () {
        var url = '/' + 'a.'.repeat(LENGTH / 2);
        var one = timed('info', 'GET [200] ' + url);
        var two = timed('error', '[ ref x ][ req 1 ] GET [ 404 ] ' + url + '\nError: route not found for ' + url);
        assert.ok(frames.some(function (c) { return c.indexOf('GET [200] ' + url) > -1; }), 'the line was written whole');
        assert.ok(one < BUDGET_MS, 'the access line took ' + one.toFixed(1) + ' ms');
        assert.ok(two < BUDGET_MS, 'the 404 record took ' + two.toFixed(1) + ' ms');
    });
});
