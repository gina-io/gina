'use strict';
/**
 * #B1275 — the key matcher splits a key name in one pass.
 *
 * `tokenize()` (`lib/inspector-redact`) inserts a break inside a run of capitals, before the
 * last one when a lowercase letter follows it (`XMLParser` → `xml`, `parser`). The expression
 * that did it took the whole run of capitals at each of its letters, so its cost grew with the
 * square of the run. The matcher reads key names in production too: `redirect()` runs it on
 * the names of the fields it carries.
 *
 *   01 — the split is the one it always was, checked against a reference written by hand
 *   02 — a long key is read quickly
 *
 * The time budget is 250 ms for a key of 32,000 capitals: the one-pass form takes about 1 ms,
 * the former one took from 700 ms (compiled) to 7 s (first run) on the development machine.
 *
 * Red-first seam: point GINA_B1275_SRC at the former `lib/inspector-redact/src/main.js`: the
 * arm of 02 that names capitals must fail, every other arm must pass.
 *
 * Usage: node --test test/lib/inspector-redact-key-cost-b1275.test.js
 */

var test     = require('node:test');
var describe = test.describe;
var it       = test.it;
var assert   = require('assert');
var path     = require('path');

var FW       = require('../fw');
var redactor = require(process.env.GINA_B1275_SRC || path.join(FW, 'lib/inspector-redact/src/main.js'));
var compiled = redactor.compile(redactor.DEFAULT_PATTERNS);

var LENGTH = 32000;
var BUDGET = 250;

/**
 * The split, letter by letter: a break between a lowercase letter or a digit and a capital,
 * and between two capitals when a lowercase letter follows the second one.
 *
 * @inner
 * @param   {string} key
 * @returns {string[]}
 */
function reference(key) {
    var out = [], token = '';
    for (var i = 0; i < key.length; i++) {
        var c = key[i], before = key[i - 1] || '', after = key[i + 1] || '';
        if (/[\s_\-.\[\]:\/]/.test(c)) { if (token) { out.push(token); } token = ''; continue; }
        var isBreak = /[A-Z]/.test(c)
            && ( /[a-z0-9]/.test(before) || ( /[A-Z]/.test(before) && /[a-z]/.test(after) ) );
        if (isBreak && token) { out.push(token); token = ''; }
        token += c.toLowerCase();
    }
    if (token) { out.push(token); }
    return out;
}

/**
 * @inner
 * @param   {function} fn
 * @returns {number} Milliseconds.
 */
function elapsed(fn) {
    var start = process.hrtime.bigint();
    fn();
    return Number(process.hrtime.bigint() - start) / 1e6;
}

describe('01 - the split of a key name (#B1275)', function () {

    it('01.1 a run of capitals breaks before its last letter when a lowercase one follows', function () {
        assert.deepEqual(redactor.tokenize('XMLParser'),       ['xml', 'parser']);
        assert.deepEqual(redactor.tokenize('parseXMLAndJSON'), ['parse', 'xml', 'and', 'json']);
        assert.deepEqual(redactor.tokenize('ABc'),             ['a', 'bc']);
        assert.deepEqual(redactor.tokenize('ABCDe'),           ['abc', 'de']);
        assert.deepEqual(redactor.tokenize('userAPIKey'),      ['user', 'api', 'key']);
    });

    it('01.2 every string of up to 6 characters over 6 letters splits as the reference does', function () {
        var letters = ['A', 'B', 'a', 'b', '1', '_'];
        var seen = 0, wrong = [];
        (function next(key, left) {
            seen++;
            if (redactor.tokenize(key).join('|') !== reference(key).join('|')) { wrong.push(key); }
            if (left > 0) { letters.forEach(function (c) { next(key + c, left - 1); }); }
        })('', 6);
        assert.equal(seen, 55987);
        assert.deepEqual(wrong.slice(0, 5), []);
    });

    it('01.3 the same keys are matched, and the same are not', function () {
        ['apiKey', 'APIKey', 'userPWD', 'CVVCode', 'X_TOKEN', 'account[password]'].forEach(function (key) {
            assert.equal(redactor.keyMatches(key, compiled), true, key);
        });
        ['companyName', 'XMLParser', 'passwordRules', 'JSONSchema'].forEach(function (key) {
            assert.equal(redactor.keyMatches(key, compiled), false, key);
        });
    });
});

describe('02 - the time a long key takes (#B1275)', function () {

    it('02.1 capitals: the matcher reads the key within the budget, and still answers', function () {
        var answer;
        var ms = elapsed(function () { answer = redactor.keyMatches('A'.repeat(LENGTH) + '_password', compiled); });
        assert.equal(answer, true);
        assert.ok(ms < BUDGET, 'took ' + Math.round(ms) + ' ms for ' + LENGTH + ' capitals');
    });

    it('02.2 CONTROL: lowercase letters, and capitals split by separators', function () {
        ['a'.repeat(LENGTH), 'A_'.repeat(LENGTH / 2)].forEach(function (key) {
            var ms = elapsed(function () { redactor.keyMatches(key, compiled); });
            assert.ok(ms < BUDGET, 'took ' + Math.round(ms) + ' ms');
        });
    });
});
