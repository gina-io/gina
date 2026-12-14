'use strict';
/**
 * #B1193 (A) — the `querykey` default of `lib/logger/src/redact.js` did not mask the
 * signature of an S3 SigV4 presigned URL (`X-Amz-Signature`) or of a GCS V4 signed URL
 * (`X-Goog-Signature`): its anchor `(?<![\w.-])` rejects a key that follows `-`, so
 * `signature` never matched them, and no default named the prefixed keys. Such a URL
 * reached the log with its signature wherever a line wrote it — the redirect line, for
 * one, logs the target an action built. (An S3 URL signed with temporary credentials was
 * masked by accident: `headerkey` names `x-amz-security-token`, and its value runs to the
 * end of the line, swallowing the signature after it.) The fix: both names join the
 * `querykey` alternation; no rule is added.
 *
 * §01 engine — the built-in set masks both signatures, the key kept (red before the fix)
 * §02 engine — controls: the other parameters stay readable; `?token=` still masked;
 *     generic keys and a compound key after a dash untouched
 * §03 logger — the real singleton masks a signed URL at the emit seam
 * §04 source pin — the live `querykey` line names both keys (comment lines dropped, with
 *     a raw-text control)
 *
 * Section 03 requires the real lib/logger (GINA_LOG_STDOUT=true is set BEFORE the
 * require, which strips the mq flow; node --test runs each file in its own process).
 */

var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var path   = require('path');

var FRAMEWORK  = path.resolve(require('../fw'));
var REDACT_SRC = path.join(FRAMEWORK, 'lib/logger/src/redact.js');
var MAIN_SRC   = path.join(FRAMEWORK, 'lib/logger/src/main.js');
var redact     = require(REDACT_SRC);
var M          = redact.MARKER;

/**
 * The built-in set, compiled as the logger compiles a bundle's default block.
 *
 * @inner
 * @returns {object} a compiled redaction state
 */
function defaults() { return redact.compileState([redact.compileBlock()]); }

var SIG_S3  = '0f4c8a9d1b2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a';
var SIG_GCS = '7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d';
var S3  = 'GET [302] https://bucket.s3.amazonaws.com/key?X-Amz-Algorithm=AWS4-HMAC-SHA256'
        + '&X-Amz-Credential=AKIAEXAMPLE%2F20261212%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20261212T050000Z'
        + '&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=' + SIG_S3;
var GCS = 'GET [302] https://storage.googleapis.com/bucket/key?X-Goog-Algorithm=GOOG4-RSA-SHA256'
        + '&X-Goog-Credential=svc%40project.iam.gserviceaccount.com%2F20261212&X-Goog-Date=20261212T050000Z'
        + '&X-Goog-Expires=900&X-Goog-SignedHeaders=host&X-Goog-Signature=' + SIG_GCS;

// ─── 01 — the built-in set masks both signatures ──────────────────────────────
describe('#B1193 §01 — the built-in set masks a cloud signed URL\'s signature', function () {

    it('S3 SigV4 (long-term keys, no security token): X-Amz-Signature is masked, its key kept', function () {
        var out = redact.apply(defaults(), S3);
        assert.ok(out.indexOf('X-Amz-Signature=' + M) > -1, out);
        assert.equal(out.indexOf(SIG_S3), -1, 'no raw signature survives: ' + out);
    });

    it('GCS V4: X-Goog-Signature is masked, its key kept', function () {
        var out = redact.apply(defaults(), GCS);
        assert.ok(out.indexOf('X-Goog-Signature=' + M) > -1, out);
        assert.equal(out.indexOf(SIG_GCS), -1, 'no raw signature survives: ' + out);
    });

    it('the keys are matched case-insensitively', function () {
        assert.equal(redact.apply(defaults(), 'GET [302] /k?x-amz-signature=abc123def'), 'GET [302] /k?x-amz-signature=' + M);
        assert.equal(redact.apply(defaults(), 'GET [302] /k?x-goog-signature=abc123def'), 'GET [302] /k?x-goog-signature=' + M);
    });
});

