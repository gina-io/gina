'use strict';
/**
 * #B652 — `gina env:add <env>` without `@<project>` registers the environment
 * and gives no bundle a port (documented). `bundle:start … --env=<env>` then
 * read `portsReverseData[bundle@project][env][protocol][scheme]` with no check
 * and threw a TypeError. `start.js` now asks `noPortMessage()` first and ends
 * the command with a message that names `gina env:add <env> @<project>`.
 *
 * The function is EXTRACTED from the shipped source by brace-matching and run
 * as real bytes; every extraction is control-gated (found once, balanced).
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs     = require('fs');
var path   = require('path');

var FW    = require('../fw');
var START = process.env.GINA_START_FILE || path.join(FW, 'lib/cmd/bundle/start.js');
var SRC   = fs.readFileSync(START, 'utf8');

/** The source of one top-level function, by brace-matching from its declaration. */
function extract(src, decl) {
    var at = src.indexOf(decl);
    assert.ok(at > -1, 'declaration found: ' + decl);
    assert.equal(src.indexOf(decl, at + 1), -1, 'declared once');
    var open = src.indexOf('{', at), depth = 0;
    for (var i = open; i < src.length; i++) {
        if (src[i] === '{') { depth++; }
        if (src[i] === '}' && --depth === 0) { return src.slice(at, i + 1); }
    }
    assert.fail('unbalanced body');
}

function noPortMessage() {
    var fn = new Function('return (' + extract(SRC, 'function noPortMessage(') + ');')();
    return fn.apply(null, arguments);
}

var PORTS = { 'demo@shop': { dev: { 'http/1.1': { http: 3100 }, 'http/2.0': { https: 3101 } } } };

describe('#B652 bundle:start — an environment with no port for the bundle', function () {

    it('CONTROL: a bundle with a port in that environment gets no message', function () {
        assert.equal(noPortMessage(PORTS, 'demo', 'shop', 'dev', 'http/1.1', 'http'), null);
        assert.equal(noPortMessage(PORTS, 'demo', 'shop', 'dev', 'http/2.0', 'https'), null);
    });

    it('an environment registered without @project: the message names the command to run', function () {
        var msg = noPortMessage(PORTS, 'demo', 'shop', 'qa', 'http/1.1', 'http');
        assert.match(msg, /^Bundle \[ demo \] has no port for the environment \[ qa \] inside `@shop` \(http\/1\.1, http\)\./);
        assert.match(msg, /Run `gina env:add qa @shop`/);
    });

    it('a missing protocol, scheme or bundle, an empty registry and a null port each get the message, never a throw', function () {
        [
            [PORTS, 'demo', 'shop', 'dev', 'http/3', 'https'],
            [PORTS, 'demo', 'shop', 'dev', 'http/1.1', 'https'],
            [PORTS, 'other', 'shop', 'dev', 'http/1.1', 'http'],
            [null, 'demo', 'shop', 'dev', 'http/1.1', 'http'],
            [{}, 'demo', 'shop', 'dev', 'http/1.1', 'http'],
            [{ 'demo@shop': { dev: { 'http/1.1': { http: null } } } }, 'demo', 'shop', 'dev', 'http/1.1', 'http']
        ].forEach(function (a) {
            assert.equal(typeof noPortMessage.apply(null, a), 'string', JSON.stringify(a.slice(1)));
        });
    });

    it('an environment named after an inherited property is not read through the prototype', function () {
        assert.equal(typeof noPortMessage(PORTS, 'demo', 'shop', 'constructor', 'http/1.1', 'http'), 'string');
        assert.equal(typeof noPortMessage(PORTS, 'demo', 'shop', 'dev', 'toString', 'http'), 'string');
    });

    it('start() asks it before the port read, and a refused bundle ends the attempt as a failure', function () {
        var body = SRC.slice(SRC.indexOf('function Start(opt, cmd) {'));
        var ask = body.indexOf('msg = noPortMessage(self.portsReverseData, bundle, self.projectName, env, protocol, scheme);');
        var read = body.indexOf("var bundlePort = self.portsReverseData[bundle + '@' + self.projectName][env][protocol][scheme];");
        assert.ok(ask > -1 && read > -1, 'both found');
        assert.ok(ask < read, 'asked before the read');
        var guard = body.slice(ask, read);
        assert.ok(guard.indexOf('return end(opt, cmd, isBulkStart, bundleIndex, true)') > -1, 'ends as a failure');
        assert.ok(guard.indexOf('opt.notStarted.push(bundle + \'@\' + self.projectName)') > -1, 'listed in a bulk start');
    });
});
