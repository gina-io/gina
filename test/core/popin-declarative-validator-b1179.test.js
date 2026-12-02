/**
 * #B1179 (a) — popinBind binds a popin's forms with the validator that popin was registered with
 *
 * A popin registered by its own `new Popin({ name, validator })` and opened by a `data-gina-dialog` trigger
 * is bound by the instance owning the document listener (the boot instance, built without a validator):
 * popinBind read that closure's `$validatorInstance`, so the popin's forms were never bound and their submit
 * posted the whole page. popinBind now resolves the validator as popinUnbind's teardown already does (#B756):
 * the popin's own `options.validator` first, the closure's `$validatorInstance` after. A legacy open binds
 * the same object as before (registerPopin sets the closure's validator from that same option). The live
 * behaviour is exercised by test/e2e/popin-declarative-validator-b1179.spec.js; this file pins the source
 * shape (comments stripped) and the built bundle.
 *
 * Red-first levers: GINA_B1179_POPIN_SRC=<a pre-fix copy of popin/main.js> (01 red; 02 stays green),
 * GINA_B1179_DIST_JS=<a pre-fix gina.js> (03 red).
 *
 * Usage: node --test test/core/popin-declarative-validator-b1179.test.js
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');

var FW = require('../fw');
var strip = require('../strip-comments');
var POPIN_SRC = process.env.GINA_B1179_POPIN_SRC || path.join(FW, 'core/asset/plugin/src/vendor/gina/popin/main.js');
var DIST_JS   = process.env.GINA_B1179_DIST_JS   || path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');

var _src = null;
function getSrc() { return _src || (_src = fs.readFileSync(POPIN_SRC, 'utf8')); }

/** popinBind's code, comments stripped: from its line-start declaration to its `// EO function popinBind` marker. */
function popinBindCode() {
    var src = getSrc();
    var a = src.search(/^[ \t]*function popinBind\(/m);
    var b = src.indexOf('// EO function popinBind');
    assert.ok(a > -1 && b > a, 'popinBind is locatable');
    return strip.all(src.slice(a, b));
}

/** popinUnbind's code, comments stripped (it ends at the next inner function). */
function popinUnbindCode() {
    var src = getSrc();
    var a = src.indexOf('function popinUnbind(');
    var b = src.indexOf('\n        function', a + 1);
    assert.ok(a > -1 && b > a, 'popinUnbind is locatable');
    return strip.all(src.substring(a, b));
}

var RESOLVE = /var\s+\$bindValidator\s*=\s*\(\s*\$popin\.options\s*&&\s*\$popin\.options\['validator'\]\s*\)\s*\|\|\s*\$validatorInstance\s*;/;


describe('01 - #B1179 (a): popinBind resolves the popin\'s own validator', function () {

    it('the validator is resolved from the popin\'s options first, the closure\'s after', function () {
        assert.match(popinBindCode(), RESOLVE);
    });

    it('the form detection reads the resolved validator', function () {
        assert.match(popinBindCode(),
            /if\s*\(\s*\/<form\/i\.test\(\$el\.innerHTML\)\s*&&\s*typeof\(\$bindValidator\)\s*!=\s*'undefined'\s*&&\s*\$bindValidator\s*\)\s*\{\s*\$popin\.hasForm\s*=\s*true;/,
            'hasForm follows the resolved validator');
    });

    it('the forms are bound with the resolved validator, which is declared before both reads', function () {
        var code = popinBindCode();
        var decl = code.search(RESOLVE);
        var ctx = code.indexOf('$bindValidator.isPopinContext = true;');
        var bind = code.indexOf("$bindValidator.validateFormById($forms[i].getAttribute('id'));");
        assert.ok(ctx > -1, 'isPopinContext is set on the resolved validator');
        assert.ok(bind > -1, 'validateFormById runs on the resolved validator');
        assert.ok(decl > -1 && decl < ctx && decl < bind, 'declared before both reads');
    });

    it('no read of the closure validator is left in popinBind\'s form path', function () {
        var code = popinBindCode();
        assert.equal(code.indexOf('$validatorInstance.validateFormById('), -1, 'no bind through the closure validator');
        assert.equal(code.indexOf('$validatorInstance.isPopinContext'), -1, 'no isPopinContext on the closure validator');
        assert.equal(/typeof\(\$validatorInstance\)\s*!=\s*'undefined'\s*&&\s*\$validatorInstance\s*\)/.test(code), false,
            'the form detection no longer reads the closure validator');
    });
});


describe('02 - CONTROL (true on both revisions)', function () {

    it('popinUnbind resolves the teardown validator the same way (#B756)', function () {
        assert.match(popinUnbindCode(),
            /var\s+\$popinValidator\s*=\s*\(\s*\$popin\.options\s*&&\s*\$popin\.options\['validator'\]\s*\)\s*\|\|\s*\$validatorInstance\s*;/);
    });

    it('popinBind still binds each form by id and marks the popin context', function () {
        var code = popinBindCode();
        assert.ok(/\.isPopinContext\s*=\s*true;/.test(code));
        assert.ok(/\.validateFormById\(\$forms\[i\]\.getAttribute\('id'\)\)/.test(code));
    });
});


describe('03 - #B1179 (a): the built bundle carries the fix', function () {

    it('dist gina.js binds through the resolved validator', function () {
        var dist = fs.readFileSync(DIST_JS, 'utf8');
        assert.ok(dist.indexOf("var $bindValidator = ( $popin.options && $popin.options['validator'] ) || $validatorInstance;") > -1,
            'the resolution is missing from dist gina.js: rebuild the bundle from source');
        assert.ok(dist.indexOf("$bindValidator.validateFormById($forms[i].getAttribute('id'));") > -1,
            'the bind through the resolved validator is missing from dist gina.js');
    });
});