// ─── 02 — controls ────────────────────────────────────────────────────────────
describe('#B1193 §02 — controls', function () {

    it('the other parameters of a signed URL stay readable (identifiers, not secrets)', function () {
        var s3 = redact.apply(defaults(), S3), gcs = redact.apply(defaults(), GCS);
        ['X-Amz-Algorithm=AWS4-HMAC-SHA256', 'X-Amz-Credential=AKIAEXAMPLE%2F20261212', 'X-Amz-Date=20261212T050000Z',
         'X-Amz-Expires=900', 'X-Amz-SignedHeaders=host'].forEach(function (p) { assert.ok(s3.indexOf(p) > -1, p + ' | ' + s3); });
        ['X-Goog-Algorithm=GOOG4-RSA-SHA256', 'X-Goog-Credential=svc%40project', 'X-Goog-Expires=900']
            .forEach(function (p) { assert.ok(gcs.indexOf(p) > -1, p + ' | ' + gcs); });
    });

    it('`?token=` is still masked, and generic keys stay untouched', function () {
        assert.equal(redact.apply(defaults(), 'GET [303] /reset?token=abc123'), 'GET [303] /reset?token=' + M);
        assert.equal(redact.apply(defaults(), 'GET [200] /list?code=FR&sort=name'), 'GET [200] /list?code=FR&sort=name');
    });

    it('a compound key that only holds the name after a dash stays untouched', function () {
        var line = 'GET [200] /p?my-x-amz-signature-note=hello';
        assert.equal(redact.apply(defaults(), line), line);
    });

    it('an S3 URL signed with temporary credentials stays masked from its security token on', function () {
        var out = redact.apply(defaults(), 'GET [302] /k?X-Amz-Date=20261212T050000Z&X-Amz-Security-Token=STSTOKEN&X-Amz-Signature=' + SIG_S3);
        assert.equal(out.indexOf('STSTOKEN'), -1, out);
        assert.equal(out.indexOf(SIG_S3), -1, out);
    });
});

// ─── 03 — the logger singleton ────────────────────────────────────────────────
describe('#B1193 §03 — the real logger masks a signed URL at the emit seam', function () {
    var logger;
    var frames = [];

    before(function () {
        process.env.GINA_LOG_STDOUT = 'true';
        logger = require(MAIN_SRC);
        process.on('logger#default', function (p) { frames.push(JSON.parse(p)); });
        logger.setRedaction(undefined, { group: 'b1193-test@app' });
    });
    after(function () {
        process.removeAllListeners('logger#default');
        delete process.env.GINA_LOG_STDOUT;
    });

    function contentOf(needle) {
        var f = frames.filter(function (x) { return x.content.indexOf(needle) > -1; });
        return f.length ? f[f.length - 1].content : null;
    }

    it('an info line holding an S3 and a GCS signed URL reaches the sinks with both signatures masked', function () {
        logger.info('b1193-s3 ' + S3);
        logger.info('b1193-gcs ' + GCS);
        var a = contentOf('b1193-s3'), b = contentOf('b1193-gcs');
        assert.ok(a && b, 'both frames reached logger#default');
        assert.ok(a.indexOf('X-Amz-Signature=' + M) > -1 && a.indexOf(SIG_S3) < 0, a);
        assert.ok(b.indexOf('X-Goog-Signature=' + M) > -1 && b.indexOf(SIG_GCS) < 0, b);
    });
});

// ─── 04 — source pin ──────────────────────────────────────────────────────────
describe('#B1193 §04 — source pin', function () {
    var RAW  = fs.readFileSync(REDACT_SRC, 'utf8');
    var LIVE = RAW.split('\n').filter(function (l) {
        var t = l.trim();
        return !( t.indexOf('//') === 0 || t.indexOf('/*') === 0 || t.indexOf('*') === 0 );
    }).join('\n');

    it('CONTROL: the raw file holds the querykey rule (the strip below cannot pass on an empty text)', function () {
        assert.ok(RAW.indexOf("name: 'querykey'") > -1);
    });

    it('the live querykey line names x-amz-signature and x-goog-signature, once', function () {
        var lines = LIVE.split('\n').filter(function (l) { return l.indexOf("name: 'querykey'") > -1; });
        assert.equal(lines.length, 1, 'one live querykey rule');
        assert.ok(lines[0].indexOf('x-amz-signature|x-goog-signature|') > -1, lines[0]);
    });
});
