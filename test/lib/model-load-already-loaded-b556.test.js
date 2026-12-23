'use strict';
/**
 * #B556 — lib/model.js loadAllModels: an entry whose model is already registered for the
 * bundle is counted, and the boot's callback runs.
 *
 * In loadAllModels, the branch taken when `getContext('modelUtil').entities[bundle][name]`
 * is already set called `done(connector, modelConnectors)`. No `connector` is declared in
 * that scope (the loop variable is `c`), so the call threw a ReferenceError and the
 * callback that continues the boot never ran. A warning a few lines above read the same
 * undeclared name; it cannot run (`connectors` is the entry list `|| undefined`, so it is
 * truthy inside that branch), and now names the bundle.
 *
 * Strategy: loadAllModels driven in-process (the #B624 test's setup: helpers, a ModelUtil
 * instance, setContext). The branch requires `core/model` before its loop, and `core/model`
 * builds a Config at load time, which needs a booted framework: getPath('gina').core points
 * at a scratch core whose `model/index.js` is a stub that throws if a Model is ever built.
 * The already-loaded branch must not build one; the « not registered » control proves the
 * stub does fire when the other branch is taken.
 *
 * Arms:
 *   01  behavioural — one, then two, already-registered entries: the callback runs once and
 *       nothing throws (RED on the pre-fix bytes: ReferenceError, no callback). Controls,
 *       green on both: `{}` (the #B29 guard), no `connectors` key, a falsy `connectors`
 *       value (the unreachable warning), an entry not registered (the stub Model is built).
 *   02  source pins, comments stripped — the already-loaded call passes `c`; the warning
 *       names the bundle (RED on the pre-fix bytes).
 */
var fs     = require('fs');
var os     = require('os');
var path   = require('path');
var { describe, it, before, after } = require('node:test');
var assert = require('node:assert/strict');
var commentStrip = require('../strip-comments');

var FW        = path.resolve(require('../fw'));
var MODEL_SRC = path.join(FW, 'lib/model.js');

describe('01 - #B556 loadAllModels over already-registered entries (behavioural)', function () {

    var TMP       = fs.mkdtempSync(path.join(os.tmpdir(), 'gina-b556-'));
    var FAKE_CORE = path.join(TMP, 'core');
    var mu;

    before(function () {
        process.env.NODE_PATH = (process.env.NODE_PATH ? process.env.NODE_PATH + path.delimiter : '') + FW;
        require('module').Module._initPaths();
        require(path.join(FW, 'helpers'));

        // core/model builds a Config when it is required: a stub stands in for it, and throws
        // if a Model is ever built from it.
        fs.mkdirSync(path.join(FAKE_CORE, 'model'), { recursive: true });
        fs.writeFileSync(path.join(FAKE_CORE, 'model', 'index.js'),
            'module.exports = function StubModel() { throw new Error("b556 stub: a Model was built"); };\n');
        setPath('gina', { core: FAKE_CORE });

        var ModelUtil = require(MODEL_SRC);
        mu = new ModelUtil();
        setContext('modelUtil', mu);
    });

    after(function () {
        fs.rmSync(TMP, { recursive: true, force: true });
    });

    /**
     * Run loadAllModels once over bundle `bundleA` in env `dev`.
     *
     * @inner
     * @param {*} connectors - the bundle's `connectors` value; `undefined` leaves the key out
     * @param {object} entities - what `getContext('modelUtil').entities` holds before the call
     * @returns {Promise<{calls: number, threw: (Error|null)}>} how many times the callback ran
     *   within 50 ms, and what the call threw
     * @example
     * var r = await loadWith({ db: { connector: 'spy' } }, { bundleA: { db: {} } });
     * // r.calls === 1, r.threw === null
     */
    function loadWith(connectors, entities) {
        mu.entities = entities;
        mu.models = {};
        var conf = { bundle: 'bundleA', content: {} };
        if (typeof(connectors) != 'undefined') conf.content.connectors = connectors;
        var calls = 0, threw = null;
        try {
            mu.loadAllModels(['bundleA'], { bundleA: { dev: conf } }, 'dev', function () { calls++; });
        } catch (e) { threw = e; }
        return new Promise(function (resolve) {
            setTimeout(function () { resolve({ calls: calls, threw: threw }); }, 50);
        });
    }

    it('01.1 one entry already registered: the callback runs once, nothing throws', async function () {
        var r = await loadWith({ db: { connector: 'spy' } }, { bundleA: { db: { UserEntity: function () {} } } });
        assert.equal(r.threw, null, 'loadAllModels threw: ' + (r.threw && r.threw.message));
        assert.equal(r.calls, 1);
    });

    it('01.2 two entries already registered: the callback runs once, after both are counted', async function () {
        var r = await loadWith(
            { db: { connector: 'spy' }, cache: { connector: 'spy' } },
            { bundleA: { db: { UserEntity: function () {} }, cache: { ItemEntity: function () {} } } });
        assert.equal(r.threw, null, 'loadAllModels threw: ' + (r.threw && r.threw.message));
        assert.equal(r.calls, 1);
    });

    it('01.3 control: `{}` (no entry, the #B29 guard) calls back once', async function () {
        var r = await loadWith({}, {});
        assert.equal(r.threw, null);
        assert.equal(r.calls, 1);
    });

    it('01.4 control: no `connectors` key calls back once', async function () {
        var r = await loadWith(undefined, {});
        assert.equal(r.threw, null);
        assert.equal(r.calls, 1);
    });

    it('01.5 control: a falsy `connectors` value takes the no-connector path (the warning cannot run)', async function () {
        var values = [false, 0, ''];
        for (var i = 0; i < values.length; i++) {
            var r = await loadWith(values[i], {});
            assert.equal(r.threw, null, JSON.stringify(values[i]));
            assert.equal(r.calls, 1, JSON.stringify(values[i]));
        }
    });

    it('01.6 control: an entry not registered takes the other branch, and the stub Model is built', async function () {
        var r = await loadWith({ db: { connector: 'spy' } }, {});
        assert.ok(r.threw, 'the stub Model should have been built and thrown');
        assert.match(r.threw.message, /b556 stub: a Model was built/);
        assert.equal(r.calls, 0);
    });
});

describe('02 - #B556 source pins (comments stripped)', function () {

    var code;
    before(function () { code = commentStrip.all(fs.readFileSync(MODEL_SRC, 'utf8')); });

    it('02.1 the already-loaded branch counts the entry by its loop variable `c`', function () {
        assert.match(code, /if \( modelObject && typeof\(modelObject\[c\]\) != 'undefined' \) \{\s*done\(c, modelConnectors\)/);
        assert.doesNotMatch(code, /done\(connector, modelConnectors\)\s*\}\s*else \{/);
    });

    it('02.2 the warning names the bundle, not an undeclared `connector`', function () {
        assert.match(code, /console\.warn\('no models attached to bundle '\+ bundle\)/);
        assert.doesNotMatch(code, /'no models attached to connector '\+ connector/);
    });
});
